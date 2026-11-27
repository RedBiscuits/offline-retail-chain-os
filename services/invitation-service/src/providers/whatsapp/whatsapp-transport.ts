import { generateMessageId } from '../../utils/id.js';

/** Template message body in the WhatsApp Business Cloud API wire format. */
export interface WhatsAppCloudTemplateMessage {
  readonly messaging_product: 'whatsapp';
  readonly recipient_type: 'individual';
  readonly to: string;
  readonly type: 'template';
  readonly template: {
    readonly name: string;
    readonly language: { readonly code: string };
    readonly components: readonly WhatsAppCloudComponent[];
  };
}

export type WhatsAppCloudComponent =
  | {
      readonly type: 'body';
      readonly parameters: readonly {
        readonly type: 'text';
        readonly text: string;
      }[];
    }
  | {
      readonly type: 'button';
      readonly sub_type: 'url';
      readonly index: string;
      readonly parameters: readonly [
        { readonly type: 'text'; readonly text: string },
      ];
    }
  | {
      readonly type: 'button';
      readonly sub_type: 'quick_reply';
      readonly index: string;
      readonly parameters: readonly [
        { readonly type: 'payload'; readonly payload: string },
      ];
    };

/** A fully built request: POST /{phoneNumberId}/messages with `message` as JSON body. */
export interface WhatsAppCloudRequest {
  readonly phoneNumberId: string;
  readonly message: WhatsAppCloudTemplateMessage;
}

export interface WhatsAppTransportResponse {
  readonly messageId: string;
}

/**
 * Performs the actual network I/O for a built request. Implementations must
 * throw on delivery failure; the facade converts errors into failed results.
 */
export interface WhatsAppTransport {
  send(request: WhatsAppCloudRequest): Promise<WhatsAppTransportResponse>;
}

/** Error shaped after Cloud API error responses (`error.code`, `error.message`). */
export class WhatsAppTransportError extends Error {
  public readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = 'WhatsAppTransportError';
    this.code = code;
  }
}

export interface MockWhatsAppSentMessage {
  readonly messageId: string;
  readonly request: WhatsAppCloudRequest;
  readonly sentAt: number;
}

/**
 * In-memory transport for local development and tests. Records every request
 * and simulates an undeliverable recipient for numbers ending in "000000"
 * (mirroring the Twilio facade's failure simulation).
 */
export class MockWhatsAppTransport implements WhatsAppTransport {
  private readonly sentMessages: MockWhatsAppSentMessage[] = [];

  public async send(
    request: WhatsAppCloudRequest,
  ): Promise<WhatsAppTransportResponse> {
    if (request.message.to.endsWith('000000')) {
      throw new WhatsAppTransportError(
        131026,
        'Message undeliverable: recipient is not a reachable WhatsApp user',
      );
    }

    const messageId = generateMessageId('wamid');
    this.sentMessages.push({ messageId, request, sentAt: Date.now() });
    return { messageId };
  }

  public getSentMessages(): readonly MockWhatsAppSentMessage[] {
    return [...this.sentMessages];
  }

  public clearSentMessages(): void {
    this.sentMessages.length = 0;
  }
}
