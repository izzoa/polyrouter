// The hop (add-bridge-fallback design D5, D6): its gates, its order, its refusals and a create the
// upstream rejected at any attempt, over a REAL `BatchService` whose collaborators (the port,
// pricing, budgets, the adapter) are fakes that log what they were asked, so the claim move, the
// reservation, the create and the persisted id are seen in order. The store's own rules (the move
// in one transaction, the slots, the single winner) are proven in
// `test/bridge/bridge-hop-store.e2e-spec.ts`.
import 'reflect-metadata';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import {
  ProviderError,
  cacheTtlOf,
  getAdapter,
  type BatchItemOutcome,
  type BatchSubmitInput,
  type NormalizedRequest,
  type ProviderErrorKind,
} from '@polyrouter/data-plane';
import {
  userPrincipal,
  type BatchJobRow,
  type BridgeHopInput,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import type { AdmitInput, AdmitResult, BatchAdmission } from '../admission/batch-admission.service';
import { BatchService, type BridgeHopSubmission } from '../batch/batch.service';
import type { BatchRuntime } from '../batch/batch.config';
import { InProcessBridgeWakeBus, type BridgeWakeEvent } from '../batch/bridge-wake.bus';
import { BudgetEnforcementUnavailableError } from '../budgets/budget-service';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { BridgeRequired, ProxyError, renderProxyError } from '../proxy/proxy-errors';
import type { BridgeAttempt } from './bridge-attempt';
import {
  bridgeCacheConfigSchema,
  resolveBridgeCacheRuntime,
  type BridgeCacheRuntime,
} from './bridge-cache.config';
import { bridgeConfigSchema, resolveBridgeRuntime } from './bridge.config';
import { BridgeService } from './bridge.service';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';
import { promptCacheKeyFor } from './cache-key';
import { chooseHold } from './hold-rule';
import type { BridgeHandoff, BridgeRequestContext, HoldControl } from './bridge.types';
import { endHopDueTurn, type EndedTurn, type TurnEndEffects } from './turn-end';

const P: Principal = userPrincipal('owner-1');
const AGENT = 'agent-1';
const HOUR = 3_600_000;

type Chain = Array<{ modelId: string; position: number; mode: 'batch' | 'any' }>;

interface Entry {
  /** False: its provider carries no batch seam. */
  seam?: boolean;
  /** True: its seam declares the cache TTL lever, so a request's marker layout is checked. */
  ttlLever?: boolean;
  /** What its create does: succeed, or be rejected with this kind. */
  create?: ProviderErrorKind;
  /** Its create returns only once this settles. */
  held?: Promise<void>;
}

interface RigOptions {
  /** One entry per provider name; the chain is those names at positions 0, 1, ... */
  entries?: Record<string, Entry>;
  chain?: Chain;
  batchesOn?: boolean;
  ready?: boolean;
  tierMode?: 'bridge' | 'refuse';
  tierGone?: boolean;
  reserve?: 'reserved' | 'rejected' | 'unavailable';
  /** What the store answers a hop with, instead of making one. */
  hopAnswer?: { lost: true } | { refused: 'bridge_capacity' };
  /** The turn's start as the store reads it for a later attempt. */
  turnStart?: Date;
  /** An owner's cancel recorded while the create was out. */
  cancelledDuringCreate?: boolean;
  /** What a result read of any attempt answers. */
  results?: BatchItemOutcome[];
  /** The tier's stored cache lifetime; `keep` by default. */
  cacheTtl?: 'keep' | '1h';
  /** The cache policy's knobs; left out, the service's own defaults apply. */
  cacheRt?: BridgeCacheRuntime;
  /** The metrics registry the service counts the cache policy's decisions in; left out, none. */
  metrics?: ProxyMetrics;
  /** The batch 1-hour write rate every entry's price states; left out, none is known. */
  rate1h?: number;
  /** The provider admission gate the batch service is built with; left out, none. */
  admission?: BatchAdmission;
}

/** The row a hop leaves from: attempt 1 on position 0, ended and hop-due. */
const head = (over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id: 'job-1',
    ownerUserId: 'owner-1',
    agentId: AGENT,
    origin: 'bridge',
    providerId: 'a',
    modelId: 'm-a',
    tierAssigned: 'night',
    status: 'expired',
    errorKind: null,
    submittedAt: new Date(Date.now() - 60_000),
    terminalAt: new Date(),
    resultsExpireAt: null,
    cancelRequested: false,
    bridgeSlot: 0,
    bridgeClosedAt: null,
    bridgeDeliveredAt: null,
    bridgeTurnId: 'job-1',
    bridgeAttempt: 1,
    bridgeEntryPosition: 0,
    bridgeDeadlineAt: null,
    bridgeHopDueAt: new Date(),
    requestedMaxTokens: 40,
    completedCount: 0,
    failedCount: 0,
    ...over,
  }) as unknown as BatchJobRow;

/** The turn's newest attempt among the fake rows, as the store's `turnHead` reads it. */
const headOf = (rows: Map<string, BatchJobRow>, turnId: string): BatchJobRow | null =>
  [...rows.values()]
    .filter((row) => (row.bridgeTurnId ?? row.id) === turnId)
    .sort((a, b) => (b.bridgeAttempt ?? 1) - (a.bridgeAttempt ?? 1))[0] ?? null;

