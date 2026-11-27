import { beforeEach, describe, expect, it } from 'vitest';
import { InMemoryBulkInvitationJobStore } from '../../src/storage/bulk-invitation-job-store.js';
import {
  BulkInvitationJobStatus,
  type BulkInvitationJob,
} from '../../src/types/bulk-invitation.types.js';

function newJob(totalItems: number): BulkInvitationJob {
  return {
    id: 'blk_test',
    status: BulkInvitationJobStatus.QUEUED,
    totalItems,
    batchSize: 50,
    totalBatches: Math.ceil(totalItems / 50),
    submittedBy: 'admin-user',
    processedItems: 0,
    succeededItems: 0,
    failedItems: 0,
    failures: [],
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('InMemoryBulkInvitationJobStore', () => {
  let store: InMemoryBulkInvitationJobStore;

  beforeEach(() => {
    store = new InMemoryBulkInvitationJobStore();
  });

  it('moves QUEUED -> PROCESSING -> COMPLETED as items are recorded', async () => {
    await store.create(newJob(2));

    const afterFirst = await store.recordItemResult('blk_test', {
      index: 0,
      status: 'SENT',
      invitationId: 'inv_0',
    });
    expect(afterFirst.status).toBe(BulkInvitationJobStatus.PROCESSING);
    expect(afterFirst.startedAt).toBeDefined();
    expect(afterFirst.completedAt).toBeUndefined();

    const afterSecond = await store.recordItemResult('blk_test', {
      index: 1,
      status: 'SENT',
      invitationId: 'inv_1',
    });
    expect(afterSecond).toMatchObject({
      status: BulkInvitationJobStatus.COMPLETED,
      processedItems: 2,
      succeededItems: 2,
      failedItems: 0,
      failures: [],
    });
    expect(afterSecond.completedAt).toBeDefined();
  });

  it('completes with errors and keeps failure details', async () => {
    await store.create(newJob(2));
    await store.recordItemResult('blk_test', { index: 0, status: 'SENT' });
    const job = await store.recordItemResult('blk_test', {
      index: 1,
      status: 'FAILED',
      error: 'bad recipient',
    });

    expect(job.status).toBe(BulkInvitationJobStatus.COMPLETED_WITH_ERRORS);
    expect(job.failures).toEqual([
      { index: 1, status: 'FAILED', error: 'bad recipient' },
    ]);
  });

  it('ignores a second result for the same index (at-least-once delivery)', async () => {
    await store.create(newJob(3));
    await store.recordItemResult('blk_test', { index: 0, status: 'SENT' });
    const job = await store.recordItemResult('blk_test', {
      index: 0,
      status: 'FAILED',
      error: 'duplicate',
    });

    expect(job.processedItems).toBe(1);
    expect(job.succeededItems).toBe(1);
    expect(job.failedItems).toBe(0);
    expect(await store.isItemProcessed('blk_test', 0)).toBe(true);
    expect(await store.isItemProcessed('blk_test', 1)).toBe(false);
  });

  it('keeps a FAILED job FAILED even when its items are recorded', async () => {
    await store.create(newJob(1));
    await store.markFailed('blk_test', 'publish failed');
    const job = await store.recordItemResult('blk_test', {
      index: 0,
      status: 'SENT',
    });

    expect(job.status).toBe(BulkInvitationJobStatus.FAILED);
    expect(job.error).toBe('publish failed');
  });

  it('returns copies so callers cannot mutate stored state', async () => {
    await store.create(newJob(1));
    const copy = await store.findById('blk_test');
    copy?.failures.push({ index: 99, status: 'FAILED' });
    if (copy) copy.processedItems = 42;

    const fresh = await store.findById('blk_test');
    expect(fresh?.failures).toEqual([]);
    expect(fresh?.processedItems).toBe(0);
  });

  it('returns null for unknown jobs and throws when recording against them', async () => {
    expect(await store.findById('nope')).toBeNull();
    expect(await store.isItemProcessed('nope', 0)).toBe(false);
    await expect(
      store.recordItemResult('nope', { index: 0, status: 'SENT' }),
    ).rejects.toThrow('Bulk invitation job "nope" does not exist');
    await expect(store.markFailed('nope', 'x')).rejects.toThrow(
      'Bulk invitation job "nope" does not exist',
    );
  });
});
