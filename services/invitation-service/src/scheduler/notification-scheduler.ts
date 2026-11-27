import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { IScheduledJobStore } from '../storage/scheduled-job-store.js';
import { consoleLogger, type Logger } from '../utils/logger.js';
import type {
  ScheduleJobInput,
  ScheduledJob,
  ScheduledJobType,
} from './scheduled-job.types.js';

export type JobOutcome =
  | { readonly status: 'done' }
  | { readonly status: 'retry'; readonly reason: string };

export type JobHandler = (job: ScheduledJob) => Promise<JobOutcome>;

export interface NotificationSchedulerOptions {
  readonly pollIntervalMs: number;
  readonly concurrency: number;
  readonly maxAttempts: number;
  readonly retryBaseDelayMs: number;
  /** How long a claimed job stays locked; must exceed the slowest handler. Default 5 min. */
  readonly lockTtlMs?: number;
}

const DEFAULT_LOCK_TTL_MS = 5 * 60 * 1000;

/**
 * Polls a {@link IScheduledJobStore} for due jobs and runs them through the
 * handler registered for their type. Finished jobs are deleted; retryable
 * failures are rescheduled with exponential backoff up to `maxAttempts`.
 * Cancelling a job deletes it, including while it is running: a running job
 * that was cancelled is never rescheduled.
 */
export class NotificationScheduler {
  private readonly store: IScheduledJobStore;
  private readonly options: NotificationSchedulerOptions;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly handlers = new Map<ScheduledJobType, JobHandler>();
  private timer: NodeJS.Timeout | null = null;
  private currentTick: Promise<number> | null = null;
  private stopping = false;

  constructor(
    store: IScheduledJobStore,
    options: NotificationSchedulerOptions,
    logger: Logger = consoleLogger,
    now: () => number = Date.now,
  ) {
    this.store = store;
    this.options = options;
    this.logger = logger;
    this.now = now;
  }

  public registerHandler(type: ScheduledJobType, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  /** Schedules a job; a job with the same id is replaced. */
  public async schedule(input: ScheduleJobInput): Promise<void> {
    await this.store.upsert({ ...input, attempts: 0, createdAt: this.now() });
  }

  /** Deletes a job. Returns whether a job was removed. */
  public async cancel(jobId: string): Promise<boolean> {
    return this.store.delete(jobId);
  }

  /** Starts polling; runs immediately to pick up jobs that became due while stopped. */
  public start(): void {
    if (this.timer) return;
    this.stopping = false;
    this.timer = setInterval(
      () => void this.runDueJobs(),
      this.options.pollIntervalMs,
    );
    this.timer.unref();
    void this.runDueJobs();
  }

  /** Stops polling and waits for the in-flight batch to finish. */
  public async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.currentTick;
  }

  /**
   * Runs every job that is currently due, `concurrency` at a time. Overlapping
   * calls share the in-flight run. Resolves with the number of jobs executed.
   */
  public runDueJobs(): Promise<number> {
    this.currentTick ??= this.drain().finally(() => {
      this.currentTick = null;
    });
    return this.currentTick;
  }

  private async drain(): Promise<number> {
    let executed = 0;
    try {
      // After stop(), finish the in-flight batch but claim nothing new.
      while (!this.stopping) {
        const now = this.now();
        const lockTtl = this.options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
        const jobs = await this.store.claimDue(
          now,
          this.options.concurrency,
          now + lockTtl,
        );
        if (jobs.length === 0) break;

        const results = await Promise.allSettled(
          jobs.map((job) => this.execute(job)),
        );
        results.forEach((result, i) => {
          if (result.status === 'rejected') {
            this.logger.error(
              'Failed to finalize scheduled job; it will be retried after its lock expires',
              {
                jobId: jobs[i]?.id,
                error: errorMessage(result.reason),
              },
            );
          }
        });
        executed += jobs.length;
        // Let I/O (e.g. HTTP requests) run between batches of a large backlog.
        await yieldToEventLoop();
      }
    } catch (err) {
      this.logger.error('Scheduler could not claim due jobs', {
        error: errorMessage(err),
      });
    }
    return executed;
  }

  private async execute(job: ScheduledJob): Promise<void> {
    const handler = this.handlers.get(job.type);
    if (!handler) {
      this.logger.error('No handler registered for scheduled job; discarding', {
        jobId: job.id,
        type: job.type,
      });
      await this.store.delete(job.id);
      return;
    }

    let outcome: JobOutcome;
    try {
      outcome = await handler(job);
    } catch (err) {
      outcome = { status: 'retry', reason: errorMessage(err) };
    }

    if (outcome.status === 'done') {
      await this.store.delete(job.id);
      return;
    }

    const attempts = job.attempts + 1;
    if (attempts >= this.options.maxAttempts) {
      this.logger.error('Scheduled job failed permanently; discarding', {
        jobId: job.id,
        attempts,
        reason: outcome.reason,
      });
      await this.store.delete(job.id);
      return;
    }

    const delay = this.options.retryBaseDelayMs * 2 ** (attempts - 1);
    const rescheduled = await this.store.reschedule(
      job.id,
      this.now() + delay,
      attempts,
    );
    if (rescheduled) {
      this.logger.warn('Scheduled job failed; retrying later', {
        jobId: job.id,
        attempts,
        retryInMs: delay,
        reason: outcome.reason,
      });
    }
    // Not rescheduled: the job was cancelled while running, leave it deleted.
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
