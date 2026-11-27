import type { WhatsAppConfig } from '../../config/index.js';
import type {
  NotificationResult,
  WhatsAppTemplatePayload,
} from '../../types/notification.types.js';
import { toE164 } from '../../utils/phone.js';
import type { IWhatsAppProvider } from './whatsapp-provider.interface.js';
import {
  MockWhatsAppTransport,
  WhatsAppTransportError,
  type WhatsAppCloudComponent,
  type WhatsAppCloudRequest,
  type WhatsAppTransport,
} from './whatsapp-transport.js';

// Meta template names are lowercase alphanumerics and underscores.
const TEMPLATE_NAME_REGEX = /^[a-z0-9_]+$/;

type BuildResult =
  | { readonly ok: true; readonly request: WhatsAppCloudRequest }
  | { readonly ok: false; readonly error: string };

/**
 * Facade over the WhatsApp Business Cloud API for template messages.
 * Handles recipient validation/formatting, parameter sanitization, and
 * translation into the Cloud API wire format. Network I/O is delegated to a
 * pluggable {@link WhatsAppTransport} (in-memory mock by default).
 */
export class WhatsAppCloudFacade implements IWhatsAppProvider {
  public readonly providerName = 'whatsapp-cloud';
  private readonly phoneNumberId: string;
  private readonly transport: WhatsAppTransport;

  constructor(
    config?: Partial<Pick<WhatsAppConfig, 'phoneNumberId'>>,
    transport: WhatsAppTransport = new MockWhatsAppTransport(),
  ) {
    this.phoneNumberId =
      config?.phoneNumberId ?? 'mock_whatsapp_phone_number_id';
    this.transport = transport;
  }

  public async sendTemplate(
    payload: WhatsAppTemplatePayload,
  ): Promise<NotificationResult> {
    const built = this.buildRequest(payload);
    if (!built.ok) {
      return this.failure(built.error);
    }

    try {
      const { messageId } = await this.transport.send(built.request);
      return {
        success: true,
        messageId,
        provider: this.providerName,
        channel: 'WHATSAPP',
        timestamp: Date.now(),
      };
    } catch (err) {
      return this.failure(describeTransportError(err));
    }
  }

  private buildRequest(payload: WhatsAppTemplatePayload): BuildResult {
    const e164 = toE164(payload.to);
    if (!e164) {
      return {
        ok: false,
        error: `Invalid WhatsApp phone number: "${payload.to}" (expected E.164, e.g. +14155552671)`,
      };
    }

    if (!TEMPLATE_NAME_REGEX.test(payload.templateName)) {
      return {
        ok: false,
        error: `Invalid WhatsApp template name: "${payload.templateName}" (lowercase letters, digits and underscores only)`,
      };
    }

    if (!payload.languageCode.trim()) {
      return { ok: false, error: 'WhatsApp template languageCode is required' };
    }

    const components: WhatsAppCloudComponent[] = [];

    if (payload.bodyParameters.length > 0) {
      const texts = payload.bodyParameters.map(sanitizeParameter);
      const emptyIndex = texts.findIndex((text) => text === '');
      if (emptyIndex !== -1) {
        return {
          ok: false,
          error: `WhatsApp template body parameter {{${emptyIndex + 1}}} must not be empty`,
        };
      }
      components.push({
        type: 'body',
        parameters: texts.map((text) => ({ type: 'text', text })),
      });
    }

    for (const [position, button] of (payload.buttons ?? []).entries()) {
      const index = String(position);
      if (button.type === 'url') {
        if (!button.urlSuffix.trim()) {
          return {
            ok: false,
            error: `WhatsApp URL button at index ${index} requires a non-empty urlSuffix`,
          };
        }
        components.push({
          type: 'button',
          sub_type: 'url',
          index,
          parameters: [{ type: 'text', text: button.urlSuffix }],
        });
      } else {
        if (!button.payload.trim()) {
          return {
            ok: false,
            error: `WhatsApp quick reply button at index ${index} requires a non-empty payload`,
          };
        }
        components.push({
          type: 'button',
          sub_type: 'quick_reply',
          index,
          parameters: [{ type: 'payload', payload: button.payload }],
        });
      }
    }

    return {
      ok: true,
      request: {
        phoneNumberId: this.phoneNumberId,
        message: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          // Cloud API accepts the number as digits with country code, no "+".
          to: e164.slice(1),
          type: 'template',
          template: {
            name: payload.templateName,
            language: { code: payload.languageCode },
            components,
          },
        },
      },
    };
  }

  private failure(error: string): NotificationResult {
    return {
      success: false,
      messageId: '',
      provider: this.providerName,
      channel: 'WHATSAPP',
      timestamp: Date.now(),
      error,
    };
  }
}

/**
 * The Cloud API rejects template text parameters containing newlines, tabs
 * or long runs of spaces, so collapse all whitespace runs to a single space.
 */
function sanitizeParameter(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function describeTransportError(err: unknown): string {
  if (err instanceof WhatsAppTransportError) {
    return `WhatsApp Cloud API error (#${err.code}): ${err.message}`;
  }
  if (err instanceof Error) {
    return `WhatsApp transport error: ${err.message}`;
  }
  return `WhatsApp transport error: ${String(err)}`;
}