function rig(opts: RigOptions = {}) {
  const entries: Record<string, Entry> = opts.entries ?? { a: {}, b: {} };
  const chain: Chain =
    opts.chain ??
    Object.keys(entries).map((name, position) => ({
      modelId: `m-${name}`,
      position,
      mode: 'batch' as const,
    }));
  const log: string[] = [];
  const reads: string[] = [];
  const rows = new Map<string, BatchJobRow>();
  const submitted: Array<{ provider: string; input: BatchSubmitInput }> = [];
  const hops: BridgeHopInput[] = [];
  const hints: Array<{ tier: string; until: Date }> = [];
  const released: number[] = [];
  const records: Array<Record<string, unknown>> = [];
  const wakes: BridgeWakeEvent[] = [];
  /** Runs inside the hop's insert, as another waiter of the turn would see the new row. */
  const onHopInsert: { run: (row: BatchJobRow) => void } = { run: () => undefined };

  const insert = (job: Record<string, unknown>, over: Partial<BatchJobRow>): BatchJobRow => {
    const row = head({
      ...(job as Partial<BatchJobRow>),
      status: 'submitting',
      submittedAt: new Date(),
      terminalAt: null,
      bridgeHopDueAt: null,
      ...over,
    });
    rows.set(row.id, row);
    return row;
  };
  const patch = (id: string, change: Partial<BatchJobRow>): BatchJobRow | null => {
    const row = rows.get(id);
    if (row === undefined) return null;
    const next = { ...row, ...change } as BatchJobRow;
    rows.set(id, next);
    return next;
  };
  const db = {
    agents: {
      findById: () => {
        reads.push('agent');
        return Promise.resolve({ id: AGENT, bridgeReady: opts.ready ?? true });
      },
    },
    tiers: {
      list: () => {
        reads.push('chain');
        return Promise.resolve(
          opts.tierGone === true
            ? []
            : [
                {
                  id: 't-night',
                  key: 'night',
                  interactiveMode: opts.tierMode ?? 'bridge',
                  bridgeDrainUntil: null,
                  bridgeAttemptDeadlineMs: 3 * HOUR,
                  bridgeCacheTtl: opts.cacheTtl ?? 'keep',
                },
              ],
        );
      },
    },
    routingRules: { list: () => Promise.resolve([]) },
    models: {
      findById: (_p: Principal, id: string) =>
        Promise.resolve({ id, externalModelId: `x-${id.slice(2)}` }),
      listForPrincipal: () =>
        Promise.resolve(
          Object.keys(entries).map((name) => ({
            id: `m-${name}`,
            providerId: name,
            externalModelId: `x-${name}`,
            variant: null,
          })),
        ),
    },
    routingEntries: { listForTier: () => Promise.resolve(chain.map((e) => ({ ...e }))) },
    providers: {
      findById: (_p: Principal, id: string) =>
        Promise.resolve({
          id,
          name: id,
          kind: 'local',
          protocol: 'openai_compatible',
          baseUrl: `http://127.0.0.1:1/${id}`,
          firstByteTimeoutMs: null,
          idleTimeoutMs: null,
        }),
    },
    bridge: {
      claim: (
        _p: Principal,
        input: { job: Record<string, unknown>; entryPosition: number },
        onInserted: (row: BatchJobRow) => void,
      ) => {
        log.push('claim');
        const row = insert(input.job, {
          bridgeTurnId: input.job['id'] as string,
          bridgeAttempt: 1,
          bridgeEntryPosition: input.entryPosition,
        });
        onInserted(row);
        return Promise.resolve({ row });
      },
      hop: (_p: Principal, input: BridgeHopInput, onInserted: (row: BatchJobRow) => void) => {
        log.push('hop');
        hops.push(input);
        if (opts.hopAnswer !== undefined) return Promise.resolve(opts.hopAnswer);
        patch(input.previousJobId, { bridgeClosedAt: new Date(), bridgeHopDueAt: null });
        const row = insert(input.job as unknown as Record<string, unknown>, {
          bridgeTurnId: input.turnId,
          bridgeAttempt: (rows.get(input.previousJobId)?.bridgeAttempt ?? 1) + 1,
          bridgeEntryPosition: input.entryPosition,
        });
        onInserted(row);
        onHopInsert.run(row);
        return Promise.resolve({ row });
      },
      turnStart: () => {
        reads.push('turnStart');
        return Promise.resolve(opts.turnStart ?? new Date(Date.now() - 60_000));
      },
      turnHead: (_p: Principal, turnId: string) => Promise.resolve(headOf(rows, turnId)),
      listTurn: (_p: Principal, turnId: string) =>
        Promise.resolve(
          [...rows.values()]
            .filter((row) => (row.bridgeTurnId ?? row.id) === turnId)
            .sort((a, b) => (a.bridgeAttempt ?? 1) - (b.bridgeAttempt ?? 1)),
        ),
      endHopDue: (_p: Principal, id: string, o: { closeClaim: boolean }) => {
        // One conditional update: only a head that still carries its stamp is returned.
        const row = rows.get(id);
        if (row === undefined || row.bridgeHopDueAt === null) return Promise.resolve(null);
        log.push(o.closeClaim ? 'end:close' : 'end:keep');
        return Promise.resolve(
          patch(id, {
            bridgeHopDueAt: null,
            ...(o.closeClaim ? { bridgeClosedAt: new Date() } : {}),
          }),
        );
      },
      raiseDrainHint: (_p: Principal, tier: string, until: Date) => {
        hints.push({ tier, until });
        return Promise.resolve();
      },
      closeClaim: (_p: Principal, id: string) => {
        log.push('close');
        patch(id, { bridgeClosedAt: new Date() });
        return Promise.resolve(true);
      },
    },
    batchJobs: {
      findById: (_p: Principal, id: string) => Promise.resolve(rows.get(id) ?? null),
      update: (_p: Principal, id: string, change: Partial<BatchJobRow>) => {
        log.push('persist');
        return Promise.resolve(patch(id, change));
      },
      discard: (_p: Principal, id: string) => {
        log.push('discard');
        rows.delete(id);
        return Promise.resolve(true);
      },
      fail: (_p: Principal, id: string, errorKind: string, o?: { hopDue?: boolean }) => {
        log.push(o?.hopDue === true ? 'fail:hopDue' : 'fail');
        const cancelled = opts.cancelledDuringCreate === true;
        return Promise.resolve(
          patch(id, {
            status: 'failed',
            errorKind: errorKind as BatchJobRow['errorKind'],
            terminalAt: new Date(),
            cancelRequested: cancelled,
            // The store never stamps over an owner's recorded cancel.
            bridgeHopDueAt: o?.hopDue === true && !cancelled ? new Date() : null,
          }),
        );
      },
    },
    requestAttempts: { insertMany: () => Promise.resolve() },
    requestLogs: {
      insertManyReturning: (_p: Principal, inserted: Array<Record<string, unknown>>) => {
        log.push('record');
        records.push(...inserted);
        return Promise.resolve({ insertedIds: inserted.map((r) => r['id'] as string) });
      },
    },
  } as unknown as PersistencePort;

  const budgets = {
    reserveForBatch: () => {
      log.push('reserve');
      if (opts.reserve === 'unavailable') {
        return Promise.reject(new BudgetEnforcementUnavailableError());
      }
      return Promise.resolve(
        opts.reserve === 'rejected'
          ? {
              outcome: 'rejected',
              hit: { budget: { name: 'cap' }, resetAt: new Date('2030-01-01T00:00:00Z') },
            }
          : { outcome: 'reserved' },
      );
    },
    hasBlockBudget: () => Promise.resolve(false),
    releaseForBatch: () => {
      released.push(1);
      return Promise.resolve();
    },
  };
  const pricing = {
    resolveBatchPricing: () =>
      Promise.resolve({
        snapshot: {
          priceVersionId: 'pv-1',
          modelKey: 'k',
          inputPricePer1m: 2,
          outputPricePer1m: 8,
          cacheReadPricePer1m: null,
          cacheWritePricePer1m: null,
          cacheWrite1hPricePer1m: opts.rate1h ?? null,
          cacheWrite1hBasis: null,
          isFree: false,
          source: 'catalog',
        },
        maxOutputTokens: 1000,
      }),
  };
  const factory = (config: { providerId: string }) => {
    const entry = entries[config.providerId] ?? {};
    return {
      batch:
        entry.seam === false
          ? undefined
          : {
              limits: {
                admission: { family: 'openai', dimensions: [], countsEveryCall: false },
                maxItems: null,
                maxBytes: null,
                customIdPattern: null,
                completionWindowMs: 86_400_000,
                textOnly: false,
                cacheLevers: { ttl: entry.ttlLever === true, cacheKey: false },
              },
              results: () =>
                (async function* () {
                  await Promise.resolve();
                  yield* opts.results ?? [];
                })(),
              submit: (input: BatchSubmitInput) => {
                log.push('create');
                submitted.push({ provider: config.providerId, input });
                if (entry.create !== undefined) {
                  return Promise.reject(
                    new ProviderError(entry.create, 'rejected', {
                      status: entry.create === 'bad_request' ? 400 : 529,
                    }),
                  );
                }
                return Promise.resolve(entry.held).then(() => ({
                  upstreamId: `up-${config.providerId}`,
                  status: 'validating' as const,
                  completionWindowMs: 86_400_000,
                  resultsExpireAt: null,
                }));
              },
            },
    };
  };
  const cfg = {
    enabled: opts.batchesOn ?? true,
    maxItems: 50,
    maxBodyBytes: 1_000_000,
    windowMarginMs: HOUR,
  };
  const bus = new InProcessBridgeWakeBus();
  jest.spyOn(bus, 'publish').mockImplementation((wake) => {
    wakes.push(wake);
  });
  const batch = new BatchService(
    db,
    cfg as never,
    { key: 'k', mode: 'selfhosted' } as unknown as BatchRuntime,
    factory as never,
    pricing as never,
    budgets as never,
    {} as never,
    bus,
    undefined,
    undefined,
    opts.admission,
  );
  Object.assign(batch, {
    builder: {
      buildConfig: (_p: unknown, provider: { id: string }) =>
        Promise.resolve({ kind: 'local', providerId: provider.id }),
    },
  });
  const rt = { ...resolveBridgeRuntime(bridgeConfigSchema.parse({})), wakePollMs: 5 };
  const registry = new BridgeWaiterRegistry(rt);
  const svc = new BridgeService(
    db,
    rt,
    batch,
    registry,
    bus,
    undefined,
    opts.metrics,
    undefined,
    opts.cacheRt,
  );
  return {
    svc,
    batch,
    db,
    registry,
    rt,
    log,
    reads,
    rows,
    submitted,
    hops,
    hints,
    released,
    records,
    wakes,
    chain,
    onHopInsert,
  };
}

type Rig = ReturnType<typeof rig>;

const IR: NormalizedRequest = {
  ...getAdapter('openai').requestIn({
    model: 'night',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 40,
    stream: true,
    stream_options: { include_usage: true },
  }),
};

