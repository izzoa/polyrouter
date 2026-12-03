// The bridge's metrics events and its `bridge.hold` span (add-batch-bridge task 13.1, design D19),
// against fake timers: which event each way an attempt ends counts, that one attempt makes one
// span carrying only its hold mode and its outcome, and that nothing in either names a job, a
// tier or a digest. The port, the batch service and the drain registry are fakes; the waiter
// registry, the wake bus and the metrics registry are real. Uses a real in-memory tracer (this
// file is its own module registry, so the global provider does not leak into other specs).
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { NormalizedRequest, RouteTier } from '@polyrouter/data-plane';
import { getAdapter } from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS, userPrincipal } from '@polyrouter/shared/server';
import { InProcessBridgeWakeBus } from '../batch/bridge-wake.bus';
import type { BatchService, BridgeSubmission } from '../batch/batch.service';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { BridgeRequired, ProxyError, batchProviderLimit } from '../proxy/proxy-errors';
import type { StreamDrainRegistry } from '../proxy/stream-drain.registry';
import { bridgeConfigSchema, resolveBridgeRuntime } from './bridge.config';
import { BridgeService } from './bridge.service';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';
import type { BridgeHandoff, BridgeRequestContext, HoldControl } from './bridge.types';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
afterAll(() => provider.shutdown());

const P: Principal = userPrincipal('owner-1');
const SECRET = 'd'.repeat(64);
const TIER: RouteTier = {
  id: 't1',
  key: 'night',
  interactiveMode: 'bridge',
  bridgeDrainUntil: null,
  bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  bridgeCacheTtl: 'keep',
};
const TEXT: NormalizedRequest = getAdapter('openai').requestIn({
  model: 'night',
  messages: [{ role: 'user', content: 'hello' }],
});

const open = (id: string, over: Partial<BatchJobRow> = {}): BatchJobRow =>
  ({
    id,
    status: 'in_progress',
    cancelRequested: false,
    bridgeClosedAt: null,
    bridgeTurnId: null,
    bridgeHopDueAt: null,
    bridgeDeadlineAt: null,
    bridgeSlot: 0,
    bridgeDeliveredAt: null,
    ...over,
  }) as unknown as BatchJobRow;

const claimHandoff = (): BridgeHandoff => ({
  kind: 'claim',
  tier: TIER,
  entries: [{ modelId: 'm1', position: 0, mode: 'batch' }],
  protocol: 'openai',
  wireBody: { model: 'night' },
  request: TEXT,
  chars: 20,
  slot: 0,
});
const attachHandoff = (id = 'job-1'): BridgeHandoff => ({
  kind: 'attach',
  tier: TIER,
  job: open(id),
  decision: { action: 'attach', row: open(id) },
});

function rig(opts: { maxHeld?: number; drain?: boolean } = {}) {
  const rt = { ...resolveBridgeRuntime(bridgeConfigSchema.parse({})), maxHeld: opts.maxHeld ?? 8 };
  const registry = new BridgeWaiterRegistry(rt);
  const rows = new Map<string, BatchJobRow>();
  const db = {
    bridge: {
      lookupOpen: () => Promise.resolve([]),
      // Every row here is its own single-attempt turn.
      turnHead: (_p: Principal, id: string) => Promise.resolve(rows.get(id) ?? null),
    },
  } as unknown as PersistencePort;
  const submitOne = jest.fn<
    Promise<unknown>,
    [Principal, string | null, unknown, { claim: BridgeSubmission }]
  >();
  const batch = {
    enabled: true,
    // Every request passes pre-flight on its tier's first reserved entry.
    preflightEntries: () => Promise.resolve({ position: 0 }),
    submitOne,
  };
  const drain =
    opts.drain === true
      ? ({
          drainingRefusal: () =>
            new ProxyError(503, 'server is shutting down', 'api_error', 'unavailable'),
          onDrainStart: () => () => undefined,
        } as unknown as StreamDrainRegistry)
      : undefined;
  const metrics = new ProxyMetrics();
  const svc = new BridgeService(
    db,
    rt,
    batch as unknown as BatchService,
    registry,
    new InProcessBridgeWakeBus(),
    drain,
    metrics,
  );
  return { svc, registry, rows, rt, metrics, submitOne };
}

