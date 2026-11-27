import type { Logger } from '../utils/logger.js';

export interface ShutdownStep {
  readonly name: string;
  readonly run: () => Promise<void>;
  readonly timeoutMs: number;
}

export interface ShutdownStepResult {
  readonly name: string;
  readonly outcome: 'completed' | 'timed_out' | 'failed';
  readonly timeoutMs: number;
  readonly durationMs: number;
  readonly error?: string;
}

export interface ShutdownReport {
  /** True when every step completed within its timeout. */
  readonly ok: boolean;
  readonly steps: readonly ShutdownStepResult[];
}

/**
 * Runs shutdown steps strictly in order, each bounded by its own timeout. A
 * step that fails or times out is reported and the remaining steps still run,
 * so the process always gets as clean a shutdown as possible.
 */
export async function runShutdownSteps(
  steps: readonly ShutdownStep[],
  logger: Logger,
): Promise<ShutdownReport> {
  const results: ShutdownStepResult[] = [];

  for (const step of steps) {
    const started = Date.now();
    logger.info(`Shutdown: ${step.name}...`);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timed_out'>((resolve) => {
      timer = setTimeout(() => resolve('timed_out'), step.timeoutMs);
    });

    let result: ShutdownStepResult;
    try {
      const outcome = await Promise.race([
        step.run().then(() => 'completed' as const),
        timedOut,
      ]);
      result = {
        name: step.name,
        outcome,
        timeoutMs: step.timeoutMs,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      result = {
        name: step.name,
        outcome: 'failed',
        timeoutMs: step.timeoutMs,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      clearTimeout(timer);
    }

    if (result.outcome === 'completed') {
      logger.info(`Shutdown: ${step.name} done`, {
        durationMs: result.durationMs,
      });
    } else if (result.outcome === 'timed_out') {
      logger.error(`Shutdown: ${step.name} timed out; continuing`, {
        timeoutMs: step.timeoutMs,
      });
    } else {
      logger.error(`Shutdown: ${step.name} failed; continuing`, {
        error: result.error,
      });
    }
    results.push(result);
  }

  return {
    ok: results.every((r) => r.outcome === 'completed'),
    steps: results,
  };
}

export interface SignalSource {
  on(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
}

export interface ShutdownSignalOptions {
  readonly shutdown: (signal: string) => Promise<ShutdownReport>;
  readonly exit: (code: number) => void;
  readonly logger: Logger;
}

/**
 * First SIGTERM/SIGINT starts the graceful shutdown and exits with 0 (clean)
 * or 1 (a step failed/timed out). A second signal forces an immediate exit.
 */
export function registerShutdownSignals(
  source: SignalSource,
  { shutdown, exit, logger }: ShutdownSignalOptions,
): void {
  let shuttingDown = false;

  const onSignal = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (shuttingDown) {
      logger.warn(`${signal} received again during shutdown; forcing exit`);
      exit(1);
      return;
    }
    shuttingDown = true;
    logger.info(`${signal} received, shutting down gracefully...`);
    shutdown(signal).then(
      (report) => exit(report.ok ? 0 : 1),
      (err: unknown) => {
        logger.error('Graceful shutdown crashed', {
          error: err instanceof Error ? err.message : String(err),
        });
        exit(1);
      },
    );
  };

  source.on('SIGTERM', () => onSignal('SIGTERM'));
  source.on('SIGINT', () => onSignal('SIGINT'));
}

/** What the shutdown sequence needs from the running service. */
export interface ShutdownTargets {
  readonly http: {
    /** Stops accepting requests; resolves when in-flight HTTP is finished. */
    startDraining(): Promise<void>;
    close(): Promise<void>;
  };
  readonly bulkConsumer?: { stop(): Promise<void> } | null;
  readonly scheduler: { stop(): Promise<void> };
  readonly broker?: { close(): Promise<void> } | null;
}

/**
 * The service's shutdown sequence: stop accepting requests, drain in-flight
 * bulk batches, stop the scheduler, close Fastify (after in-flight HTTP
 * requests finished), then close the message broker.
 */
export function createShutdownSteps(
  targets: ShutdownTargets,
  timeoutMs: number,
): ShutdownStep[] {
  let httpDrained: Promise<void> = Promise.resolve();
  return [
    {
      name: 'stop accepting new requests',
      timeoutMs,
      run: async (): Promise<void> => {
        httpDrained = targets.http.startDraining();
      },
    },
    {
      // Stops consuming and waits for in-flight batches to finish and ack;
      // unstarted messages stay queued in RabbitMQ.
      name: 'drain bulk invitation consumer',
      timeoutMs,
      run: async (): Promise<void> => targets.bulkConsumer?.stop(),
    },
    {
      name: 'stop notification scheduler',
      timeoutMs,
      run: (): Promise<void> => targets.scheduler.stop(),
    },
    {
      // Fastify's own close() no longer waits for in-flight requests once the
      // listener was closed in step 1, so wait for the drain explicitly.
      name: 'close fastify',
      timeoutMs,
      run: async (): Promise<void> => {
        await Promise.all([httpDrained, targets.http.close()]);
      },
    },
    {
      name: 'close message broker',
      timeoutMs,
      run: async (): Promise<void> => targets.broker?.close(),
    },
  ];
}
