import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
  type MockInstance,
} from 'vitest';
import type { ReminderConfig } from '../../src/config/index.js';
import type { IPushProvider } from '../../src/providers/push/push-provider.interface.js';
import {
  InvitationReminderService,
  reminderJobId,
} from '../../src/scheduler/invitation-reminder.service.js';
import { NotificationScheduler } from '../../src/scheduler/notification-scheduler.js';
import { ScheduledJobType } from '../../src/scheduler/scheduled-job.types.js';
import { AuditService } from '../../src/services/AuditService.js';
import { TemplateService } from '../../src/services/TemplateService.js';
import { InMemoryInvitationStore } from '../../src/storage/invitation-store.js';
import { InMemoryScheduledJobStore } from '../../src/storage/scheduled-job-store.js';
import {
  InvitationStatus,
  type Invitation,
} from '../../src/types/invitation.types.js';
import type { NotificationResult } from '../../src/types/notification.types.js';
import { silentLogger, type Logger } from '../../src/utils/logger.js';

const HOUR = 60 * 60 * 1000;
const CREATED_AT = 1_700_000_000_000;

const config: ReminderConfig = {
  delayHours: 48,
  pollIntervalMs: 60_000,
  concurrency: 50,
  maxAttempts: 3,
  retryBaseDelayMs: 60_000,
};

function invitation(overrides: Partial<Invitation> = {}): Invitation {
  return {
    id: 'inv_1',
    token: 'secret-token',
    status: InvitationStatus.SENT,
    resendCount: 0,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
    expiresAt: CREATED_AT + 72 * HOUR,
    recipient: {
      email: 'email@example.com',
      name: 'Jane',
      fcmToken: 'device-token-abc',
    },
    metadata: {
      inviterId: 'u1',
      inviterName: 'Alice',
      organizationId: 'acme',
      role: 'Engineer',
    },
    channels: ['EMAIL'],
    version: 1,
    ...overrides,
  };
}

function pushResult(
  overrides: Partial<NotificationResult> = {},
): NotificationResult {
  return {
    success: true,
    messageId: 'projects/p/messages/1',
    provider: 'fcm',
    channel: 'FCM',
    timestamp: 0,
    ...overrides,
  };
}