const ctx = (
  protocol: 'openai' | 'anthropic' = 'openai',
  headers: BridgeRequestContext['headers'] = {},
): BridgeRequestContext => ({
  principal: P,
  agentId: AGENT,
  bridgeReady: false,
  protocol,
  headers,
  wireBody: { model: 'night' },
  signal: new AbortController().signal,
  arrivedAt: new Date(),
});

function holdControl() {
  const set: Array<string | null> = [];
  const control: HoldControl = {
    cancelEarlyCommit: () => false,
    headersSent: () => false,
    setBatchIdHeader: (id) => {
      set.push(id);
      return true;
    },
    onFinish: () => undefined,
  };
  return { control, set };
}

/** The span an attempt reports into. */
const trace = () => ({ mode: 'buffered' as const, outcome: undefined });

/** A waiter attached to a row's turn (a bare id is a first attempt), holding the request unless
 * `holds` is false. */
function waiter(r: Rig, job: string | BatchJobRow, holds = true, boundMs = 60_000) {
  const hold = holdControl();
  const attempt: BridgeAttempt = r.svc['begin'](hold.control)!;
  attempt.arm({
    signal: new AbortController().signal,
    wakePollMs: r.rt.wakePollMs,
    boundAt: new Date(Date.now() + boundMs),
  });
  r.svc['bindCommitted'](
    attempt,
    typeof job === 'string' ? { id: job, bridgeTurnId: null, bridgeAttempt: 1 } : job,
  );
  if (holds) attempt.held = { tierKey: 'night', request: IR, chars: 90 };
  return { attempt, hold, end: () => r.svc['end'](attempt) };
}

/** Waits for the detached submission this attempt drives. */
async function settled(attempt: BridgeAttempt) {
  while (attempt.sub === undefined) await attempt.next();
  return attempt.sub;
}

const waitOn = (
  r: Rig,
  attempt: BridgeAttempt,
  hold: HoldControl,
  protocol: 'openai' | 'anthropic' = 'openai',
) =>
  r.svc['waitOn'](
    attempt,
    ctx(protocol),
    chooseHold({
      stream: false,
      headers: {},
      knobs: { nonstreamHoldMs: 60_000, earlyCommitMs: 0, heartbeatMs: 0 },
      earlyCommitFired: false,
      arrivedAt: new Date(),
    }),
    { hold, stream: false },
    trace(),
  );

const rejection = async (p: Promise<unknown>): Promise<ProxyError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof ProxyError) return e;
    throw e;
  }
  throw new Error('expected a ProxyError');
};

const saved = { secret: process.env['API_KEY_HMAC_SECRET'], mode: process.env['MODE'] };
beforeAll(() => {
  process.env['API_KEY_HMAC_SECRET'] = 'd'.repeat(64);
  process.env['MODE'] = 'selfhosted';
});
afterAll(() => {
  if (saved.secret === undefined) delete process.env['API_KEY_HMAC_SECRET'];
  else process.env['API_KEY_HMAC_SECRET'] = saved.secret;
  if (saved.mode === undefined) delete process.env['MODE'];
  else process.env['MODE'] = saved.mode;
});

/** Hops once from `from` and waits for the submission, if one started. */
async function hopFrom(
  r: Rig,
  from: BatchJobRow = head(),
  headers: BridgeRequestContext['headers'] = {},
) {
  r.rows.set(from.id, from);
  const w = waiter(r, from);
  const step = await r.svc['hop'](w.attempt, from, ctx('openai', headers), trace());
  const sub = step.kind === 'wait' ? await settled(w.attempt) : undefined;
  return { ...w, step, sub };
}

describe('the hop gates (add-bridge-fallback D5, Q4)', () => {
  it.each<[string, RigOptions, Partial<BatchJobRow>, 'gated' | 'exhausted', string[]]>([
    ['batches switched off', { batchesOn: false }, {}, 'gated', []],
    ['an agent no longer ready', { ready: false }, {}, 'gated', ['agent']],
    ['a tier switched to refuse', { tierMode: 'refuse' }, {}, 'gated', ['agent', 'chain']],
    [
      'a tier no longer wholly reserved',
      {
        chain: [
          { modelId: 'm-a', position: 0, mode: 'batch' },
          { modelId: 'm-b', position: 1, mode: 'any' },
        ],
      },
      {},
      'gated',
      ['agent', 'chain'],
    ],
    ['a tier since deleted', { tierGone: true }, {}, 'gated', ['agent', 'chain']],
    [
      'too little of the turn left',
      {},
      { submittedAt: new Date(Date.now() - 24 * HOUR + 60_000) },
      'gated',
      ['agent', 'chain'],
    ],
    [
      "a later attempt whose turn's start is too old",
      { turnStart: new Date(Date.now() - 24 * HOUR + 60_000), entries: { a: {}, b: {}, c: {} } },
      { id: 'job-2', bridgeAttempt: 2, bridgeEntryPosition: 1 },
      'gated',
      ['agent', 'chain', 'turnStart'],
    ],
    [
      'no entry above the last one',
      {},
      { bridgeEntryPosition: 1 },
      'exhausted',
      ['agent', 'chain'],
    ],
    [
      'no entry above that can serve',
      { entries: { a: {}, b: { seam: false } } },
      {},
      'exhausted',
      ['agent', 'chain', 'chain'],
    ],
    [
      'a head with no recorded position',
      {},
      { bridgeEntryPosition: null },
      'exhausted',
      ['agent', 'chain'],
    ],
  ])('%s: nothing is submitted and the turn ends', async (_label, opts, over, reason, reads) => {
    const r = rig(opts);
    const { step, hold } = await hopFrom(r, head(over));
    expect(step).toEqual({ kind: 'end', reason });
    expect(r.log).toEqual([]);
    expect(r.submitted).toEqual([]);
    // In order, and nothing past the first failed gate.
    expect(r.reads).toEqual(reads);
    // The turn's first job stays named, whichever attempt is its head.
    expect(hold.set).toEqual(['job-1']);
  });

  it('a waiter that holds no request cannot hop: batch_pending, and nothing is read', async () => {
    const r = rig();
    r.rows.set('job-1', head());
    const w = waiter(r, 'job-1', false);
    const err = await rejection(r.svc['hop'](w.attempt, head(), ctx(), trace()));
    expect(err.code).toBe('batch_pending');
    expect(err.status).toBe(429);
    expect(err.headers['x-should-retry']).toBe('true');
    expect(w.hold.set).toEqual(['job-1']);
    expect([r.reads, r.log]).toEqual([[], []]);
    w.end();
  });

  it('a waiter whose client left starts nothing', async () => {
    const r = rig();
    r.rows.set('job-1', head());
    const w = waiter(r, 'job-1');
    w.attempt.aborted = true;
    await expect(r.svc['hop'](w.attempt, head(), ctx(), trace())).resolves.toEqual({
      kind: 'wait',
    });
    expect(r.log).toEqual([]);
    w.end();
  });
});

