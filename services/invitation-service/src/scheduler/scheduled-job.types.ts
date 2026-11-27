import type { InvitationId } from '../types/invitation.types.js';

export enum ScheduledJobType {
  INVITATION_REMINDER = 'INVITATION_REMINDER',
}

export interface ScheduledJob {
  /** Deterministic per purpose (e.g. one reminder per invitation). */
  readonly id: string;
  readonly type: ScheduledJobType;
  readonly invitationId: InvitationId;
  /** Epoch ms at which the job becomes due. */
  readonly runAt: number;
  /** Attempts already made (0 until the first failed attempt). */
  readonly attempts: number;
  readonly createdAt: number;
  /** Set while a worker has claimed the job; expired locks can be reclaimed. */
  readonly lockedUntil?: number;
}

export interface ScheduleJobInput {
  readonly id: string;
  readonly type: ScheduledJobType;
  readonly invitationId: InvitationId;
  readonly runAt: number;
}
