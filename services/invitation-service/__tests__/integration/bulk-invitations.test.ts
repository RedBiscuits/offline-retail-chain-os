import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import { AmqpMessageBroker } from '../../src/messaging/amqp-message-broker.js';
import { EmailProviderFactory } from '../../src/providers/email/email-factory.js';
import { InMemoryBulkInvitationJobStore } from '../../src/storage/bulk-invitation-job-store.js';
import { InMemoryInvitationStore } from '../../src/storage/invitation-store.js';
import type { BulkInvitationJob } from '../../src/types/bulk-invitation.types.js';
import type { CreateInvitationInput } from '../../src/types/invitation.types.js';
import { silentLogger } from '../../src/utils/logger.js';
import { adminToken, authHeader, configWithAuth } from '../helpers/auth.js';
import {
  createFakeRabbitMq,
  type FakeRabbitMq,
} from '../helpers/fake-rabbitmq.js';
import { Gate } from '../helpers/sync.js';

const QUEUE = 'bulk-invitations';
const TERMINAL = ['COMPLETED', 'COMPLETED_WITH_ERRORS'];

/** Email factory whose sends block at `gate` until the test releases them. */
function gatedEmailFactory(gate: Gate): EmailProviderFactory {
  const factory = new EmailProviderFactory();
  factory.register('sendgrid', {
    providerName: 'sendgrid-gated',
    send: async () => {
      await gate.pass();
      return {
        success: true,
        messageId: `gated_${Math.random().toString(36).slice(2)}`,
        provider: 'sendgrid-gated',
        channel: 'EMAIL',
        timestamp: Date.now(),
      };
    },
  });
  return factory;
}

function invitation(i: number, org = 'org_bulk'): CreateInvitationInput {
  return {
    recipient: { email: `bulk.user${i}@example.com`, name: `User ${i}` },
    metadata: {
      inviterId: 'admin_bulk',
      inviterName: 'Bulk Admin',
      organizationId: org,
      role: 'Member',
    },
  };
}