describe('a hop that passes its gates (add-bridge-fallback D6)', () => {
  it('moves the claim, then reserves, creates and persists the id, in that order, never counting a cap', async () => {
    const r = rig();
    const { step, sub, hold, end } = await hopFrom(r);
    expect(step).toEqual({ kind: 'wait' });
    expect(sub).toEqual({ kind: 'committed' });
    // The claim's caps live in `claim`: a hop never calls it.
    expect(r.log).toEqual(['hop', 'reserve', 'create', 'persist']);
    expect(r.hops[0]).toMatchObject({
      previousJobId: 'job-1',
      turnId: 'job-1',
      entryPosition: 1,
      identicalSlots: r.rt.identicalSlots,
    });
    expect(r.hops[0]!.job).toMatchObject({
      agentId: AGENT,
      providerId: 'b',
      modelId: 'm-b',
      tierAssigned: 'night',
      priceMode: 'batch',
    });
    // The final entry: its deadline is the turn's.
    expect(r.hops[0]!.deadlineAt.getTime()).toBeLessThanOrEqual(Date.now() + 24 * HOUR - 55_000);
    expect(r.hops[0]!.deadlineAt.getTime()).toBeGreaterThan(Date.now() + 23 * HOUR);
    // The tier's chain keeps the waiter bound to the same job.
    expect(hold.set).toEqual(['job-1']);
    end();
  });

  it("submits the held IR as a non-streaming item with an id derived from the new job, and leaves the caller's IR alone", async () => {
    const r = rig();
    const before = structuredClone(IR);
    const { end } = await hopFrom(r);
    const { input, provider } = r.submitted[0]!;
    expect(provider).toBe('b');
    const item = input.items[0]!;
    expect(item.request.stream).toBe(false);
    expect(item.request).not.toHaveProperty('includeUsage');
    expect(item.customId).toBe(`pr-${r.hops[0]!.job.id}`);
    expect(input.jobId).toBe(r.hops[0]!.job.id);
    expect(IR).toStrictEqual(before);
    expect(IR.stream).toBe(true);
    end();
  });

  it('gives a non-final attempt the tier deadline, and reads the next entry by position from the current chain', async () => {
    // The owner deleted B between the pick and the hop: C is the first reserved entry above A.
    const gone = rig({
      entries: { a: {}, b: {}, c: {} },
      chain: [
        { modelId: 'm-a', position: 0, mode: 'batch' },
        { modelId: 'm-c', position: 2, mode: 'batch' },
      ],
    });
    (await hopFrom(gone)).end();
    expect(gone.submitted.map((s) => s.provider)).toEqual(['c']);

    // The owner added a reserved entry above A: it is taken in position order.
    const added = rig({
      entries: { a: {}, b: {}, c: {} },
      chain: [
        { modelId: 'm-a', position: 0, mode: 'batch' },
        { modelId: 'm-c', position: 3, mode: 'batch' },
        { modelId: 'm-b', position: 1, mode: 'batch' },
      ],
    });
    (await hopFrom(added)).end();
    expect(added.submitted.map((s) => s.provider)).toEqual(['b']);
    expect(added.hops[0]!.entryPosition).toBe(1);
    const deadline = added.hops[0]!.deadlineAt.getTime() - Date.now();
    expect(deadline).toBeGreaterThan(3 * HOUR - 5_000);
    expect(deadline).toBeLessThanOrEqual(3 * HOUR);
  });

  it("a hop still creating at the waiter's bound answers batch_pending while the create goes on, tracked for shutdown", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const r = rig({ entries: { a: {}, b: { held } } });
    r.rows.set('job-1', head());
    const w = waiter(r, 'job-1', true, 30);
    await expect(r.svc['hop'](w.attempt, head(), ctx(), trace())).resolves.toEqual({
      kind: 'wait',
    });
    const err = await rejection(waitOn(r, w.attempt, w.hold.control));
    expect(err.code).toBe('batch_pending');
    // The turn's job is still the one named, and the row is not read while the hop is out.
    expect(w.hold.set).toEqual(['job-1']);
    expect(r.reads.filter((x) => x === 'agent')).toHaveLength(1);
    const nextId = r.hops[0]!.job.id;
    expect([...r.batch.inFlightCreateIds()]).toEqual([nextId]);
    await expect(r.batch.awaitCreates(5)).resolves.toBe(false);
    // The client leaving cannot cut the create: it ends on its own and persists its id.
    w.end();
    release();
    await expect(r.batch.awaitCreates(1_000)).resolves.toBe(true);
    expect(r.rows.get(nextId)).toMatchObject({ upstreamBatchId: 'up-b', status: 'validating' });
  });

  // add-bridge-cache-policy D3: the layout is one more reason an entry cannot serve, at a hop too.
  it('hops past a later entry whose seam would reject the cache layout, to the next that can serve', async () => {
    const marked = getAdapter('anthropic').requestIn({
      model: 'night',
      max_tokens: 40,
      messages: [
        {
          role: 'user',
          content: Array.from({ length: 5 }, (_, i) => ({
            type: 'text',
            text: `b${i}`,
            cache_control: { type: 'ephemeral' },
          })),
        },
      ],
    });
    const hopWith = async (r: Rig) => {
      r.rows.set('job-1', head());
      const w = waiter(r, head());
      w.attempt.held = { tierKey: 'night', request: marked, chars: 90 };
      const step = await r.svc['hop'](w.attempt, head(), ctx(), trace());
      const sub = step.kind === 'wait' ? await settled(w.attempt) : undefined;
      w.end();
      return { step, sub };
    };

    const past = rig({ entries: { a: {}, b: { ttlLever: true }, c: {} } });
    await expect(hopWith(past)).resolves.toMatchObject({ sub: { kind: 'committed' } });
    expect(past.submitted.map((s) => s.provider)).toEqual(['c']);
    expect(past.hops[0]!.entryPosition).toBe(2);

    // With nothing else above, the turn is exhausted: no hop submits that layout.
    const none = rig({ entries: { a: {}, b: { ttlLever: true } } });
    await expect(hopWith(none)).resolves.toMatchObject({
      step: { kind: 'end', reason: 'exhausted' },
    });
    expect(none.submitted).toEqual([]);
    expect(none.log).toEqual([]);
  });

  it('a lost race is a value: the waiter reads the head again and waits on it', async () => {
    const r = rig({ hopAnswer: { lost: true } });
    const w = await hopFrom(r);
    expect(w.sub).toEqual({ kind: 'lost' });
    expect(r.log).toEqual(['hop']);
    // The waiter re-reads the head and waits on the job it finds running.
    r.rows.set('job-1', head({ status: 'in_progress', terminalAt: null, bridgeHopDueAt: null }));
    const read = jest.spyOn(r.db.bridge, 'turnHead');
    setTimeout(() => {
      w.attempt.boundReached = true;
      w.attempt.notify();
    }, 25);
    expect((await rejection(waitOn(r, w.attempt, w.hold.control))).code).toBe('batch_pending');
    expect(read).toHaveBeenCalledWith(P, 'job-1');
    w.end();
  });

  it('with no slot free the turn stays hop-due and the waiter answers batch_pending, never bridge_capacity', async () => {
    const r = rig({ hopAnswer: { refused: 'bridge_capacity' } });
    const w = await hopFrom(r);
    expect(w.sub).toEqual({ kind: 'pending' });
    expect(r.log).toEqual(['hop']);
    const err = await rejection(waitOn(r, w.attempt, w.hold.control));
    expect(err.code).toBe('batch_pending');
    expect(err.headers['retry-after']).toBe(String(r.rt.retryAfterS));
    expect(w.hold.set).toEqual(['job-1']);
    expect(r.rows.get('job-1')!.bridgeHopDueAt).not.toBeNull();
    w.end();
  });
});

