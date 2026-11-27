import type { NotificationResult, SmsPayload } from '../../types/notification.types.js';

export interface ISmsFacade {
  readonly providerName: string;
  sendSms(payload: SmsPayload): Promise<NotificationResult>;
}
