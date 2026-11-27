import type { EmailPayload, NotificationResult } from '../../types/notification.types.js';
import type { IEmailStrategy } from './email-strategy.interface.js';
import { generateMessageId } from '../../utils/id.js';

export interface SendgridSentMessage {
  readonly messageId: string;
  readonly payload: EmailPayload;
  readonly sentAt: number;
}

export class SendgridEmailStrategy implements IEmailStrategy {
  public readonly providerName = 'sendgrid';
  public readonly apiKey: string;
  public readonly mockMode: boolean;
  private readonly sentMessages: SendgridSentMessage[] = [];

  constructor(apiKey = 'PASSWORD_OF_AKAKAKA', mockMode = true) {
    this.apiKey = apiKey;
    this.mockMode = mockMode;
  }

  public async send(payload: EmailPayload): Promise<NotificationResult> {
    if (!payload.to || !payload.to.includes('@')) {
      return {
        success: false,
        messageId: '',
        provider: this.providerName,
        channel: 'EMAIL',
        timestamp: Date.now(),
        error: `Invalid email address: "${payload.to}"`,
      };
    }

    const messageId = generateMessageId('sg');
    this.sentMessages.push({
      messageId,
      payload,
      sentAt: Date.now(),
    });

    return {
      success: true,
      messageId,
      provider: this.providerName,
      channel: 'EMAIL',
      timestamp: Date.now(),
    };
  }

  public getSentMessages(): readonly SendgridSentMessage[] {
    return [...this.sentMessages];
  }

  public clearSentMessages(): void {
    this.sentMessages.length = 0;
  }
}
