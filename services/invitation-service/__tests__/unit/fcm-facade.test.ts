import { describe, expect, it, vi, type Mock } from 'vitest';
import { FcmPushFacade } from '../../src/providers/push/fcm.facade.js';
import {
  FcmTransportError,
  MockFcmTransport,
  type FcmErrorCode,
  type FcmSendRequest,
  type FcmSendResponse,
} from '../../src/providers/push/fcm-transport.js';
import type { PushPayload } from '../../src/types/notification.types.js';

type SendFn = (request: FcmSendRequest) => Promise<FcmSendResponse>;

function mockTransport(): { send: Mock<SendFn> } {
  return {
    send: vi
      .fn<SendFn>()
      .mockResolvedValue({ name: 'projects/acme/messages/0:123%abc' }),
  };
}

const payload: PushPayload = {
  token: 'dGVzdC10b2tlbg:APA91bExampleToken_-123',
  title: 'Reminder',
  body: 'You have a pending invitation',
  data: { type: 'INVITATION_REMINDER', invitationId: 'inv_1' },
};

describe('FcmPushFacade', () => {
  it('sends an FCM v1 message and returns the message name as id', async () => {
    const transport = mockTransport();
    const facade = new FcmPushFacade({ projectId: 'acme' }, transport);

    const result = await facade.sendPush(payload);

    expect(result).toMatchObject({
      success: true,
      messageId: 'projects/acme/messages/0:123%abc',
      provider: 'fcm',
      channel: 'FCM',
    });
    expect(transport.send).toHaveBeenCalledExactlyOnceWith({
      projectId: 'acme',
      message: {
        token: payload.token,
        notification: {
          title: 'Reminder',
          body: 'You have a pending invitation',
        },
        data: { type: 'INVITATION_REMINDER', invitationId: 'inv_1' },
      },
    });
  });

  it('omits data when none is given and trims title/body', async () => {
    const transport = mockTransport();
    const facade = new FcmPushFacade({}, transport);

    await facade.sendPush({ token: 'tok', title: '  Hi  ', body: ' there ' });

    expect(transport.send.mock.calls[0]?.[0]).toEqual({
      projectId: 'mock-fcm-project',
      message: { token: 'tok', notification: { title: 'Hi', body: 'there' } },
    });
  });

  describe('validation (transport never called)', () => {
    it.each([
      ['empty token', { token: '' }, 'Invalid FCM registration token'],
      [
        'whitespace in token',
        { token: 'abc def' },
        'Invalid FCM registration token',
      ],
      ['blank title', { title: '  ' }, 'title and body are required'],
      ['blank body', { body: '' }, 'title and body are required'],
      [
        'reserved key "from"',
        { data: { from: 'x' } },
        'FCM data key "from" is reserved',
      ],
      [
        'reserved key "notification"',
        { data: { notification: 'x' } },
        'is reserved',
      ],
      [
        'reserved key "message_type"',
        { data: { message_type: 'x' } },
        'is reserved',
      ],
      ['"google" prefix', { data: { 'google.c.a.e': '1' } }, 'is reserved'],
      ['"gcm" prefix', { data: { gcm_id: '1' } }, 'is reserved'],
    ])('rejects %s', async (_label, overrides, message) => {
      const transport = mockTransport();
      const facade = new FcmPushFacade({}, transport);

      const result = await facade.sendPush({ ...payload, ...overrides });

      expect(result.success).toBe(false);
      expect(result.retryable).toBe(false);
      expect(result.error).toContain(message);
      expect(transport.send).not.toHaveBeenCalled();
    });
  });

  describe('error classification', () => {
    it.each<[FcmErrorCode, boolean]>([
      ['UNAVAILABLE', true],
      ['INTERNAL', true],
      ['QUOTA_EXCEEDED', true],
      ['UNREGISTERED', false],
      ['INVALID_ARGUMENT', false],
      ['SENDER_ID_MISMATCH', false],
      ['THIRD_PARTY_AUTH_ERROR', false],
    ])('maps %s to retryable=%s', async (code, retryable) => {
      const transport = mockTransport();
      transport.send.mockRejectedValueOnce(new FcmTransportError(code, 'nope'));
      const facade = new FcmPushFacade({}, transport);

      const result = await facade.sendPush(payload);

      expect(result).toMatchObject({
        success: false,
        messageId: '',
        channel: 'FCM',
        error: `FCM error ${code}: nope`,
        retryable,
      });
    });

    it('treats network errors as retryable', async () => {
      const transport = mockTransport();
      transport.send.mockRejectedValueOnce(new Error('ETIMEDOUT'));
      const facade = new FcmPushFacade({}, transport);

      const result = await facade.sendPush(payload);

      expect(result).toMatchObject({
        success: false,
        retryable: true,
        error: 'FCM transport error: ETIMEDOUT',
      });
    });
  });

  describe('with the default MockFcmTransport', () => {
    it('records sent messages', async () => {
      const transport = new MockFcmTransport();
      const facade = new FcmPushFacade({ projectId: 'p1' }, transport);

      const result = await facade.sendPush(payload);

      expect(result.success).toBe(true);
      expect(result.messageId).toMatch(/^projects\/p1\/messages\/fcm_/);
      expect(transport.getSentMessages()).toHaveLength(1);
      transport.clearSentMessages();
      expect(transport.getSentMessages()).toHaveLength(0);
    });

    it('simulates an uninstalled app for tokens ending in 000000', async () => {
      const transport = new MockFcmTransport();
      const facade = new FcmPushFacade({}, transport);

      const result = await facade.sendPush({
        ...payload,
        token: 'stale-000000',
      });

      expect(result).toMatchObject({ success: false, retryable: false });
      expect(result.error).toContain('UNREGISTERED');
      expect(transport.getSentMessages()).toHaveLength(0);
    });

    it('works with no constructor arguments', async () => {
      expect((await new FcmPushFacade().sendPush(payload)).success).toBe(true);
    });
  });
});
