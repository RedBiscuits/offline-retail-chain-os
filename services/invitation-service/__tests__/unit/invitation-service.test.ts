import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { IInvitationReminderScheduler } from '../../src/scheduler/invitation-reminder.service.js';
import { loadConfig } from '../../src/config/index.js';
import { EmailProviderFactory } from '../../src/providers/email/email-factory.js';
import { TwilioSmsFacade } from '../../src/providers/sms/twilio.facade.js';
import { WhatsAppCloudFacade } from '../../src/providers/whatsapp/whatsapp-cloud.facade.js';
import { AuditService } from '../../src/services/AuditService.js';
import { InvitationService } from '../../src/services/InvitationService.js';
import { TemplateService } from '../../src/services/TemplateService.js';
import { InMemoryInvitationStore } from '../../src/storage/invitation-store.js';
import { InvitationStatus } from '../../src/types/invitation.types.js';
import { ConflictError, NotFoundError, ValidationError } from '../../src/utils/errors.js';

describe('InvitationService Unit Tests', () => {
  let store: InMemoryInvitationStore;
  let emailFactory: EmailProviderFactory;
  let smsFacade: TwilioSmsFacade;
  let templateService: TemplateService;
  let auditService: AuditService;
  let service: InvitationService;
  let reminders: {
    scheduleReminder: Mock<IInvitationReminderScheduler['scheduleReminder']>;
    cancelReminder: Mock<IInvitationReminderScheduler['cancelReminder']>;
  };
  const config = loadConfig();

  beforeEach(async () => {
    store = new InMemoryInvitationStore();
    emailFactory = new EmailProviderFactory(config.email);
    smsFacade = new TwilioSmsFacade(config.twilio);
    templateService = new TemplateService(config.policy.appBaseUrl);
    auditService = new AuditService(store);
    reminders = {
      scheduleReminder: vi.fn<IInvitationReminderScheduler['scheduleReminder']>(),
      cancelReminder: vi.fn<IInvitationReminderScheduler['cancelReminder']>(),
    };
    service = new InvitationService(
      store,
      emailFactory,
      smsFacade,
      new WhatsAppCloudFacade(config.whatsapp),
      templateService,
      auditService,
      config,
      reminders,
    );
  });

  it('should create and dispatch an invitation via email', async () => {
    const invitation = await service.createAndSend({
      recipient: { email: 'email@example.com', name: 'Alex' },
      metadata: {
        inviterId: 'usr_admin',
        inviterName: 'Lead Dev',
        organizationId: 'startup-labs',
        role: 'Admin',
      },
    });

    expect(invitation.id).toMatch(/^inv_/);
    expect(invitation.token).toBeDefined();
    expect(invitation.status).toBe(InvitationStatus.SENT);
    expect(invitation.channels).toEqual(['EMAIL']);
    expect(invitation.resendCount).toBe(0);

    const logs = await auditService.getDeliveryHistory(invitation.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.channel).toBe('EMAIL');
    expect(logs[0]?.status).toBe('SUCCESS');
  });

  it('should create and dispatch invitation via multi-channels (EMAIL + SMS)', async () => {
    const invitation = await service.createAndSend({
      recipient: {
        email: 'email@example.com',
        phoneNumber: '+14155551234',
        name: 'Alex',
      },
      metadata: {
        inviterId: 'usr_1',
        inviterName: 'Manager',
        organizationId: 'org_acme',
        role: 'Developer',
      },
      channels: ['EMAIL', 'SMS'],
    });

    expect(invitation.status).toBe(InvitationStatus.SENT);
    expect(invitation.channels).toEqual(['EMAIL', 'SMS']);

    const logs = await auditService.getDeliveryHistory(invitation.id);
    expect(logs).toHaveLength(2);
    expect(logs.map((l) => l.channel)).toContain('EMAIL');
    expect(logs.map((l) => l.channel)).toContain('SMS');
  });

  it('should throw ValidationError if neither email nor phone is provided', async () => {
    await expect(
      service.createAndSend({
        recipient: { name: 'Nameless' },
        metadata: {
          inviterId: 'u1',
          inviterName: 'Boss',
          organizationId: 'org1',
          role: 'Member',
        },
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('should throw ValidationError if required metadata is missing', async () => {
    await expect(
      service.createAndSend({
        recipient: { email: 'email@example.com' },
        metadata: {
          inviterId: '',
          inviterName: '',
          organizationId: '',
          role: '',
        },
      }),
    ).rejects.toThrow(ValidationError);
  });

  it('should retrieve invitation by ID and throw NotFoundError for invalid ID', async () => {
    const created = await service.createAndSend({
      recipient: { email: 'email@example.com' },
      metadata: {
        inviterId: 'u1',
        inviterName: 'Lead',
        organizationId: 'org_test',
        role: 'Member',
      },
    });

    const found = await service.getById(created.id);
    expect(found.id).toBe(created.id);

    await expect(service.getById('inv_non_existent')).rejects.toThrow(NotFoundError);
  });

  it('should accept an invitation by token and mark status as ACCEPTED', async () => {
    const created = await service.createAndSend({
      recipient: { email: 'email@example.com' },
      metadata: {
        inviterId: 'u1',
        inviterName: 'Lead',
        organizationId: 'org_test',
        role: 'Member',
      },
    });

    const accepted = await service.accept(created.token);
    expect(accepted.status).toBe(InvitationStatus.ACCEPTED);
    expect(accepted.acceptedAt).toBeDefined();

    // Trying to accept again throws ConflictError
    await expect(service.accept(created.token)).rejects.toThrow(ConflictError);
  });

  it('should resend invitation and increment resendCount up to policy limit', async () => {
    const created = await service.createAndSend({
      recipient: { email: 'email@example.com' },
      metadata: {
        inviterId: 'u1',
        inviterName: 'Lead',
        organizationId: 'org_test',
        role: 'Member',
      },
    });

    expect(created.resendCount).toBe(0);

    const resent1 = await service.resend(created.id);
    expect(resent1.resendCount).toBe(1);

    const resent2 = await service.resend(created.id);
    expect(resent2.resendCount).toBe(2);

    const resent3 = await service.resend(created.id);
    expect(resent3.resendCount).toBe(3);

    // Exceeding max limit (3) throws ConflictError
    await expect(service.resend(created.id)).rejects.toThrow(ConflictError);
  });

  it('should revoke an invitation and prevent accepting or resending it', async () => {
    const created = await service.createAndSend({
      recipient: { email: 'email@example.com' },
      metadata: {
        inviterId: 'u1',
        inviterName: 'Lead',
        organizationId: 'org_test',
        role: 'Member',
      },
    });

    const revoked = await service.revoke(created.id);
    expect(revoked.status).toBe(InvitationStatus.REVOKED);

    await expect(service.accept(created.token)).rejects.toThrow(ConflictError);
    await expect(service.resend(created.id)).rejects.toThrow(ConflictError);
  });

  it('should automatically mark expired invitations when retrieved', async () => {
    const created = await service.createAndSend({
      recipient: { email: 'email@example.com' },
      metadata: {
        inviterId: 'u1',
        inviterName: 'Lead',
        organizationId: 'org_test',
        role: 'Member',
      },
      expiryHours: -1, // Expired immediately
    });

    const retrieved = await service.getById(created.id);
    expect(retrieved.status).toBe(InvitationStatus.EXPIRED);

    await expect(service.accept(created.token)).rejects.toThrow(ConflictError);
  });

  it('should list invitations filtered by organizationId', async () => {
    await service.createAndSend({
      recipient: { email: 'user1@example.com' },
      metadata: { inviterId: 'u1', inviterName: 'A', organizationId: 'org_A', role: 'Dev' },
    });
    await service.createAndSend({
      recipient: { email: 'user2@example.com' },
      metadata: { inviterId: 'u2', inviterName: 'B', organizationId: 'org_B', role: 'Dev' },
    });

    const orgAList = await service.list({ organizationId: 'org_A' });
    expect(orgAList).toHaveLength(1);
    expect(orgAList[0]?.metadata.organizationId).toBe('org_A');
  });

  describe('reminder scheduling', () => {
    const input = {
      recipient: { email: 'email@example.com', fcmToken: 'device-token' },
      metadata: { inviterId: 'u1', inviterName: 'Lead', organizationId: 'org_test', role: 'Member' },
    };

    it('hands every created invitation to the reminder scheduler after dispatch', async () => {
      const created = await service.createAndSend(input);

      expect(reminders.scheduleReminder).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ id: created.id, status: InvitationStatus.SENT }),
      );
    });

    it('cancels the reminder when the invitation is accepted', async () => {
      const created = await service.createAndSend(input);

      await service.accept(created.token);

      expect(reminders.cancelReminder).toHaveBeenCalledExactlyOnceWith(created.id);
    });

    it('cancels the reminder when the invitation is revoked', async () => {
      const created = await service.createAndSend(input);

      await service.revoke(created.id, 'admin-1');

      expect(reminders.cancelReminder).toHaveBeenCalledExactlyOnceWith(created.id);
    });

    it('does not touch the reminder when accept or revoke is rejected', async () => {
      const created = await service.createAndSend(input);
      await service.revoke(created.id);
      reminders.cancelReminder.mockClear();

      await expect(service.accept(created.token)).rejects.toThrow(ConflictError);
      expect(reminders.cancelReminder).not.toHaveBeenCalled();
    });

    it('does not schedule when invitation creation fails validation', async () => {
      await expect(
        service.createAndSend({ ...input, recipient: { fcmToken: 'device-token' } }),
      ).rejects.toThrow(ValidationError);

      expect(reminders.scheduleReminder).not.toHaveBeenCalled();
    });
  });
});
