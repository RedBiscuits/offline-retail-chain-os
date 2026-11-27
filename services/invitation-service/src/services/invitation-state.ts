import {
  InvitationStatus,
  type Invitation,
} from '../types/invitation.types.js';

/** States no transition can leave. */
export const FINAL_STATUSES: ReadonlySet<InvitationStatus> = new Set([
  InvitationStatus.ACCEPTED,
  InvitationStatus.REVOKED,
  InvitationStatus.EXPIRED,
]);

/**
 * The status an invitation has *now*: a non-final invitation past its
 * `expiresAt` is expired even if that has not been persisted yet. Transition
 * guards use this so they never depend on a lazy expiry write having happened.
 */
export function effectiveStatus(
  invitation: Invitation,
  now: number,
): InvitationStatus {
  if (!FINAL_STATUSES.has(invitation.status) && now > invitation.expiresAt) {
    return InvitationStatus.EXPIRED;
  }
  return invitation.status;
}
