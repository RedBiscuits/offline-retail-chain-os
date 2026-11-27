/** Deterministic synchronization primitives for tests (instead of sleeping). */

/**
 * Resolves after every currently queued promise callback has run (Node runs
 * `setImmediate` only once the microtask queue is empty). This is an exact
 * synchronization point, not a time-based wait.
 */
export function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A barrier the code under test awaits via `pass()`. Tests can wait until a
 * given number of callers are blocked, inspect state, then release them.
 */
export class Gate {
  private readonly blocked: Deferred[] = [];
  private readonly watchers: {
    readonly count: number;
    readonly ready: Deferred;
  }[] = [];
  private isOpen = false;
  private passedTotal = 0;
  private peakWaiting = 0;

  /** Number of callers currently blocked at the gate. */
  public get waiting(): number {
    return this.blocked.length;
  }

  /** Highest number of callers that were blocked at the same time. */
  public get maxWaiting(): number {
    return this.peakWaiting;
  }

  /** Total callers that have reached the gate so far. */
  public get arrivals(): number {
    return this.passedTotal;
  }

  public async pass(): Promise<void> {
    this.passedTotal += 1;
    if (this.isOpen) return;
    const entry = deferred();
    this.blocked.push(entry);
    this.peakWaiting = Math.max(this.peakWaiting, this.blocked.length);
    this.notifyWatchers();
    await entry.promise;
  }

  /** Resolves once at least `count` callers are blocked at the gate. */
  public waitForWaiting(count: number): Promise<void> {
    if (this.blocked.length >= count) return Promise.resolve();
    const ready = deferred();
    this.watchers.push({ count, ready });
    return ready.promise;
  }

  /** Releases everyone currently blocked; later callers block again. */
  public releaseAll(): void {
    for (const entry of this.blocked.splice(0)) entry.resolve();
  }

  /** Releases the caller that has been waiting longest. */
  public releaseOne(): void {
    this.blocked.shift()?.resolve();
  }

  /** Releases everyone and lets all future callers through. */
  public open(): void {
    this.isOpen = true;
    this.releaseAll();
  }

  private notifyWatchers(): void {
    for (let i = this.watchers.length - 1; i >= 0; i--) {
      const watcher = this.watchers[i];
      if (watcher && this.blocked.length >= watcher.count) {
        watcher.ready.resolve();
        this.watchers.splice(i, 1);
      }
    }
  }
}
