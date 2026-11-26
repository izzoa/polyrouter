import type { BridgeWakeBus } from '../batch/bridge-wake.bus';
import type { WaiterId } from './bridge-waiter.registry';
import type { HoldControl } from './bridge.types';

// One bridged HTTP attempt's wait state (add-batch-bridge, design D11): what the waiter races,
// and the flags a detached claim reads after the attempt is over. It owns no I/O of its own.
// `BridgeService` runs the wait; this class is the part that is the same for every attempt, a
// new claim or a re-attach, buffered or streaming.
//
// The waiter races: its job's wake (the bus), a re-read of the row every `BRIDGE_WAKE_POLL_MS`,
// its hold bound, the client's abort, a drain release, and, for a claimer, the settlement of its
// own claim and create. Each of them only `notify()`s: the attempt never decides anything from
// WHICH of them fired, so a lost wake costs at most one poll interval (the row decides).

/** How a claimer's own submission ended (it never rejects: it runs detached, past the attempt). */
export type SubOutcome =
  /** The claim committed, the reservation was held and the create returned (or was ambiguous): the
   * attempt is bound to its own committed job and now waits on it like any waiter. */
  | { readonly kind: 'committed' }
  /** The claim insert was lost, and the re-read found an open claim: the attempt is bound to
   * THAT job, once, and waits on it. */
  | { readonly kind: 'attach' }
  /** The claim insert was lost, and the re-read found no open claim: the attempt is bound to
   * nothing, claims nothing again, and ends in `batch_pending` (design D5, U6 Q11, (vi)). */
  | { readonly kind: 'ended' }
  /** The submission was refused or failed (a budget refusal, a cap, a rejected create, a
   * sanitized persistence error): the claimer receives that error itself. */
  | { readonly kind: 'failed'; readonly error: unknown };

export class BridgeAttempt {
  /** The registry's id for this attempt; assigned once by {@link adopt}. */
  waiter!: WaiterId;
  /** The client disconnected, or a shutdown drain aborted the stream. */
  aborted = false;
  /** A drain release signalled this waiter (`BridgeWaiterRegistry.releaseAll`). */
  released = false;
  /** The hold bound (measured from arrival) has passed. */
  boundReached = false;
  /** True once the attempt has ended. A detached claim's late callbacks read it, so one that
   * finishes after the answer was written can no longer touch the response. */
  done = false;
  /** True when this attempt is a new claim whose submission runs detached. */
  claiming = false;
  /** The claimer's reservation is decided and its create is being sent: it can no longer be
   * refused, so a claimer held only for its refusal may answer. */
  reserved = false;
  /** Set once, when the claimer's own submission settles. */
  sub: SubOutcome | undefined;

  private flag = false;
  private resolver: (() => void) | null = null;
  private boundTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private offAbort: (() => void) | undefined;
  private unsubscribe: (() => void) | undefined;
  private watching: string | null = null;

  constructor(
    private readonly bus: BridgeWakeBus,
    private readonly hold: HoldControl,
  ) {}

  /** Records the registry's id (the registration needs this attempt's release handle first). */
  adopt(waiter: WaiterId): void {
    this.waiter = waiter;
  }

  /**
   * Starts the clocks: the hold bound, the backstop re-read and the abort listener. `boundAt` is
   * measured from request ARRIVAL (design D11), so the time already spent admitting counts; null
   * means nothing bounds the hold (a long hold with no declared bound).
   */
  arm(opts: {
    readonly signal: AbortSignal;
    readonly wakePollMs: number;
    readonly boundAt: Date | null;
  }): void {
    if (opts.boundAt !== null) {
      const delay = opts.boundAt.getTime() - Date.now();
      if (delay <= 0) {
        this.boundReached = true;
      } else {
        this.boundTimer = setTimeout(() => {
          this.boundReached = true;
          this.notify();
        }, delay);
        this.boundTimer.unref();
      }
    }
    this.pollTimer = setInterval(() => this.notify(), opts.wakePollMs);
    this.pollTimer.unref();
    const onAbort = (): void => {
      this.aborted = true;
      this.notify();
    };
    if (opts.signal.aborted) {
      this.aborted = true;
    } else {
      opts.signal.addEventListener('abort', onAbort, { once: true });
      this.offAbort = () => opts.signal.removeEventListener('abort', onAbort);
    }
  }

  /** A drain release: stop holding at once. Signals only; the waiter's own flow deregisters. */
  release(): void {
    this.released = true;
    this.notify();
  }

  /** Something may have changed: the loop re-evaluates. Level-triggered, so a notification that
   * arrives while the loop is busy is never lost. */
  notify(): void {
    this.flag = true;
    const resolve = this.resolver;
    this.resolver = null;
    resolve?.();
  }

  /** Settles when the next notification arrives (at once if one is already waiting). */
  async next(): Promise<void> {
    if (!this.flag) {
      await new Promise<void>((resolve) => {
        this.resolver = resolve;
      });
    }
    this.flag = false;
  }

  /** The claimer's own submission settled. */
  settle(outcome: SubOutcome): void {
    this.sub = outcome;
    this.notify();
  }

  /** Listens for the wake of exactly one job: the one the waiter is bound to. Idempotent for the
   * same job, and a change of job drops the old subscription. */
  watch(jobId: string): void {
    if (this.done || this.watching === jobId) return;
    this.unsubscribe?.();
    this.watching = jobId;
    this.unsubscribe = this.bus.subscribe(jobId, () => this.notify());
  }

  /**
   * Sets (or, with null, removes) `x-polyrouter-batch-id`, through the HTTP layer's control, and
   * ONLY while the attempt is live: once it has ended its answer is already decided, and a
   * detached claim that commits afterwards must not move a header the filter is about to send.
   * True only when the header changed.
   */
  header(jobId: string | null): boolean {
    return this.done ? false : this.hold.setBatchIdHeader(jobId);
  }

  /** Ends the attempt: no clock, listener or subscription outlives it. Idempotent. */
  dispose(): void {
    this.done = true;
    clearTimeout(this.boundTimer);
    clearInterval(this.pollTimer);
    this.boundTimer = undefined;
    this.pollTimer = undefined;
    this.offAbort?.();
    this.offAbort = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.watching = null;
  }
}