describe('InvitationReminderService', () => {
  let now: number;
  let invitations: InMemoryInvitationStore;
  let jobs: InMemoryScheduledJobStore;
  let scheduler: NotificationScheduler;
  let sendPush: Mock<IPushProvider['sendPush']>;
  let auditService: AuditService;
  let auditSpy: MockInstance<AuditService['recordDeliveryAttempt']>;
  let logger: Logger & { error: Mock<Logger['error']> };
  let reminders: InvitationReminderService;

  beforeEach(() => {
    now = CREATED_AT;
    invitations = new InMemoryInvitationStore();
    jobs = new InMemoryScheduledJobStore();
    logger = { ...silentLogger, error: vi.fn<Logger['error']>() };
    scheduler = new NotificationScheduler(jobs, config, logger, () => now);
    sendPush = vi
      .fn<IPushProvider['sendPush']>()
      .mockResolvedValue(pushResult());
    auditService = new AuditService(invitations);
    auditSpy = vi.spyOn(auditService, 'recordDeliveryAttempt');
    reminders = new InvitationReminderService(
      scheduler,
      invitations,
      { providerName: 'fcm', sendPush },
      new TemplateService('https://app.test'),
      auditService,
      config,
      logger,
      () => now,
    );
  });

  async function createAndSchedule(
    overrides: Partial<Invitation> = {},
  ): Promise<Invitation> {
    const inv = invitation(overrides);
    await invitations.insert(inv);
    await reminders.scheduleReminder(inv);
    return inv;
  }

  async function setStatus(
    id: string,
    status: InvitationStatus,
  ): Promise<void> {
    const inv = await invitations.findById(id);
    if (!inv) throw new Error('missing');
    await invitations.compareAndSet(inv.version, { ...inv, status });
  }

  describe('scheduling', () => {
    it('schedules one reminder job 48 hours after creation', async () => {
      await createAndSchedule();

      expect(await jobs.findById(reminderJobId('inv_1'))).toMatchObject({
        type: ScheduledJobType.INVITATION_REMINDER,
        invitationId: 'inv_1',
        runAt: CREATED_AT + 48 * HOUR,
        attempts: 0,
      });
      expect(await jobs.count()).toBe(1);
    });

    it.each<[string, Partial<Invitation>]>([
      ['recipient has no FCM token', { recipient: { email: 'a@b.c' } }],
      ['dispatch failed on every channel', { status: InvitationStatus.FAILED }],
      ['invitation expires before 48h', { expiresAt: CREATED_AT + 24 * HOUR }],
      [
        'invitation expires exactly at 48h',
        { expiresAt: CREATED_AT + 48 * HOUR },
      ],
    ])('does not schedule when %s', async (_label, overrides) => {
      await createAndSchedule(overrides);

      expect(await jobs.count()).toBe(0);
    });

    it('cancelReminder deletes the scheduled job', async () => {
      await createAndSchedule();

      await reminders.cancelReminder('inv_1');

      expect(await jobs.count()).toBe(0);
    });

    it('never throws from schedule/cancel when the job store fails', async () => {
      vi.spyOn(jobs, 'upsert').mockRejectedValueOnce(new Error('db down'));
      vi.spyOn(jobs, 'delete').mockRejectedValueOnce(new Error('db down'));

      await expect(
        reminders.scheduleReminder(invitation()),
      ).resolves.toBeUndefined();
      await expect(reminders.cancelReminder('inv_1')).resolves.toBeUndefined();
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to schedule invitation reminder',
        { invitationId: 'inv_1', error: 'db down' },
      );
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to cancel invitation reminder',
        { invitationId: 'inv_1', error: 'db down' },
      );
    });
  });

  describe('when the reminder comes due', () => {
    it('does nothing before 48 hours have passed', async () => {
      await createAndSchedule();
      now = CREATED_AT + 48 * HOUR - 1;

      await scheduler.runDueJobs();

      expect(sendPush).not.toHaveBeenCalled();
      expect(await jobs.count()).toBe(1);
    });

    it('sends the FCM reminder if the invitation is still pending, and audits it', async () => {
      await createAndSchedule();
      now = CREATED_AT + 48 * HOUR;

      await scheduler.runDueJobs();

      expect(sendPush).toHaveBeenCalledExactlyOnceWith({
        token: 'device-token-abc',
        title: "Reminder: you're invited to join acme",
        body: 'Alice invited you to join acme as Engineer. Tap to accept.',
        data: {
          type: 'INVITATION_REMINDER',
          invitationId: 'inv_1',
          acceptUrl: 'https://app.test/invitations/accept?token=secret-token',
        },
      });
      expect(auditSpy).toHaveBeenCalledExactlyOnceWith(
        'inv_1',
        'FCM',
        'fcm',
        'projects/p/messages/1',
        'SUCCESS',
        undefined,
      );
      expect(await jobs.count()).toBe(0);
    });

    it('also reminds DELIVERED invitations', async () => {
      await createAndSchedule({ status: InvitationStatus.DELIVERED });
      now = CREATED_AT + 48 * HOUR;

      await scheduler.runDueJobs();

      expect(sendPush).toHaveBeenCalledTimes(1);
    });

    it.each([
      InvitationStatus.ACCEPTED,
      InvitationStatus.REVOKED,
      InvitationStatus.EXPIRED,
    ])(
      'neglects the reminder when the invitation is %s by then (job still discarded)',
      async (status) => {
        await createAndSchedule();
        // Status changed without cancelling (e.g. a missed cancellation).
        await setStatus('inv_1', status);
        now = CREATED_AT + 48 * HOUR;

        await scheduler.runDueJobs();

        expect(sendPush).not.toHaveBeenCalled();
        expect(auditSpy).not.toHaveBeenCalled();
        expect(await jobs.count()).toBe(0);
      },
    );

    it('neglects the reminder when the invitation has passed its expiry time', async () => {
      await createAndSchedule({ expiresAt: CREATED_AT + 50 * HOUR });
      now = CREATED_AT + 50 * HOUR; // e.g. the scheduler was down for a while

      await scheduler.runDueJobs();

      expect(sendPush).not.toHaveBeenCalled();
    });

    it('neglects the reminder when the invitation no longer exists', async () => {
      await reminders.scheduleReminder(invitation()); // never saved to the store
      now = CREATED_AT + 48 * HOUR;

      await scheduler.runDueJobs();

      expect(sendPush).not.toHaveBeenCalled();
      expect(await jobs.count()).toBe(0);
    });

    it('audits a permanent push failure and does not retry it', async () => {
      sendPush.mockResolvedValue(
        pushResult({
          success: false,
          messageId: '',
          error: 'FCM error UNREGISTERED: gone',
          retryable: false,
        }),
      );
      await createAndSchedule();
      now = CREATED_AT + 48 * HOUR;

      await scheduler.runDueJobs();

      expect(auditSpy).toHaveBeenCalledWith(
        'inv_1',
        'FCM',
        'fcm',
        '',
        'FAILED',
        'FCM error UNREGISTERED: gone',
      );
      expect(await jobs.count()).toBe(0);
      const logs = await auditService.getDeliveryHistory('inv_1');
      expect(logs[0]).toMatchObject({ channel: 'FCM', status: 'FAILED' });
    });

    it('retries a retryable push failure with backoff, auditing every attempt', async () => {
      sendPush
        .mockResolvedValueOnce(
          pushResult({
            success: false,
            messageId: '',
            error: 'FCM error UNAVAILABLE',
            retryable: true,
          }),
        )
        .mockResolvedValueOnce(pushResult());
      await createAndSchedule();
      now = CREATED_AT + 48 * HOUR;

      await scheduler.runDueJobs();
      expect(await jobs.findById(reminderJobId('inv_1'))).toMatchObject({
        attempts: 1,
        runAt: now + config.retryBaseDelayMs,
      });

      now += config.retryBaseDelayMs;
      await scheduler.runDueJobs();

      expect(sendPush).toHaveBeenCalledTimes(2);
      expect(
        (await auditService.getDeliveryHistory('inv_1')).map((l) => l.status),
      ).toEqual(['FAILED', 'SUCCESS']);
      expect(await jobs.count()).toBe(0);
    });

    it('does not retry a reminder whose invitation was accepted after a retryable failure', async () => {
      sendPush.mockResolvedValueOnce(
        pushResult({
          success: false,
          messageId: '',
          error: 'FCM error UNAVAILABLE',
          retryable: true,
        }),
      );
      await createAndSchedule();
      now = CREATED_AT + 48 * HOUR;
      await scheduler.runDueJobs();

      await setStatus('inv_1', InvitationStatus.ACCEPTED);
      await reminders.cancelReminder('inv_1');
      now += config.retryBaseDelayMs;
      await scheduler.runDueJobs();

      expect(sendPush).toHaveBeenCalledTimes(1);
      expect(await jobs.count()).toBe(0);
    });
  });
});
