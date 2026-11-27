import {
  connect as amqpConnect,
  type Channel,
  type ChannelModel,
  type ConfirmChannel,
  type ConsumeMessage,
  type RecoveringChannelModel,
  type RecoveryOptions,
} from 'amqplib';
import { consoleLogger, type Logger } from '../utils/logger.js';
import type {
  BrokerDelivery,
  ConsumeOptions,
  ConsumerSubscription,
  DeliveryHandler,
  IMessageBroker,
  PublishOptions,
} from './message-broker.interface.js';

/** The subset of amqplib's `RecoveringChannelModel` the broker depends on. */
export interface RecoveringConnection {
  on(
    event: 'error' | 'disconnect' | 'reconnect-failed',
    listener: (err: Error) => void,
  ): unknown;
  close(): Promise<void>;
}

export type AmqpConnectFn = (
  url: string,
  options: { recovery: RecoveryOptions },
) => Promise<RecoveringConnection>;

export interface AmqpMessageBrokerOptions {
  readonly url: string;
  /** Queues to declare (each with a `<queue>.dlq` dead-letter queue) on every connect. */
  readonly queues: readonly string[];
  /** Connection retries at startup before `connect()` rejects. Default: 5. */
  readonly initialConnectRetries?: number;
  readonly logger?: Logger;
  /** Override for tests; defaults to amqplib's `connect`. */
  readonly connectFn?: AmqpConnectFn;
}

interface ConsumerRegistration {
  readonly queue: string;
  readonly handler: DeliveryHandler;
  readonly prefetch: number;
  readonly inFlight: Set<Promise<void>>;
  channel: Channel | null;
  consumerTag: string | null;
}

export function deadLetterQueueName(queue: string): string {
  return `${queue}.dlq`;
}

const defaultConnect: AmqpConnectFn = (url, options) =>
  amqpConnect(url, options) satisfies Promise<RecoveringChannelModel>;

/**
 * RabbitMQ implementation of {@link IMessageBroker} built on amqplib's
 * automatic connection recovery. Topology, the publisher confirm channel and
 * every registered consumer are (re)created in the recovery `setup` hook, so
 * they survive reconnects. Unacknowledged messages from a lost connection are
 * redelivered by RabbitMQ with `redelivered = true`.
 */
export class AmqpMessageBroker implements IMessageBroker {
  private readonly options: AmqpMessageBrokerOptions;
  private readonly logger: Logger;
  private readonly consumers = new Set<ConsumerRegistration>();
  private readonly intentionallyClosed = new WeakSet<Channel>();
  private connection: RecoveringConnection | null = null;
  private model: ChannelModel | null = null;
  private publishChannel: ConfirmChannel | null = null;
  private closing = false;
  private closed: Promise<void> | null = null;

  private constructor(options: AmqpMessageBrokerOptions) {
    this.options = options;
    this.logger = options.logger ?? consoleLogger;
  }

  /** Connects (retrying per `initialConnectRetries`) and declares topology. */
  public static async connect(
    options: AmqpMessageBrokerOptions,
  ): Promise<AmqpMessageBroker> {
    const broker = new AmqpMessageBroker(options);
    const connectFn = options.connectFn ?? defaultConnect;

    const connection = await connectFn(options.url, {
      recovery: {
        initialMaxRetries: options.initialConnectRetries ?? 5,
        maxRetries: Infinity,
        setup: (model: ChannelModel) => broker.onConnected(model),
      },
    });
    broker.connection = connection;

    // Without an 'error' listener, EventEmitter would crash the process.
    connection.on('error', (err: Error) =>
      broker.logger.error('RabbitMQ connection error', { error: err.message }),
    );
    connection.on('disconnect', (err: Error) =>
      broker.logger.warn('RabbitMQ disconnected; reconnecting', {
        error: err.message,
      }),
    );
    connection.on('reconnect-failed', (err: Error) =>
      broker.logger.error('RabbitMQ reconnection abandoned', {
        error: err.message,
      }),
    );

    return broker;
  }

