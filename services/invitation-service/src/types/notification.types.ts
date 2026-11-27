export type NotificationChannel = 'EMAIL' | 'SMS' | 'WHATSAPP' | 'FCM';

export interface NotificationResult {
  readonly success: boolean;
  readonly messageId: string;
  readonly provider: string;
  readonly channel: NotificationChannel;
  readonly timestamp: number;
  readonly error?: string;
  /** Set on failures that may succeed if retried later (e.g. provider unavailable). */
  readonly retryable?: boolean;
}

export interface EmailPayload {
  readonly to: string;
  readonly subject: string;
  readonly htmlBody: string;
  readonly textBody: string;
  readonly from?: string;
  readonly replyTo?: string;
}

export interface SmsPayload {
  readonly to: string;
  readonly body: string;
  readonly from?: string;
}

/**
 * A dynamic button parameter for a pre-approved WhatsApp template.
 * The button's label and position are fixed by the template registered with
 * Meta; the array order of `buttons` must match the template's button order.
 *  - `url`: fills the dynamic suffix of a call-to-action URL button.
 *  - `quick_reply`: payload echoed back via webhook when the user taps it.
 */
export type WhatsAppTemplateButton =
  | { readonly type: 'url'; readonly urlSuffix: string }
  | { readonly type: 'quick_reply'; readonly payload: string };

export interface WhatsAppTemplatePayload {
  readonly to: string;
  readonly templateName: string;
  readonly languageCode: string;
  readonly bodyParameters: readonly string[];
  readonly buttons?: readonly WhatsAppTemplateButton[];
}

export interface PushPayload {
  /** FCM registration token of the recipient's device. */
  readonly token: string;
  readonly title: string;
  readonly body: string;
  /** Custom key/value data delivered to the app (FCM requires string values). */
  readonly data?: Readonly<Record<string, string>>;
}
