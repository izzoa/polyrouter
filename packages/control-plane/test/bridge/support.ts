// Shared helpers for the batch bridge's e2e suites (add-batch-bridge): a tenant with bridged
// tiers on each stub provider shape, the two wire protocols over HTTP, and the footprint a
// refused request must leave unchanged. Everything runs against the real batch surface
// (Postgres, Redis, a stub upstream) wired by `createBatchHarness({ withBridge: true })`.
import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ConsoleLogger, Logger } from '@nestjs/common';
import {
  isBatchJobTerminal,
  type BatchJobStatus,
  type TierBridgeCacheTtl,
} from '@polyrouter/shared';
import { deriveModelKey, type BatchJobRow } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { bridgeConfigSchema, resolveBridgeRuntime } from '../../src/bridge/bridge.config';
import { BudgetService } from '../../src/budgets/budget-service';
import { completeStubBatch, type StubBatch } from '../proxy/stub-upstream';
import { seedTenant, type BatchHarness, type Tenant } from '../batch/harness';

export type Protocol = 'openai' | 'anthropic';
export const PROTOCOLS: readonly Protocol[] = ['openai', 'anthropic'];

/** The bridge's defaults, as the harness's runtime resolves them. */
export const runtime = resolveBridgeRuntime(bridgeConfigSchema.parse({}));

/** The provider shapes the stub serves. */
export type ProviderShape = 'or' | 'ant' | 'oai';

export interface BridgedTier {
  readonly tier: string;
  readonly model: string;
  readonly modelId: string;
}

/**
 * A tenant (an agent marked bridge-ready) with no bridged tier yet: add them with `addTier`.
 * `budget` is a global `block` budget in USD, or null.
 */
export async function bridgeTenant(
  h: BatchHarness,
  userIds: string[],
  label: string,
  opts: { ready?: boolean; budget?: { amount: number } | null } = {},
): Promise<Tenant> {
  const t = await seedTenant(h.port, h.pool, label, h.stub.url, opts.budget ?? null);
  userIds.push(t.userId);
  await h.pool.query(`UPDATE agent SET bridge_ready = $2 WHERE id = $1`, [
    t.agentId,
    opts.ready ?? true,
  ]);
  return t;
}

/** A model's catalog row under its `anthropic:` key (add-bridge-cache-policy): the batch pair,
 * and a batch 1-hour write figure when a source states one. Without that figure, the documented
 * rule computes it. */
export interface AnthropicRow {
  readonly batchInput: number;
  readonly batchOutput: number;
  readonly batch1h?: number;
  /** The synchronous and the batch cache-read rates, which the break-even reads. */
  readonly cacheRead?: number;
  readonly batchCacheRead?: number;
}

/** Gives a model of the `ant` shape a catalog version of its own, valid from now, so it is
 * priced as a first-party Anthropic model is. The catalog is shared by every tenant and run, so
 * a suite names its models uniquely. */
export async function supplyAnthropicRow(
  h: BatchHarness,
  model: string,
  row: AnthropicRow,
): Promise<void> {
  await h.port.pricing.insertVersion({
    modelKey: deriveModelKey('https://api.anthropic.com', model)!,
    inputPricePer1m: row.batchInput * 2,
    outputPricePer1m: row.batchOutput * 2,
    batchInputPricePer1m: row.batchInput,
    batchOutputPricePer1m: row.batchOutput,
    ...(row.batch1h !== undefined ? { batchCacheWrite1hPricePer1m: row.batch1h } : {}),
    ...(row.cacheRead !== undefined ? { cacheReadPricePer1m: row.cacheRead } : {}),
    ...(row.batchCacheRead !== undefined ? { batchCacheReadPricePer1m: row.batchCacheRead } : {}),
    source: 'manual',
    validFrom: new Date(),
  });
  h.anthropicModels.add(model);
}

/**
 * Adds `model` to the tenant's provider of that shape and a bridged tier `tier` whose only entry
 * it is (reserved for batch, so the chain is wholly reserved and the tier opts in). A model
 * priced `true` (the default) also gets its `:batch` twin with listed rates, so the job has a
 * bounded ceiling; `false` leaves the batch rate unknown. The stub's behaviour markers
 * (`create529`, `createhold`...) are read from the model id.
 */
