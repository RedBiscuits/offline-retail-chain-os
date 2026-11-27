import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelModel, ConfirmChannel } from 'amqplib';
import {
  AmqpMessageBroker,
  deadLetterQueueName,
  type AmqpConnectFn,
} from '../../src/messaging/amqp-message-broker.js';
import type { BrokerDelivery } from '../../src/messaging/message-broker.interface.js';
import { silentLogger, type Logger } from '../../src/utils/logger.js';
import {
  createFakeRabbitMq,
  type FakeRabbitMq,
} from '../helpers/fake-rabbitmq.js';
import { Gate, deferred, flushMicrotasks } from '../helpers/sync.js';

const QUEUE = 'bulk-invitations';

describe('AmqpMessageBroker (against fake RabbitMQ)', () => {
  let rabbit: FakeRabbitMq;
  let broker: AmqpMessageBroker;
  let logger: Logger;

  beforeEach(async () => {
    rabbit = await createFakeRabbitMq();
    logger = {
      ...silentLogger,
      warn: vi.fn<Logger['warn']>(),
      error: vi.fn<Logger['error']>(),
    };
    broker = await AmqpMessageBroker.connect({
      url: 'amqp://unused',
      queues: [QUEUE],
      logger,
      connectFn: rabbit.connectFn,
    });
  });

  afterEach(async () => {
    await broker.close().catch(() => {});
    await rabbit.dispose();
  });

  it('declares durable queue with a dead-letter queue via the default exchange', async () => {
    const publishChannel = rabbit.channels[0];
    expect(publishChannel).toBeDefined();

    await expect(rabbit.queueStats(QUEUE)).resolves.toBeDefined();
    await expect(rabbit.queueStats(`${QUEUE}.dlq`)).resolves.toBeDefined();
    expect(deadLetterQueueName(QUEUE)).toBe('bulk-invitations.dlq');
  });

  it('passes dead-letter arguments when asserting the queue', async () => {
    const inspectRabbit = await createFakeRabbitMq();
    const assertCalls: unknown[][] = [];
    // Wrap setup so every confirm channel records its assertQueue calls.
    const recordingConnect: AmqpConnectFn = (url, options) => {
      const setup = options.recovery.setup as (
        m: ChannelModel,
      ) => Promise<void>;
      return inspectRabbit.connectFn(url, {
        recovery: {
          ...options.recovery,
          setup: async (model: ChannelModel) => {
            const create = model.createConfirmChannel.bind(model);
            model.createConfirmChannel = async (
              ...args
            ): Promise<ConfirmChannel> => {
              const channel = await create(...args);
              const assertQueue = channel.assertQueue.bind(channel);
              channel.assertQueue = (
                ...queueArgs
              ): ReturnType<typeof assertQueue> => {
                assertCalls.push(queueArgs);
                return assertQueue(...queueArgs);
              };
              return channel;
            };
            await setup(model);
          },
        },
      });
    };

    const inspected = await AmqpMessageBroker.connect({
      url: 'amqp://unused',
      queues: [QUEUE],
      logger: silentLogger,
      connectFn: recordingConnect,
    });

    expect(assertCalls).toEqual([
      ['bulk-invitations.dlq', { durable: true }],
      [
        'bulk-invitations',
        {
          durable: true,
          deadLetterExchange: '',
          deadLetterRoutingKey: 'bulk-invitations.dlq',
        },
      ],
    ]);
    await inspected.close();
    await inspectRabbit.dispose();
  });

  it('publishes persistent messages and delivers them to a consumer that acks', async () => {
    const received: {
      body: string;
      messageId?: string;
      redelivered: boolean;
    }[] = [];
    await broker.consume(
      QUEUE,
      async (delivery) => {
        received.push({
          body: delivery.body.toString(),
          messageId: delivery.messageId,
          redelivered: delivery.redelivered,
        });
        delivery.ack();
      },
      { prefetch: 1 },
    );

    await broker.publish(QUEUE, Buffer.from('{"hello":"world"}'), {
      messageId: 'msg-1',
    });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual({
      body: '{"hello":"world"}',
      messageId: 'msg-1',
      redelivered: false,
    });
    await vi.waitFor(async () =>
      expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0),
    );
  });

  it('never exceeds prefetch in-flight deliveries', async () => {
    const gate = new Gate();
    await broker.consume(
      QUEUE,
      async (delivery) => {
        await gate.pass();
        delivery.ack();
      },
      { prefetch: 3 },
    );

    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        broker.publish(QUEUE, Buffer.from(String(i))),
      ),
    );

    // Release deliveries in waves; the broker may only ever hand out 3 unacked.
    for (let released = 0; released < 12; released += 3) {
      await gate.waitForWaiting(3);
      gate.releaseAll();
    }

    expect(gate.arrivals).toBe(12);
    expect(gate.maxWaiting).toBe(3);
  });

  // Note: these tests publish before subscribing.
  // @onify/fake-amqplib fails a pending publisher confirm whenever *any*
  // consumer nacks in the meantime; real RabbitMQ only nacks publishes on
  // internal broker errors.
  it('redelivers a requeued message flagged as redelivered', async () => {
    await broker.publish(QUEUE, Buffer.from('retry-me'));
    const flags: boolean[] = [];
    await broker.consume(
      QUEUE,
      async (delivery) => {
        flags.push(delivery.redelivered);
        if (!delivery.redelivered) delivery.nack({ requeue: true });
        else delivery.ack();
      },
      { prefetch: 1 },
    );

    await vi.waitFor(() => expect(flags).toEqual([false, true]));
  });

  it('removes a dead-lettered (nack without requeue) message from the queue', async () => {
    await broker.publish(QUEUE, Buffer.from('poison'));
    const received: string[] = [];
    const sentinelSeen = deferred();
    await broker.consume(
      QUEUE,
      async (delivery) => {
        const body = delivery.body.toString();
        received.push(body);
        if (body === 'poison') {
          delivery.nack({ requeue: false });
        } else {
          delivery.ack();
          sentinelSeen.resolve();
        }
      },
      { prefetch: 1 },
    );
    await vi.waitFor(() => expect(received).toEqual(['poison']));

    // With prefetch 1 and FIFO delivery, a requeued poison message would be
    // delivered again before this sentinel.
    await broker.publish(QUEUE, Buffer.from('sentinel'));
    await sentinelSeen.promise;

    expect(received).toEqual(['poison', 'sentinel']);
    expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0);
  });

  it('ignores duplicate settlement instead of crashing the channel', async () => {
    const bodies: string[] = [];
    await broker.consume(
      QUEUE,
      async (delivery) => {
        bodies.push(delivery.body.toString());
        delivery.ack();
        delivery.ack();
        delivery.nack({ requeue: true });
      },
      { prefetch: 1 },
    );

    await broker.publish(QUEUE, Buffer.from('one'));
    await broker.publish(QUEUE, Buffer.from('two'));

    await vi.waitFor(() => expect(bodies).toEqual(['one', 'two']));
    expect(logger.warn).toHaveBeenCalledWith(
      'Ignoring duplicate settlement of delivery',
      expect.anything(),
    );
    expect(rabbit.connectCount()).toBe(1);
  });

  it('nacks with requeue when a handler throws, then dead-letters on redelivery', async () => {
    await broker.publish(QUEUE, Buffer.from('explodes'));
    const flags: boolean[] = [];
    await broker.consume(
      QUEUE,
      async (delivery) => {
        flags.push(delivery.redelivered);
        throw new Error('boom');
      },
      { prefetch: 1 },
    );

    await vi.waitFor(() => expect(flags).toEqual([false, true]));
    await vi.waitFor(async () =>
      expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0),
    );
    expect(logger.error).toHaveBeenCalledWith(
      'Unhandled error in message handler',
      expect.objectContaining({ error: 'boom' }),
    );
  });

  it('cancel() waits for in-flight handlers to finish and ack', async () => {
    const gate = new Gate();
    const events: string[] = [];
    const subscription = await broker.consume(
      QUEUE,
      async (delivery) => {
        await gate.pass();
        delivery.ack();
        events.push('acked');
      },
      { prefetch: 1 },
    );
    await broker.publish(QUEUE, Buffer.from('slow'));
    await gate.waitForWaiting(1);

    const cancelling = subscription
      .cancel()
      .then(() => events.push('cancel resolved'));
    await flushMicrotasks();
    expect(events).toEqual([]); // still waiting for the handler

    gate.open();
    await cancelling;

    expect(events).toEqual(['acked', 'cancel resolved']);
    expect((await rabbit.queueStats(QUEUE)).messageCount).toBe(0);
  });

  it('stops delivering after cancel()', async () => {
    const received: string[] = [];
    const subscription = await broker.consume(
      QUEUE,
      async (delivery) => {
        received.push(delivery.body.toString());
        delivery.ack();
      },
      { prefetch: 1 },
    );
    await subscription.cancel();

    await broker.publish(QUEUE, Buffer.from('after-cancel'));

    // Confirmed, sitting in the queue, with nobody subscribed to take it.
    expect(await rabbit.queueStats(QUEUE)).toEqual({
      messageCount: 1,
      consumerCount: 0,
    });
    expect(received).toEqual([]);
  });

  it('re-registers consumers after a dropped connection and redelivers unacked messages', async () => {
    const deliveries: { body: string; redelivered: boolean }[] = [];
    const firstDelivery = deferred();
    await broker.consume(
      QUEUE,
      async (delivery: BrokerDelivery) => {
        deliveries.push({
          body: delivery.body.toString(),
          redelivered: delivery.redelivered,
        });
        if (!delivery.redelivered) {
          // Simulate a crash mid-processing: never ack the first delivery.
          firstDelivery.resolve();
          return;
        }
        delivery.ack();
      },
      { prefetch: 1 },
    );

    await broker.publish(QUEUE, Buffer.from('in-flight'));
    await firstDelivery.promise;

    await rabbit.dropConnection();
    await vi.waitFor(() => expect(rabbit.connectCount()).toBe(2));

    await vi.waitFor(() =>
      expect(deliveries).toEqual([
        { body: 'in-flight', redelivered: false },
        { body: 'in-flight', redelivered: true },
      ]),
    );

    // Publishing works on the recovered connection.
    await broker.publish(QUEUE, Buffer.from('after-reconnect'));
    await vi.waitFor(() => expect(deliveries).toHaveLength(3));
    expect(deliveries[2]?.body).toBe('after-reconnect');
  });

  it('recycles the connection when a consumer channel dies unexpectedly', async () => {
    const received: string[] = [];
    await broker.consume(
      QUEUE,
      async (delivery) => {
        received.push(delivery.body.toString());
        delivery.ack();
      },
      { prefetch: 1 },
    );
    const consumerChannel = rabbit.channels[1];
    expect(consumerChannel).toBeDefined();

    await consumerChannel?.close();
    await vi.waitFor(() => expect(rabbit.connectCount()).toBe(2));

    await broker.publish(QUEUE, Buffer.from('still-consumed'));
    await vi.waitFor(() => expect(received).toEqual(['still-consumed']));
  });

  it('rejects publish after the broker is closed', async () => {
    await broker.close();

    await expect(broker.publish(QUEUE, Buffer.from('late'))).rejects.toThrow(
      'RabbitMQ is not connected',
    );
  });
});