describe('Bulk invitations end-to-end (HTTP -> RabbitMQ -> consumer)', () => {
  let rabbit: FakeRabbitMq;
  let broker: AmqpMessageBroker;
  let jobStore: InMemoryBulkInvitationJobStore;
  let invitationStore: InMemoryInvitationStore;
  let app: FastifyInstance;
  let adminHeaders: { authorization: string };

  beforeEach(async () => {
    rabbit = await createFakeRabbitMq();
    adminHeaders = authHeader(await adminToken('bulk-admin'));
    const config = configWithAuth();
    broker = await AmqpMessageBroker.connect({
      url: 'amqp://fake',
      queues: [config.rabbitmq.bulkInvitationsQueue],
      logger: silentLogger,
      connectFn: rabbit.connectFn,
    });
    jobStore = new InMemoryBulkInvitationJobStore();
    invitationStore = new InMemoryInvitationStore();
    app = buildApp({
      config,
      store: invitationStore,
      messageBroker: broker,
      bulkJobStore: jobStore,
      logger: silentLogger,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await broker.close();
    await rabbit.dispose();
  });

  async function submit(invitations: unknown[]): Promise<BulkInvitationJob> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers: adminHeaders,
      payload: { invitations },
    });
    expect(res.statusCode).toBe(202);
    expect(res.headers.location).toBe(
      `/api/v1/invitations/bulk/${res.json().data.id}`,
    );
    return res.json().data as BulkInvitationJob;
  }

  async function waitForCompletion(
    id: string,
    timeout = 15_000,
  ): Promise<BulkInvitationJob> {
    let job: BulkInvitationJob | undefined;
    await vi.waitFor(
      async () => {
        const res = await app.inject({
          method: 'GET',
          url: `/api/v1/invitations/bulk/${id}`,
          headers: adminHeaders,
        });
        expect(res.statusCode).toBe(200);
        job = res.json().data as BulkInvitationJob;
        expect(TERMINAL).toContain(job.status);
      },
      { timeout, interval: 20 },
    );
    return job as BulkInvitationJob;
  }

  it('processes a mixed-channel submission, reporting per-item failures', async () => {
    const items: unknown[] = Array.from({ length: 120 }, (_, i) =>
      invitation(i),
    );
    // Index 7 and 42: no contact info -> ValidationError in InvitationService.
    items[7] = { ...invitation(7), recipient: { name: 'No Contact' } };
    items[42] = { ...invitation(42), recipient: { name: 'No Contact' } };
    // Index 99: SMS to a number the Twilio mock treats as undeliverable.
    items[99] = {
      ...invitation(99),
      recipient: { phoneNumber: '+14150000000' },
      channels: ['SMS'],
    };
    // Index 10: WhatsApp delivery.
    items[10] = {
      ...invitation(10),
      recipient: { phoneNumber: '+14155550110', name: 'WhatsApp User' },
      channels: ['WHATSAPP'],
    };

    const accepted = await submit(items);
    expect(accepted).toMatchObject({
      status: 'QUEUED',
      totalItems: 120,
      batchSize: 50,
      totalBatches: 3,
    });

    const job = await waitForCompletion(accepted.id);

    expect(job).toMatchObject({
      status: 'COMPLETED_WITH_ERRORS',
      processedItems: 120,
      succeededItems: 117,
      failedItems: 3,
    });
    const failures = [...job.failures].sort((a, b) => a.index - b.index);
    expect(failures.map((f) => f.index)).toEqual([7, 42, 99]);
    expect(failures[0]?.error).toBe(
      'Either email or phoneNumber must be provided for invitation recipient',
    );
    expect(failures[2]?.invitationId).toMatch(/^inv_/);

    // 118 invitations exist: the two invalid rows were never created.
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/invitations?organizationId=org_bulk',
    });
    expect(list.json().count).toBe(118);

    // The WhatsApp invitation went through the real facade with an audit log.
    const whatsappInvite = (
      list.json().data as { id: string; channels: string[] }[]
    ).find((inv) => inv.channels.includes('WHATSAPP'));
    const logs = await app.inject({
      method: 'GET',
      url: `/api/v1/invitations/${whatsappInvite?.id}/logs`,
    });
    expect(logs.json().data[0]).toMatchObject({
      channel: 'WHATSAPP',
      provider: 'whatsapp-cloud',
      status: 'SUCCESS',
    });

    // Every batch message was acked; nothing left or dead-lettered.
    await vi.waitFor(async () =>
      expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0),
    );
    expect((await rabbit.queueStats(`${QUEUE}.dlq`)).messageCount).toBe(0);
  });

  it('processes the maximum of 5000 realistic invitations (> 1 MiB body) in 100 batches', async () => {
    const items = Array.from({ length: 5000 }, (_, i) => ({
      recipient: {
        email: `firstname.lastname${i}@enterprise-customer.com`,
        phoneNumber: '+14155550123',
        name: `Firstname Lastname ${i}`,
      },
      metadata: {
        inviterId: 'usr_admin_0001',
        inviterName: 'Platform Administrator',
        organizationId: 'org_max',
        role: 'Senior Software Engineer',
        customMessage:
          'Welcome to the team! We are excited to have you join us, please accept this invitation to get started.',
      },
      channels: ['EMAIL', 'SMS'],
    }));
    // Guards the raised route body limit: Fastify's default is 1 MiB.
    expect(
      Buffer.byteLength(JSON.stringify({ invitations: items })),
    ).toBeGreaterThan(1024 * 1024);

    const accepted = await submit(items);
    expect(accepted.totalBatches).toBe(100);

    const job = await waitForCompletion(accepted.id, 30_000);

    expect(job).toMatchObject({
      status: 'COMPLETED',
      processedItems: 5000,
      succeededItems: 5000,
      failedItems: 0,
    });
    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/invitations?organizationId=org_max',
    });
    expect(list.json().count).toBe(5000);
    expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0);
  });

  async function restartWithGatedEmail(gate: Gate): Promise<void> {
    await app.close();
    app = buildApp({
      config: configWithAuth(),
      messageBroker: broker,
      bulkJobStore: jobStore,
      store: invitationStore,
      emailFactory: gatedEmailFactory(gate),
      logger: silentLogger,
    });
    await app.ready();
  }

  /** Stops the app while the first batch is mid-dispatch, then lets that batch finish. */
  async function closeDuringFirstBatch(gate: Gate): Promise<void> {
    await gate.waitForWaiting(50); // batch 1 (50 invitations) is mid-dispatch
    const closing = app.close();
    // Release the batch only once the consumer is cancelled at the broker, so
    // its ack cannot let another message through.
    await vi.waitFor(async () =>
      expect((await rabbit.queueStats(QUEUE)).consumerCount).toBe(0),
    );
    gate.open();
    await closing;
  }

  it('on shutdown, acks only fully processed batches and leaves the rest queued', async () => {
    const gate = new Gate();
    await restartWithGatedEmail(gate);
    const accepted = await submit(
      Array.from({ length: 5000 }, (_, i) => invitation(i, 'org_shutdown')),
    );

    await closeDuringFirstBatch(gate);

    const job = await jobStore.findById(accepted.id);
    // The in-flight batch finished and was acked; nothing else was started.
    expect(job?.processedItems).toBe(50);
    expect(gate.arrivals).toBe(50);
    expect(await rabbit.queueStats(QUEUE)).toEqual({
      messageCount: 99,
      consumerCount: 0,
    });
  });

  it('resumes a stopped job on a new consumer without re-sending processed items', async () => {
    const gate = new Gate();
    await restartWithGatedEmail(gate);
    const accepted = await submit(
      Array.from({ length: 1000 }, (_, i) => invitation(i, 'org_resume')),
    );
    await closeDuringFirstBatch(gate);
    expect((await jobStore.findById(accepted.id))?.processedItems).toBe(50);

    // New app instance sharing the same broker and stores.
    app = buildApp({
      config: configWithAuth(),
      messageBroker: broker,
      bulkJobStore: jobStore,
      store: invitationStore,
      logger: silentLogger,
    });
    await app.ready();

    await vi.waitFor(
      async () =>
        expect((await jobStore.findById(accepted.id))?.status).toBe(
          'COMPLETED',
        ),
      { timeout: 15_000, interval: 20 },
    );
    const job = await jobStore.findById(accepted.id);
    expect(job?.processedItems).toBe(1000);
    expect(job?.succeededItems).toBe(1000);
    // Exactly one invitation per row: nothing was sent twice across the restart.
    const created = await invitationStore.list({
      organizationId: 'org_resume',
    });
    expect(created).toHaveLength(1000);
    expect(new Set(created.map((inv) => inv.recipient.email)).size).toBe(1000);
  });

  describe('validation', () => {
    it('rejects more than 5000 invitations with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/invitations/bulk',
        headers: adminHeaders,
        payload: {
          invitations: Array.from({ length: 5001 }, (_, i) => invitation(i)),
        },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({
        code: 'ValidationError',
        message:
          'A bulk submission may contain at most 5000 invitations (received 5001)',
      });
      expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0);
    });

    it('rejects an empty submission with 400', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/invitations/bulk',
        headers: adminHeaders,
        payload: { invitations: [] },
      });
      expect(res.statusCode).toBe(400);
    });

    it('rejects malformed items with their indices', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/invitations/bulk',
        headers: adminHeaders,
        payload: { invitations: [invitation(0), { recipient: {} }] },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json().error.details).toEqual({ invalidIndices: [1] });
    });

    it('returns 404 for an unknown bulk job', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/invitations/bulk/blk_missing',
        headers: adminHeaders,
      });
      expect(res.statusCode).toBe(404);
    });
  });
});

describe('Bulk invitations without a message broker', () => {
  it('responds 503 on both endpoints while the rest of the API works', async () => {
    const app = buildApp({ config: configWithAuth(), logger: silentLogger });
    await app.ready();
    const headers = authHeader(await adminToken());

    const post = await app.inject({
      method: 'POST',
      url: '/api/v1/invitations/bulk',
      headers,
      payload: { invitations: [invitation(0)] },
    });
    const get = await app.inject({
      method: 'GET',
      url: '/api/v1/invitations/bulk/blk_x',
      headers,
    });
    const health = await app.inject({ method: 'GET', url: '/health' });

    expect(post.statusCode).toBe(503);
    expect(post.json().error.message).toContain('set RABBITMQ_URL');
    expect(get.statusCode).toBe(503);
    expect(health.statusCode).toBe(200);
    await app.close();
  });
});
