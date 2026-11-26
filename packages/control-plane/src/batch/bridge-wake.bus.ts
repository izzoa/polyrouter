// The in-process wake bus between the batch poller and the batch bridge's waiters
// (add-batch-bridge, design D12). The poller (and the claimer's discard and rejected-create paths)
// PUBLISH when a bridged job reaches an outcome a waiter should learn of at once; each waiter
// SUBSCRIBES for the one job it is bound to.
//
// It lives under `batch/` and is provided and exported by `BatchModule`, so the module graph
// keeps its direction: `BatchModule` and the poller (which already imports it) never import the
// bridge, and the bridge reads the bus through `BatchModule`.
//
// The wake is a LATENCY HINT only. Every waiter also re-reads its row every
// `BRIDGE_WAKE_POLL_MS`, and the row decides: a lost wake costs at most one re-read interval, so
// publishing never needs to be reliable, ordered or acknowledged, and a listener that throws
// must not be able to hurt the publisher (the poller's `finish()` is on the settlement path).
// Redis pub/sub replaces the emitter when more than one replica is supported; the interface is
// what keeps that a one-class change.

/** What happened to a bridged job, as a waiter needs to know it: it reached its terminal
 * outcome (`finished`: settled, or the upstream rejected the create), or its row was discarded
 * by the claimer after a refused reservation (`discarded`). */
export interface BridgeWakeEvent {
  readonly jobId: string;
  readonly kind: 'finished' | 'discarded';
}

export type BridgeWakeListener = (event: BridgeWakeEvent) => void;

export interface BridgeWakeBus {
  /** Fire-and-forget: never throws, never waits, never reports a listener's failure. */
  publish(event: BridgeWakeEvent): void;
  /** Listens for one job's events; returns the unsubscribe. Subscribing twice with the same
   * listener is two subscriptions, each with its own unsubscribe. */
  subscribe(jobId: string, listener: BridgeWakeListener): () => void;
}

/** The injection token of the bus. `BatchModule` provides and exports it. */
export const BRIDGE_WAKE_BUS = 'polyrouter:bridge-wake-bus';

/** One process, one map of job id to listeners: exactly right for the documented one-replica
 * topology, and disposable (losing it only drops sockets, which re-attach). */
export class InProcessBridgeWakeBus implements BridgeWakeBus {
  private readonly listeners = new Map<string, Set<{ readonly fn: BridgeWakeListener }>>();

  publish(event: BridgeWakeEvent): void {
    const set = this.listeners.get(event.jobId);
    if (set === undefined) return;
    // A copy, so a listener that unsubscribes (or subscribes) while being called cannot disturb
    // the iteration.
    for (const entry of [...set]) {
      try {
        entry.fn(event);
      } catch {
        // A waiter's wake handler failing must never reach the poller or the claimer: the
        // waiter's own re-read is the backstop.
      }
    }
  }

  subscribe(jobId: string, listener: BridgeWakeListener): () => void {
    // Wrapped, so the same function subscribed twice stays two independent subscriptions.
    const entry = { fn: listener };
    let set = this.listeners.get(jobId);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(jobId, set);
    }
    set.add(entry);
    return () => {
      const current = this.listeners.get(jobId);
      if (current === undefined) return;
      current.delete(entry);
      // No empty sets are kept: the map's size is the number of jobs somebody still waits on.
      if (current.size === 0) this.listeners.delete(jobId);
    };
  }

  /** How many jobs have at least one listener (a test's leak check). */
  get subscribedJobs(): number {
    return this.listeners.size;
  }
}