describe('a create the upstream rejected, at any attempt (add-bridge-fallback D3, D6)', () => {
  /** The claimer's first attempt, driven as `admitNew` drives it. */
  const claim = async (r: Rig) => {
    const hold = holdControl();
    const attempt = r.svc['begin'](hold.control)!;
    attempt.arm({
      signal: new AbortController().signal,
      wakePollMs: r.rt.wakePollMs,
      boundAt: new Date(Date.now() + 60_000),
    });
    attempt.held = { tierKey: 'night', request: IR, chars: 90 };
    attempt.beginSubmission();
    const sub = await r.svc['driveClaim'](
      {
        kind: 'claim',
        tier: {
          id: 't-night',
          key: 'night',
          interactiveMode: 'bridge',
          bridgeDrainUntil: null,
          bridgeAttemptDeadlineMs: 3 * HOUR,
          bridgeCacheTtl: 'keep',
        },
        entries: r.chain,
        protocol: 'openai',
        wireBody: { model: 'night' },
        request: IR,
        chars: 90,
        slot: 0,
      },
      ctx(),
      attempt,
      0,
    );
    attempt.settle(sub);
    const id = r.registry.jobOf(attempt.waiter)!;
    return { attempt, hold, sub, id, row: () => r.rows.get(id)! };
  };

  it('a 529 at attempt 1 leaves the turn hop-due, and the same waiter hops to attempt 2 without a retry', async () => {
    const r = rig({ entries: { a: { create: 'unavailable' }, b: {} } });
    const first = await claim(r);
    expect(first.sub).toEqual({ kind: 'committed' });
    expect(r.log).toEqual(['claim', 'reserve', 'create', 'fail:hopDue']);
    expect(r.released).toHaveLength(1);
    // Nothing recorded, the claim open, the turn hop-due and covered until its deadline.
    expect(r.records).toEqual([]);
    expect(first.row()).toMatchObject({
      status: 'failed',
      errorKind: 'unavailable',
      bridgeClosedAt: null,
    });
    expect(first.row().bridgeHopDueAt).not.toBeNull();
    expect(r.hints.map((h) => h.tier)).toEqual(['night']);
    expect(r.hints[0]!.until.getTime()).toBe(first.row().submittedAt.getTime() + r.rt.turnTotalMs);
    expect(r.wakes).toContainEqual({ jobId: first.id, kind: 'finished' });

    const step = await r.svc['hop'](first.attempt, first.row(), ctx(), trace());
    expect(step).toEqual({ kind: 'wait' });
    expect(await settled(first.attempt)).toEqual({ kind: 'committed' });
    expect(r.submitted.map((s) => s.provider)).toEqual(['a', 'b']);
    expect(r.log.slice(4)).toEqual(['hop', 'reserve', 'create', 'persist']);
    expect(r.hops[0]).toMatchObject({ previousJobId: first.id, turnId: first.id });
  });

  it('a bad_request ends the turn with that rejection mapped, closes the claim and records it', async () => {
    const r = rig({ entries: { a: { create: 'bad_request' }, b: {} } });
    const first = await claim(r);
    expect(first.sub.kind).toBe('failed');
    const error = (first.sub as { error: ProxyError }).error;
    expect(error.status).toBe(400);
    expect(error.headers['x-should-retry']).toBe('false');
    expect(r.log).toEqual(['claim', 'reserve', 'create', 'fail', 'record', 'close']);
    expect(r.submitted).toHaveLength(1);
    expect(r.hints).toEqual([]);
    expect(first.row().bridgeHopDueAt).toBeNull();
  });

  it.each<[string, RigOptions]>([
    ['no later entry', { entries: { a: { create: 'unavailable' } } }],
    [
      "an owner's cancel recorded while the create was out",
      { entries: { a: { create: 'unavailable' }, b: {} }, cancelledDuringCreate: true },
    ],
  ])('a walking kind with %s ends the turn as a first-entry rejection did', async (_l, opts) => {
    const r = rig(opts);
    const first = await claim(r);
    expect(first.sub.kind).toBe('failed');
    // The mapped `unavailable`: 503 to the client, retryable.
    expect((first.sub as { error: ProxyError }).error.status).toBe(503);
    expect(r.log.slice(-2)).toEqual(['record', 'close']);
    expect(r.submitted).toHaveLength(1);
    expect(r.hints).toEqual([]);
  });

  it('at a hop: a walking kind is hop-due again, and a stop kind answers the waiter with that rejection', async () => {
    const walking = rig({ entries: { a: {}, b: { create: 'rate_limit' }, c: {} } });
    const hopped = await hopFrom(walking);
    expect(hopped.sub).toEqual({ kind: 'committed' });
    expect(walking.log).toEqual(['hop', 'reserve', 'create', 'fail:hopDue']);
    const next = walking.rows.get(walking.hops[0]!.job.id)!;
    expect(next.bridgeHopDueAt).not.toBeNull();
    expect(next.bridgeClosedAt).toBeNull();
    // The same waiter hops again, on to C.
    await walking.svc['hop'](hopped.attempt, next, ctx(), trace());
    expect(await settled(hopped.attempt)).toEqual({ kind: 'committed' });
    expect(walking.submitted.map((s) => s.provider)).toEqual(['b', 'c']);
    hopped.end();

    const stop = rig({ entries: { a: {}, b: { create: 'bad_request' }, c: {} } });
    const refused = await hopFrom(stop);
    expect(refused.sub?.kind).toBe('failed');
    const err = await rejection(waitOn(stop, refused.attempt, refused.hold.control));
    expect(err.status).toBe(400);
    expect(stop.log.slice(-2)).toEqual(['record', 'close']);
    // The turn's row is its final attempt's, with the one it hopped from as the trail.
    expect(stop.records).toHaveLength(1);
    expect(stop.records[0]).toMatchObject({
      status: 'error',
      errorKind: 'bad_request',
      attemptFailures: [{ index: 0, model: 'x-a', kind: 'expired', dispatched: true }],
      routingReason: 'explicit tier night batch bridge; fell back after: expired@x-a',
    });
    // The turn's job is still the one named.
    expect(refused.hold.set).toEqual(['job-1']);
    refused.end();
  });

  it('nothing is recorded, announced or counted while the walk continues', async () => {
    const r = rig({ entries: { a: { create: 'unavailable' }, b: {} } });
    const { effects } = recordedEffects(r);
    const first = await claim(r);
    await r.svc['hop'](first.attempt, first.row(), ctx(), trace());
    expect(await settled(first.attempt)).toEqual({ kind: 'committed' });
    expect(effects.record).not.toHaveBeenCalled();
    expect(effects.announce).not.toHaveBeenCalled();
    expect(effects.count).not.toHaveBeenCalled();
  });

  it.each<[string, RigOptions, 'terminal' | 'exhausted' | 'cancelled']>([
    ['a request-class kind', { entries: { a: { create: 'bad_request' }, b: {} } }, 'terminal'],
    ['no later entry', { entries: { a: { create: 'unavailable' } } }, 'exhausted'],
    [
      "the owner's cancel",
      { entries: { a: { create: 'unavailable' }, b: {} }, cancelledDuringCreate: true },
      'cancelled',
    ],
  ])('a rejected create that ends the turn (%s) ends it once', async (_label, opts, reason) => {
    const r = rig(opts);
    const { effects, ended } = recordedEffects(r);
    await claim(r);
    expect(effects.record).toHaveBeenCalledTimes(1);
    expect(effects.count).toHaveBeenCalledTimes(1);
    expect(ended[0]).toMatchObject({
      reason,
      parent: { source: 'outcome', outcome: { status: 'error', billed: false } },
    });
  });
});

describe('a refusal at a hop ends the turn and reaches the submitter (add-bridge-fallback D6)', () => {
  it.each<[string, 'rejected' | 'unavailable', number, string]>([
    ['a 402 under a block budget', 'rejected', 402, 'budget_exceeded'],
    ['a fail-closed 503', 'unavailable', 503, 'budget_enforcement_unavailable'],
  ])(
    '%s discards the new row; the submitter gets it in its envelope, another waiter batch_pending',
    async (_label, reserve, status, code) => {
      const r = rig({ reserve });
      const { effects, ended } = recordedEffects(r);
      let other: ReturnType<typeof waiter> | undefined;
      // Another waiter of the turn is already waiting on the new row.
      r.onHopInsert.run = (row) => {
        other = waiter(r, row, false);
      };
      const w = await hopFrom(r);
      expect(w.sub?.kind).toBe('failed');
      expect(r.log).toEqual(['hop', 'reserve', 'discard']);
      expect(r.wakes).toContainEqual({ jobId: r.hops[0]!.job.id, kind: 'discarded' });
      // The submitter is bound to no job, and its refusal names none.
      expect(w.hold.set).toEqual(['job-1', null]);
      expect(r.registry.jobOf(w.attempt.waiter)).toBeNull();
      const err = await rejection(waitOn(r, w.attempt, w.hold.control));
      expect([err.status, err.code]).toEqual([status, code]);
      for (const protocol of ['openai', 'anthropic'] as const) {
        const rendered = renderProxyError(err, protocol);
        expect(rendered.status).toBe(status);
        expect(rendered.body).toMatchObject({ error: { message: err.publicMessage } });
      }
      // The previous attempt's claim was closed by the move: a retry is new work.
      expect(r.rows.get('job-1')!.bridgeClosedAt).not.toBeNull();
      // The turn ended, once, with the previous attempt as its final one.
      expect(effects.record).toHaveBeenCalledTimes(1);
      expect([ended[0]!.reason, ended[0]!.final.id]).toEqual(['budget', 'job-1']);
      expect((await rejection(waitOn(r, other!.attempt, other!.hold.control))).code).toBe(
        'batch_pending',
      );
      w.end();
      other!.end();
    },
  );
});

