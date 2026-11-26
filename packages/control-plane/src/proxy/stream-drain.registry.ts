import { Inject, Injectable, Logger, type BeforeApplicationShutdown } from '@nestjs/common';
import { serviceUnavailable, type ProxyError } from './proxy-errors';
import { PROXY_RUNTIME, type ProxyRuntime } from './proxy.config';

/**
 * Graceful drain of in-flight streams (invariant 12, spec §3.2.5). Runs in
 * `beforeApplicationShutdown` — BEFORE Nest disposes the HTTP server (whose
 * `server.close()` itself waits on open connections) — so it can let active
 * streams finish, then abort any stragglers at the deadline so disposal can't
 * hang. New inference is refused (`isDraining`) once shutdown begins, with the ONE
 * refusal {@link drainingRefusal} builds.
 */
@Injectable()
export class StreamDrainRegistry implements BeforeApplicationShutdown {
  private readonly logger = new Logger(StreamDrainRegistry.name);
  private readonly active = new Set<AbortController>();
  private readonly drainStartListeners: Array<() => void | Promise<void>> = [];
  private draining = false;
  private readonly deadlineMs: number;
  private readonly retryAfterS: number;

  constructor(@Inject(PROXY_RUNTIME) runtime: ProxyRuntime) {
    this.deadlineMs = runtime.streamDrainDeadlineMs;
    this.retryAfterS = runtime.drainRetryAfterS;
  }

  isDraining(): boolean {
    return this.draining;
  }

  /**
   * The refusal every `/v1` surface throws once {@link isDraining} (prepare-bridge-seams):
   * the same 503 `api_error` / `unavailable` and fixed message it always was, now carrying
   * `Retry-After: <PROXY_DRAIN_RETRY_AFTER_S>` and `x-should-retry: true` so an SDK or agent
   * harness retries after the restart instead of failing the turn. Built here, once, so the
   * inference, SSE and batch-results sites cannot drift; both header values are server-derived
   * (a validated integer and a constant), never request bytes. Builds a fresh error per call.
   */
  drainingRefusal(): ProxyError {
    return serviceUnavailable('server is shutting down', {
      'retry-after': String(this.retryAfterS),
      'x-should-retry': 'true',
    });
  }

  /**
   * Register a callback that runs ONCE when shutdown begins (prepare-bridge-seams): after the
   * draining latch is set and BEFORE the bounded wait on in-flight streams, in registration
   * order. The ordering is a property of this registry, not of Nest's `beforeApplicationShutdown`
   * order across providers, which is unspecified (the `DashboardStreamRegistry` precedent).
   *
   * A listener must be QUICK and synchronous in effect: nothing it starts is awaited, so its
   * work can never move the drain deadline (invariant 12). A throw, or a returned promise that
   * rejects, is logged by error class only and never breaks the drain or the other listeners.
   * A listener registered after the drain began is called at once, under the same guard, and is
   * not stored. Returns a function that withdraws a stored listener.
   *
   * Nothing in this change registers a listener; the batch bridge (BR-4) is its first consumer.
   */
  onDrainStart(listener: () => void | Promise<void>): () => void {
    if (this.draining) {
      this.callGuarded(listener);
      return () => undefined;
    }
    this.drainStartListeners.push(listener);
    return () => {
      const at = this.drainStartListeners.indexOf(listener);
      if (at !== -1) this.drainStartListeners.splice(at, 1);
    };
  }

  register(controller: AbortController): void {
    this.active.add(controller);
  }

  deregister(controller: AbortController): void {
    this.active.delete(controller);
  }

  async beforeApplicationShutdown(): Promise<void> {
    // The latch makes a repeated call notify no one a second time; its wait loop below is
    // unchanged, so a second call still waits and aborts exactly as before.
    if (!this.draining) {
      this.draining = true;
      this.notifyDrainStart();
    }
    const start = Date.now();
    while (this.active.size > 0 && Date.now() - start < this.deadlineMs) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // Abort any stream still open at the deadline so HTTP disposal can proceed.
    for (const controller of this.active) controller.abort();
  }

  /** Call every stored listener in registration order. A snapshot, so a listener that
   * withdraws itself (or registers another) mid-notify cannot disturb the walk. */
  private notifyDrainStart(): void {
    for (const listener of [...this.drainStartListeners]) this.callGuarded(listener);
  }

  /** One listener call: a throw and a rejection are logged by class name only (a message may
   * carry request or credential text), and nothing is awaited. */
  private callGuarded(listener: () => void | Promise<void>): void {
    try {
      void Promise.resolve(listener()).catch((err: unknown) => this.logListenerFailure(err));
    } catch (err) {
      this.logListenerFailure(err);
    }
  }

  private logListenerFailure(err: unknown): void {
    const name = err instanceof Error ? err.constructor.name : typeof err;
    this.logger.warn(`drain-start listener failed (${name})`);
  }
}