const hold = (): HoldControl => ({
  cancelEarlyCommit: () => true,
  headersSent: () => false,
  setBatchIdHeader: () => true,
  onFinish: () => undefined,
});

const ctx = (over: Partial<BridgeRequestContext> = {}): BridgeRequestContext => ({
  principal: P,
  agentId: 'agent-1',
  bridgeReady: true,
  protocol: 'openai',
  headers: {},
  wireBody: { model: 'night' },
  signal: new AbortController().signal,
  arrivedAt: new Date(),
  keepalive: { heartbeatMs: 1_000, earlyCommitMs: 3_000 },
  ...over,
});

/** Runs one attempt to its end and returns what it threw (or null on a delivery). */
async function run(
  svc: BridgeService,
  handoff: BridgeHandoff,
  c: BridgeRequestContext,
  advanceMs = 0,
): Promise<unknown> {
  const p = svc.serve(new BridgeRequired<BridgeHandoff>(handoff), c, hold()).then(
    () => null,
    (e: unknown) => e,
  );
  if (advanceMs > 0) await jest.advanceTimersByTimeAsync(advanceMs);
  return p;
}

const countOf = async (m: ProxyMetrics, outcome: string): Promise<number> => {
  const line = (await m.metricsText())
    .split('\n')
    .find((l) => l.startsWith(`polyrouter_bridge_requests_total{outcome="${outcome}"}`));
  return line === undefined ? 0 : Number(line.split(' ')[1]);
};

const holdSpans = () => exporter.getFinishedSpans().filter((s) => s.name === 'bridge.hold');