/** What the one winner of a turn's end is asked to do, recorded in order. */
function recordedEffects(r: Rig) {
  const ended: EndedTurn[] = [];
  const effects = {
    record: jest.fn((turn: EndedTurn) => {
      ended.push(turn);
      return Promise.resolve();
    }),
    announce: jest.fn(),
    count: jest.fn(),
  } satisfies TurnEndEffects;
  Object.assign(r.svc, { turnEnd: effects });
  return { effects, ended };
}

describe('a failed gate ends the turn once (add-bridge-fallback D4, D5; task 6.3)', () => {
  it('two waiters and the lane racing to end one turn make one row write, one event and one count', async () => {
    const r = rig({ batchesOn: false });
    const { effects, ended } = recordedEffects(r);
    r.rows.set('job-1', head());
    const first = waiter(r, 'job-1');
    const second = waiter(r, 'job-1');
    const [a, b] = await Promise.all([
      rejection(waitOn(r, first.attempt, first.hold.control)),
      rejection(waitOn(r, second.attempt, second.hold.control)),
      endHopDueTurn(r.db, effects, P, head(), { reason: 'unattended', closeClaim: true }),
    ]);
    // Winner and losers alike answer the final attempt's own rendering.
    expect([a.code, b.code]).toEqual(['batch_expired', 'batch_expired']);
    expect(effects.record).toHaveBeenCalledTimes(1);
    expect(effects.announce).toHaveBeenCalledTimes(1);
    expect(effects.count).toHaveBeenCalledTimes(1);
    expect(r.log.filter((x) => x.startsWith('end:'))).toEqual(['end:close']);
    // The winner is handed the head as the final attempt, its stamp cleared.
    expect(ended[0]!.final).toMatchObject({ id: 'job-1', bridgeHopDueAt: null });
    first.end();
    second.end();
  });

  it('writes the rows before it announces, and a failed write stops neither', async () => {
    const r = rig({ batchesOn: false });
    const order: string[] = [];
    Object.assign(r.svc, {
      turnEnd: {
        record: () => {
          order.push('record');
          return Promise.reject(new Error('db down'));
        },
        announce: () => order.push('announce'),
        count: () => order.push('count'),
      } satisfies TurnEndEffects,
    });
    r.rows.set('job-1', head());
    const w = waiter(r, 'job-1');
    expect((await rejection(waitOn(r, w.attempt, w.hold.control))).code).toBe('batch_expired');
    expect(order).toEqual(['record', 'announce', 'count']);
    w.end();
  });

  it.each<[string, RigOptions, Partial<BatchJobRow>, 'gated' | 'exhausted']>([
    ['batches switched off', { batchesOn: false }, {}, 'gated'],
    ['an agent no longer ready', { ready: false }, {}, 'gated'],
    ['a tier no longer stored bridge', { tierMode: 'refuse' }, {}, 'gated'],
    [
      'a tier no longer wholly reserved',
      {
        chain: [
          { modelId: 'm-a', position: 0, mode: 'batch' },
          { modelId: 'm-b', position: 1, mode: 'any' },
        ],
      },
      {},
      'gated',
    ],
    [
      'too little time left',
      {},
      { submittedAt: new Date(Date.now() - 24 * HOUR + 60_000) },
      'gated',
    ],
    ['no serviceable next entry', { entries: { a: {}, b: { seam: false } } }, {}, 'exhausted'],
  ])(
    "%s answers the final attempt's own expiry in both protocols, closing its claim",
    async (_label, opts, over, reason) => {
      for (const protocol of ['openai', 'anthropic'] as const) {
        const r = rig(opts);
        const { effects, ended } = recordedEffects(r);
        r.rows.set('job-1', head(over));
        const w = waiter(r, head(over));
        const err = await rejection(waitOn(r, w.attempt, w.hold.control, protocol));
        expect(err.status).toBe(504);
        expect(err.headers['x-should-retry']).toBe('true');
        expect(err.headers['retry-after']).toBe(String(r.rt.retryAfterS));
        const rendered = renderProxyError(err, protocol);
        expect(rendered.status).toBe(504);
        expect(rendered.body).toMatchObject(
          protocol === 'openai'
            ? { error: { type: 'api_error', code: 'batch_expired', message: err.publicMessage } }
            : { type: 'error', error: { type: 'api_error', message: err.publicMessage } },
        );
        if (protocol === 'anthropic') {
          expect((rendered.body as { error: object }).error).not.toHaveProperty('code');
        }
        expect(w.hold.set).toEqual(['job-1']);
        expect(r.log).toEqual(['end:close']);
        expect(r.submitted).toEqual([]);
        expect(r.rows.get('job-1')).toMatchObject({ bridgeHopDueAt: null });
        expect(r.rows.get('job-1')!.bridgeClosedAt).not.toBeNull();
        expect(effects.record).toHaveBeenCalledTimes(1);
        expect(ended[0]!.reason).toBe(reason);
        w.end();
      }
    },
  );

  it.each<[ProviderErrorKind, 'keep' | 'close', number, string]>([
    ['permission', 'keep', 403, 'false'],
    ['unknown_model', 'keep', 404, 'false'],
    ['rate_limit', 'close', 429, 'true'],
  ])(
    'a final item failed as %s is rendered as it is and its claim is left as batch-bridge leaves it (%s)',
    async (kind, claim, status, shouldRetry) => {
      const r = rig({
        batchesOn: false,
        results: [
          { customId: 'pr-job-1', ok: false, statusCode: status, kind, reportedFailed: true },
        ],
      });
      recordedEffects(r);
      const failed = head({
        status: 'completed',
        failedCount: 1,
        errorKind: kind as BatchJobRow['errorKind'],
        providerId: 'a',
        upstreamBatchId: 'up-a',
        bridgeEchoUnverified: false,
      });
      r.rows.set('job-1', failed);
      const w = waiter(r, failed);
      const err = await rejection(waitOn(r, w.attempt, w.hold.control));
      expect(err.status).toBe(status);
      expect(err.headers['x-should-retry']).toBe(shouldRetry);
      expect(r.log).toEqual([`end:${claim}`]);
      expect(r.rows.get('job-1')!.bridgeClosedAt === null).toBe(claim === 'keep');
      w.end();
    },
  );

  it('a retry attaches to a hop-due turn whose tier was switched off, and its waiter ends the turn', async () => {
    // Re-attach is never gated: only the hop is.
    const r = rig({ batchesOn: false, tierMode: 'refuse' });
    const { effects } = recordedEffects(r);
    const row = head();
    r.rows.set('job-1', row);
    const hold = holdControl();
    const err = await rejection(
      r.svc.serve(
        new BridgeRequired<BridgeHandoff>({
          kind: 'attach',
          tier: {
            id: 't-night',
            key: 'night',
            interactiveMode: 'refuse',
            bridgeDrainUntil: new Date(Date.now() + HOUR),
            bridgeAttemptDeadlineMs: 3 * HOUR,
            bridgeCacheTtl: 'keep',
          },
          job: row,
          decision: { action: 'attach', row },
          request: IR,
          chars: 90,
        }),
        ctx(),
        hold.control,
      ),
    );
    expect(err.code).toBe('batch_expired');
    expect(hold.set).toEqual(['job-1']);
    expect(effects.record).toHaveBeenCalledTimes(1);
  });

  /** The tier's stored chain loses `gone` from the third read on: after the gates picked it
   * (the gate's own read, then its pre-flight's) and before its submission resolves it. */
  function editedAfterThePick(r: Rig, gone: string) {
    const real = r.db.routingEntries.listForTier.bind(r.db.routingEntries);
    let reads = 0;
    jest.spyOn(r.db.routingEntries, 'listForTier').mockImplementation(async (p, tierId) => {
      const entries = await real(p, tierId);
      reads += 1;
      return reads > 2 ? entries.filter((e) => e.modelId !== gone) : entries;
    });
  }

  it('an entry deleted between the pick and the submission leaves none: the turn ends, nothing is written', async () => {
    const r = rig();
    const { ended } = recordedEffects(r);
    editedAfterThePick(r, 'm-b');
    r.rows.set('job-1', head());
    const w = waiter(r, 'job-1');
    const err = await rejection(waitOn(r, w.attempt, w.hold.control));
    expect(err.code).toBe('batch_expired');
    expect(r.log).toEqual(['end:close']);
    expect(r.submitted).toEqual([]);
    expect(ended.map((e) => e.reason)).toEqual(['exhausted']);
    expect(w.hold.set).toEqual(['job-1']);
    w.end();
  });

  it('an entry deleted between the pick and the submission is passed over for the next one', async () => {
    const r = rig({ entries: { a: {}, b: {}, c: {} } });
    editedAfterThePick(r, 'm-b');
    r.rows.set('job-1', head());
    const w = waiter(r, 'job-1', true, 60);
    // The new attempt on C runs past the hold: the waiter is answered while it does.
    const err = await rejection(waitOn(r, w.attempt, w.hold.control));
    expect(err.code).toBe('batch_pending');
    expect(r.submitted.map((s) => s.provider)).toEqual(['c']);
    expect(w.hold.set).toEqual(['job-1']);
    w.end();
  });
});

