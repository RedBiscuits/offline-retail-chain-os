import { generateMessageId } from '../../utils/id.js';

/** `message` object of the FCM HTTP v1 `projects.messages.send` request. */
export interface FcmMessage {
  readonly token: string;
  readonly notification: { readonly title: string; readonly body: string };
  readonly data?: Readonly<Record<string, string>>;
}

/** POST https://fcm.googleapis.com/v1/projects/{projectId}/messages:send with `{ message }`. */
export interface FcmSendRequest {
  readonly projectId: string;
  readonly message: FcmMessage;
}

export interface FcmSendResponse {
  /** e.g. `projects/my-project/messages/0:1500415314455276%31bd1c96` */
  readonly name: string;
}

export interface FcmTransport {
  /** Must throw (ideally {@link FcmTransportError}) when FCM rejects the message. */
  send(request: FcmSendRequest): Promise<FcmSendResponse>;
}

/** FCM v1 error codes (`FcmError.errorCode`). */
export type FcmErrorCode =
  | 'UNSPECIFIED_ERROR'
  | 'INVALID_ARGUMENT'
  | 'UNREGISTERED'
  | 'SENDER_ID_MISMATCH'
  | 'QUOTA_EXCEEDED'
  | 'UNAVAILABLE'
  | 'INTERNAL'
  | 'THIRD_PARTY_AUTH_ERROR';

export class FcmTransportError extends Error {
  public readonly errorCode: FcmErrorCode;

  constructor(errorCode: FcmErrorCode, message: string) {
    super(message);
    this.name = 'FcmTransportError';
    this.errorCode = errorCode;
  }
}

export interface MockFcmSentMessage {
  readonly messageId: string;
  readonly request: FcmSendRequest;
  readonly sentAt: number;
}

/**
 * In-memory transport for local development and tests. Simulates an
 * uninstalled app (UNREGISTERED) for tokens ending in "000000".
 */
export class MockFcmTransport implements FcmTransport {
  private readonly sentMessages: MockFcmSentMessage[] = [];

  public async send(request: FcmSendRequest): Promise<FcmSendResponse> {
    if (request.message.token.endsWith('000000')) {
      throw new FcmTransportError(
        'UNREGISTERED',
        'Requested entity was not found.',
      );
    }
    const name = `projects/${request.projectId}/messages/${generateMessageId('fcm')}`;
    this.sentMessages.push({ messageId: name, request, sentAt: Date.now() });
    return { name };
  }

  public getSentMessages(): readonly MockFcmSentMessage[] {
    return [...this.sentMessages];
  }

  public clearSentMessages(): void {
    this.sentMessages.length = 0;
  }
}