export async function addTier(
  h: BatchHarness,
  t: Tenant,
  opts: {
    tier: string;
    shape: ProviderShape;
    model: string;
    priced?: boolean;
    /** A catalog row for the model (`ant` shape only), instead of the twin's listed price. */
    anthropicRow?: AnthropicRow;
    /** The tier's cache lifetime, set through the port (no gate). */
    cacheTtl?: TierBridgeCacheTtl;
  },
): Promise<BridgedTier> {
  const providerId = t.providers![opts.shape];
  const created = await h.port.models.createForProvider(t.principal, providerId, {
    externalModelId: opts.model,
  });
  if (created === null) throw new Error(`model ${opts.model} was not created`);
  if (opts.priced !== false) {
    await h.port.models.createForProvider(t.principal, providerId, {
      externalModelId: `${opts.model}:batch`,
      variant: 'batch',
      listedInputPricePer1m: 1.25,
      listedOutputPricePer1m: 5,
    });
  }
  const tier = await h.port.tiers.insert(t.principal, { key: opts.tier });
  await h.port.routingEntries.replaceForTier(t.principal, tier.id, [
    { modelId: created.id, mode: 'batch' },
  ]);
  await h.port.tiers.update(t.principal, tier.id, {
    interactiveMode: 'bridge',
    ...(opts.cacheTtl !== undefined ? { bridgeCacheTtl: opts.cacheTtl } : {}),
  });
  if (opts.anthropicRow !== undefined) await supplyAnthropicRow(h, opts.model, opts.anthropicRow);
  return { tier: opts.tier, model: opts.model, modelId: created.id };
}

/**
 * The hold these suites declare when they are about the SUBMISSION rather than the wait (add-batch-
 * bridge task 7.1 replaced the interim "answer at once" with the bounded wait): a pre-header hold
 * of one second on either protocol. A claim, its reservation and its create finish in
 * milliseconds, so the answer lands after the job is `validating` and the stub has the item, and
 * the suite does not sit out the 50 s default. `x-polyrouter-bridge-hold: 0` is pure polling: it
 * answers once the CLAIM has committed, which is the wait's own suites' business.
 */
export const SUBMISSION_HOLD = { 'x-polyrouter-bridge-hold': '1' } as const;

/** One client request in the protocol's wire shape. */
export const wire = (
  _protocol: Protocol,
  model: string,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  model,
  max_tokens: 64,
  messages: [{ role: 'user', content: 'hello there' }],
  ...over,
});

/** POST the request on the protocol's own endpoint with the agent's key. */
export const post = (
  server: App,
  t: Tenant,
  protocol: Protocol,
  body: object,
  headers: Record<string, string> = {},
): request.Test =>
  protocol === 'openai'
    ? request(server)
        .post('/v1/chat/completions')
        .set('Authorization', `Bearer ${t.key}`)
        .set(headers)
        .send(body)
    : request(server).post('/v1/messages').set('x-api-key', t.key).set(headers).send(body);

/** The error is in the client's own envelope with this status and a message matching `message`. */
export function expectError(
  res: request.Response,
  protocol: Protocol,
  expected: { status: number; code: string; message: RegExp | string },
): void {
  expect(res.status).toBe(expected.status);
  if (protocol === 'openai') {
    expect(res.body.error.code).toBe(expected.code);
  } else {
    // The Anthropic envelope carries no code: status and the fixed message tell kinds apart.
    expect(res.body.type).toBe('error');
  }
  expect(String(res.body.error.message)).toMatch(expected.message);
}

/** Every job the tenant holds, newest first. */
export const jobsOf = (h: BatchHarness, t: Tenant): Promise<BatchJobRow[]> =>
  h.port.batchJobs.list(t.principal, { limit: 100 }).then((p) => p.rows);

export async function jobOf(h: BatchHarness, t: Tenant, id: string): Promise<BatchJobRow> {
  const row = await h.port.batchJobs.findById(t.principal, id);
  if (row === null) throw new Error(`job ${id} not found`);
  return row;
}

/** The stub's upstream job for a polyrouter job. */
export async function stubOf(h: BatchHarness, t: Tenant, id: string): Promise<StubBatch> {
  const row = await jobOf(h, t, id);
  const b = h.stub.batches.get(row.upstreamBatchId ?? '');
  if (b === undefined) throw new Error(`no stub batch for job ${id}`);
  return b;
}

