import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { StreamDrainRegistry } from '../proxy/stream-drain.registry';
import { BRIDGE_RUNTIME, type BridgeRuntime } from './bridge.config';

// The per-instance registry of bridged HTTP attempts (add-batch-bridge, design D8, D11, D12).
//
// Every bridged attempt, new work or re-attach, is a WAITER, registered here from arrival
// under `BRIDGE_MAX_HELD`, so the instance's memory bound is real. A waiter is bound to AT MOST
// ONE turn, ever (U6 Q11; add-bridge-fallback D7): `bind` refuses a waiter that was ever bound,
// whether it is still bound, was unbound, or had a provisional binding undone by a failed commit.
// A turn is one job until a same-turn hop adds another, and its id is its first job's id, so the
// binding does not move at a hop: the waiter watches the turn's newest job and stays bound. That
// one rule is what keeps `x-polyrouter-batch-id` naming one job, the turn's first, for an
// attempt's life, and what keeps a released or discarded claim from silently re-attaching an
// attempt to another turn.
//
// The registry is memory only and disposable: losing it in a crash drops sockets, and every
// retry re-attaches through the lookup. It holds no request body, no digest and no row.
//
// Shutdown (design D14): the registry listens for the DRAIN START and releases every pre-result
// waiter at once, buffered ones included, which the stream registry does not track. A waiter
// carries no model output and its job keeps running, so holding it for the drain deadline would
// only delay `server.close()`; the release IS its drain (invariant 12, `openspec/project.md`).
// A waiter that is delivering its result has already left the registry (design D13), so it is
// never released: it finishes under the drain's own deadline like any active stream.

/** Why a waiter is told to stop holding. Only the shutdown drain releases waiters in this
 * change (a client abort ends the waiter on its own). */
export type WaiterReleaseReason = 'drain';

/** A waiter's id: opaque to callers, unique for the life of the process. */
export type WaiterId = number;

export interface WaiterRegistration {
  /**
   * Called synchronously by `releaseAll` for a waiter still registered. It must only signal
   * (resolve a promise, abort a timer): it must not throw and must not re-enter the registry.
   * The waiter's own flow still deregisters in its `finally`.
   */
  readonly onRelease?: (reason: WaiterReleaseReason) => void;
}

interface WaiterState {
  /** The turn the waiter is bound to now; null while unbound, after `unbind` included. */
  turnId: string | null;
  /** True once the waiter has ever been bound: the binding cannot happen a second time. */
  everBound: boolean;
  /** True from a claimer's pre-commit binding until `confirm`; a failed commit unbinds it. */
  provisional: boolean;
  readonly onRelease: ((reason: WaiterReleaseReason) => void) | undefined;
}

@Injectable()
export class BridgeWaiterRegistry implements OnModuleInit {
  private readonly waiters = new Map<WaiterId, WaiterState>();
  /** Live bindings only: turn id to the waiters bound to it, so `hasLiveWaiter` is one lookup. */
  private readonly boundTo = new Map<string, Set<WaiterId>>();
  private readonly maxHeld: number;
  private seq = 0;

  constructor(
    @Inject(BRIDGE_RUNTIME) rt: Pick<BridgeRuntime, 'maxHeld'>,
    // The ONE drain registry. Optional so a registry assembled without it (the unit harnesses)
    // simply has no shutdown to listen for.
    @Optional() private readonly drain?: StreamDrainRegistry,
  ) {
    this.maxHeld = rt.maxHeld;
  }

  /**
   * Listens for the drain start. The listener is synchronous in effect and never awaited: it
   * signals each waiter's own release handle, and each waiter's flow answers (`503` before any
   * byte, one in-stream frame after an early commit) and deregisters itself. It is never
   * withdrawn: the registry lives as long as the application, and Nest's `onModuleDestroy`
   * phase runs BEFORE the drain starts, so withdrawing there would defeat it.
   */
  onModuleInit(): void {
    this.drain?.onDrainStart(() => {
      this.releaseAll('drain');
    });
  }

  /** How many waiters are registered, bound or not. */
  get held(): number {
    return this.waiters.size;
  }

