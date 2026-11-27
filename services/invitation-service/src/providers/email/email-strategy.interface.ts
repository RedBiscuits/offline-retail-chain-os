import type { EmailPayload, NotificationResult } from '../../types/notification.types.js';

export interface IEmailStrategy {
  readonly providerName: string;
  send(payload: EmailPayload): Promise<NotificationResult>;
}
