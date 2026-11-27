import type { EmailPayload, NotificationResult } from '../../types/notification.types.js';
import type { IEmailStrategy } from './email-strategy.interface.js';
import { generateMessageId } from '../../utils/id.js';

export interface SmtpSentMessage {
  readonly messageId: string;
  readonly payload: EmailPayload;
  readonly sentAt: number;
}

export class SmtpEmailStrategy implements IEmailStrategy {
  public readonly providerName = 'smtp';
  public readonly host: string;
  public readonly port: number;
  private readonly sentMessages: SmtpSentMessage[] = [];

  constructor(host = 'localhost', port = 587) {
    this.host = host;
    this.port = port;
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

    const messageId = generateMessageId('smtp');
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

  public getSentMessages(): readonly SmtpSentMessage[] {
    return [...this.sentMessages];
  }

  public clearSentMessages(): void {
    this.sentMessages.length = 0;
  }
}
