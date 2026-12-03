// Helpers shared by the end-to-end suites of batch admission (add-batch-admission-limits tasks
// 10.1 to 10.3): the counters a request left in the shared Redis, a hold made the way the
// submission path makes one, the heal driven through the REAL bridged lane, and the faults a
// counter connection can suffer. The compose Redis is shared with every other suite, so nothing
// here ever flushes it: a suite deletes only the keys of the owners it created.
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  ANTHROPIC_ADMISSION_PROFILE,
  OPENAI_ADMISSION_PROFILE,
  OPENROUTER_ADMISSION_PROFILE,
  type BatchAdmissionProfile,
} from '@polyrouter/data-plane';
import { Redis } from 'ioredis';
import { keysOf, type AdmissionKeys } from '../../src/admission/admission.rules';
import type { AdmitResult } from '../../src/admission/batch-admission.service';
import type { BatchHarness, Tenant } from '../batch/harness';
import type { ProviderShape } from '../bridge/support';

/** The profile of a stub provider shape (the harness maps each shape to its family by suffix). */
export const PROFILES: Readonly<Record<ProviderShape, BatchAdmissionProfile>> = {
  oai: OPENAI_ADMISSION_PROFILE,
  ant: ANTHROPIC_ADMISSION_PROFILE,
  or: OPENROUTER_ADMISSION_PROFILE,
};

/** Every key matching `pattern`, by SCAN (never KEYS, never a flush). */
export async function scanKeys(redis: Redis, pattern: string): Promise<string[]> {
  const found: string[] = [];
  let cursor = '0';
  do {
    const [next, batch] = await redis.scan(cursor, 'MATCH', pattern, 'COUNT', 1000);
    found.push(...batch);
    cursor = next;
  } while (cursor !== '0');
  return found;
}

/** Every admission key of one owner (the owner id is the first id inside the hash tag). */
export const ownerKeys = (redis: Redis, owner: string): Promise<string[]> =>
  scanKeys(redis, `batch:adm:{${owner}:*`);

/** Deletes the admission keys of exactly these owners: one pass over the admission keyspace, so a
 * suite that created many tenants does not scan once per owner. */
export async function deleteOwnerKeys(redis: Redis, owners: readonly string[]): Promise<void> {
  const owned = new Set(owners);
  for (const key of await scanKeys(redis, 'batch:adm:{*')) {
    if (owned.has(/^batch:adm:\{([^:}]+)/.exec(key)?.[1] ?? '')) await redis.del(key);
  }
}

/** The state of every admission key an owner has, with the times left out (a window's scores and
 * a hold's `atMs` differ between two reads of an unchanged counter only by when they were read). */
export async function dumpOwner(redis: Redis, owner: string): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const key of (await ownerKeys(redis, owner)).sort()) {
    const type = await redis.type(key);
    if (type === 'zset') out[key] = (await redis.zrange(key, 0, -1)).sort();
    else if (type === 'hash') {
      out[key] = Object.fromEntries(
        Object.entries(await redis.hgetall(key)).map(([k, v]) => [k, v.replace(/:\d{13}$/, '')]),
      );
    } else out[key] = await redis.get(key);
  }
  return out;
}

/** The running total of a gauge key (0 when the key does not exist). */
export const totalOf = async (redis: Redis, key: string): Promise<number> =>
  Number((await redis.hget(key, '__t')) ?? 0);

/** The job ids a gauge key holds (its total field left out). */
export const holdsOf = async (redis: Redis, key: string): Promise<string[]> =>
  Object.keys(await redis.hgetall(key))
    .filter((field) => field !== '__t')
    .sort();

/** The number of events inside a window key. */
export const eventsOf = (redis: Redis, key: string): Promise<number> => redis.zcard(key);

/** The admission keys of a provider row of a tenant (and one model of it, for a per-model gauge). */
export const keysFor = (t: Tenant, shape: ProviderShape, modelId?: string): AdmissionKeys =>
  keysOf(t.userId, t.providers![shape], modelId);

/** The server's clock in milliseconds. */
export async function serverNowMs(redis: Redis): Promise<number> {
  const [s, us] = await redis.time();
  return Number(s) * 1000 + Math.floor(Number(us) / 1000);
}

/** Rewrites a hold so it was reserved `ageMs` ago by the SERVER's clock: the heal removes an
 * unbacked hold only once it is older than its grace, and a suite cannot wait that long. */
