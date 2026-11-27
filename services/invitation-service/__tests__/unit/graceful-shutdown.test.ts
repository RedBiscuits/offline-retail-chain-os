import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  createShutdownSteps,
  registerShutdownSignals,
  runShutdownSteps,
  type ShutdownReport,
  type ShutdownStep,
} from '../../src/lifecycle/graceful-shutdown.js';
import { silentLogger, type Logger } from '../../src/utils/logger.js';
import { deferred, flushMicrotasks, type Deferred } from '../helpers/sync.js';

function step(
  name: string,
  run: () => Promise<void>,
  timeoutMs = 5000,
): ShutdownStep {
  return { name, run, timeoutMs };
}

describe('runShutdownSteps', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs steps strictly in order, each after the previous one finished', async () => {
    const events: string[] = [];
    const first = deferred();
    const running = runShutdownSteps(
      [
        step('first', async () => {
          events.push('first:start');
          await first.promise;
          events.push('first:end');
        }),
        step('second', async () => {
          events.push('second');
        }),
      ],
      silentLogger,
    );

    await Promise.resolve();
    expect(events).toEqual(['first:start']);
    first.resolve();
    const report = await running;

    expect(events).toEqual(['first:start', 'first:end', 'second']);
    expect(report.ok).toBe(true);
    expect(report.steps.map((s) => [s.name, s.outcome])).toEqual([
      ['first', 'completed'],
      ['second', 'completed'],
    ]);
  });

  it('keeps going after a failing step and reports it', async () => {
    const later = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const logger = { ...silentLogger, error: vi.fn<Logger['error']>() };

    const report = await runShutdownSteps(
      [
        step('broken', () => Promise.reject(new Error('boom'))),
        step('later', later),
      ],
      logger,
    );

    expect(later).toHaveBeenCalledTimes(1);
    expect(report.ok).toBe(false);
    expect(report.steps[0]).toMatchObject({
      name: 'broken',
      outcome: 'failed',
      error: 'boom',
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Shutdown: broken failed; continuing',
      {
        error: 'boom',
      },
    );
  });

  it('abandons a step that exceeds its timeout and moves on', async () => {
    vi.useFakeTimers();
    const never = new Promise<void>(() => {});
    const later = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

    const running = runShutdownSteps(
      [step('close fastify', () => never, 5000), step('later', later)],
      silentLogger,
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(later).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const report = await running;

    expect(report.ok).toBe(false);
    expect(report.steps[0]).toMatchObject({
      name: 'close fastify',
      outcome: 'timed_out',
      timeoutMs: 5000,
    });
    expect(later).toHaveBeenCalledTimes(1);
  });

  it('clears the timeout timer of steps that finish in time', async () => {
    vi.useFakeTimers();

    await runShutdownSteps([step('quick', async () => {})], silentLogger);

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('registerShutdownSignals', () => {
  function setup(result: Promise<ShutdownReport>): {
    signals: EventEmitter;
    shutdown: Mock<(signal: string) => Promise<ShutdownReport>>;
    exit: Mock<(code: number) => void>;
    exited: Promise<number>;
  } {
    const signals = new EventEmitter();
    const shutdown = vi
      .fn<(signal: string) => Promise<ShutdownReport>>()
      .mockReturnValue(result);
    const exitCode = deferred<number>();
    const exit = vi
      .fn<(code: number) => void>()
      .mockImplementation((code) => exitCode.resolve(code));
    registerShutdownSignals(signals, { shutdown, exit, logger: silentLogger });
    return { signals, shutdown, exit, exited: exitCode.promise };
  }

  it.each(['SIGTERM', 'SIGINT'])(
    '%s runs the graceful shutdown and exits 0 when clean',
    async (signal) => {
      const { signals, shutdown, exited } = setup(
        Promise.resolve({ ok: true, steps: [] }),
      );

      signals.emit(signal);

      expect(await exited).toBe(0);
      expect(shutdown).toHaveBeenCalledExactlyOnceWith(signal);
    },
  );

  it('exits 1 when a shutdown step failed or timed out', async () => {
    const { signals, exited } = setup(
      Promise.resolve({ ok: false, steps: [] }),
    );

    signals.emit('SIGTERM');

    expect(await exited).toBe(1);
  });

  it('exits 1 if the shutdown itself crashes', async () => {
    const { signals, exited } = setup(Promise.reject(new Error('crash')));

    signals.emit('SIGTERM');

    expect(await exited).toBe(1);
  });

  it('forces an immediate exit on a second signal while shutting down', async () => {
    const pending = deferred<ShutdownReport>();
    const { signals, shutdown, exit } = setup(pending.promise);

    signals.emit('SIGTERM');
    signals.emit('SIGINT');

    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    pending.resolve({ ok: true, steps: [] });
  });
});

describe('createShutdownSteps (service shutdown sequence)', () => {
  function targets(): {
    calls: string[];
    httpDrained: Deferred;
    targets: Parameters<typeof createShutdownSteps>[0];
  } {
    const calls: string[] = [];
    const httpDrained = deferred<void>();
    return {
      calls,
      httpDrained,
      targets: {
        http: {
          startDraining: () => {
            calls.push('http.startDraining');
            return httpDrained.promise;
          },
          close: async () => {
            calls.push('http.close');
          },
        },
        bulkConsumer: {
          stop: async () => {
            calls.push('bulkConsumer.stop');
          },
        },
        scheduler: {
          stop: async () => {
            calls.push('scheduler.stop');
          },
        },
        broker: {
          close: async () => {
            calls.push('broker.close');
          },
        },
      },
    };
  }

  it('stops intake, drains the queue, stops schedulers, closes fastify, then the broker', async () => {
    const { calls, httpDrained, targets: t } = targets();
    httpDrained.resolve();

    const report = await runShutdownSteps(
      createShutdownSteps(t, 5000),
      silentLogger,
    );

    expect(report.ok).toBe(true);
    expect(calls).toEqual([
      'http.startDraining',
      'bulkConsumer.stop',
      'scheduler.stop',
      'http.close',
      'broker.close',
    ]);
    expect(report.steps.every((s) => s.timeoutMs === 5000)).toBe(true);
  });

  it('does not finish closing fastify (or close the broker) while HTTP requests are in flight', async () => {
    const { calls, httpDrained, targets: t } = targets();
    let finished = false;

    const running = runShutdownSteps(
      createShutdownSteps(t, 5000),
      silentLogger,
    ).then((report) => {
      finished = true;
      return report;
    });
    await flushMicrotasks();

    // Fastify's close() already ran, but the step still waits for the drain.
    expect(calls).toEqual([
      'http.startDraining',
      'bulkConsumer.stop',
      'scheduler.stop',
      'http.close',
    ]);
    expect(finished).toBe(false);

    httpDrained.resolve(); // the last in-flight request completed
    const report = await running;

    expect(report.ok).toBe(true);
    expect(calls.at(-1)).toBe('broker.close');
  });

  it('works without a bulk consumer or broker (bulk disabled)', async () => {
    const { targets: t, httpDrained } = targets();
    httpDrained.resolve();

    const report = await runShutdownSteps(
      createShutdownSteps({ ...t, bulkConsumer: null, broker: null }, 5000),
      silentLogger,
    );

    expect(report.ok).toBe(true);
  });
});
