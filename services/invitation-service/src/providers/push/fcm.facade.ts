import type { FcmConfig } from '../../config/index.js';
import type {
  NotificationResult,
  PushPayload,
} from '../../types/notification.types.js';
import {
  FcmTransportError,
  MockFcmTransport,
  type FcmErrorCode,
  type FcmSendRequest,
  type FcmTransport,
} from './fcm-transport.js';
import type { IPushProvider } from './push-provider.interface.js';

/** Errors FCM documents as transient: retry later with backoff. */
const RETRYABLE_ERROR_CODES = new Set<FcmErrorCode>([
  'UNAVAILABLE',
  'INTERNAL',
  'QUOTA_EXCEEDED',
]);

/** Data keys FCM rejects: reserved words and the "google"/"gcm" prefixes. */
const RESERVED_DATA_KEYS = new Set(['from', 'notification', 'message_type']);
const RESERVED_DATA_PREFIXES = ['google', 'gcm'];

type BuildResult =
  | { readonly ok: true; readonly request: FcmSendRequest }
  | { readonly ok: false; readonly error: string };

/**
 * Facade over Firebase Cloud Messaging (HTTP v1) for single-device pushes.
 * Validates the payload, builds the wire request, and classifies failures as
 * retryable or permanent. I/O is delegated to a pluggable {@link FcmTransport}.
 */
export class FcmPushFacade implements IPushProvider {
  public readonly providerName = 'fcm';
  private readonly projectId: string;
  private readonly transport: FcmTransport;

  constructor(
    config?: Partial<FcmConfig>,
    transport: FcmTransport = new MockFcmTransport(),
  ) {
    this.projectId = config?.projectId ?? 'mock-fcm-project';
    this.transport = transport;
  }

  public async sendPush(payload: PushPayload): Promise<NotificationResult> {
    const built = this.buildRequest(payload);
    if (!built.ok) {
      return this.failure(built.error, false);
    }

    try {
      const { name } = await this.transport.send(built.request);
      return {
        success: true,
        messageId: name,
        provider: this.providerName,
        channel: 'FCM',
        timestamp: Date.now(),
      };
    } catch (err) {
      if (err instanceof FcmTransportError) {
        return this.failure(
          `FCM error ${err.errorCode}: ${err.message}`,
          RETRYABLE_ERROR_CODES.has(err.errorCode),
        );
      }
      // Network-level failures (timeouts, resets) are worth retrying.
      const message = err instanceof Error ? err.message : String(err);
      return this.failure(`FCM transport error: ${message}`, true);
    }
  }

  private buildRequest(payload: PushPayload): BuildResult {
    if (!payload.token.trim() || /\s/.test(payload.token)) {
      return { ok: false, error: 'Invalid FCM registration token' };
    }
    const title = payload.title.trim();
    const body = payload.body.trim();
    if (!title || !body) {
      return {
        ok: false,
        error: 'FCM notification title and body are required',
      };
    }

    const reservedKey = Object.keys(payload.data ?? {}).find(
      (key) =>
        RESERVED_DATA_KEYS.has(key) ||
        RESERVED_DATA_PREFIXES.some((prefix) => key.startsWith(prefix)),
    );
    if (reservedKey !== undefined) {
      return { ok: false, error: `FCM data key "${reservedKey}" is reserved` };
    }

    return {
      ok: true,
      request: {
        projectId: this.projectId,
        message: {
          token: payload.token,
          notification: { title, body },
          ...(payload.data ? { data: { ...payload.data } } : {}),
        },
      },
    };
  }

  private failure(error: string, retryable: boolean): NotificationResult {
    return {
      success: false,
      messageId: '',
      provider: this.providerName,
      channel: 'FCM',
      timestamp: Date.now(),
      error,
      retryable,
    };
  }
}
