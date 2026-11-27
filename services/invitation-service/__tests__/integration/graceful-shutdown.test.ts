import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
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
import { AmqpMessageBroker } from '../../src/messaging/amqp-message-broker.js';
import { EmailProviderFactory } from '../../src/providers/email/email-factory.js';
import type { IPushProvider } from '../../src/providers/push/push-provider.interface.js';
import { InMemoryBulkInvitationJobStore } from '../../src/storage/bulk-invitation-job-store.js';
import { InMemoryScheduledJobStore } from '../../src/storage/scheduled-job-store.js';
import { silentLogger } from '../../src/utils/logger.js';
import { adminToken, authHeader, configWithAuth } from '../helpers/auth.js';
import {
  createFakeRabbitMq,
  type FakeRabbitMq,
} from '../helpers/fake-rabbitmq.js';
import { Gate } from '../helpers/sync.js';

const QUEUE = 'bulk-invitations';
const HOUR = 60 * 60 * 1000;

const invitation = (i: number): object => ({
  recipient: { email: `user${i}@example.com` },
  metadata: {
    inviterId: 'a',
    inviterName: 'Admin',
    organizationId: 'org_sd',
    role: 'Dev',
  },
});

/** Email provider whose sends block at `gate` until the test releases them. */
function gatedEmailFactory(gate: Gate): EmailProviderFactory {
  const factory = new EmailProviderFactory();
  factory.register('sendgrid', {
    providerName: 'gated',
    send: async () => {
      await gate.pass();
      return {
        success: true,
        messageId: 'm',
        provider: 'gated',
        channel: 'EMAIL',
        timestamp: 0,
      };
    },
  });
  return factory;
}

describe('Graceful shutdown (full app)', () => {
  let rabbit: FakeRabbitMq;
  let broker: AmqpMessageBroker;
  let emailGate: Gate;
  let jobStore: InMemoryBulkInvitationJobStore;
  let app: FastifyInstance;

  beforeEach(async () => {
    rabbit = await createFakeRabbitMq();
    broker = await AmqpMessageBroker.connect({
      url: 'amqp://fake',
      queues: [QUEUE],
      logger: silentLogger,
      connectFn: rabbit.connectFn,
    });
    emailGate = new Gate();
    jobStore = new InMemoryBulkInvitationJobStore();
    app = buildApp({
      config: configWithAuth(),
      messageBroker: broker,
      bulkJobStore: jobStore,
      emailFactory: gatedEmailFactory(emailGate),
      logger: silentLogger,
    });
    await app.ready();
  });

  afterEach(async () => {
    emailGate.open();
    await app.close();
    await broker.close();
    await rabbit.dispose();
  });

  it('runs the steps in order, each bounded by the 5s shutdown timeout', async () => {
    emailGate.open();

    const report = await app.gracefulShutdown('SIGTERM');

    expect(report.ok).toBe(true);
    expect(report.steps.map((s) => [s.name, s.outcome, s.timeoutMs])).toEqual([
      ['stop accepting new requests', 'completed', 5000],
      ['drain bulk invitation consumer', 'completed', 5000],
      ['stop notification scheduler', 'completed', 5000],
      ['close fastify', 'completed', 5000],
      ['close message broker', 'completed', 5000],
    ]);
  });

  it('drains the in-flight bulk batch: acks it, leaves the rest queued, refuses new work', async () => {
    const submit = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers: authHeader(await adminToken()),
      payload: {
        invitations: Array.from({ length: 5000 }, (_, i) => invitation(i)),
      },
    });
    expect(submit.statusCode).toBe(202);
    const bulkId: string = submit.json().data.id;
    await emailGate.waitForWaiting(50); // first batch of 50 is mid-dispatch

    const shuttingDown = app.gracefulShutdown('SIGTERM');
    const rejected = await app.inject({ method: 'GET', url: '/health' });
    expect(rejected.statusCode).toBe(503);

    emailGate.open();
    const report = await shuttingDown;

    expect(report.ok).toBe(true);
    const job = await jobStore.findById(bulkId);
    expect(job?.processedItems).toBe(50); // exactly the in-flight batch, fully processed
    expect(await rabbit.queueStats(QUEUE)).toEqual({
      messageCount: 99,
      consumerCount: 0,
    });
    await expect(broker.publish(QUEUE, Buffer.from('{}'))).rejects.toThrow(
      'RabbitMQ is not connected',
    );
  });

  it('lets an in-flight HTTP request finish while refusing new connections', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    const post = (): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = httpRequest(
          {
            port,
            host: '127.0.0.1',
            method: 'POST',
            path: '/api/v1/invitations',
            headers: { 'content-type': 'application/json' },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          },
        );
        req.on('error', reject);
        req.end(JSON.stringify(invitation(1)));
      });

    const inFlight = post();
    await emailGate.waitForWaiting(1);
    const shuttingDown = app.gracefulShutdown('SIGTERM');

    await expect(post()).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    emailGate.open();

    expect(await inFlight).toBe(201);
    expect((await shuttingDown).ok).toBe(true);
  });

  it('is idempotent: repeated signals share one shutdown', async () => {
    emailGate.open();

    const first = app.gracefulShutdown('SIGTERM');
    const second = app.gracefulShutdown('SIGINT');

    expect(second).toBe(first);
    expect((await first).ok).toBe(true);
  });

  it('a batch stuck mid-dispatch cannot hold the shutdown beyond its timeouts', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers: authHeader(await adminToken()),
      payload: { invitations: [invitation(1)] },
    });
    await emailGate.waitForWaiting(1); // never released during shutdown
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    let report:
      | Awaited<ReturnType<FastifyInstance['gracefulShutdown']>>
      | undefined;
    void app.gracefulShutdown('SIGTERM').then((r) => (report = r));
    while (!report) {
      await vi.advanceTimersByTimeAsync(5000);
    }
    vi.useRealTimers();

    expect(report.ok).toBe(false);
    expect(
      report.steps.find((s) => s.name === 'drain bulk invitation consumer')
        ?.outcome,
    ).toBe('timed_out');
    expect(report.steps.map((s) => s.name)).toContain('close message broker');
  });
});

describe('Graceful shutdown stops the reminder scheduler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('no reminder fires after shutdown, even once it is due', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const sendPush: Mock<IPushProvider['sendPush']> =
      vi.fn<IPushProvider['sendPush']>();
    const scheduledJobs = new InMemoryScheduledJobStore();
    const app = buildApp({
      config: configWithAuth(),
      logger: silentLogger,
      scheduledJobStore: scheduledJobs,
      pushProvider: { providerName: 'fcm', sendPush },
    });
    await app.ready();
    await app.inject({
      method: 'POST',
      url: '/api/v1/invitations',
      payload: {
        ...invitation(1),
        recipient: { email: 'email@example.com', fcmToken: 'device' },
      },
    });
    expect(await scheduledJobs.count()).toBe(1);

    const report = await app.gracefulShutdown('SIGTERM');
    await vi.advanceTimersByTimeAsync(49 * HOUR);

    expect(report.ok).toBe(true);
    expect(sendPush).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0); // the poll interval is gone
  });
});
