import type {
  BrokerDelivery,
  ConsumerSubscription,
  IMessageBroker,
} from '../messaging/message-broker.interface.js';
import type { InvitationService } from '../services/InvitationService.js';
import type { IBulkInvitationJobStore } from '../storage/bulk-invitation-job-store.js';
import {
  BulkInvitationJobStatus,
  type BulkInvitationBatchMessage,
  type BulkInvitationItemResult,
} from '../types/bulk-invitation.types.js';
import {
  InvitationStatus,
  type CreateInvitationInput,
} from '../types/invitation.types.js';
import { consoleLogger, type Logger } from '../utils/logger.js';

export interface BulkInvitationConsumerOptions {
  readonly queue: string;
  /** Invitations processed concurrently; the next chunk starts when one completes. */
  readonly batchSize: number;
  /** Batch messages processed concurrently (broker prefetch). */
  readonly prefetch: number;
  /** Upper bound on items accepted in one message. */
  readonly maxItemsPerMessage: number;
}

interface PendingItem {
  readonly index: number;
  readonly input: CreateInvitationInput;
}

type ParseResult =
  | { readonly ok: true; readonly message: BulkInvitationBatchMessage }
  | { readonly ok: false; readonly error: string };

/**
 * Consumes batch messages from the bulk invitations queue.
 *
 * Delivery semantics:
 *  - ack: every item in the message was processed (item-level failures such
 *    as invalid recipients are recorded on the job, not retried).
 *  - dead-letter: malformed message or unknown job (cannot succeed on retry).
 *  - requeue once, then dead-letter: unexpected infrastructure errors.
 * Redelivered messages skip items already recorded on the job.
 */
export class BulkInvitationConsumer {
  private readonly broker: IMessageBroker;
  private readonly invitationService: Pick<InvitationService, 'createAndSend'>;
  private readonly jobStore: IBulkInvitationJobStore;
  private readonly options: BulkInvitationConsumerOptions;
  private readonly logger: Logger;
  private subscription: ConsumerSubscription | null = null;

  constructor(
    broker: IMessageBroker,
    invitationService: Pick<InvitationService, 'createAndSend'>,
    jobStore: IBulkInvitationJobStore,
    options: BulkInvitationConsumerOptions,
    logger: Logger = consoleLogger,
  ) {
    this.broker = broker;
    this.invitationService = invitationService;
    this.jobStore = jobStore;
    this.options = options;
    this.logger = logger;
  }

  public async start(): Promise<void> {
    if (this.subscription) return;
    this.subscription = await this.broker.consume(
      this.options.queue,
      (delivery) => this.handle(delivery),
      { prefetch: this.options.prefetch },
    );
  }

  /** Stops consuming and waits for in-flight batches to finish and ack. */
  public async stop(): Promise<void> {
    const subscription = this.subscription;
    this.subscription = null;
    await subscription?.cancel();
  }

  public async handle(delivery: BrokerDelivery): Promise<void> {
    const parsed = this.parse(delivery.body);
    if (!parsed.ok) {
      this.logger.error('Dead-lettering malformed bulk invitation message', {
        messageId: delivery.messageId,
        error: parsed.error,
      });
      delivery.nack({ requeue: false });
      return;
    }

    const { message } = parsed;
    const context = {
      bulkId: message.bulkId,
      batch: `${message.batchIndex + 1}/${message.totalBatches}`,
    };

    try {
      const job = await this.jobStore.findById(message.bulkId);
      if (!job) {
        this.logger.error('Dead-lettering batch for unknown bulk job', context);
        delivery.nack({ requeue: false });
        return;
      }
      if (job.status === BulkInvitationJobStatus.FAILED) {
        this.logger.warn(
          'Skipping batch of a bulk job that failed to enqueue',
          context,
        );
        delivery.ack();
        return;
      }

      const pending = await this.pendingItems(message);
      const skipped = message.items.length - pending.length;
      if (skipped > 0) {
        this.logger.info('Skipping already-processed items on redelivery', {
          ...context,
          skipped,
        });
      }

      for (let i = 0; i < pending.length; i += this.options.batchSize) {
        const chunk = pending.slice(i, i + this.options.batchSize);
        // allSettled: never settle the delivery while items are still running.
        const outcomes = await Promise.allSettled(
          chunk.map((item) => this.processItem(message.bulkId, item)),
        );
        const failure = outcomes.find((o) => o.status === 'rejected');
        if (failure) {
          throw failure.reason;
        }
      }

      delivery.ack();
    } catch (err) {
      const requeue = !delivery.redelivered;
      this.logger.error(
        requeue
          ? 'Bulk invitation batch failed; requeueing for one retry'
          : 'Bulk invitation batch failed again; dead-lettering',
        { ...context, error: err instanceof Error ? err.message : String(err) },
      );
      delivery.nack({ requeue });
    }
  }

  private async pendingItems(
    message: BulkInvitationBatchMessage,
  ): Promise<PendingItem[]> {
    const pending: PendingItem[] = [];
    for (const [offset, input] of message.items.entries()) {
      const index = message.startIndex + offset;
      if (!(await this.jobStore.isItemProcessed(message.bulkId, index))) {
        pending.push({ index, input });
      }
    }
    return pending;
  }

  /** Item-level errors are recorded as failures; only store errors propagate. */
  private async processItem(bulkId: string, item: PendingItem): Promise<void> {
    let result: BulkInvitationItemResult;
    try {
      const invitation = await this.invitationService.createAndSend(item.input);
      result =
        invitation.status === InvitationStatus.SENT
          ? { index: item.index, status: 'SENT', invitationId: invitation.id }
          : {
              index: item.index,
              status: 'FAILED',
              invitationId: invitation.id,
              error:
                'Delivery failed on all requested channels (see invitation delivery logs)',
            };
    } catch (err) {
      result = {
        index: item.index,
        status: 'FAILED',
        error: err instanceof Error ? err.message : String(err),
      };
    }
    await this.jobStore.recordItemResult(bulkId, result);
  }

  private parse(body: Buffer): ParseResult {
    let data: unknown;
    try {
      data = JSON.parse(body.toString('utf8'));
    } catch {
      return { ok: false, error: 'Body is not valid JSON' };
    }

    if (typeof data !== 'object' || data === null) {
      return { ok: false, error: 'Body must be a JSON object' };
    }
    const m = data as Partial<
      Record<keyof BulkInvitationBatchMessage, unknown>
    >;

    if (m.version !== 1) {
      return {
        ok: false,
        error: `Unsupported message version: ${String(m.version)}`,
      };
    }
    if (typeof m.bulkId !== 'string' || m.bulkId === '') {
      return { ok: false, error: 'Missing bulkId' };
    }
    if (
      !isNonNegativeInteger(m.startIndex) ||
      !isNonNegativeInteger(m.batchIndex)
    ) {
      return {
        ok: false,
        error: 'startIndex and batchIndex must be non-negative integers',
      };
    }
    if (!isNonNegativeInteger(m.totalBatches)) {
      return {
        ok: false,
        error: 'totalBatches must be a non-negative integer',
      };
    }
    if (
      !Array.isArray(m.items) ||
      m.items.length === 0 ||
      m.items.length > this.options.maxItemsPerMessage
    ) {
      return {
        ok: false,
        error: `items must be an array of 1-${this.options.maxItemsPerMessage} invitations`,
      };
    }
    if (!m.items.every((item) => typeof item === 'object' && item !== null)) {
      return { ok: false, error: 'Every item must be an object' };
    }

    return { ok: true, message: data as BulkInvitationBatchMessage };
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}
