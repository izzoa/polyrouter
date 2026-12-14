import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { ClientVersionPin } from '@polyrouter/shared';
import { fetchGuardedJson } from '@polyrouter/shared/server';
import type { Redis } from 'ioredis';
import {
  CLIENT_VERSION_FRESHNESS_MS,
  CLIENT_VERSION_REGISTRY,
  lastResolvedKey,
  resolvedKey,
  versionMeetsFloor,
  type ResolvedClientVersion,
} from './client-version-registry';

const FETCH_TIMEOUT_MS = 2_500;
const LOCK_TTL_MS = 15_000;
const FIRST_BACKOFF_MS = 60_000;
const MAX_REGISTRY_BYTES = 256 * 1024;

// Only the lock holder may publish a result. Check and update atomically so a
// worker whose lease expired cannot clobber its successor.
const PUBLISH = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == 'success' then
  redis.call('SET', KEYS[2], ARGV[3], 'PX', ARGV[4])
  redis.call('SET', KEYS[5], ARGV[5])
  redis.call('DEL', KEYS[3], KEYS[4])
else
  redis.call('SET', KEYS[3], '1', 'PX', ARGV[4])
  redis.call('SET', KEYS[4], ARGV[3], 'PX', ARGV[5])
end
return 1
`;

const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;

export async function fetchRegistryVersion(
  pin: ClientVersionPin,
  signal: AbortSignal,
  resolve?: (hostname: string) => Promise<string[]>,
): Promise<string> {
  const json = await fetchGuardedJson(CLIENT_VERSION_REGISTRY[pin].url, {
    mode: 'selfhosted',
    label: 'client version resolution',
    expectedStatus: 200,
    timeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: MAX_REGISTRY_BYTES,
    signal,
    ...(resolve === undefined ? {} : { resolve }),
  });
  if (
    typeof json !== 'object' ||
    json === null ||
    !('version' in json) ||
    typeof json.version !== 'string' ||
    !versionMeetsFloor(pin, json.version)
  ) {
    throw new Error('Invalid registry version');
  }
  return json.version;
}

type ResolverRedis = Pick<Redis, 'mget' | 'set' | 'eval'>;
type RegistryFetcher = typeof fetchRegistryVersion;

export class ClientVersionResolver {
  private readonly logger = new Logger(ClientVersionResolver.name);

  constructor(
    private readonly redis: ResolverRedis,
    private readonly fetchVersion: RegistryFetcher = fetchRegistryVersion,
  ) {}

  async resolve(
    pin: ClientVersionPin,
    signal: AbortSignal,
    stillEnabled?: () => Promise<boolean>,
  ): Promise<ResolvedClientVersion | undefined> {
    if (signal.aborted) return undefined;
    const token = randomUUID();
    const lock = `client-version:${pin}:lock`;
    const value = resolvedKey(pin);
    const backoff = `client-version:${pin}:backoff`;
    const failures = `client-version:${pin}:failures`;
    const keys = [lock, value, backoff, failures, lastResolvedKey(pin)];

    try {
      const started = Date.now();
      if ((await this.redis.set(lock, token, 'PX', LOCK_TTL_MS, 'NX')) !== 'OK') return undefined;
      try {
        const [cached, deferred, priorFailures] = await this.redis.mget(value, backoff, failures);
        if (cached || deferred || signal.aborted) return undefined;
        if (stillEnabled && !(await stillEnabled())) return undefined;
        if (signal.aborted || Date.now() - started >= LOCK_TTL_MS - FETCH_TIMEOUT_MS)
          return undefined;

        let version: string;
        try {
          version = await this.fetchVersion(pin, signal);
        } catch {
          if (signal.aborted) return undefined;
          this.logger.warn(`Registry lookup failed for ${pin}`);
          const count = Math.min(12, (Number(priorFailures) || 0) + 1);
          const delay = Math.min(CLIENT_VERSION_FRESHNESS_MS, FIRST_BACKOFF_MS * 2 ** (count - 1));
          await this.redis.eval(
            PUBLISH,
            keys.length,
            ...keys,
            token,
            'failure',
            count,
            delay,
            CLIENT_VERSION_FRESHNESS_MS * 2,
          );
          return undefined;
        }
        if (signal.aborted) return undefined;
        const record = { version, at: Date.now() };
        const written = await this.redis.eval(
          PUBLISH,
          keys.length,
          ...keys,
          token,
          'success',
          JSON.stringify(record),
          CLIENT_VERSION_FRESHNESS_MS,
          record.at,
        );
        return written === 1 ? record : undefined;
      } finally {
        await this.redis.eval(RELEASE, 1, lock, token).catch(() => undefined);
      }
    } catch {
      // An unavailable shared store must not create per-process registry traffic.
      return undefined;
    }
  }
}
