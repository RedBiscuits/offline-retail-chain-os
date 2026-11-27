import type { NotificationChannel } from './notification.types.js';

export type InvitationId = string;

export enum InvitationStatus {
  PENDING = 'PENDING',
  SENT = 'SENT',
  DELIVERED = 'DELIVERED',
  ACCEPTED = 'ACCEPTED',
  REVOKED = 'REVOKED',
  EXPIRED = 'EXPIRED',
  FAILED = 'FAILED',
}

export interface InvitationRecipient {
  readonly email?: string;
  readonly phoneNumber?: string;
  readonly name?: string;
  /** FCM registration token of the recipient's app, used for reminder pushes. */
  readonly fcmToken?: string;
}

export interface InvitationMetadata {
  readonly inviterId: string;
  readonly inviterName: string;
  readonly organizationId: string;
  readonly role: string;
  readonly customMessage?: string;
}

export interface Invitation {
  readonly id: InvitationId;
  readonly recipient: InvitationRecipient;
  readonly metadata: InvitationMetadata;
  readonly channels: readonly NotificationChannel[];
  readonly token: string;
  readonly status: InvitationStatus;
  readonly resendCount: number;
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly acceptedAt?: number;
  readonly revokedAt?: number;
  /** Subject (`sub`) of the user who revoked the invitation. */
  readonly revokedBy?: string;
  /**
   * Optimistic-concurrency version: starts at 1 and is incremented by every
   * write. Writes only succeed against the version they were based on.
   */
  readonly version: number;
}

export interface CreateInvitationInput {
  readonly recipient: InvitationRecipient;
  readonly metadata: InvitationMetadata;
  readonly channels?: readonly NotificationChannel[];
  readonly expiryHours?: number;
}

export interface InvitationDeliveryLog {
  readonly id: string;
  readonly invitationId: InvitationId;
  readonly channel: NotificationChannel;
  readonly provider: string;
  readonly providerMessageId: string;
  readonly status: 'SUCCESS' | 'FAILED';
  readonly error?: string;
  readonly timestamp: number;
}
