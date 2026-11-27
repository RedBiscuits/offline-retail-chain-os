import { describe, expect, it, vi, type Mock } from 'vitest';
import { WhatsAppCloudFacade } from '../../src/providers/whatsapp/whatsapp-cloud.facade.js';
import {
  MockWhatsAppTransport,
  WhatsAppTransportError,
  type WhatsAppCloudRequest,
  type WhatsAppTransportResponse,
} from '../../src/providers/whatsapp/whatsapp-transport.js';
import type { WhatsAppTemplatePayload } from '../../src/types/notification.types.js';

type SendFn = (req: WhatsAppCloudRequest) => Promise<WhatsAppTransportResponse>;

function createMockTransport(): { send: Mock<SendFn> } {
  return {
    send: vi.fn<SendFn>().mockResolvedValue({ messageId: 'wamid.TEST123' }),
  };
}

const basePayload: WhatsAppTemplatePayload = {
  to: '+14155552671',
  templateName: 'invitation_v1',
  languageCode: 'en_US',
  bodyParameters: ['Jane', 'Alice', 'acme-corp', 'Staff Engineer'],
  buttons: [
    { type: 'url', urlSuffix: 'tok_abc123' },
    { type: 'quick_reply', payload: 'INVITATION_DECLINE:inv_1' },
  ],
};