  public async publish(
    queue: string,
    body: Buffer,
    options: PublishOptions = {},
  ): Promise<void> {
    const channel = this.publishChannel;
    if (!channel) {
      throw new Error('RabbitMQ is not connected');
    }

    await new Promise<void>((resolve, reject) => {
      // The confirm callback always fires: ack, broker nack, or channel close.
      channel.sendToQueue(
        queue,
        body,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: options.messageId,
        },
        (err: unknown) => (err ? reject(toError(err)) : resolve()),
      );
    });
  }

  public async consume(
    queue: string,
    handler: DeliveryHandler,
    options: ConsumeOptions,
  ): Promise<ConsumerSubscription> {
    const registration: ConsumerRegistration = {
      queue,
      handler,
      prefetch: options.prefetch,
      inFlight: new Set(),
      channel: null,
      consumerTag: null,
    };
    this.consumers.add(registration);

    if (this.model) {
      await this.startConsumer(this.model, registration);
    }

    return { cancel: () => this.stopConsumer(registration) };
  }

  /** Stops consumers (letting in-flight handlers finish) and closes the connection. Idempotent. */
  public close(): Promise<void> {
    this.closed ??= (async (): Promise<void> => {
      this.closing = true;
      await Promise.all(
        [...this.consumers].map((registration) =>
          this.stopConsumer(registration),
        ),
      );
      await this.connection?.close();
      this.model = null;
      this.publishChannel = null;
    })();
    return this.closed;
  }

  /** amqplib recovery `setup` hook: runs after every successful (re)connect. */
  private async onConnected(model: ChannelModel): Promise<void> {
    const publishChannel = await model.createConfirmChannel();
    this.watchChannel(model, publishChannel);

    for (const queue of this.options.queues) {
      const dlq = deadLetterQueueName(queue);
      await publishChannel.assertQueue(dlq, { durable: true });
      await publishChannel.assertQueue(queue, {
        durable: true,
        deadLetterExchange: '',
        deadLetterRoutingKey: dlq,
      });
    }

    for (const registration of this.consumers) {
      await this.startConsumer(model, registration);
    }

    model.on('close', () => {
      if (this.model === model) {
        this.model = null;
        this.publishChannel = null;
      }
    });
    this.publishChannel = publishChannel;
    this.model = model;
    this.logger.info('RabbitMQ connected', {
      queues: this.options.queues,
      consumers: this.consumers.size,
    });
  }

  private async startConsumer(
    model: ChannelModel,
    registration: ConsumerRegistration,
  ): Promise<void> {
    const channel = await model.createChannel();
    this.watchChannel(model, channel);
    await channel.prefetch(registration.prefetch);

    const { consumerTag } = await channel.consume(
      registration.queue,
      (message: ConsumeMessage | null) => {
        if (!message) {
          // Server-side cancel (e.g. queue deleted): recycle to re-subscribe.
          this.logger.warn('RabbitMQ cancelled consumer', {
            queue: registration.queue,
          });
          this.recycleConnection(model);
          return;
        }
        this.dispatch(channel, registration, message);
      },
      { noAck: false },
    );

    registration.channel = channel;
    registration.consumerTag = consumerTag;
  }

  private dispatch(
    channel: Channel,
    registration: ConsumerRegistration,
    message: ConsumeMessage,
  ): void {
    const delivery = this.toDelivery(channel, message);
    const task = registration
      .handler(delivery)
      .catch((err: unknown) => {
        // Safety net: handlers are expected to settle deliveries themselves.
        this.logger.error('Unhandled error in message handler', {
          queue: registration.queue,
          error: toError(err).message,
        });
        delivery.nack({ requeue: !delivery.redelivered });
      })
      .finally(() => registration.inFlight.delete(task));
    registration.inFlight.add(task);
  }

  private toDelivery(
    channel: Channel,
    message: ConsumeMessage,
  ): BrokerDelivery {
    let settled = false;
    const settle = (action: () => void, outcome: string): void => {
      if (settled) {
        // A second ack/nack for the same tag makes RabbitMQ close the channel.
        this.logger.warn('Ignoring duplicate settlement of delivery', {
          outcome,
        });
        return;
      }
      settled = true;
      try {
        action();
      } catch (err) {
        // Channel already closed: RabbitMQ will redeliver the message.
        this.logger.warn('Could not settle delivery; it will be redelivered', {
          outcome,
          error: toError(err).message,
        });
      }
    };

    return {
      body: message.content,
      redelivered: message.fields.redelivered === true,
      messageId: message.properties.messageId as string | undefined,
      ack: () => settle(() => channel.ack(message), 'ack'),
      nack: ({ requeue }) =>
        settle(
          () => channel.nack(message, false, requeue),
          requeue ? 'requeue' : 'dead-letter',
        ),
    };
  }

  private async stopConsumer(
    registration: ConsumerRegistration,
  ): Promise<void> {
    this.consumers.delete(registration);
    const { channel, consumerTag } = registration;
    registration.channel = null;
    registration.consumerTag = null;

    if (channel) {
      this.intentionallyClosed.add(channel);
      if (consumerTag) {
        await channel.cancel(consumerTag).catch(() => {});
      }
    }

    // Let in-flight handlers finish (and ack) before closing their channel.
    await Promise.allSettled(registration.inFlight);
    await channel?.close().catch(() => {});
  }

  private watchChannel(model: ChannelModel, channel: Channel): void {
    channel.on('error', (err: Error) =>
      this.logger.error('RabbitMQ channel error', { error: err.message }),
    );
    channel.on('close', () => {
      if (this.closing || this.intentionallyClosed.has(channel)) return;
      // A channel died while its connection lives on (e.g. a protocol error).
      // Recycling the connection lets recovery rebuild every channel/consumer.
      this.recycleConnection(model);
    });
  }

  private recycleConnection(model: ChannelModel): void {
    if (this.closing || this.model !== model) return;
    this.logger.warn('Recycling RabbitMQ connection after channel loss');
    model.close().catch(() => {});
  }
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}
