/**
 * A message delivered to a consumer. The handler owns the outcome and must
 * settle it exactly once via `ack()` or `nack()`; extra calls are ignored.
 */
export interface BrokerDelivery {
  readonly body: Buffer;
  /** True when the broker has delivered this message before (e.g. after a crash or requeue). */
  readonly redelivered: boolean;
  readonly messageId?: string;
  ack(): void;
  /** `requeue: false` routes the message to the queue's dead-letter queue. */
  nack(options: { readonly requeue: boolean }): void;
}

export type DeliveryHandler = (delivery: BrokerDelivery) => Promise<void>;

export interface ConsumeOptions {
  /** Maximum unacknowledged deliveries in flight for this consumer. */
  readonly prefetch: number;
}

export interface ConsumerSubscription {
  /** Stops new deliveries and resolves once in-flight handlers have settled. */
  cancel(): Promise<void>;
}

export interface PublishOptions {
  readonly messageId?: string;
}

export interface IMessageBroker {
  /** Resolves once the broker has durably accepted the message. */
  publish(queue: string, body: Buffer, options?: PublishOptions): Promise<void>;
  consume(
    queue: string,
    handler: DeliveryHandler,
    options: ConsumeOptions,
  ): Promise<ConsumerSubscription>;
  close(): Promise<void>;
}