/**
 * One occurrence of each poll lane, bridged lane first. A bridged row is the bridged lane's, and
 * the main sweep leaves it alone while it was polled recently (add-batch-bridge design D12), so a
 * suite that drives bridged rows by hand sweeps both, exactly as the two workers would between
 * them. Needs a harness `withPoller`.
 */
export async function sweepAll(h: BatchHarness): Promise<void> {
  await h.poller!.sweepBridged();
  await h.poller!.sweep();
}

/** Complete the stub's job and sweep until the row is terminal. Needs a harness `withPoller`. */
export async function settle(h: BatchHarness, t: Tenant, id: string): Promise<BatchJobRow> {
  completeStubBatch(await stubOf(h, t, id));
  for (let i = 0; i < 8; i += 1) {
    await sweepAll(h);
    const row = await jobOf(h, t, id);
    if (isBatchJobTerminal(row.status as BatchJobStatus)) return row;
  }
  throw new Error(`job ${id} did not reach a terminal state`);
}

/** Back-dates a job's submission by `ms` (and its stall stamp), so a window measured from it has
 * run out: the suites cannot wait out a 10-minute window. */
export async function backdate(h: BatchHarness, id: string, ms: number): Promise<void> {
  await h.pool.query(
    `UPDATE batch_job SET submitted_at = submitted_at - ($2::double precision * interval '1 millisecond'),
       stalled_since = stalled_since - ($2::double precision * interval '1 millisecond') WHERE id = $1`,
    [id, ms],
  );
}

/** How far `pastVisibilityGrace` back-dates a job: past an OpenRouter job's visibility grace
 * (`submitted_at` + the create timeout, at least 120 s, + the seam's 60 s lag, so about 3 minutes
 * with the defaults) and far inside its 24 h completion window. */
export const PAST_VISIBILITY_GRACE_MS = 30 * 60_000;

/** Back-dates a job past the visibility grace of an OpenRouter-shaped seam (fix-openrouter-batch-
 * visibility-lag), so an upstream that answers not-found for it is evidence of absence again.
 * Call it BEFORE setting the stub's `gone` flag on a non-terminal job whose test expects a prompt
 * `submit_lost`: inside the grace the same 404 would leave the job reserved and polled. OpenAI
 * and Anthropic shapes declare no lag, so they never need it. */
export async function pastVisibilityGrace(h: BatchHarness, id: string): Promise<void> {
  await backdate(h, id, PAST_VISIBILITY_GRACE_MS);
}

/** Polls until `check` holds, or fails: for an assertion on a write that lands after the HTTP
 * answer (a detached create persisting its id). */
export async function eventually<T>(
  check: () => T | null | undefined | false | Promise<T | null | undefined | false>,
  what: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== null && value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** What a raw HTTP call has received so far, each chunk stamped with the milliseconds since the
 * request was sent, so a test can say WHEN a byte arrived and not only that it did. */
export interface RawResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly chunks: ReadonlyArray<{ readonly atMs: number; readonly text: string }>;
  readonly text: string;
  /** The response ended cleanly (not cut by the client or the server). */
  readonly ended: boolean;
  /** The milliseconds from the request being sent to the response head arriving; null until then. */
  readonly headMs: number | null;
}

export interface RawCall {
  /** Resolves when the response head has arrived. */
  readonly head: Promise<RawResponse>;
  /** Resolves when the response has ended, or the connection was cut either way. */
  readonly done: Promise<RawResponse>;
  /** Disconnects the client. */
  abort(): void;
  /** What has arrived so far. */
  snapshot(): RawResponse;
}

/**
 * One `/v1` inference call over a real socket, so a streamed answer can be read as it arrives
 * (supertest buffers a whole response). The app must be listening: `await app.listen(0)`.
 */