describe('WhatsAppCloudFacade', () => {
  describe('template payload construction & dispatch', () => {
    it('builds the Cloud API template request with body params and interactive buttons', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade(
        { phoneNumberId: 'pnid_987' },
        transport,
      );

      const result = await facade.sendTemplate(basePayload);

      expect(result).toMatchObject({
        success: true,
        messageId: 'wamid.TEST123',
        provider: 'whatsapp-cloud',
        channel: 'WHATSAPP',
      });
      expect(result.error).toBeUndefined();
      expect(transport.send).toHaveBeenCalledTimes(1);
      expect(transport.send).toHaveBeenCalledWith({
        phoneNumberId: 'pnid_987',
        message: {
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: '14155552671',
          type: 'template',
          template: {
            name: 'invitation_v1',
            language: { code: 'en_US' },
            components: [
              {
                type: 'body',
                parameters: [
                  { type: 'text', text: 'Jane' },
                  { type: 'text', text: 'Alice' },
                  { type: 'text', text: 'acme-corp' },
                  { type: 'text', text: 'Staff Engineer' },
                ],
              },
              {
                type: 'button',
                sub_type: 'url',
                index: '0',
                parameters: [{ type: 'text', text: 'tok_abc123' }],
              },
              {
                type: 'button',
                sub_type: 'quick_reply',
                index: '1',
                parameters: [
                  { type: 'payload', payload: 'INVITATION_DECLINE:inv_1' },
                ],
              },
            ],
          },
        },
      });
    });

    it('formats human-entered phone numbers into the Cloud API recipient format', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate({
        ...basePayload,
        to: ' +1 (415) 555-2671 ',
      });

      expect(result.success).toBe(true);
      expect(transport.send.mock.calls[0]?.[0].message.to).toBe('14155552671');
    });

    it('assigns button indices by position, supporting multiple quick replies', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      await facade.sendTemplate({
        ...basePayload,
        buttons: [
          { type: 'quick_reply', payload: 'YES' },
          { type: 'quick_reply', payload: 'NO' },
          { type: 'url', urlSuffix: 'abc' },
        ],
      });

      const components =
        transport.send.mock.calls[0]?.[0].message.template.components ?? [];
      const buttons = components.filter((c) => c.type === 'button');
      expect(buttons.map((b) => [b.sub_type, b.index])).toEqual([
        ['quick_reply', '0'],
        ['quick_reply', '1'],
        ['url', '2'],
      ]);
    });

    it('omits the body component when the template has no parameters', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      await facade.sendTemplate({
        ...basePayload,
        bodyParameters: [],
        buttons: undefined,
      });

      expect(
        transport.send.mock.calls[0]?.[0].message.template.components,
      ).toEqual([]);
    });

    it('collapses newlines, tabs and repeated spaces in body parameters', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      await facade.sendTemplate({
        ...basePayload,
        bodyParameters: [
          '  Jane\nDoe ',
          'Alice\t\tChief',
          'acme     corp',
          'Dev',
        ],
      });

      const body =
        transport.send.mock.calls[0]?.[0].message.template.components[0];
      expect(body).toEqual({
        type: 'body',
        parameters: [
          { type: 'text', text: 'Jane Doe' },
          { type: 'text', text: 'Alice Chief' },
          { type: 'text', text: 'acme corp' },
          { type: 'text', text: 'Dev' },
        ],
      });
    });
  });

  describe('validation (transport must never be called)', () => {
    it.each([
      ['missing + prefix', '14155552671'],
      ['letters', 'invalid-phone-555'],
      ['too short', '+123'],
      ['empty', ''],
    ])('rejects invalid phone number: %s', async (_label, to) => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate({ ...basePayload, to });

      expect(result.success).toBe(false);
      expect(result.channel).toBe('WHATSAPP');
      expect(result.messageId).toBe('');
      expect(result.error).toContain('Invalid WhatsApp phone number');
      expect(transport.send).not.toHaveBeenCalled();
    });

    it.each(['Invitation_V1', 'invitation-v1', 'invitation v1', ''])(
      'rejects invalid template name %j',
      async (templateName) => {
        const transport = createMockTransport();
        const facade = new WhatsAppCloudFacade({}, transport);

        const result = await facade.sendTemplate({
          ...basePayload,
          templateName,
        });

        expect(result.success).toBe(false);
        expect(result.error).toContain('Invalid WhatsApp template name');
        expect(transport.send).not.toHaveBeenCalled();
      },
    );

    it('rejects a blank language code', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate({
        ...basePayload,
        languageCode: '  ',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('languageCode is required');
      expect(transport.send).not.toHaveBeenCalled();
    });

    it('rejects a body parameter that is empty after sanitization, reporting its placeholder', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate({
        ...basePayload,
        bodyParameters: ['Jane', ' \n\t ', 'acme', 'Dev'],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('{{2}} must not be empty');
      expect(transport.send).not.toHaveBeenCalled();
    });

    it('rejects a URL button with an empty suffix', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate({
        ...basePayload,
        buttons: [{ type: 'url', urlSuffix: ' ' }],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('URL button at index 0');
      expect(transport.send).not.toHaveBeenCalled();
    });

    it('rejects a quick reply button with an empty payload', async () => {
      const transport = createMockTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate({
        ...basePayload,
        buttons: [
          { type: 'url', urlSuffix: 'tok' },
          { type: 'quick_reply', payload: '' },
        ],
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('quick reply button at index 1');
      expect(transport.send).not.toHaveBeenCalled();
    });
  });

  describe('transport failure handling', () => {
    it('maps Cloud API errors into a failed result instead of throwing', async () => {
      const transport = createMockTransport();
      transport.send.mockRejectedValueOnce(
        new WhatsAppTransportError(131047, 'Re-engagement message'),
      );
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate(basePayload);

      expect(result).toMatchObject({
        success: false,
        messageId: '',
        provider: 'whatsapp-cloud',
        channel: 'WHATSAPP',
        error: 'WhatsApp Cloud API error (#131047): Re-engagement message',
      });
    });

    it('maps generic network errors into a failed result', async () => {
      const transport = createMockTransport();
      transport.send.mockRejectedValueOnce(new Error('ECONNRESET'));
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate(basePayload);

      expect(result.success).toBe(false);
      expect(result.error).toBe('WhatsApp transport error: ECONNRESET');
    });

    it('handles non-Error rejection values', async () => {
      const transport = createMockTransport();
      transport.send.mockRejectedValueOnce('socket hang up');
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate(basePayload);

      expect(result.success).toBe(false);
      expect(result.error).toBe('WhatsApp transport error: socket hang up');
    });
  });

  describe('with default MockWhatsAppTransport', () => {
    it('records sent messages with a wamid-prefixed message id', async () => {
      const transport = new MockWhatsAppTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate(basePayload);

      expect(result.success).toBe(true);
      expect(result.messageId).toMatch(/^wamid_/);
      const sent = transport.getSentMessages();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.messageId).toBe(result.messageId);
      expect(sent[0]?.request.phoneNumberId).toBe(
        'mock_whatsapp_phone_number_id',
      );
      expect(sent[0]?.request.message.to).toBe('14155552671');
    });

    it('simulates an undeliverable recipient for numbers ending in 000000', async () => {
      const transport = new MockWhatsAppTransport();
      const facade = new WhatsAppCloudFacade({}, transport);

      const result = await facade.sendTemplate({
        ...basePayload,
        to: '+14150000000',
      });

      expect(result.success).toBe(false);
      expect(result.error).toContain('WhatsApp Cloud API error (#131026)');
      expect(transport.getSentMessages()).toHaveLength(0);
    });

    it('clears recorded messages', async () => {
      const transport = new MockWhatsAppTransport();
      const facade = new WhatsAppCloudFacade({}, transport);
      await facade.sendTemplate(basePayload);
      expect(transport.getSentMessages()).toHaveLength(1);

      transport.clearSentMessages();
      expect(transport.getSentMessages()).toHaveLength(0);
    });

    it('works with no constructor arguments', async () => {
      const facade = new WhatsAppCloudFacade();
      const result = await facade.sendTemplate(basePayload);
      expect(result.success).toBe(true);
    });
  });
});
