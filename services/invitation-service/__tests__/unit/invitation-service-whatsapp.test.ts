import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest';
import { loadConfig } from '../../src/config/index.js';
import { EmailProviderFactory } from '../../src/providers/email/email-factory.js';
import { TwilioSmsFacade } from '../../src/providers/sms/twilio.facade.js';
import { WhatsAppCloudFacade } from '../../src/providers/whatsapp/whatsapp-cloud.facade.js';
import type { IWhatsAppProvider } from '../../src/providers/whatsapp/whatsapp-provider.interface.js';
import {
  MockWhatsAppTransport,
  type WhatsAppCloudRequest,
  type WhatsAppTransportResponse,
} from '../../src/providers/whatsapp/whatsapp-transport.js';
import { AuditService } from '../../src/services/AuditService.js';
import { InvitationService } from '../../src/services/InvitationService.js';
import { TemplateService } from '../../src/services/TemplateService.js';
import { InMemoryInvitationStore } from '../../src/storage/invitation-store.js';
import {
  InvitationStatus,
  type CreateInvitationInput,
} from '../../src/types/invitation.types.js';
import type {
  NotificationResult,
  WhatsAppTemplatePayload,
} from '../../src/types/notification.types.js';

type SendTemplateFn = (
  payload: WhatsAppTemplatePayload,
) => Promise<NotificationResult>;

function whatsappResult(
  overrides: Partial<NotificationResult> = {},
): NotificationResult {
  return {
    success: true,
    messageId: 'wamid.MOCK1',
    provider: 'whatsapp-mock',
    channel: 'WHATSAPP',
    timestamp: Date.now(),
    ...overrides,
  };
}

const whatsappInput: CreateInvitationInput = {
  recipient: { phoneNumber: '+14155551234', name: 'Jane Doe' },
  metadata: {
    inviterId: 'usr_1',
    inviterName: 'Alice Chief',
    organizationId: 'acme-corp',
    role: 'Staff Engineer',
  },
  channels: ['WHATSAPP'],
};

