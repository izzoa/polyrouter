import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { DECISION_LAYERS, type DecisionLayer } from '@polyrouter/data-plane';
import { Redis } from 'ioredis';
import { deriveConversationKey, type ConversationKeyInput } from './conversation-key';

/**
 * The sticky hold's Redis pins (add-sticky-auto-routing D2): one string per conversation key,
 * written with a fixed TTL that no read extends, over a dedicated fail-fast connection (the same
 * construction as the structural baseline's). Nothing here throws into a request (invariant 1):
 * an error or a timeout is a `fault`, and it opens a process-local skip window so a slow Redis
 * costs one timeout per window, not one per request. Shared across instances (invariant 10).
 * Keys and values are never logged.
 */

export const STICKY_SKIP_WINDOW_MS = 5_000;
const VALUE_VERSION = 1;

export interface StickyPin {
  /** `tier:<key>` or `model:<id>`. */
  readonly target: string;
  /** The layer that chose it. */
  readonly layer: DecisionLayer;
}

export type StickyRead =
  | { readonly kind: 'hit'; readonly pin: StickyPin }
  | { readonly kind: 'miss' }
  /** A value this build cannot read: replace it, as for a target that no longer resolves. */
  | { readonly kind: 'invalid' }
  | { readonly kind: 'fault' };

/** `exists` = an NX write found a pin already there. */
export type StickyWrite = 'written' | 'exists' | 'fault';

export interface StickyStoreOptions {
  readonly ttlSeconds: number;
  readonly timeoutMs: number;
}

function parsePin(raw: string): StickyPin | null {
  try {
    const v = JSON.parse(raw) as { v?: unknown; t?: unknown; l?: unknown } | null;
    if (v === null || v.v !== VALUE_VERSION || typeof v.t !== 'string') return null;
    const layer = DECISION_LAYERS.find((l) => l === v.l);
    return layer === undefined ? null : { target: v.t, layer };
  } catch {
    return null;
  }
}

@Injectable()
export class StickyRoutingStore implements OnApplicationShutdown {
  private readonly redis: Redis;
  private skipUntil = 0;

  constructor(
    shared: Redis,
    private readonly apiKeyHmacSecret: string,
    private readonly options: StickyStoreOptions,
  ) {
    this.redis = shared.duplicate({ enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    this.redis.on('error', () => {}); // degradation is by design — never surface
    if (this.redis.status === 'wait') void this.redis.connect().catch(() => {});
  }

  /** The conversation's key, or null when there is nothing to key on. */
  keyFor(input: ConversationKeyInput): string | null {
    return deriveConversationKey({ ...input, secret: this.apiKeyHmacSecret });
  }

  async get(key: string): Promise<StickyRead> {
    const res = await this.bounded(() => this.redis.get(key));
    if (!res.ok) return { kind: 'fault' };
    if (res.value === null) return { kind: 'miss' };
    const pin = parsePin(res.value);
    return pin === null ? { kind: 'invalid' } : { kind: 'hit', pin };
  }

  /** `SET EX` when overwriting, else `SET NX EX` (the first writer wins). */
  async put(key: string, pin: StickyPin, opts: { overwrite: boolean }): Promise<StickyWrite> {
    const value = JSON.stringify({ v: VALUE_VERSION, t: pin.target, l: pin.layer });
    const ttl = this.options.ttlSeconds;
    const res = await this.bounded(() =>
      opts.overwrite
        ? this.redis.set(key, value, 'EX', ttl)
        : this.redis.set(key, value, 'EX', ttl, 'NX'),
    );
    if (!res.ok) return 'fault';
    return res.value === null ? 'exists' : 'written';
  }

  onApplicationShutdown(): void {
    try {
      this.redis.disconnect();
    } catch {
      /* already closed */
    }
  }

  /** Resolve once the dedicated connection is usable (or the timeout lapses). The hot path never
   * calls this: it is for readiness checks and tests. */
  async waitReady(timeoutMs = 2_000): Promise<boolean> {
    if (this.redis.status === 'ready') return true;
    return new Promise<boolean>((resolve) => {
      const done = (v: boolean): void => {
        clearTimeout(t);
        this.redis.removeListener('ready', onReady);
        resolve(v);
      };
      const onReady = (): void => done(true);
      const t = setTimeout(() => done(false), timeoutMs);
      if (typeof t.unref === 'function') t.unref();
      this.redis.once('ready', onReady);
    });
  }

  private async bounded<T>(
    command: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false }> {
    if (Date.now() < this.skipUntil) return { ok: false };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await Promise.race([
        command(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('sticky timeout')), this.options.timeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        }),
      ]);
      return { ok: true, value };
    } catch {
      this.skipUntil = Date.now() + STICKY_SKIP_WINDOW_MS;
      return { ok: false };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
