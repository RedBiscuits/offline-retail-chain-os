import { beforeEach, describe, expect, it } from 'vitest';
import {
  ScheduledJobType,
  type ScheduledJob,
} from '../../src/scheduler/scheduled-job.types.js';
import { InMemoryScheduledJobStore } from '../../src/storage/scheduled-job-store.js';

function job(id: string, runAt: number): ScheduledJob {
  return {
    id,
    type: ScheduledJobType.INVITATION_REMINDER,
    invitationId: `inv_${id}`,
    runAt,
    attempts: 0,
    createdAt: 0,
  };
}

describe('InMemoryScheduledJobStore', () => {
  let store: InMemoryScheduledJobStore;

  beforeEach(() => {
    store = new InMemoryScheduledJobStore();
  });

  it('upsert replaces a job with the same id', async () => {
    await store.upsert(job('a', 100));
    await store.upsert(job('a', 200));

    expect(await store.count()).toBe(1);
    expect((await store.findById('a'))?.runAt).toBe(200);
  });

  it('claims only due jobs, earliest first, up to the limit', async () => {
    await store.upsert(job('late', 300));
    await store.upsert(job('second', 200));
    await store.upsert(job('first', 100));
    await store.upsert(job('future', 1000));

    const claimed = await store.claimDue(500, 2, 900);

    expect(claimed.map((j) => j.id)).toEqual(['first', 'second']);
    expect(claimed.every((j) => j.lockedUntil === 900)).toBe(true);
  });

  it('does not hand out a locked job again until its lock expires', async () => {
    await store.upsert(job('a', 100));

    expect(await store.claimDue(100, 10, 500)).toHaveLength(1);
    expect(await store.claimDue(499, 10, 900)).toHaveLength(0);
    // Lock expired (e.g. the worker crashed): the job can be reclaimed.
    expect(await store.claimDue(500, 10, 900)).toHaveLength(1);
  });

  it('reschedule moves the job, records attempts and releases the lock', async () => {
    await store.upsert(job('a', 100));
    await store.claimDue(100, 10, 500);

    expect(await store.reschedule('a', 700, 1)).toBe(true);

    const updated = await store.findById('a');
    expect(updated).toMatchObject({ runAt: 700, attempts: 1 });
    expect(updated?.lockedUntil).toBeUndefined();
    expect(await store.claimDue(700, 10, 900)).toHaveLength(1);
  });

  it('reschedule does not resurrect a deleted (cancelled) job', async () => {
    await store.upsert(job('a', 100));
    await store.delete('a');

    expect(await store.reschedule('a', 700, 1)).toBe(false);
    expect(await store.findById('a')).toBeNull();
  });

  it('delete reports whether the job existed', async () => {
    await store.upsert(job('a', 100));

    expect(await store.delete('a')).toBe(true);
    expect(await store.delete('a')).toBe(false);
    expect(await store.count()).toBe(0);
  });

  it('returns copies so callers cannot mutate stored jobs', async () => {
    await store.upsert(job('a', 100));
    const copy = (await store.findById('a')) as { runAt: number };
    copy.runAt = 999;

    expect((await store.findById('a'))?.runAt).toBe(100);
  });
});