export function rawCall(
  server: App,
  t: Tenant,
  protocol: Protocol,
  body: object,
  // An array value is sent as that many header lines, which a repeated header needs (supertest's
  // `.set` keeps one value per name).
  headers: Record<string, string | string[]> = {},
): RawCall {
  const port = (server as unknown as { address(): AddressInfo | string | null }).address();
  if (port === null || typeof port === 'string') throw new Error('the app is not listening');
  const payload = JSON.stringify(body);
  const auth =
    protocol === 'openai' ? { authorization: `Bearer ${t.key}` } : { 'x-api-key': t.key };
  const sentAt = Date.now();
  let status = 0;
  let resHeaders: IncomingHttpHeaders = {};
  let headMs: number | null = null;
  let ended = false;
  const chunks: Array<{ atMs: number; text: string }> = [];
  const snapshot = (): RawResponse => ({
    status,
    headers: resHeaders,
    chunks: [...chunks],
    text: chunks.map((c) => c.text).join(''),
    ended,
    headMs,
  });
  let gotHead!: (r: RawResponse) => void;
  const head = new Promise<RawResponse>((resolve) => {
    gotHead = resolve;
  });
  let finish!: (r: RawResponse) => void;
  const done = new Promise<RawResponse>((resolve) => {
    finish = resolve;
  });
  const req = http.request(
    {
      agent: false,
      host: '127.0.0.1',
      port: port.port,
      method: 'POST',
      path: protocol === 'openai' ? '/v1/chat/completions' : '/v1/messages',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...auth,
        ...headers,
      },
    },
    (res) => {
      status = res.statusCode ?? 0;
      resHeaders = res.headers;
      headMs = Date.now() - sentAt;
      gotHead(snapshot());
      res.on('data', (c: Buffer) => chunks.push({ atMs: Date.now() - sentAt, text: c.toString() }));
      res.on('end', () => {
        ended = true;
        finish(snapshot());
      });
      res.on('close', () => finish(snapshot()));
      res.on('error', () => finish(snapshot()));
    },
  );
  // A cut connection ends the call with whatever arrived: a test that aborts expects that.
  req.on('error', () => {
    gotHead(snapshot());
    finish(snapshot());
  });
  req.end(payload);
  return { head, done, snapshot, abort: () => req.destroy() };
}

/** Every log method a `Logger` or the console exposes: a line at ANY level counts, because the
 * level filter lives below these calls and an operator can turn debug logging on. */
const LOG_METHODS = ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const;

/**
 * Collects what the process logs through Nest's `Logger` (instance and static) and the console,
 * from now until `jest.restoreAllMocks()`. A suite that asserts a value is in no log line calls it
 * before the traffic and restores in `afterEach`.
 */
export function captureLogs(): { lines: string[]; text(): string } {
  const lines: string[] = [];
  const keep = (args: unknown[]): void => {
    lines.push(
      args
        .map((a) => {
          if (typeof a === 'string') return a;
          try {
            return JSON.stringify(a, Object.getOwnPropertyNames(a as object));
          } catch {
            return String(a);
          }
        })
        .join(' '),
    );
  };
  for (const m of LOG_METHODS) {
    jest.spyOn(Logger.prototype, m).mockImplementation((...a: unknown[]) => keep(a));
    jest.spyOn(ConsoleLogger.prototype, m).mockImplementation((...a: unknown[]) => keep(a));
    jest.spyOn(Logger, m).mockImplementation((...a: unknown[]) => keep(a));
  }
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    jest.spyOn(console, m).mockImplementation((...a: unknown[]) => keep(a));
  }
  return { lines, text: () => lines.join('\n') };
}

/** A promise a test settles by hand: the way to hold one step of a request open. */
export interface Gate {
  readonly promise: Promise<void>;
  release(): void;
}

export function gate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Holds every `bridge.claim` until `release()`, then runs the real one: a claim that has not
 * committed yet. Restored by `jest.restoreAllMocks()`. */
export function holdClaims(h: BatchHarness): Gate {
  const g = gate();
  const real = h.port.bridge.claim.bind(h.port.bridge);
  jest
    .spyOn(h.port.bridge, 'claim')
    .mockImplementation(async (...args: Parameters<typeof real>) => {
      await g.promise;
      return real(...args);
    });
  return g;
}

/** Holds every `reserveForBatch` until `release()`, then runs the real one: a claim that has
 * committed and whose reservation is not decided. `reached()` says one is waiting. */
export function holdReservations(h: BatchHarness): Gate & { readonly reached: () => boolean } {
  const g = gate();
  const budgets = h.app.get(BudgetService);
  const real = budgets.reserveForBatch.bind(budgets);
  let reached = false;
  jest
    .spyOn(budgets, 'reserveForBatch')
    .mockImplementation(async (...args: Parameters<typeof real>) => {
      reached = true;
      await g.promise;
      return real(...args);
    });
  return { ...g, reached: () => reached };
}
