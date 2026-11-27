import type { FastifyInstance } from 'fastify';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from 'vitest';
import { buildApp } from '../../src/app.js';
import { FcmPushFacade } from '../../src/providers/push/fcm.facade.js';
import type {
  FcmSendRequest,
  FcmSendResponse,
} from '../../src/providers/push/fcm-transport.js';
import { reminderJobId } from '../../src/scheduler/invitation-reminder.service.js';
import { NotificationScheduler } from '../../src/scheduler/notification-scheduler.js';
import { InMemoryScheduledJobStore } from '../../src/storage/scheduled-job-store.js';
import { silentLogger } from '../../src/utils/logger.js';
import { adminToken, authHeader, configWithAuth } from '../helpers/auth.js';

const HOUR = 60 * 60 * 1000;

describe('Invitation FCM reminders (full app, simulated clock)', () => {
  let app: FastifyInstance;
  let jobStore: InMemoryScheduledJobStore;
  let scheduler: NotificationScheduler;
  let fcmSend: Mock<(request: FcmSendRequest) => Promise<FcmSendResponse>>;

  beforeEach(async () => {
    // The clock is simulated; the test drives the scheduler explicitly after
    // moving it (interval polling itself is covered by the scheduler tests).
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2030-01-01T09:00:00Z'));

    jobStore = new InMemoryScheduledJobStore();
    const config = configWithAuth();
    scheduler = new NotificationScheduler(
      jobStore,
      config.reminders,
      silentLogger,
    );
    fcmSend = vi
      .fn<(request: FcmSendRequest) => Promise<FcmSendResponse>>()
      .mockResolvedValue({ name: 'projects/test/messages/1' });
    app = buildApp({
      config,
      logger: silentLogger,
      notificationScheduler: scheduler,
      pushProvider: new FcmPushFacade({ projectId: 'test' }, { send: fcmSend }),
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
  });

  async function createInvitation(
    fcmToken?: string,
  ): Promise<{ id: string; token: string }> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        recipient: {
          email: 'email@example.com',
          name: 'Pat',
          ...(fcmToken ? { fcmToken } : {}),
        },
        metadata: {
          inviterId: 'u1',
          inviterName: 'Alice',
          organizationId: 'acme',
          role: 'Engineer',
        },
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json().data;
  }

  /** Moves the simulated clock forward and runs whatever became due (as a poll would). */
  async function advance(ms: number): Promise<void> {
    vi.setSystemTime(Date.now() + ms);
    await scheduler.runDueJobs();
  }

  it('sends an FCM reminder 48h after creation if the invitation is still pending', async () => {
    const invitation = await createInvitation('device-token-1');
    expect(await jobStore.findById(reminderJobId(invitation.id))).toMatchObject(
      {
        runAt: Date.now() + 48 * HOUR,
      },
    );

    await advance(47 * HOUR);
    expect(fcmSend).not.toHaveBeenCalled();

    await advance(1 * HOUR + 60_000);
    expect(fcmSend).toHaveBeenCalledTimes(1);
    expect(fcmSend.mock.calls[0]?.[0].message).toMatchObject({
      token: 'device-token-1',
      data: { type: 'INVITATION_REMINDER', invitationId: invitation.id },
    });

    const logs = await app.inject({
      method: 'GET',
      url: `/api/v1/invitations/${invitation.id}/logs`,
    });
    expect(
      logs
        .json()
        .data.map((l: { channel: string; status: string }) => [
          l.channel,
          l.status,
        ]),
    ).toEqual([
      ['EMAIL', 'SUCCESS'],
      ['FCM', 'SUCCESS'],
    ]);
    expect(await jobStore.count()).toBe(0);

    // It is a one-off reminder.
    await advance(48 * HOUR);
    expect(fcmSend).toHaveBeenCalledTimes(1);
  });

  it('cancels (deletes) the reminder when the invitation is accepted', async () => {
    const invitation = await createInvitation('device-token-2');

    await advance(10 * HOUR);
    const accept = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/accept',
      payload: { token: invitation.token },
    });
    expect(accept.statusCode).toBe(200);
    expect(await jobStore.findById(reminderJobId(invitation.id))).toBeNull();

    await advance(60 * HOUR);
    expect(fcmSend).not.toHaveBeenCalled();
  });

  it('cancels (deletes) the reminder when an admin revokes the invitation', async () => {
    const invitation = await createInvitation('device-token-3');

    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/v1/invitations/${invitation.id}`,
      headers: authHeader(await adminToken()),
    });
    expect(revoke.statusCode).toBe(200);
    expect(await jobStore.count()).toBe(0);

    await advance(60 * HOUR);
    expect(fcmSend).not.toHaveBeenCalled();
  });

  it('schedules nothing for recipients without an FCM token', async () => {
    await createInvitation();

    expect(await jobStore.count()).toBe(0);
    await advance(60 * HOUR);
    expect(fcmSend).not.toHaveBeenCalled();
  });

  it('only reminds the invitations still pending when several are due together', async () => {
    const pending = await createInvitation('device-pending');
    const accepted = await createInvitation('device-accepted');
    await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/accept',
      payload: { token: accepted.token },
    });

    await advance(49 * HOUR);

    expect(fcmSend).toHaveBeenCalledTimes(1);
    expect(fcmSend.mock.calls[0]?.[0].message.data?.invitationId).toBe(
      pending.id,
    );
  });
});
