import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { BulkInvitationConsumer } from '../../src/consumers/bulk-invitation.consumer.js';
import type {
  BrokerDelivery,
  IMessageBroker,
} from '../../src/messaging/message-broker.interface.js';
import { InMemoryBulkInvitationJobStore } from '../../src/storage/bulk-invitation-job-store.js';
import {
  BulkInvitationJobStatus,
  type BulkInvitationBatchMessage,
  type BulkInvitationJob,
} from '../../src/types/bulk-invitation.types.js';
import {
  InvitationStatus,
  type CreateInvitationInput,
  type Invitation,
} from '../../src/types/invitation.types.js';
import { ValidationError } from '../../src/utils/errors.js';
import { silentLogger } from '../../src/utils/logger.js';
import { Gate, flushMicrotasks } from '../helpers/sync.js';

type CreateAndSendFn = (input: CreateInvitationInput) => Promise<Invitation>;

interface FakeDelivery extends BrokerDelivery {
  readonly ack: Mock<() => void>;
  readonly nack: Mock<(options: { readonly requeue: boolean }) => void>;
}

function fakeDelivery(body: unknown, redelivered = false): FakeDelivery {
  return {
    body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
    redelivered,
    messageId: 'blk_1:0',
    ack: vi.fn<() => void>(),
    nack: vi.fn<(options: { readonly requeue: boolean }) => void>(),
  };
}

function items(count: number, offset = 0): CreateInvitationInput[] {
  return Array.from({ length: count }, (_, i) => ({
    recipient: { email: `user${offset + i}@example.com` },
    metadata: {
      inviterId: 'admin',
      inviterName: 'Admin',
      organizationId: 'org',
      role: 'Member',
    },
  }));
}

function batchMessage(
  overrides: Partial<BulkInvitationBatchMessage> = {},
): BulkInvitationBatchMessage {
  return {
    version: 1,
    bulkId: 'blk_1',
    batchIndex: 0,
    totalBatches: 1,
    startIndex: 0,
    items: items(3),
    ...overrides,
  };
}

function invitationFor(
  input: CreateInvitationInput,
  status = InvitationStatus.SENT,
): Invitation {
  return {
    id: `inv_${input.recipient.email ?? 'x'}`,
    recipient: input.recipient,
    metadata: input.metadata,
    channels: ['EMAIL'],
    token: 'tok',
    status,
    resendCount: 0,
    expiresAt: 0,
    createdAt: 0,
    updatedAt: 0,
    version: 1,
  };
}

