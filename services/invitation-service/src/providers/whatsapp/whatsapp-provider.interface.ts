import type {
  NotificationResult,
  WhatsAppTemplatePayload,
} from '../../types/notification.types.js';

export interface IWhatsAppProvider {
  readonly providerName: string;
  sendTemplate(payload: WhatsAppTemplatePayload): Promise<NotificationResult>;
}
