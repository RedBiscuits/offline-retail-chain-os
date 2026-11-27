import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest';
import {
  NotificationScheduler,
  type JobHandler,
  type NotificationSchedulerOptions,
} from '../../src/scheduler/notification-scheduler.js';
import {
  ScheduledJobType,
  type ScheduleJobInput,
} from '../../src/scheduler/scheduled-job.types.js';
import { InMemoryScheduledJobStore } from '../../src/storage/scheduled-job-store.js';
import type { Logger } from '../../src/utils/logger.js';
import { Gate, flushMicrotasks } from '../helpers/sync.js';

const HOUR = 60 * 60 * 1000;
const TYPE = ScheduledJobType.INVITATION_REMINDER;

function input(id: string, runAt: number): ScheduleJobInput {
  return { id, type: TYPE, invitationId: `inv_${id}`, runAt };
}

describe('NotificationScheduler', () => {
  let now: number;
  let store: InMemoryScheduledJobStore;
  let handler: Mock<JobHandler>;
  let logger: {
    info: Mock<Logger['info']>;
    warn: Mock<Logger['warn']>;
    error: Mock<Logger['error']>;
  };
  let scheduler: NotificationScheduler;

  function build(
    options: Partial<NotificationSchedulerOptions> = {},
  ): NotificationScheduler {
    const instance = new NotificationScheduler(
      store,
      {
        pollIntervalMs: 60_000,
        concurrency: 50,
        maxAttempts: 3,
        retryBaseDelayMs: 1000,
        ...options,
      },
      logger,
      () => now,
    );
    instance.registerHandler(TYPE, handler);
    return instance;
  }

  beforeEach(() => {
    now = 0;
    store = new InMemoryScheduledJobStore();
    handler = vi.fn<JobHandler>().mockResolvedValue({ status: 'done' });
    logger = {
      info: vi.fn<Logger['info']>(),
      warn: vi.fn<Logger['warn']>(),
      error: vi.fn<Logger['error']>(),
    };
    scheduler = build();
  });

  afterEach(async () => {
    await scheduler.stop();
    vi.useRealTimers();
  });

  describe('execution', () => {
    it('runs a job only once it is due, then deletes it', async () => {
      await scheduler.schedule(input('a', 48 * HOUR));

      now = 48 * HOUR - 1;
      expect(await scheduler.runDueJobs()).toBe(0);
      expect(handler).not.toHaveBeenCalled();

      now = 48 * HOUR;
      expect(await scheduler.runDueJobs()).toBe(1);
      expect(handler).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          id: 'a',
          invitationId: 'inv_a',
          attempts: 0,
        }),
      );
      expect(await store.count()).toBe(0);
    });

    it('runs every due job but leaves future jobs in place', async () => {
      await scheduler.schedule(input('due-1', 10));
      await scheduler.schedule(input('due-2', 20));
      await scheduler.schedule(input('future', 1000));
      now = 500;

      await scheduler.runDueJobs();

      expect(handler.mock.calls.map(([job]) => job.id)).toEqual([
        'due-1',
        'due-2',
      ]);
      expect(await store.findById('future')).not.toBeNull();
    });

    it('re-scheduling the same id replaces the previous job', async () => {
      await scheduler.schedule(input('a', 10));
      await scheduler.schedule(input('a', 1000));
      now = 500;

      await scheduler.runDueJobs();

      expect(handler).not.toHaveBeenCalled();
      expect((await store.findById('a'))?.runAt).toBe(1000);
    });

    it('caps concurrency and still drains all due jobs in one run', async () => {
      for (let i = 0; i < 120; i++) {
        await scheduler.schedule(input(`job-${i}`, i));
      }
      const gate = new Gate();
      handler.mockImplementation(async () => {
        await gate.pass();
        return { status: 'done' };
      });
      now = 1000;

      const running = scheduler.runDueJobs();
      for (const [batchSize, startedSoFar] of [
        [50, 50],
        [50, 100],
        [20, 120],
      ] as const) {
        await gate.waitForWaiting(batchSize);
        await flushMicrotasks();
        expect(gate.waiting).toBe(batchSize); // never more than 50 at once
        expect(gate.arrivals).toBe(startedSoFar);
        gate.releaseAll();
      }

      expect(await running).toBe(120);
      expect(gate.maxWaiting).toBe(50);
      expect(await store.count()).toBe(0);
    });

    it('yields to the event loop between batches of a large backlog', async () => {
      for (let i = 0; i < 200; i++) {
        await scheduler.schedule(input(`job-${i}`, 0));
      }
      let ioRan = false;
      setImmediate(() => (ioRan = true)); // stands in for an incoming HTTP request

      let ioRanBeforeDrainFinished = false;
      await scheduler
        .runDueJobs()
        .then(() => (ioRanBeforeDrainFinished = ioRan));

      expect(handler).toHaveBeenCalledTimes(200);
      expect(ioRanBeforeDrainFinished).toBe(true);
    });

    it('shares an in-flight run instead of executing jobs twice', async () => {
      await scheduler.schedule(input('a', 0));
      const gate = new Gate();
      handler.mockImplementation(async () => {
        await gate.pass();
        return { status: 'done' };
      });

      const first = scheduler.runDueJobs();
      await gate.waitForWaiting(1); // the job is running
      const second = scheduler.runDueJobs(); // e.g. the next poll tick fires
      gate.open();

      expect(second).toBe(first);
      expect(await first).toBe(1);
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });

  describe('cancellation', () => {
    it('a cancelled job is deleted and never runs', async () => {
      await scheduler.schedule(input('a', 10));

      expect(await scheduler.cancel('a')).toBe(true);
      now = 100;
      await scheduler.runDueJobs();

      expect(handler).not.toHaveBeenCalled();
      expect(await store.count()).toBe(0);
    });

    it('cancelling an unknown job is a no-op', async () => {
      expect(await scheduler.cancel('missing')).toBe(false);
    });

    it('a job cancelled while running is not resurrected by a retry', async () => {
      await scheduler.schedule(input('a', 0));
      handler.mockImplementation(async (job) => {
        await scheduler.cancel(job.id); // e.g. invitation accepted meanwhile
        return { status: 'retry', reason: 'provider unavailable' };
      });

      await scheduler.runDueJobs();

      expect(await store.findById('a')).toBeNull();
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });

  describe('retries', () => {
    it('reschedules retryable failures with exponential backoff, then gives up', async () => {
      await scheduler.schedule(input('a', 0));
      handler.mockResolvedValue({ status: 'retry', reason: 'FCM UNAVAILABLE' });

      await scheduler.runDueJobs();
      expect(await store.findById('a')).toMatchObject({
        attempts: 1,
        runAt: 1000,
      });

      now = 1000;
      await scheduler.runDueJobs();
      expect(await store.findById('a')).toMatchObject({
        attempts: 2,
        runAt: 3000,
      });

      now = 3000;
      await scheduler.runDueJobs();
      expect(await store.findById('a')).toBeNull();
      expect(handler).toHaveBeenCalledTimes(3);
      expect(logger.error).toHaveBeenCalledWith(
        'Scheduled job failed permanently; discarding',
        expect.objectContaining({
          jobId: 'a',
          attempts: 3,
          reason: 'FCM UNAVAILABLE',
        }),
      );
    });

    it('treats a throwing handler as a retryable failure', async () => {
      await scheduler.schedule(input('a', 0));
      handler.mockRejectedValueOnce(new Error('store offline'));

      await scheduler.runDueJobs();

      expect(await store.findById('a')).toMatchObject({ attempts: 1 });
      expect(logger.warn).toHaveBeenCalledWith(
        'Scheduled job failed; retrying later',
        expect.objectContaining({ reason: 'store offline' }),
      );
    });

    it('does not retry a job that is not due yet after rescheduling', async () => {
      await scheduler.schedule(input('a', 0));
      handler.mockResolvedValue({ status: 'retry', reason: 'x' });

      await scheduler.runDueJobs();
      await scheduler.runDueJobs();

      expect(handler).toHaveBeenCalledTimes(1);
    });
  });

  describe('failure handling', () => {
    it('discards jobs that have no registered handler', async () => {
      const bare = new NotificationScheduler(
        store,
        {
          pollIntervalMs: 1000,
          concurrency: 10,
          maxAttempts: 3,
          retryBaseDelayMs: 10,
        },
        logger,
        () => now,
      );
      await bare.schedule(input('orphan', 0));

      await bare.runDueJobs();

      expect(await store.count()).toBe(0);
      expect(logger.error).toHaveBeenCalledWith(
        'No handler registered for scheduled job; discarding',
        expect.objectContaining({ jobId: 'orphan' }),
      );
    });

    it('logs instead of throwing when the store cannot be queried', async () => {
      vi.spyOn(store, 'claimDue').mockRejectedValueOnce(new Error('db down'));

      await expect(scheduler.runDueJobs()).resolves.toBe(0);
      expect(logger.error).toHaveBeenCalledWith(
        'Scheduler could not claim due jobs',
        { error: 'db down' },
      );
    });

    it('keeps a job locked (not re-run immediately) when finalizing it fails', async () => {
      await scheduler.schedule(input('a', 0));
      vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('db down'));

      await scheduler.runDueJobs();
      await scheduler.runDueJobs();

      expect(handler).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to finalize scheduled job; it will be retried after its lock expires',
        expect.objectContaining({ jobId: 'a', error: 'db down' }),
      );
    });
  });

  describe('lifecycle', () => {
    /** Awaits the run started by the n-th call to runDueJobs (0 = start()'s immediate run). */
    async function runNumber(
      spy: MockInstance<NotificationScheduler['runDueJobs']>,
      n: number,
    ): Promise<number> {
      const result = spy.mock.results[n];
      if (!result)
        throw new Error(
          `runDueJobs was called only ${spy.mock.calls.length} times`,
        );
      return result.value as Promise<number>;
    }

    it('start() runs immediately and then on every poll interval', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const runs = vi.spyOn(scheduler, 'runDueJobs');
      await scheduler.schedule(input('overdue', 0));
      await scheduler.schedule(input('later', 90_000));

      scheduler.start();
      expect(await runNumber(runs, 0)).toBe(1);
      expect(handler.mock.calls.map(([job]) => job.id)).toEqual(['overdue']);

      now = 90_000;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(runs).toHaveBeenCalledTimes(2); // exactly one poll tick
      expect(await runNumber(runs, 1)).toBe(1);
      expect(handler.mock.calls.map(([job]) => job.id)).toEqual([
        'overdue',
        'later',
      ]);
    });

    it('stop() halts polling and waits for in-flight jobs', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const runs = vi.spyOn(scheduler, 'runDueJobs');
      const gate = new Gate();
      handler.mockImplementation(async () => {
        await gate.pass();
        return { status: 'done' };
      });
      await scheduler.schedule(input('slow', 0));
      scheduler.start();
      await gate.waitForWaiting(1);

      let stopped = false;
      const stopping = scheduler.stop().then(() => (stopped = true));
      await flushMicrotasks();
      expect(stopped).toBe(false); // still waiting for the in-flight job

      gate.open();
      await stopping;
      expect(await store.count()).toBe(0);

      await scheduler.schedule(input('after-stop', 0));
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(runs).toHaveBeenCalledTimes(1); // no poll after stop()
      expect(handler).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('start() is idempotent', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      const runs = vi.spyOn(scheduler, 'runDueJobs');

      scheduler.start();
      scheduler.start();
      await runNumber(runs, 0);
      await scheduler.schedule(input('a', 0));
      await vi.advanceTimersByTimeAsync(60_000);

      expect(vi.getTimerCount()).toBe(1); // a single poll interval
      expect(runs).toHaveBeenCalledTimes(2);
      await runNumber(runs, 1);
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });
});