describe('InvitationService WhatsApp channel', () => {
  const config = loadConfig();
  let store: InMemoryInvitationStore;
  let auditService: AuditService;
  let recordSpy: MockInstance<AuditService['recordDeliveryAttempt']>;
  let sendTemplate: Mock<SendTemplateFn>;
  let smsFacade: TwilioSmsFacade;
  let service: InvitationService;

  function buildService(
    whatsappProvider: IWhatsAppProvider,
  ): InvitationService {
    return new InvitationService(
      store,
      new EmailProviderFactory(config.email),
      smsFacade,
      whatsappProvider,
      new TemplateService(config.policy.appBaseUrl),
      auditService,
      config,
      { scheduleReminder: async () => {}, cancelReminder: async () => {} },
    );
  }

  beforeEach(() => {
    store = new InMemoryInvitationStore();
    auditService = new AuditService(store);
    recordSpy = vi.spyOn(auditService, 'recordDeliveryAttempt');
    smsFacade = new TwilioSmsFacade(config.twilio);
    sendTemplate = vi.fn<SendTemplateFn>().mockResolvedValue(whatsappResult());
    service = buildService({ providerName: 'whatsapp-mock', sendTemplate });
  });

  describe('dispatching', () => {
    it('dispatches the invitation template with configured name, language, params and buttons', async () => {
      const invitation = await service.createAndSend(whatsappInput);

      expect(invitation.status).toBe(InvitationStatus.SENT);
      expect(invitation.channels).toEqual(['WHATSAPP']);
      expect(sendTemplate).toHaveBeenCalledTimes(1);
      expect(sendTemplate).toHaveBeenCalledWith({
        to: '+14155551234',
        templateName: config.whatsapp.templateName,
        languageCode: config.whatsapp.templateLanguage,
        bodyParameters: [
          'Jane Doe',
          'Alice Chief',
          'acme-corp',
          'Staff Engineer',
        ],
        buttons: [
          { type: 'url', urlSuffix: invitation.token },
          {
            type: 'quick_reply',
            payload: `INVITATION_DECLINE:${invitation.id}`,
          },
        ],
      });
    });

    it('does not send over SMS when only WHATSAPP is requested', async () => {
      await service.createAndSend(whatsappInput);

      expect(smsFacade.getSentMessages()).toHaveLength(0);
    });

    it('is opt-in: not used when channels are inferred from recipient contact info', async () => {
      const invitation = await service.createAndSend({
        ...whatsappInput,
        recipient: { email: 'email@example.com', phoneNumber: '+14155551234' },
        channels: undefined,
      });

      expect(invitation.channels).toEqual(['EMAIL', 'SMS']);
      expect(sendTemplate).not.toHaveBeenCalled();
    });

    it('skips WHATSAPP when the recipient has no phone number (no dispatch, no audit entry)', async () => {
      const invitation = await service.createAndSend({
        ...whatsappInput,
        recipient: { email: 'email@example.com' },
      });

      expect(sendTemplate).not.toHaveBeenCalled();
      expect(recordSpy).not.toHaveBeenCalled();
      expect(invitation.status).toBe(InvitationStatus.FAILED);
    });

    it('dispatches EMAIL, SMS and WHATSAPP in the requested order', async () => {
      const invitation = await service.createAndSend({
        ...whatsappInput,
        recipient: { ...whatsappInput.recipient, email: 'email@example.com' },
        channels: ['EMAIL', 'SMS', 'WHATSAPP'],
      });

      expect(invitation.status).toBe(InvitationStatus.SENT);
      expect(sendTemplate).toHaveBeenCalledTimes(1);
      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs.map((log) => [log.channel, log.status])).toEqual([
        ['EMAIL', 'SUCCESS'],
        ['SMS', 'SUCCESS'],
        ['WHATSAPP', 'SUCCESS'],
      ]);
    });
  });

  describe('audit logging', () => {
    it('records a SUCCESS delivery attempt with provider and message id', async () => {
      const invitation = await service.createAndSend(whatsappInput);

      expect(recordSpy).toHaveBeenCalledTimes(1);
      expect(recordSpy).toHaveBeenCalledWith(
        invitation.id,
        'WHATSAPP',
        'whatsapp-mock',
        'wamid.MOCK1',
        'SUCCESS',
        undefined,
      );

      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        invitationId: invitation.id,
        channel: 'WHATSAPP',
        provider: 'whatsapp-mock',
        providerMessageId: 'wamid.MOCK1',
        status: 'SUCCESS',
      });
      expect(logs[0]?.error).toBeUndefined();
    });

    it('appends a new audit entry for every resend', async () => {
      sendTemplate
        .mockResolvedValueOnce(whatsappResult({ messageId: 'wamid.FIRST' }))
        .mockResolvedValueOnce(whatsappResult({ messageId: 'wamid.SECOND' }));

      const invitation = await service.createAndSend(whatsappInput);
      const resent = await service.resend(invitation.id);

      expect(resent.resendCount).toBe(1);
      expect(sendTemplate).toHaveBeenCalledTimes(2);
      // Same token is re-sent, so the original accept link stays valid.
      expect(sendTemplate.mock.calls[1]?.[0].buttons?.[0]).toEqual({
        type: 'url',
        urlSuffix: invitation.token,
      });

      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs.map((log) => log.providerMessageId)).toEqual([
        'wamid.FIRST',
        'wamid.SECOND',
      ]);
    });
  });

  describe('failure simulation', () => {
    const failure = whatsappResult({
      success: false,
      messageId: '',
      error: 'WhatsApp Cloud API error (#131026): Message undeliverable',
    });

    it('marks the invitation FAILED and audits the error when WhatsApp is the only channel', async () => {
      sendTemplate.mockResolvedValueOnce(failure);

      const invitation = await service.createAndSend(whatsappInput);

      expect(invitation.status).toBe(InvitationStatus.FAILED);
      expect((await service.getById(invitation.id)).status).toBe(
        InvitationStatus.FAILED,
      );
      expect(recordSpy).toHaveBeenCalledWith(
        invitation.id,
        'WHATSAPP',
        'whatsapp-mock',
        '',
        'FAILED',
        'WhatsApp Cloud API error (#131026): Message undeliverable',
      );
      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs[0]).toMatchObject({
        channel: 'WHATSAPP',
        status: 'FAILED',
        error: 'WhatsApp Cloud API error (#131026): Message undeliverable',
      });
    });

    it('stays SENT when WhatsApp fails but another channel succeeds', async () => {
      sendTemplate.mockResolvedValueOnce(failure);

      const invitation = await service.createAndSend({
        ...whatsappInput,
        recipient: { ...whatsappInput.recipient, email: 'email@example.com' },
        channels: ['EMAIL', 'WHATSAPP'],
      });

      expect(invitation.status).toBe(InvitationStatus.SENT);
      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs.map((log) => [log.channel, log.status])).toEqual([
        ['EMAIL', 'SUCCESS'],
        ['WHATSAPP', 'FAILED'],
      ]);
    });

    it('recovers to SENT when a resend succeeds after an initial failure', async () => {
      sendTemplate.mockResolvedValueOnce(failure);

      const invitation = await service.createAndSend(whatsappInput);
      expect(invitation.status).toBe(InvitationStatus.FAILED);

      const resent = await service.resend(invitation.id);

      expect(resent.status).toBe(InvitationStatus.SENT);
      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs.map((log) => log.status)).toEqual(['FAILED', 'SUCCESS']);
    });
  });

  describe('end-to-end with WhatsAppCloudFacade', () => {
    it('delivers a Cloud API template request carrying the accept token and decline payload', async () => {
      const send = vi
        .fn<(req: WhatsAppCloudRequest) => Promise<WhatsAppTransportResponse>>()
        .mockResolvedValue({ messageId: 'wamid.E2E' });
      service = buildService(
        new WhatsAppCloudFacade(config.whatsapp, { send }),
      );

      const invitation = await service.createAndSend({
        ...whatsappInput,
        recipient: { phoneNumber: '+1 (415) 555-1234', name: 'Jane\nDoe' },
      });

      expect(invitation.status).toBe(InvitationStatus.SENT);
      expect(send).toHaveBeenCalledTimes(1);
      const request = send.mock.calls[0]?.[0];
      expect(request?.phoneNumberId).toBe(config.whatsapp.phoneNumberId);
      expect(request?.message.to).toBe('14155551234');
      expect(request?.message.template.name).toBe(config.whatsapp.templateName);
      expect(request?.message.template.components).toEqual([
        {
          type: 'body',
          parameters: [
            { type: 'text', text: 'Jane Doe' },
            { type: 'text', text: 'Alice Chief' },
            { type: 'text', text: 'acme-corp' },
            { type: 'text', text: 'Staff Engineer' },
          ],
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: invitation.token }],
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '1',
          parameters: [
            { type: 'payload', payload: `INVITATION_DECLINE:${invitation.id}` },
          ],
        },
      ]);

      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs[0]).toMatchObject({
        channel: 'WHATSAPP',
        provider: 'whatsapp-cloud',
        providerMessageId: 'wamid.E2E',
        status: 'SUCCESS',
      });
    });

    it('audits facade-level validation failures for invalid phone numbers', async () => {
      const transport = new MockWhatsAppTransport();
      service = buildService(
        new WhatsAppCloudFacade(config.whatsapp, transport),
      );

      const invitation = await service.createAndSend({
        ...whatsappInput,
        recipient: { phoneNumber: '415-555-1234' },
      });

      expect(invitation.status).toBe(InvitationStatus.FAILED);
      expect(transport.getSentMessages()).toHaveLength(0);
      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs[0]).toMatchObject({
        channel: 'WHATSAPP',
        provider: 'whatsapp-cloud',
        status: 'FAILED',
      });
      expect(logs[0]?.error).toContain('Invalid WhatsApp phone number');
    });

    it('audits simulated undeliverable recipients from the mock transport', async () => {
      const transport = new MockWhatsAppTransport();
      service = buildService(
        new WhatsAppCloudFacade(config.whatsapp, transport),
      );

      const invitation = await service.createAndSend({
        ...whatsappInput,
        recipient: { phoneNumber: '+14150000000' },
      });

      expect(invitation.status).toBe(InvitationStatus.FAILED);
      const logs = await auditService.getDeliveryHistory(invitation.id);
      expect(logs[0]?.status).toBe('FAILED');
      expect(logs[0]?.error).toContain('#131026');
    });
  });
});
