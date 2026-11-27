import type {
  CreateInvitationInput,
  InvitationId,
} from './invitation.types.js';

export type BulkInvitationJobId = string;

export enum BulkInvitationJobStatus {
  /** Accepted and published; no batch has been processed yet. */
  QUEUED = 'QUEUED',
  PROCESSING = 'PROCESSING',
  /** Every invitation was created and sent on at least one channel. */
  COMPLETED = 'COMPLETED',
  /** Every item was processed, but at least one failed. */
  COMPLETED_WITH_ERRORS = 'COMPLETED_WITH_ERRORS',
  /** Batches could not be published to the queue; the submission was aborted. */
  FAILED = 'FAILED',
}

export interface BulkInvitationItemResult {
  /** Zero-based position of the item in the original submission. */
  readonly index: number;
  readonly status: 'SENT' | 'FAILED';
  readonly invitationId?: InvitationId;
  readonly error?: string;
}

export interface BulkInvitationJob {
  readonly id: BulkInvitationJobId;
  status: BulkInvitationJobStatus;
  readonly totalItems: number;
  readonly batchSize: number;
  readonly totalBatches: number;
  /** Subject (`sub`) of the user who submitted the job. */
  readonly submittedBy: string;
  processedItems: number;
  succeededItems: number;
  failedItems: number;
  /** Failed items only, in processing order. */
  failures: BulkInvitationItemResult[];
  error?: string;
  readonly createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
}

export interface BulkInvitationSubmission {
  readonly invitations: readonly CreateInvitationInput[];
}

/** Payload of a single message on the bulk invitations queue. */
export interface BulkInvitationBatchMessage {
  readonly version: 1;
  readonly bulkId: BulkInvitationJobId;
  readonly batchIndex: number;
  readonly totalBatches: number;
  /** Index of `items[0]` within the original submission. */
  readonly startIndex: number;
  readonly items: readonly CreateInvitationInput[];
}