// add-bridge-cache-policy task 9.3: a hop is a submission too, so it carries the cache inputs,
// with the tier's setting as stored when the hop is taken.
describe('a hop carries the cache policy’s inputs (add-bridge-cache-policy D5, D8, D9)', () => {
  /** The `cache` of the one hop a rig submits. */
  async function hopCache(opts: RigOptions) {
    const r = rig(opts);
    const submit = jest.spyOn(r.batch, 'submitOne');
    await hopFrom(r);
    const [call] = submit.mock.calls;
    return (call![3] as unknown as { hop: BridgeHopSubmission }).hop.cache;
  }

  it('reads the tier’s setting as stored now, with no key and no beta value by default', async () => {
    expect(await hopCache({ cacheTtl: '1h' })).toMatchObject({
      ttl: '1h',
      cacheKey: null,
      betaHeaders: [],
    });
    expect((await hopCache({})).ttl).toBe('keep');
  });

  it('derives the owner’s key and passes the configured beta values while the knobs are set', async () => {
    const cacheRt = resolveBridgeCacheRuntime(
      bridgeCacheConfigSchema.parse({
        BRIDGE_OPENAI_CACHE_KEY: 'on',
        BRIDGE_ANTHROPIC_BETA: 'beta-a',
      }),
    );
    expect(await hopCache({ cacheRt })).toMatchObject({
      cacheKey: promptCacheKeyFor('d'.repeat(64), 'owner-1'),
      betaHeaders: ['beta-a'],
    });
  });
});

// add-batch-admission-limits task 13.6 (design D17 "The walk", H-F3): each attempt reads the
// header of the request that submits it. A claim reads its claimer's, a hop the waiter's that
// drives it, and a hop never inherits what the first attempt decided.
describe('each attempt reads its own request’s cache header (add-batch-admission-limits D17)', () => {
  const HEADER = 'x-polyrouter-cache-ttl';
  const KEEP = { [HEADER]: 'keep' };

  /** A Messages request with one plain marker: what a `1h` tier would upgrade. */
  const MARKED: NormalizedRequest = getAdapter('anthropic').requestIn({
    model: 'night',
    max_tokens: 40,
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
      },
    ],
  });

  /** A `1h` tier whose two entries both declare the lifetime lever; the first create is
   * rejected, so the turn is hop-due once the claim is driven. */
  const turnRig = () => {
    const metrics = new ProxyMetrics();
    const r = rig({
      entries: { a: { create: 'unavailable', ttlLever: true }, b: { ttlLever: true } },
      cacheTtl: '1h',
      rate1h: 4,
      metrics,
    });
    const submit = jest.spyOn(r.batch, 'submitOne');
    return { r, metrics, submit };
  };

  /** The claimer's first attempt, driven as `admitNew` drives it, carrying these headers. */
  const claimWith = async (r: Rig, headers: BridgeRequestContext['headers']) => {
    const hold = holdControl();
    const attempt = r.svc['begin'](hold.control)!;
    attempt.arm({
      signal: new AbortController().signal,
      wakePollMs: r.rt.wakePollMs,
      boundAt: new Date(Date.now() + 60_000),
    });
    attempt.held = { tierKey: 'night', request: MARKED, chars: 400 };
    attempt.beginSubmission();
    const sub = await r.svc['driveClaim'](
      {
        kind: 'claim',
        tier: {
          id: 't-night',
          key: 'night',
          interactiveMode: 'bridge',
          bridgeDrainUntil: null,
          bridgeAttemptDeadlineMs: 3 * HOUR,
          bridgeCacheTtl: '1h',
        },
        entries: r.chain,
        protocol: 'anthropic',
        wireBody: { model: 'night' },
        request: MARKED,
        chars: 400,
        slot: 0,
      },
      ctx('anthropic', headers),
      attempt,
      0,
    );
    attempt.settle(sub);
    const id = r.registry.jobOf(attempt.waiter)!;
    return { attempt, id, row: () => r.rows.get(id)! };
  };

  /** The hop from the claimer's ended attempt, driven by a waiter carrying `headers`. */
  const hopWith = async (
    r: Rig,
    first: Awaited<ReturnType<typeof claimWith>>,
    headers: BridgeRequestContext['headers'],
  ) => {
    const step = await r.svc['hop'](first.attempt, first.row(), ctx('anthropic', headers), trace());
    expect(step).toEqual({ kind: 'wait' });
    expect(await settled(first.attempt)).toEqual({ kind: 'committed' });
  };

  /** The cache-policy series' samples, in a fixed order whatever the order they were first counted. */
  const counted = async (metrics: ProxyMetrics) =>
    (await metrics.metricsText())
      .split('\n')
      .filter((line) => line.startsWith('polyrouter_bridge_cache_policy_total{'))
      .sort();

  /** The markers' lifetime the item of the `i`th create carried. */
  const itemTtl = (r: Rig, i: number) => cacheTtlOf(r.submitted[i]!.input.items[0]!.request);

  /** The `cache` the one hop a rig submits was handed, whoever drove it. */
  async function hopCacheFor(headers: BridgeRequestContext['headers'], cacheTtl: 'keep' | '1h') {
    const r = rig({ cacheTtl });
    const submit = jest.spyOn(r.batch, 'submitOne');
    await hopFrom(r, head(), headers);
    const [call] = submit.mock.calls;
    return (call![3] as unknown as { hop: BridgeHopSubmission }).hop.cache;
  }

  it.each<[string, string | string[]]>([
    ['keep', 'keep'],
    ['Keep', 'Keep'],
    [' keep ', ' keep '],
    ['an array holding keep', ['keep']],
  ])('a hop reads %s from the waiter that drives it', async (_label, value) => {
    for (const tier of ['1h', 'keep'] as const) {
      expect((await hopCacheFor({ [HEADER]: value }, tier)).requestKeep).toBe(true);
    }
  });

  it.each<[string, string | string[] | undefined]>([
    ['no header', undefined],
    ['an empty value', ''],
    ['1h', '1h'],
    ['5m', '5m'],
    ['true', 'true'],
    ['a repeated header, joined', 'keep,keep'],
    ['a repeated header, as an array', ['keep', 'keep']],
  ])('a hop reads %s as absent', async (_label, value) => {
    const headers = value === undefined ? {} : { [HEADER]: value };
    expect((await hopCacheFor(headers, '1h')).requestKeep).toBe(false);
  });

  it('a hop carries a boolean and nothing of the header: its cache has exactly the five fields', async () => {
    for (const headers of [KEEP, { [HEADER]: 'secret-looking-value-1h' }, {}]) {
      const cache = await hopCacheFor(headers, '1h');
      expect(Object.keys(cache).sort()).toEqual(
        ['betaHeaders', 'cacheKey', 'onOutcome', 'requestKeep', 'ttl'].sort(),
      );
      expect(typeof cache.requestKeep).toBe('boolean');
      expect(JSON.stringify(cache)).not.toContain('secret-looking-value');
    }
  });

  it('a first attempt that kept and a hopper with no header: the hop is shaped by the tier’s 1h setting', async () => {
    const { r, metrics, submit } = turnRig();
    const first = await claimWith(r, KEEP);
    // What the first job recorded about its item and its reservation; the hop closes its claim
    // and nothing else of it.
    const recorded = () => {
      const { cacheTtl, reservedCeilingMicros, estimatedInputTokens, cacheWrite1hPriceSnapshot } =
        first.row();
      return { cacheTtl, reservedCeilingMicros, estimatedInputTokens, cacheWrite1hPriceSnapshot };
    };
    const firstRow = recorded();
    await hopWith(r, first, {});

    const claimCache = (submit.mock.calls[0]![3] as unknown as { claim: { cache: unknown } }).claim
      .cache;
    const hopCache = (submit.mock.calls[1]![3] as unknown as { hop: BridgeHopSubmission }).hop
      .cache;
    expect(claimCache).toMatchObject({ ttl: '1h', requestKeep: true });
    expect(hopCache).toMatchObject({ ttl: '1h', requestKeep: false });
    // The first attempt's `cache` is never reused.
    expect(hopCache).not.toBe(claimCache);

    // The claim kept its markers (5m); the hop was upgraded (1h); each recorded its own.
    expect(itemTtl(r, 0)).toBe('5m');
    expect(itemTtl(r, 1)).toBe('1h');
    expect(r.hops[0]!.job).toMatchObject({ cacheTtl: '1h' });
    expect(first.row()).toMatchObject({ cacheTtl: '5m' });
    // The earlier job's record is as it was submitted: the hop rewrote none of it.
    expect(recorded()).toEqual(firstRow);
    expect(await counted(metrics)).toEqual([
      'polyrouter_bridge_cache_policy_total{outcome="applied"} 1',
      'polyrouter_bridge_cache_policy_total{outcome="kept_by_request"} 1',
    ]);
  });

  it('a first attempt that was upgraded and a hopper that carries the header: the hop keeps its markers', async () => {
    const { r, metrics, submit } = turnRig();
    const first = await claimWith(r, {});
    await hopWith(r, first, KEEP);

    const claimCache = (submit.mock.calls[0]![3] as unknown as { claim: { cache: unknown } }).claim
      .cache;
    const hopCache = (submit.mock.calls[1]![3] as unknown as { hop: BridgeHopSubmission }).hop
      .cache;
    expect(claimCache).toMatchObject({ requestKeep: false });
    expect(hopCache).toMatchObject({ requestKeep: true });
    expect(hopCache).not.toBe(claimCache);

    expect(itemTtl(r, 0)).toBe('1h');
    expect(itemTtl(r, 1)).toBe('5m');
    expect(r.hops[0]!.job).toMatchObject({ cacheTtl: '5m' });
    expect(first.row()).toMatchObject({ cacheTtl: '1h' });
    expect(await counted(metrics)).toEqual([
      'polyrouter_bridge_cache_policy_total{outcome="applied"} 1',
      'polyrouter_bridge_cache_policy_total{outcome="kept_by_request"} 1',
    ]);
  });

  it('a claim and the hop it drives, both carrying the header, each count kept_by_request once and record 5m', async () => {
    const { r, metrics } = turnRig();
    const first = await claimWith(r, KEEP);
    await hopWith(r, first, KEEP);

    expect([itemTtl(r, 0), itemTtl(r, 1)]).toEqual(['5m', '5m']);
    expect(first.row()).toMatchObject({ cacheTtl: '5m' });
    expect(r.hops[0]!.job).toMatchObject({ cacheTtl: '5m' });
    expect(await counted(metrics)).toEqual([
      'polyrouter_bridge_cache_policy_total{outcome="kept_by_request"} 2',
    ]);
  });
});