export async function ageHold(
  redis: Redis,
  key: string,
  jobId: string,
  ageMs: number,
): Promise<void> {
  const value = await redis.hget(key, jobId);
  const amount = /^(\d+):\d+$/.exec(value ?? '')?.[1];
  if (amount === undefined) throw new Error(`no hold for ${jobId} on ${key}`);
  await redis.hset(key, jobId, `${amount}:${String((await serverNowMs(redis)) - ageMs)}`);
}

/** The display name of one of a tenant's providers: the `provider` label of the admission series. */
export async function providerName(
  h: BatchHarness,
  t: Tenant,
  shape: ProviderShape,
): Promise<string> {
  const row = await h.port.providers.findById(t.principal, t.providers![shape]);
  if (row === null) throw new Error(`provider ${shape} of ${t.userId} not found`);
  return row.name;
}

let nonce = 0;

/**
 * Takes one hold on a tenant's provider through the REAL gate, the way the submission path does:
 * ids and integers only, under a job id no row carries. `n` holds of the given size. The result of
 * the last one is returned, and each is asserted admitted, so a fixture that did not fill the
 * counter fails loudly instead of leaving a test to pass for the wrong reason.
 */
export async function hold(
  h: BatchHarness,
  t: Tenant,
  shape: ProviderShape,
  opts: { n?: number; itemCount?: number; estimatedInputTokens?: number; modelId?: string } = {},
): Promise<string[]> {
  const name = await providerName(h, t, shape);
  const ids: string[] = [];
  for (let i = 0; i < (opts.n ?? 1); i += 1) {
    const jobId = `fixture-${t.userId}-${shape}-${String((nonce += 1))}`;
    const res: AdmitResult = await h.admission!.admit({
      ownerUserId: t.userId,
      providerId: t.providers![shape],
      modelId: opts.modelId ?? 'model-fixture',
      jobId,
      itemCount: opts.itemCount ?? 1,
      estimatedInputTokens: opts.estimatedInputTokens ?? 1,
      profile: PROFILES[shape],
      providerName: name,
    });
    if (res.kind !== 'admitted') {
      throw new Error(
        `the fixture hold was refused (${res.dimension}); the cap is lower than it assumes`,
      );
    }
    ids.push(jobId);
  }
  return ids;
}

// -- the heal, through the lane ---------------------------------------------------------------------

type Healer = { lastHealAt: number | null };

/** Makes the next lane occurrence heal: a heal is due at once on the first call and then every
 * interval, so a suite that wants one after boot resets the clock. */
export function dueHeal(h: BatchHarness): void {
  (h.admission as unknown as Healer).lastHealAt = null;
}

/** One occurrence of the bridged lane with the heal due: the lane's own fifth maintenance step. */
export async function healThroughLane(h: BatchHarness): Promise<void> {
  dueHeal(h);
  await h.poller!.sweepBridged();
}

// -- counter connection faults ----------------------------------------------------------------------

type Connected = { conn: Redis | null };

/**
 * Points the harness's admission connection somewhere else, as a deployment whose Redis went away
 * would have it, and returns the function that puts the live one back. The service reads its
 * connection on every call (the heal and the seam wrapper included), so nothing else changes.
 */
export function swapCounterConnection(h: BatchHarness, replacement: Redis): () => void {
  const svc = h.admission as unknown as Connected;
  const live = svc.conn;
  svc.conn = replacement;
  return () => {
    svc.conn = live;
    replacement.disconnect();
  };
}

/** A fail-fast client of a port nothing listens on: it errors at once and never reconnects. */
export const closedPortClient = (commandTimeout = 1_000): Redis =>
  new Redis('redis://127.0.0.1:1', {
    lazyConnect: true,
    retryStrategy: () => null,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout,
  });

/** A server that accepts a connection and never answers anything, and a client of it bounded by
 * `commandTimeout`: a Redis that answers too late. `close()` ends both. */
export async function silentCounter(
  commandTimeout: number,
): Promise<{ client: Redis; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const client = new Redis({
    host: '127.0.0.1',
    port,
    lazyConnect: true,
    enableReadyCheck: false,
    retryStrategy: () => null,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    commandTimeout,
  });
  await client.connect();
  return {
    client,
    close: async () => {
      client.disconnect();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