describe('BulkInvitationConsumer', () => {
  let jobStore: InMemoryBulkInvitationJobStore;
  let createAndSend: Mock<CreateAndSendFn>;
  let consumer: BulkInvitationConsumer;

  async function createJob(totalItems: number): Promise<void> {
    const job: BulkInvitationJob = {
      id: 'blk_1',
      status: BulkInvitationJobStatus.QUEUED,
      totalItems,
      batchSize: 50,
      totalBatches: Math.ceil(totalItems / 50),
      submittedBy: 'admin-user',
      processedItems: 0,
      succeededItems: 0,
      failedItems: 0,
      failures: [],
      createdAt: 0,
      updatedAt: 0,
    };
    await jobStore.create(job);
  }

  function buildConsumer(
    broker: IMessageBroker = unusedBroker(),
  ): BulkInvitationConsumer {
    return new BulkInvitationConsumer(
      broker,
      { createAndSend },
      jobStore,
      {
        queue: 'bulk-invitations',
        batchSize: 50,
        prefetch: 2,
        maxItemsPerMessage: 5000,
      },
      silentLogger,
    );
  }

  function unusedBroker(): IMessageBroker {
    return {
      publish: vi.fn<IMessageBroker['publish']>(),
      consume: vi.fn<IMessageBroker['consume']>(),
      close: vi.fn<IMessageBroker['close']>(),
    };
  }

  beforeEach(() => {
    jobStore = new InMemoryBulkInvitationJobStore();
    createAndSend = vi
      .fn<CreateAndSendFn>()
      .mockImplementation(async (input) => invitationFor(input));
    consumer = buildConsumer();
  });

  describe('successful processing', () => {
    it('creates every invitation, records results, then acks exactly once', async () => {
      await createJob(3);
      const delivery = fakeDelivery(batchMessage());

      await consumer.handle(delivery);

      expect(createAndSend).toHaveBeenCalledTimes(3);
      expect(
        createAndSend.mock.calls.map(([input]) => input.recipient.email),
      ).toEqual([
        'user0@example.com',
        'user1@example.com',
        'user2@example.com',
      ]);
      expect(delivery.ack).toHaveBeenCalledTimes(1);
      expect(delivery.nack).not.toHaveBeenCalled();

      const job = await jobStore.findById('blk_1');
      expect(job).toMatchObject({
        status: BulkInvitationJobStatus.COMPLETED,
        processedItems: 3,
        succeededItems: 3,
        failedItems: 0,
      });
    });

    it('acks only after all items in the message have been processed and recorded', async () => {
      await createJob(120);
      let recorded = 0;
      const record = jobStore.recordItemResult.bind(jobStore);
      vi.spyOn(jobStore, 'recordItemResult').mockImplementation(
        async (...args) => {
          const job = await record(...args);
          recorded += 1;
          return job;
        },
      );
      const delivery = fakeDelivery(batchMessage({ items: items(120) }));
      let recordedAtAck = -1;
      delivery.ack.mockImplementation(() => {
        recordedAtAck = recorded;
      });

      await consumer.handle(delivery);

      expect(recordedAtAck).toBe(120);
    });

    it('processes at most 50 invitations concurrently, one chunk after another', async () => {
      await createJob(120);
      const gate = new Gate();
      createAndSend.mockImplementation(async (input) => {
        await gate.pass();
        return invitationFor(input);
      });
      const delivery = fakeDelivery(batchMessage({ items: items(120) }));

      const handling = consumer.handle(delivery);
      for (const [chunkSize, startedSoFar] of [
        [50, 50],
        [50, 100],
        [20, 120],
      ] as const) {
        await gate.waitForWaiting(chunkSize);
        await flushMicrotasks();
        // Exactly this chunk is in flight; the next one has not started.
        expect(gate.waiting).toBe(chunkSize);
        expect(gate.arrivals).toBe(startedSoFar);
        expect(delivery.ack).not.toHaveBeenCalled();
        gate.releaseAll();
      }
      await handling;

      expect(gate.maxWaiting).toBe(50);
      expect(delivery.ack).toHaveBeenCalledTimes(1);
    });

    it('maps item indices using the message startIndex', async () => {
      await createJob(60);
      createAndSend.mockRejectedValueOnce(
        new ValidationError('Either email or phoneNumber must be provided'),
      );

      await consumer.handle(
        fakeDelivery(
          batchMessage({
            batchIndex: 1,
            totalBatches: 2,
            startIndex: 50,
            items: items(10, 50),
          }),
        ),
      );

      const job = await jobStore.findById('blk_1');
      expect(job?.failures).toEqual([
        {
          index: 50,
          status: 'FAILED',
          error: 'Either email or phoneNumber must be provided',
        },
      ]);
      expect(await jobStore.isItemProcessed('blk_1', 59)).toBe(true);
      expect(await jobStore.isItemProcessed('blk_1', 0)).toBe(false);
    });
  });

  describe('item-level failures (recorded, message still acked)', () => {
    it('records validation errors and undeliverable invitations as failures', async () => {
      await createJob(3);
      createAndSend
        .mockImplementationOnce(async (input) => invitationFor(input))
        .mockRejectedValueOnce(
          new ValidationError('Invitation metadata requires inviterId'),
        )
        .mockImplementationOnce(async (input) =>
          invitationFor(input, InvitationStatus.FAILED),
        );
      const delivery = fakeDelivery(batchMessage());

      await consumer.handle(delivery);

      expect(delivery.ack).toHaveBeenCalledTimes(1);
      const job = await jobStore.findById('blk_1');
      expect(job).toMatchObject({
        status: BulkInvitationJobStatus.COMPLETED_WITH_ERRORS,
        succeededItems: 1,
        failedItems: 2,
      });
      expect(job?.failures).toEqual([
        {
          index: 1,
          status: 'FAILED',
          error: 'Invitation metadata requires inviterId',
        },
        {
          index: 2,
          status: 'FAILED',
          invitationId: 'inv_user2@example.com',
          error:
            'Delivery failed on all requested channels (see invitation delivery logs)',
        },
      ]);
    });

    it('handles non-Error rejections', async () => {
      await createJob(3);
      createAndSend.mockRejectedValueOnce('weird failure');

      await consumer.handle(fakeDelivery(batchMessage()));

      const job = await jobStore.findById('blk_1');
      expect(job?.failures[0]?.error).toBe('weird failure');
    });
  });

  describe('poison messages (dead-lettered, never processed)', () => {
    it.each([
      ['invalid JSON', '{not json'],
      ['non-object JSON', '42'],
      ['unsupported version', { ...batchMessage(), version: 2 }],
      ['missing bulkId', { ...batchMessage(), bulkId: '' }],
      ['negative startIndex', { ...batchMessage(), startIndex: -1 }],
      ['fractional batchIndex', { ...batchMessage(), batchIndex: 0.5 }],
      ['missing totalBatches', { ...batchMessage(), totalBatches: undefined }],
      ['empty items', { ...batchMessage(), items: [] }],
      ['non-object item', { ...batchMessage(), items: [null] }],
      ['too many items', { ...batchMessage(), items: items(5001) }],
    ])('dead-letters %s', async (_label, body) => {
      await createJob(3);
      const delivery = fakeDelivery(body);

      await consumer.handle(delivery);

      expect(delivery.nack).toHaveBeenCalledExactlyOnceWith({ requeue: false });
      expect(delivery.ack).not.toHaveBeenCalled();
      expect(createAndSend).not.toHaveBeenCalled();
    });

    it('dead-letters batches for an unknown bulk job', async () => {
      const delivery = fakeDelivery(batchMessage({ bulkId: 'blk_unknown' }));

      await consumer.handle(delivery);

      expect(delivery.nack).toHaveBeenCalledExactlyOnceWith({ requeue: false });
      expect(createAndSend).not.toHaveBeenCalled();
    });
  });

  it('acks without processing batches of a job that failed to enqueue', async () => {
    await createJob(3);
    await jobStore.markFailed('blk_1', 'publish failed');
    const delivery = fakeDelivery(batchMessage());

    await consumer.handle(delivery);

    expect(delivery.ack).toHaveBeenCalledTimes(1);
    expect(createAndSend).not.toHaveBeenCalled();
  });

  describe('redelivery & infrastructure failures', () => {
    it('skips items already processed when a message is redelivered', async () => {
      await createJob(3);
      await jobStore.recordItemResult('blk_1', { index: 0, status: 'SENT' });
      await jobStore.recordItemResult('blk_1', { index: 2, status: 'SENT' });
      const delivery = fakeDelivery(batchMessage(), true);

      await consumer.handle(delivery);

      expect(createAndSend).toHaveBeenCalledTimes(1);
      expect(createAndSend.mock.calls[0]?.[0].recipient.email).toBe(
        'user1@example.com',
      );
      expect(delivery.ack).toHaveBeenCalledTimes(1);
      expect((await jobStore.findById('blk_1'))?.status).toBe(
        BulkInvitationJobStatus.COMPLETED,
      );
    });

    it('requeues once when the job store fails, after in-flight items settle', async () => {
      await createJob(3);
      const record = vi.spyOn(jobStore, 'recordItemResult');
      record.mockRejectedValueOnce(new Error('store unavailable'));
      const gate = new Gate();
      createAndSend.mockImplementation(async (input) => {
        await gate.pass();
        return invitationFor(input);
      });
      const delivery = fakeDelivery(batchMessage());

      const handling = consumer.handle(delivery);
      await gate.waitForWaiting(3);
      gate.releaseOne(); // item 0 finishes, and recording it fails
      await flushMicrotasks();
      // Items 1 and 2 are still running: the message must not be settled yet.
      expect(delivery.nack).not.toHaveBeenCalled();

      gate.releaseAll();
      await handling;

      expect(delivery.nack).toHaveBeenCalledExactlyOnceWith({ requeue: true });
      expect(delivery.ack).not.toHaveBeenCalled();
      // The two successfully recorded items will be skipped on redelivery.
      expect((await jobStore.findById('blk_1'))?.processedItems).toBe(2);
    });

    it('dead-letters when the job store fails again on a redelivered message', async () => {
      await createJob(3);
      vi.spyOn(jobStore, 'findById').mockRejectedValueOnce(
        new Error('store unavailable'),
      );
      const delivery = fakeDelivery(batchMessage(), true);

      await consumer.handle(delivery);

      expect(delivery.nack).toHaveBeenCalledExactlyOnceWith({ requeue: false });
      expect(createAndSend).not.toHaveBeenCalled();
    });

    it('stops processing later chunks once a chunk fails', async () => {
      await createJob(120);
      const record = vi.spyOn(jobStore, 'recordItemResult');
      record.mockRejectedValueOnce(new Error('store unavailable'));
      const delivery = fakeDelivery(batchMessage({ items: items(120) }));

      await consumer.handle(delivery);

      expect(createAndSend).toHaveBeenCalledTimes(50);
      expect(delivery.nack).toHaveBeenCalledExactlyOnceWith({ requeue: true });
    });
  });

  describe('lifecycle', () => {
    it('subscribes to the queue with the configured prefetch and unsubscribes on stop', async () => {
      const cancel = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      const broker = unusedBroker();
      const consume = vi
        .fn<IMessageBroker['consume']>()
        .mockResolvedValue({ cancel });
      consumer = buildConsumer({ ...broker, consume });

      await consumer.start();
      await consumer.start(); // idempotent

      expect(consume).toHaveBeenCalledTimes(1);
      expect(consume).toHaveBeenCalledWith(
        'bulk-invitations',
        expect.any(Function),
        {
          prefetch: 2,
        },
      );

      await createJob(3);
      const handler = consume.mock.calls[0]?.[1];
      const delivery = fakeDelivery(batchMessage());
      await handler?.(delivery);
      expect(delivery.ack).toHaveBeenCalledTimes(1);

      await consumer.stop();
      await consumer.stop(); // safe to call twice
      expect(cancel).toHaveBeenCalledTimes(1);
    });
  });
});