// add-batch-admission-limits task 9.2 (design D9, OQ6): provider admission refuses a hop with a
// thrown `429`, and a thrown 4xx is what the walk reads as "this entry no longer serves, try a
// later one". A cap is not a verdict on the entry, so it must never be passed over.
describe('a hop refused by provider admission is not a refusal of the entry (add-batch-admission-limits D9, OQ6)', () => {
  // This file is its own module registry, so the provider does not leak into other specs.
  const exporter = new InMemorySpanExporter();
  const tracer = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  beforeAll(() => tracer.register());
  afterAll(() => tracer.shutdown());
  beforeEach(() => exporter.reset());
  const hopSpans = () => exporter.getFinishedSpans().filter((s) => s.name === 'bridge.hop');

  /** A gate that refuses every hop until told otherwise, recording whom it was asked about. */
  const limitedGate = () => {
    const asked: string[] = [];
    const mode = { refuse: true };
    const admission = {
      // The service composes the call counter over every seam it builds (task 9.5): a gate that
      // counts nothing hands the seam back as it is.
      countCalls: (batch: unknown) => batch,
      admit: (input: AdmitInput): Promise<AdmitResult> => {
        asked.push(input.providerId);
        if (mode.refuse) {
          return Promise.resolve({ kind: 'refused', dimension: 'creates', retryAfterS: 42 });
        }
        return Promise.resolve({
          kind: 'admitted',
          hold: { jobId: input.jobId, inert: true, release: () => Promise.resolve() },
        });
      },
    } as unknown as BatchAdmission;
    return { admission, asked, mode };
  };

  it('leaves the entry unpassed and the head hop-due, writes nothing, and tells the waiter', async () => {
    const gate = limitedGate();
    const r = rig({ entries: { a: {}, b: {}, c: {} }, admission: gate.admission });
    const w = await hopFrom(r);
    // The hop was never made: no claim move, no reservation, no create.
    expect(r.log).toEqual([]);
    expect(r.hops).toEqual([]);
    expect(r.submitted).toEqual([]);
    expect(gate.asked).toEqual(['b']);
    // The walk did NOT go to a later entry because of a cap.
    expect([...w.attempt.passedOver]).toEqual([]);
    expect(r.rows.get('job-1')!.bridgeHopDueAt).not.toBeNull();
    expect(r.rows.get('job-1')!.bridgeClosedAt).toBeNull();
    // The waiter is answered with the refusal itself and its delay, retryable.
    expect(w.sub).toMatchObject({ kind: 'failed' });
    const failed = (w.sub as { error: unknown }).error;
    expect(failed).toBeInstanceOf(ProxyError);
    expect(failed).toMatchObject({ status: 429, code: 'batch_provider_limit' });
    expect((failed as ProxyError).headers).toMatchObject({
      'retry-after': '42',
      'x-should-retry': 'true',
    });
    w.end();
  });

  it('a retry tries the SAME entry again, and goes through once the gate admits', async () => {
    const gate = limitedGate();
    const r = rig({ entries: { a: {}, b: {}, c: {} }, admission: gate.admission });
    r.rows.set('job-1', head());
    const w = waiter(r, head());
    await r.svc['hop'](w.attempt, head(), ctx(), trace());
    await settled(w.attempt);
    expect([...w.attempt.passedOver]).toEqual([]);

    gate.mode.refuse = false;
    w.attempt.sub = undefined;
    const step = await r.svc['hop'](w.attempt, head(), ctx(), trace());
    expect(step.kind).toBe('wait');
    await expect(settled(w.attempt)).resolves.toEqual({ kind: 'committed' });
    // Both hops were asked about entry B; C was never reached.
    expect(gate.asked).toEqual(['b', 'b']);
    expect(r.submitted.map((s) => s.provider)).toEqual(['b']);
    w.end();
  });

  it('counts a refused hop once as capacity, never as refused', async () => {
    const metrics = new ProxyMetrics();
    const gate = limitedGate();
    const r = rig({ admission: gate.admission, metrics });
    const w = await hopFrom(r);
    expect(w.sub).toMatchObject({ kind: 'failed' });
    const lines = (await metrics.metricsText())
      .split('\n')
      .filter((l) => l.startsWith('polyrouter_bridge_requests_total{'));
    expect(lines).toEqual(['polyrouter_bridge_requests_total{outcome="capacity"} 1']);
    // The hop's span names the outcome `capacity` too, not `skipped` (an entry passed over) or
    // `error`, and carries nothing that names a job, a tier or a provider.
    expect(hopSpans().map((s) => s.attributes['polyrouter.bridge.hop_outcome'])).toEqual([
      'capacity',
    ]);
    w.end();
  });
});
