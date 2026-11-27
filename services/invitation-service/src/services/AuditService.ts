import type { IInvitationStore } from '../storage/invitation-store.js';
import type {
  InvitationDeliveryLog,
  InvitationId,
} from '../types/invitation.types.js';
import type { NotificationChannel } from '../types/notification.types.js';
import { generateDeliveryLogId } from '../utils/id.js';

export class AuditService {
  private readonly store: IInvitationStore;

  constructor(store: IInvitationStore) {
    this.store = store;
  }

  public async recordDeliveryAttempt(
    invitationId: InvitationId,
    channel: NotificationChannel,
    provider: string,
    providerMessageId: string,
    status: 'SUCCESS' | 'FAILED',
    error?: string,
  ): Promise<InvitationDeliveryLog> {
    const log: InvitationDeliveryLog = {
      id: generateDeliveryLogId(),
      invitationId,
      channel,
      provider,
      providerMessageId,
      status,
      error,
      timestamp: Date.now(),
    };

    await this.store.saveDeliveryLog(log);
    return log;
  }

  public async getDeliveryHistory(invitationId: InvitationId): Promise<readonly InvitationDeliveryLog[]> {
    return this.store.getDeliveryLogs(invitationId);
  }
}
