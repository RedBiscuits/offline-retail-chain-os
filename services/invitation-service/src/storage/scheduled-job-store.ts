import type { ScheduledJob } from '../scheduler/scheduled-job.types.js';

/**
 * Persistence for scheduled jobs. A database-backed implementation must make
 * `claimDue` atomic (e.g. `SELECT ... FOR UPDATE SKIP LOCKED`) so concurrent
 * workers never claim the same job.
 */
export interface IScheduledJobStore {
  /** Inserts the job, replacing any job with the same id. */
  upsert(job: ScheduledJob): Promise<void>;
  findById(id: string): Promise<ScheduledJob | null>;
  /**
   * Claims up to `limit` jobs that are due (`runAt <= now`) and not locked,
   * earliest first, locking them until `lockedUntil`.
   */
  claimDue(
    now: number,
    limit: number,
    lockedUntil: number,
  ): Promise<ScheduledJob[]>;
  /**
   * Moves a job to a new run time and releases its lock. Returns `false` when
   * the job no longer exists (e.g. cancelled while it was running).
   */
  reschedule(id: string, runAt: number, attempts: number): Promise<boolean>;
  /** Deletes a job; returns whether it existed. */
  delete(id: string): Promise<boolean>;
  count(): Promise<number>;
}

export class InMemoryScheduledJobStore implements IScheduledJobStore {
  private readonly jobs = new Map<string, ScheduledJob>();

  public async upsert(job: ScheduledJob): Promise<void> {
    this.jobs.set(job.id, { ...job });
  }

  public async findById(id: string): Promise<ScheduledJob | null> {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }

  public async claimDue(
    now: number,
    limit: number,
    lockedUntil: number,
  ): Promise<ScheduledJob[]> {
    const due = [...this.jobs.values()]
      .filter(
        (job) =>
          job.runAt <= now &&
          (job.lockedUntil === undefined || job.lockedUntil <= now),
      )
      .sort((a, b) => a.runAt - b.runAt)
      .slice(0, limit);

    return due.map((job) => {
      const claimed = { ...job, lockedUntil };
      this.jobs.set(job.id, claimed);
      return { ...claimed };
    });
  }

  public async reschedule(
    id: string,
    runAt: number,
    attempts: number,
  ): Promise<boolean> {
    const job = this.jobs.get(id);
    if (!job) return false;
    const { lockedUntil: _released, ...rest } = job;
    this.jobs.set(id, { ...rest, runAt, attempts });
    return true;
  }

  public async delete(id: string): Promise<boolean> {
    return this.jobs.delete(id);
  }

  public async count(): Promise<number> {
    return this.jobs.size;
  }
}