  /**
   * Registers a waiter, or returns `null` when `BRIDGE_MAX_HELD` waiters are already registered.
   * The cap counts every waiter, new work and re-attach alike; what to answer over it is the
   * caller's: a new claim is `bridge_capacity`, a re-attach (which asks for no new work) is
   * `batch_pending`.
   */
  register(registration: WaiterRegistration = {}): WaiterId | null {
    if (this.waiters.size >= this.maxHeld) return null;
    this.seq += 1;
    this.waiters.set(this.seq, {
      turnId: null,
      everBound: false,
      provisional: false,
      onRelease: registration.onRelease,
    });
    return this.seq;
  }

  /**
   * Binds the waiter to the turn `turnId` (its first job's id, which is the job id of a
   * single-attempt turn). Returns `false` and binds nothing when the waiter is unknown or has
   * EVER been bound (still bound, unbound, or undone by a failed commit): no code path can bind
   * an attempt to a second turn. A claimer binds with `provisional: true` from inside the claim's
   * transaction and either `confirm`s after the commit or `unbind`s on any failure.
   */
  bind(id: WaiterId, turnId: string, opts: { readonly provisional?: boolean } = {}): boolean {
    const state = this.waiters.get(id);
    if (state === undefined || state.everBound) return false;
    state.everBound = true;
    state.turnId = turnId;
    state.provisional = opts.provisional === true;
    let set = this.boundTo.get(turnId);
    if (set === undefined) {
      set = new Set();
      this.boundTo.set(turnId, set);
    }
    set.add(id);
    return true;
  }

  /** The commit that carried a provisional binding succeeded: it is a real binding now. */
  confirm(id: WaiterId): void {
    const state = this.waiters.get(id);
    if (state !== undefined) state.provisional = false;
  }

  /**
   * Removes the waiter's binding: the commit failed, or its turn's newest row vanished or had
   * its claim released. It does NOT make the waiter bindable again (`everBound` stays true).
   */
  unbind(id: WaiterId): void {
    const state = this.waiters.get(id);
    if (state === undefined || state.turnId === null) return;
    this.dropBinding(id, state);
  }

  /** The turn the waiter is bound to now (named by its first job's id), or null. */
  jobOf(id: WaiterId): string | null {
    return this.waiters.get(id)?.turnId ?? null;
  }

  /** Whether the waiter's binding is still the claimer's pre-commit one. */
  isProvisional(id: WaiterId): boolean {
    return this.waiters.get(id)?.provisional === true;
  }

  /**
   * Whether a live waiter is attached to this turn in this process (design D6, *Live waiter*),
   * whichever of the turn's jobs it is watching: a claimer counts from its INSERT (its
   * provisional binding included), a re-attaching waiter from its binding. The retry rule reads
   * it to prefer a waiterless turn.
   */
  hasLiveWaiter(turnId: string): boolean {
    const set = this.boundTo.get(turnId);
    return set !== undefined && set.size > 0;
  }

  /** Removes the waiter and any binding. Idempotent: a waiter's flow calls it from a `finally`. */
  deregister(id: WaiterId): void {
    const state = this.waiters.get(id);
    if (state === undefined) return;
    if (state.turnId !== null) this.dropBinding(id, state);
    this.waiters.delete(id);
  }

  /**
   * Signals every registered waiter to stop holding (the shutdown drain). It does not
   * deregister: each waiter's own flow does that when it reacts. A handle that throws is
   * ignored, so one bad waiter cannot keep the rest holding. Returns how many were signalled.
   */
  releaseAll(reason: WaiterReleaseReason): number {
    let released = 0;
    for (const state of [...this.waiters.values()]) {
      if (state.onRelease === undefined) continue;
      try {
        state.onRelease(reason);
      } catch {
        // A release handle only signals; its failure must not stop the others.
      }
      released += 1;
    }
    return released;
  }

  private dropBinding(id: WaiterId, state: WaiterState): void {
    const turnId = state.turnId;
    state.turnId = null;
    state.provisional = false;
    if (turnId === null) return;
    const set = this.boundTo.get(turnId);
    if (set === undefined) return;
    set.delete(id);
    if (set.size === 0) this.boundTo.delete(turnId);
  }
}
