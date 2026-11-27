import type { BulkInvitationConfig } from '../config/index.js';
import type { IMessageBroker } from '../messaging/message-broker.interface.js';
import type { IBulkInvitationJobStore } from '../storage/bulk-invitation-job-store.js';
import {
  BulkInvitationJobStatus,
  type BulkInvitationBatchMessage,
  type BulkInvitationJob,
  type BulkInvitationJobId,
} from '../types/bulk-invitation.types.js';
import type { CreateInvitationInput } from '../types/invitation.types.js';
import {
  NotFoundError,
  ServiceUnavailableError,
  ValidationError,
} from '../utils/errors.js';
import { generateBulkJobId } from '../utils/id.js';

const MAX_REPORTED_INVALID_INDICES = 20;

/**
 * Accepts bulk invitation submissions and publishes them to the queue in
 * fixed-size batches, one message per batch. Per-item business validation
 * (recipient contact info, metadata) happens in the consumer so one bad row
 * does not reject the whole upload; failures are reported on the job.
 */
export class BulkInvitationService {
  private readonly jobStore: IBulkInvitationJobStore;
  private readonly broker: IMessageBroker;
  private readonly queue: string;
  private readonly config: BulkInvitationConfig;

  constructor(
    jobStore: IBulkInvitationJobStore,
    broker: IMessageBroker,
    queue: string,
    config: BulkInvitationConfig,
  ) {
    this.jobStore = jobStore;
    this.broker = broker;
    this.queue = queue;
    this.config = config;
  }

  public async submit(
    body: unknown,
    submittedBy: string,
  ): Promise<BulkInvitationJob> {
    const invitations = this.validateSubmission(body);
    const { batchSize } = this.config;
    const totalBatches = Math.ceil(invitations.length / batchSize);
    const now = Date.now();

    const job: BulkInvitationJob = {
      id: generateBulkJobId(),
      status: BulkInvitationJobStatus.QUEUED,
      totalItems: invitations.length,
      batchSize,
      totalBatches,
      submittedBy,
      processedItems: 0,
      succeededItems: 0,
      failedItems: 0,
      failures: [],
      createdAt: now,
      updatedAt: now,
    };
    // The job must exist before any batch can be consumed.
    await this.jobStore.create(job);

    for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
      const startIndex = batchIndex * batchSize;
      const message: BulkInvitationBatchMessage = {
        version: 1,
        bulkId: job.id,
        batchIndex,
        totalBatches,
        startIndex,
        items: invitations.slice(startIndex, startIndex + batchSize),
      };

      try {
        await this.broker.publish(
          this.queue,
          Buffer.from(JSON.stringify(message)),
          { messageId: `${job.id}:${batchIndex}` },
        );
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        // Already-published batches are skipped by the consumer for FAILED
        // jobs, so the client can safely resubmit the whole upload.
        await this.jobStore.markFailed(
          job.id,
          `Failed to enqueue batch ${batchIndex + 1}/${totalBatches}: ${reason}`,
        );
        throw new ServiceUnavailableError(
          'Bulk invitations could not be queued; please retry the submission',
        );
      }
    }

    return (await this.jobStore.findById(job.id)) ?? job;
  }

  public async getJob(id: BulkInvitationJobId): Promise<BulkInvitationJob> {
    const job = await this.jobStore.findById(id);
    if (!job) {
      throw new NotFoundError(`Bulk invitation job with ID "${id}"`);
    }
    return job;
  }

  private validateSubmission(body: unknown): readonly CreateInvitationInput[] {
    const invitations = isRecord(body) ? body.invitations : undefined;
    if (!Array.isArray(invitations)) {
      throw new ValidationError(
        'Request body must include an "invitations" array',
      );
    }

    const { maxInvitations } = this.config;
    if (invitations.length === 0) {
      throw new ValidationError(
        '"invitations" must contain at least one invitation',
      );
    }
    if (invitations.length > maxInvitations) {
      throw new ValidationError(
        `A bulk submission may contain at most ${maxInvitations} invitations (received ${invitations.length})`,
      );
    }

    const invalidIndices: number[] = [];
    invitations.forEach((item: unknown, index) => {
      if (
        !isRecord(item) ||
        !isRecord(item.recipient) ||
        !isRecord(item.metadata)
      ) {
        invalidIndices.push(index);
      }
    });
    if (invalidIndices.length > 0) {
      throw new ValidationError(
        `${invalidIndices.length} invitation(s) are malformed: each must be an object with "recipient" and "metadata" objects`,
        {
          invalidIndices: invalidIndices.slice(0, MAX_REPORTED_INVALID_INDICES),
        },
      );
    }

    return invitations as CreateInvitationInput[];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