describe('BridgeService events and span (add-batch-bridge task 13.1, design D19)', () => {
  const saved = { secret: process.env['API_KEY_HMAC_SECRET'], mode: process.env['MODE'] };
  beforeAll(() => {
    process.env['API_KEY_HMAC_SECRET'] = SECRET;
    process.env['MODE'] = 'selfhosted';
  });
  afterAll(() => {
    if (saved.secret === undefined) delete process.env['API_KEY_HMAC_SECRET'];
    else process.env['API_KEY_HMAC_SECRET'] = saved.secret;
    if (saved.mode === undefined) delete process.env['MODE'];
    else process.env['MODE'] = saved.mode;
  });
  beforeEach(() => {
    jest.useFakeTimers();
    exporter.reset();
  });
  afterEach(() => jest.useRealTimers());

  it('a re-attach whose hold ends counts `attached` then `pending`, once each, and ends one span', async () => {
    const r = rig();
    r.rows.set('job-1', open('job-1'));
    const err = await run(r.svc, attachHandoff(), ctx(), r.rt.nonstreamHoldMs);
    expect((err as ProxyError).code).toBe('batch_pending');
    expect(await countOf(r.metrics, 'attached')).toBe(1);
    expect(await countOf(r.metrics, 'pending')).toBe(1);
    expect(await countOf(r.metrics, 'submitted')).toBe(0);
    const spans = holdSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.attributes).toEqual({
      'polyrouter.bridge.hold_mode': 'buffered',
      'polyrouter.bridge.outcome': 'pending',
    });
  });

  it('a re-attach over BRIDGE_MAX_HELD counts `pending` alone, with no entry event', async () => {
    const r = rig({ maxHeld: 0 });
    r.rows.set('job-1', open('job-1'));
    const err = await run(r.svc, attachHandoff(), ctx());
    expect((err as ProxyError).code).toBe('batch_pending');
    expect(await countOf(r.metrics, 'pending')).toBe(1);
    expect(await countOf(r.metrics, 'attached')).toBe(0);
    expect(holdSpans()[0]!.attributes['polyrouter.bridge.outcome']).toBe('pending');
  });

  it('a client that leaves counts `aborted`, never `pending`', async () => {
    const r = rig();
    r.rows.set('job-1', open('job-1'));
    const abort = new AbortController();
    const p = run(r.svc, attachHandoff(), ctx({ signal: abort.signal }));
    await jest.advanceTimersByTimeAsync(10);
    abort.abort();
    await p;
    expect(await countOf(r.metrics, 'aborted')).toBe(1);
    expect(await countOf(r.metrics, 'pending')).toBe(0);
    expect(holdSpans()[0]!.attributes['polyrouter.bridge.outcome']).toBe('aborted');
  });

  it('a drain release counts `released`', async () => {
    const r = rig({ drain: true });
    r.rows.set('job-1', open('job-1'));
    const p = run(r.svc, attachHandoff(), ctx());
    await jest.advanceTimersByTimeAsync(10);
    r.registry.releaseAll('drain');
    const err = await p;
    expect((err as ProxyError).status).toBe(503);
    expect(await countOf(r.metrics, 'released')).toBe(1);
    expect(holdSpans()[0]!.attributes['polyrouter.bridge.outcome']).toBe('released');
  });

  it('a claim for an agent that is not bridge-ready counts `refused` and creates nothing', async () => {
    const r = rig();
    const err = await run(r.svc, claimHandoff(), ctx({ bridgeReady: false }));
    expect((err as ProxyError).code).toBe('bridge_client_unconfigured');
    expect(await countOf(r.metrics, 'refused')).toBe(1);
    expect(await countOf(r.metrics, 'submitted')).toBe(0);
    expect(r.submitOne).not.toHaveBeenCalled();
    expect(holdSpans()[0]!.attributes['polyrouter.bridge.outcome']).toBe('refused');
  });

  it('a claim over BRIDGE_MAX_HELD counts `capacity`', async () => {
    const r = rig({ maxHeld: 0 });
    const err = await run(r.svc, claimHandoff(), ctx());
    expect((err as ProxyError).code).toBe('bridge_capacity');
    expect(await countOf(r.metrics, 'capacity')).toBe(1);
    expect(holdSpans()[0]!.attributes['polyrouter.bridge.outcome']).toBe('capacity');
  });

  it('a claim whose reservation is decided counts `submitted`; its hold then ends `pending`', async () => {
    const r = rig();
    r.submitOne.mockImplementationOnce((_p, _a, _i, { claim }) => {
      const row = open('job-1');
      r.rows.set('job-1', row);
      claim.onInserted(row);
      claim.onCommitted(row);
      claim.onReserved?.();
      return new Promise(() => undefined); // the create never answers
    });
    const err = await run(r.svc, claimHandoff(), ctx(), r.rt.nonstreamHoldMs);
    expect((err as ProxyError).code).toBe('batch_pending');
    expect(await countOf(r.metrics, 'submitted')).toBe(1);
    expect(await countOf(r.metrics, 'pending')).toBe(1);
    expect(holdSpans()).toHaveLength(1);
  });

  it('a claim refused before its reservation was decided counts `refused`, not `submitted`', async () => {
    const r = rig();
    r.submitOne.mockImplementationOnce((_p, _a, _i, { claim }) => {
      const row = open('job-1');
      claim.onInserted(row);
      claim.onCommitted(row);
      return Promise.reject(
        new ProxyError(402, 'budget exceeded', 'invalid_request_error', 'budget_exceeded'),
      );
    });
    const err = await run(r.svc, claimHandoff(), ctx(), 10);
    expect((err as ProxyError).code).toBe('budget_exceeded');
    expect(await countOf(r.metrics, 'refused')).toBe(1);
    expect(await countOf(r.metrics, 'submitted')).toBe(0);
    expect(holdSpans()[0]!.attributes['polyrouter.bridge.outcome']).toBe('refused');
  });

  // add-batch-admission-limits task 9.3 (design D7, D15): provider admission refuses NEW work, a cap,
  // so it is a bridge `capacity` event and a `capacity` span outcome, never `refused`. The cause is
  // carried by the admission series, not by a new bridge outcome value.
  it('a claim refused by provider admission counts `capacity`, never `refused` or `submitted`, and ends its span `capacity`', async () => {
    const r = rig();
    // Admission refuses before any row exists: nothing is inserted, committed or reserved.
    r.submitOne.mockImplementationOnce(() => Promise.reject(batchProviderLimit(37)));
    const err = await run(r.svc, claimHandoff(), ctx(), 10);
    expect(err).toMatchObject({ status: 429, code: 'batch_provider_limit' });
    expect((err as ProxyError).headers['retry-after']).toBe('37');
    expect(await countOf(r.metrics, 'capacity')).toBe(1);
    expect(await countOf(r.metrics, 'refused')).toBe(0);
    expect(await countOf(r.metrics, 'submitted')).toBe(0);
    expect(holdSpans()).toHaveLength(1);
    expect(holdSpans()[0]!.attributes).toEqual({
      'polyrouter.bridge.hold_mode': 'buffered',
      'polyrouter.bridge.outcome': 'capacity',
    });
  });

  it('a claim refused by the bridge’s own cap and one refused by provider admission count the same event', async () => {
    const own = rig({ maxHeld: 0 });
    await run(own.svc, claimHandoff(), ctx());
    const admission = rig();
    admission.submitOne.mockImplementationOnce(() => Promise.reject(batchProviderLimit(10)));
    await run(admission.svc, claimHandoff(), ctx(), 10);
    expect(await countOf(own.metrics, 'capacity')).toBe(1);
    expect(await countOf(admission.metrics, 'capacity')).toBe(1);
    expect(holdSpans().map((s) => s.attributes['polyrouter.bridge.outcome'])).toEqual([
      'capacity',
      'capacity',
    ]);
  });

  it('a delivered result counts `delivered` the first time and `redelivered` after it', async () => {
    const r = rig();
    // A terminal row with an open claim, answered through the delivery path; the batch service is
    // not reached for a failed outcome, so a failed job answers without any upstream read.
    const failed = (delivered: Date | null): BatchJobRow =>
      open('job-1', {
        status: 'failed',
        errorKind: 'submit_lost',
        bridgeDeliveredAt: delivered,
      } as Partial<BatchJobRow>);
    r.rows.set('job-1', failed(null));
    await run(r.svc, attachHandoff(), ctx());
    expect(await countOf(r.metrics, 'delivered')).toBe(1);
    expect(await countOf(r.metrics, 'redelivered')).toBe(0);
    expect(holdSpans()[0]!.attributes['polyrouter.bridge.outcome']).toBe('delivered');

    r.rows.set('job-1', failed(new Date()));
    await run(r.svc, attachHandoff(), ctx());
    expect(await countOf(r.metrics, 'redelivered')).toBe(1);
    expect(holdSpans()[1]!.attributes['polyrouter.bridge.outcome']).toBe('redelivered');
  });

  it('puts nothing on a span or a series that names a job, a tier, an agent or a digest', async () => {
    const r = rig();
    r.rows.set('job-1', open('job-1'));
    await run(r.svc, attachHandoff(), ctx(), r.rt.nonstreamHoldMs);
    const spanText = JSON.stringify(holdSpans().map((s) => s.attributes));
    const metricText = await r.metrics.metricsText();
    for (const secret of ['job-1', 'night', 'agent-1', 'owner-1']) {
      expect(spanText).not.toContain(secret);
      expect(
        metricText
          .split('\n')
          .filter((l) => l.startsWith('polyrouter_bridge_'))
          .join('\n'),
      ).not.toContain(secret);
    }
  });

  it('is exception-safe without a metrics registry: the bridge still serves', async () => {
    const rt = resolveBridgeRuntime(bridgeConfigSchema.parse({}));
    const registry = new BridgeWaiterRegistry(rt);
    const rows = new Map<string, BatchJobRow>([['job-1', open('job-1')]]);
    const svc = new BridgeService(
      {
        bridge: {
          lookupOpen: () => Promise.resolve([]),
          turnHead: (_p: Principal, id: string) => Promise.resolve(rows.get(id) ?? null),
        },
      } as unknown as PersistencePort,
      rt,
      { enabled: true } as unknown as BatchService,
      registry,
      new InProcessBridgeWakeBus(),
    );
    const err = await run(svc, attachHandoff(), ctx(), rt.nonstreamHoldMs);
    expect((err as ProxyError).code).toBe('batch_pending');
  });
});
