import type {
  NotificationResult,
  PushPayload,
} from '../../types/notification.types.js';

export interface IPushProvider {
  readonly providerName: string;
  sendPush(payload: PushPayload): Promise<NotificationResult>;
}
