import { describe, expect, it } from 'vitest';
import { TemplateService } from '../../src/services/TemplateService.js';
import { InvitationStatus, type Invitation } from '../../src/types/invitation.types.js';

describe('TemplateService', () => {
  const dummyInvitation: Invitation = {
    id: 'inv_123',
    token: 'token_abc_xyz',
    status: InvitationStatus.PENDING,
    resendCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    expiresAt: Date.now() + 72 * 3600 * 1000,
    recipient: {
      email: 'email@example.com',
      phoneNumber: '+14155559876',
      name: 'Jane Doe',
    },
    metadata: {
      inviterId: 'user_1',
      inviterName: 'Alice Chief',
      organizationId: 'acme-corp',
      role: 'Staff Engineer',
      customMessage: 'Excited to build with you!',
    },
    channels: ['EMAIL', 'SMS'],
    version: 1,
  };

  it('should render email templates with tokens substituted', () => {
    const service = new TemplateService('https://portal.company.com');
    const rendered = service.renderEmail(dummyInvitation);

    expect(rendered.subject).toBe('Alice Chief invited you to join acme-corp');
    expect(rendered.htmlBody).toContain('Hello Jane Doe,');
    expect(rendered.htmlBody).toContain('acme-corp');
    expect(rendered.htmlBody).toContain('Staff Engineer');
    expect(rendered.htmlBody).toContain('https://portal.company.com/invitations/accept?token=token_abc_xyz');
    expect(rendered.htmlBody).toContain('Excited to build with you!');
    expect(rendered.textBody).toContain('Hello Jane Doe');
  });

  it('should render SMS template with concise invitation message', () => {
    const service = new TemplateService('https://portal.company.com');
    const rendered = service.renderSms(dummyInvitation);

    expect(rendered.body).toBe(
      'Alice Chief invited you to join acme-corp. Accept here: https://portal.company.com/invite/token_ab',
    );
  });

  it('should render WhatsApp template params with accept URL suffix and decline quick reply', () => {
    const service = new TemplateService('https://portal.company.com');
    const rendered = service.renderWhatsApp(dummyInvitation);

    expect(rendered.bodyParameters).toEqual(['Jane Doe', 'Alice Chief', 'acme-corp', 'Staff Engineer']);
    expect(rendered.buttons).toEqual([
      { type: 'url', urlSuffix: 'token_abc_xyz' },
      { type: 'quick_reply', payload: 'INVITATION_DECLINE:inv_123' },
    ]);
  });

  it('should fall back to a generic greeting in WhatsApp params when recipient has no name', () => {
    const service = new TemplateService();
    const rendered = service.renderWhatsApp({
      ...dummyInvitation,
      recipient: { phoneNumber: '+14155559876' },
    });

    expect(rendered.bodyParameters[0]).toBe('there');
  });

  it('should render the push reminder with a deep link carrying the accept token', () => {
    const service = new TemplateService('https://portal.company.com');
    const rendered = service.renderPush(dummyInvitation);

    expect(rendered).toEqual({
      title: "Reminder: you're invited to join acme-corp",
      body: 'Alice Chief invited you to join acme-corp as Staff Engineer. Tap to accept.',
      data: {
        type: 'INVITATION_REMINDER',
        invitationId: 'inv_123',
        acceptUrl: 'https://portal.company.com/invitations/accept?token=token_abc_xyz',
      },
    });
  });
});
