import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Channel, ChannelModel, ConfirmChannel } from 'amqplib';
import {
  connect as fakeConnect,
  type FakeAmqplibConnection,
} from '@onify/fake-amqplib';
import type {
  AmqpConnectFn,
  RecoveringConnection,
} from '../../src/messaging/amqp-message-broker.js';

export interface FakeRabbitMq {
  /** Drop-in for amqplib's recovering `connect`, backed by @onify/fake-amqplib. */
  readonly connectFn: AmqpConnectFn;
  /** Every channel the broker under test has opened, in creation order. */
  readonly channels: Channel[];
  /** Number of successful (re)connections, i.e. `setup` invocations. */
  connectCount(): number;
  /** Simulates the broker dropping the connection; recovery reconnects. */
  dropConnection(): Promise<void>;
  queueStats(
    queue: string,
  ): Promise<{ messageCount: number; consumerCount: number }>;
  /** Publishes directly to a queue, bypassing the broker under test. */
  sendRaw(queue: string, body: Buffer | string): Promise<void>;
  dispose(): Promise<void>;
}

/**
 * @onify/fake-amqplib fakes the amqplib 0.x API: its `connectWithRecovery*`
 * helpers ignore `recovery` entirely. This shim adds the amqplib 2.x recovery
 * contract the broker relies on: `setup(model)` runs on every (re)connect and
 * a dropped connection is re-established automatically.
 *
 * The fake only shares broker state between connections that are open at the
 * same time, so a "keeper" connection holds the state (queues, messages)
 * across reconnects, as a real RabbitMQ server would.
 */
export async function createFakeRabbitMq(): Promise<FakeRabbitMq> {
  const url = `amqp://fake-rabbitmq-${randomUUID()}`;
  const keeper = await fakeConnect(url);
  const channels: Channel[] = [];
  let current: FakeAmqplibConnection | null = null;
  let connects = 0;
  let stopped = false;

  // The URL requested by the code under test is ignored: every connection
  // goes to this shim's isolated fake broker.
  const connectFn: AmqpConnectFn = async (_requestedUrl, { recovery }) => {
    const events = new EventEmitter();
    const setup = recovery.setup as
      | ((model: ChannelModel) => Promise<void>)
      | null;

    const open = async (): Promise<void> => {
      const model = await fakeConnect(url);
      trackChannels(model, channels);
      await setup?.(model);
      current = model;
      connects += 1;
      model.once('close', () => {
        if (current === model) current = null;
        if (stopped) return;
        events.emit('disconnect', new Error('Connection closed'));
        setImmediate(() => void open());
      });
      events.emit('connect', model);
    };

    await open();
    const connection: RecoveringConnection = Object.assign(events, {
      close: async (): Promise<void> => {
        stopped = true;
        await current?.close();
      },
    });
    return connection;
  };

  return {
    connectFn,
    channels,
    connectCount: () => connects,
    dropConnection: async () => {
      await current?.close();
    },
    queueStats: async (queue) => {
      const channel = await keeper.createChannel();
      try {
        const { messageCount, consumerCount } = await channel.checkQueue(queue);
        return { messageCount, consumerCount };
      } finally {
        await channel.close();
      }
    },
    sendRaw: async (queue, body) => {
      const channel = await keeper.createChannel();
      channel.sendToQueue(
        queue,
        Buffer.isBuffer(body) ? body : Buffer.from(body),
      );
      await channel.close();
    },
    dispose: async () => {
      stopped = true;
      await current?.close().catch(() => {});
      await keeper.close().catch(() => {});
    },
  };
}

function trackChannels(model: ChannelModel, channels: Channel[]): void {
  const createChannel = model.createChannel.bind(model);
  const createConfirmChannel = model.createConfirmChannel.bind(model);
  model.createChannel = async (...args): Promise<Channel> => {
    const channel = await createChannel(...args);
    channels.push(channel);
    return channel;
  };
  model.createConfirmChannel = async (...args): Promise<ConfirmChannel> => {
    const channel = await createConfirmChannel(...args);
    channels.push(channel);
    return channel;
  };
}
