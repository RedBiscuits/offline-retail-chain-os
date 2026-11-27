import {
  BulkInvitationJobStatus,
  type BulkInvitationItemResult,
  type BulkInvitationJob,
  type BulkInvitationJobId,
} from '../types/bulk-invitation.types.js';

/**
 * Tracks bulk job progress. Implementations must make `recordItemResult`
 * atomic and idempotent per (jobId, index): queue messages are delivered
 * at-least-once, so the same item may be reported more than once.
 */
export interface IBulkInvitationJobStore {
  create(job: BulkInvitationJob): Promise<void>;
  findById(id: BulkInvitationJobId): Promise<BulkInvitationJob | null>;
  isItemProcessed(id: BulkInvitationJobId, index: number): Promise<boolean>;
  /** Records an item outcome; ignored if that index was already recorded. */
  recordItemResult(
    id: BulkInvitationJobId,
    result: BulkInvitationItemResult,
  ): Promise<BulkInvitationJob>;
  markFailed(
    id: BulkInvitationJobId,
    error: string,
  ): Promise<BulkInvitationJob>;
}

export class InMemoryBulkInvitationJobStore implements IBulkInvitationJobStore {
  private readonly jobs = new Map<string, BulkInvitationJob>();
  private readonly processedIndices = new Map<string, Set<number>>();

  public async create(job: BulkInvitationJob): Promise<void> {
    this.jobs.set(job.id, cloneJob(job));
    this.processedIndices.set(job.id, new Set());
  }

  public async findById(
    id: BulkInvitationJobId,
  ): Promise<BulkInvitationJob | null> {
    const job = this.jobs.get(id);
    return job ? cloneJob(job) : null;
  }

  public async isItemProcessed(
    id: BulkInvitationJobId,
    index: number,
  ): Promise<boolean> {
    return this.processedIndices.get(id)?.has(index) ?? false;
  }

  public async recordItemResult(
    id: BulkInvitationJobId,
    result: BulkInvitationItemResult,
  ): Promise<BulkInvitationJob> {
    const job = this.requireJob(id);
    const processed = this.processedIndices.get(id) ?? new Set<number>();

    if (!processed.has(result.index)) {
      processed.add(result.index);
      this.processedIndices.set(id, processed);

      const now = Date.now();
      job.processedItems += 1;
      if (result.status === 'SENT') {
        job.succeededItems += 1;
      } else {
        job.failedItems += 1;
        job.failures.push({ ...result });
      }
      job.startedAt ??= now;
      job.updatedAt = now;

      // A job aborted at publish time stays FAILED.
      if (job.status !== BulkInvitationJobStatus.FAILED) {
        if (job.processedItems >= job.totalItems) {
          job.status =
            job.failedItems > 0
              ? BulkInvitationJobStatus.COMPLETED_WITH_ERRORS
              : BulkInvitationJobStatus.COMPLETED;
          job.completedAt = now;
        } else {
          job.status = BulkInvitationJobStatus.PROCESSING;
        }
      }
    }

    return cloneJob(job);
  }

  public async markFailed(
    id: BulkInvitationJobId,
    error: string,
  ): Promise<BulkInvitationJob> {
    const job = this.requireJob(id);
    job.status = BulkInvitationJobStatus.FAILED;
    job.error = error;
    job.updatedAt = Date.now();
    return cloneJob(job);
  }

  private requireJob(id: BulkInvitationJobId): BulkInvitationJob {
    const job = this.jobs.get(id);
    if (!job) {
      throw new Error(`Bulk invitation job "${id}" does not exist`);
    }
    return job;
  }
}

function cloneJob(job: BulkInvitationJob): BulkInvitationJob {
  return { ...job, failures: job.failures.map((f) => ({ ...f })) };
}
