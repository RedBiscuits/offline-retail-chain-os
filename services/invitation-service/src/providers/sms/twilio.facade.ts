import type { TwilioConfig } from '../../config/index.js';
import type { NotificationResult, SmsPayload } from '../../types/notification.types.js';
import type { ISmsFacade } from './sms-facade.interface.js';
import { generateMessageId } from '../../utils/id.js';

export interface TwilioSentMessage {
  readonly messageId: string;
  readonly to: string;
  readonly from: string;
  readonly body: string;
  readonly sentAt: number;
}

export class TwilioSmsFacade implements ISmsFacade {
  public readonly providerName = 'twilio';
  private readonly config: TwilioConfig;
  private readonly sentMessages: TwilioSentMessage[] = [];

  constructor(config?: Partial<TwilioConfig>) {
    this.config = {
      accountSid: config?.accountSid ?? 'AC_mock_twilio_account_sid_12345',
      authToken: config?.authToken ?? 'PASSWORD_OF_AKAKAKA',
      fromPhoneNumber: config?.fromPhoneNumber ?? '+15550199000',
      mockMode: config?.mockMode ?? true,
    };
  }

  public async sendSms(payload: SmsPayload): Promise<NotificationResult> {
    const sanitizedPhone = payload.to.trim();
    const e164Regex = /^\+[1-9]\d{6,14}$/;

    if (!e164Regex.test(sanitizedPhone)) {
      return {
        success: false,
        messageId: '',
        provider: this.providerName,
        channel: 'SMS',
        timestamp: Date.now(),
        error: `Invalid E.164 phone number: "${payload.to}"`,
      };
    }

    if (sanitizedPhone.endsWith('000000')) {
      return {
        success: false,
        messageId: '',
        provider: this.providerName,
        channel: 'SMS',
        timestamp: Date.now(),
        error: 'Twilio mock delivery failure: Destination unreachable (code 30008)',
      };
    }

    const messageId = generateMessageId('SM');
    const fromNumber = payload.from ?? this.config.fromPhoneNumber;

    this.sentMessages.push({
      messageId,
      to: sanitizedPhone,
      from: fromNumber,
      body: payload.body,
      sentAt: Date.now(),
    });

    return {
      success: true,
      messageId,
      provider: this.providerName,
      channel: 'SMS',
      timestamp: Date.now(),
    };
  }

  public getSentMessages(): readonly TwilioSentMessage[] {
    return [...this.sentMessages];
  }

  public clearSentMessages(): void {
    this.sentMessages.length = 0;
  }
}
