// New bridged work and re-attach, as BridgeService admits them (add-batch-bridge task 5.4,
// design D7, D8, D11). Every refusal is typed and raised BEFORE any port write or adapter
// call, and the waiter registry is left empty whatever the outcome. The batch service and the
// port are fakes that count what they were asked.
import {
  getAdapter,
  type BatchLimits,
  type NormalizedRequest,
  type RouteEntry,
  type RouteTier,
} from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS, userPrincipal } from '@polyrouter/shared/server';
import {
  BatchService,
  entryRefusalOf,
  type BridgeSubmission,
  type EntryRefusal,
  type PreflightItem,
} from '../batch/batch.service';
import { batchItemError } from '../batch/batch-errors';
import { InProcessBridgeWakeBus } from '../batch/bridge-wake.bus';
import { ProxyMetrics } from '../observability/proxy-metrics';
import {
  BridgeRequired,
  ProxyError,
  bridgeError,
  renderProxyError,
  type BridgeFixedKind,
  type ClientProtocol,
} from '../proxy/proxy-errors';
import {
  bridgeCacheConfigSchema,
  resolveBridgeCacheRuntime,
  type BridgeCacheRuntime,
} from './bridge-cache.config';
import { BridgePersistenceError } from './bridge-persistence-error';
import { bridgeConfigSchema, resolveBridgeRuntime, type BridgeRuntime } from './bridge.config';
import { BridgeService, isBridgeActive } from './bridge.service';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';
import { promptCacheKeyFor } from './cache-key';
import type { BridgeHandoff, BridgeRequestContext, HoldControl } from './bridge.types';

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

const TEXT_ONLY: BatchLimits = {
  maxItems: 1,
  customIdPattern: null,
  completionWindowMs: 86_400_000,
  textOnly: true,
  cacheLevers: { ttl: false, cacheKey: false },
  idVisibilityLagMs: 0,
} as unknown as BatchLimits;
const MULTIMODAL: BatchLimits = { ...TEXT_ONLY, textOnly: false } as unknown as BatchLimits;

const ir = (content: unknown, params: Record<string, unknown> = {}): NormalizedRequest =>
  getAdapter('openai').requestIn({
    model: 'night',
    messages: [{ role: 'user', content }],
    ...params,
  });

const TEXT = ir('hello');
const IMAGE = ir([
  { type: 'text', text: 'what is this' },
  { type: 'image_url', image_url: { url: 'https://example.test/a.png' } },
]);

function claim(request: NormalizedRequest = TEXT): BridgeHandoff & { kind: 'claim' } {
  return {
    kind: 'claim',
    tier: TIER,
    entries: [{ modelId: 'm1', position: 0, mode: 'batch' }],
    protocol: 'openai',
    wireBody: { model: 'night' },
    request,
    chars: 20,
    slot: 0,
  };
}

const JOB = { id: 'job-1', bridgeSlot: 0 } as unknown as BatchJobRow;
const attachHandoff = (): BridgeHandoff => ({
  kind: 'attach',
  tier: TIER,
  job: JOB,
  decision: { action: 'attach', row: JOB },
});

interface Rig {
  readonly svc: BridgeService;
  readonly registry: BridgeWaiterRegistry;
  readonly rt: BridgeRuntime;
  /** The judgment of ONE entry; the walk over the entries is the service's own. */
  readonly preflight: jest.Mock<
    Promise<EntryRefusal | null>,
    [Principal, string, PreflightItem & { entryPosition?: number }]
  >;
  /** The submission (task 6.1): by default it behaves as a claim that committed. */
  readonly submitOne: jest.Mock<
    Promise<unknown>,
    [Principal, string | null, unknown, { claim: BridgeSubmission }]
  >;
  /** The claim lookup a lost insert re-reads through. */
  readonly lookupOpen: jest.Mock<Promise<unknown[]>, unknown[]>;
  /** The owner-scoped re-read of the newest row of the turn a waiter is bound to. */
  readonly turnHead: jest.Mock<Promise<BatchJobRow>, [Principal, string]>;
  /** Every method the fake port exposes was spied: none may run on a refusal. */
  readonly portCalls: string[];
  readonly batch: { enabled: boolean };
  readonly metrics: ProxyMetrics;
}

/** What one reserved entry offers: its batch limits (null: no seam), its catalog cap, and whether
 * its ceiling is unbounded under a `block` budget. */
interface EntrySpec {
  readonly limits?: BatchLimits | null;
  readonly cap?: number | null;
  readonly unbounded?: boolean;
}

function rig(
  opts: EntrySpec & {
    maxHeld?: number;
    /** Per entry position; a position not listed uses the rig's own facts. */
    entries?: Record<number, EntrySpec>;
    /** The cache policy's knobs; left out, the service's own defaults apply. */
    cacheRt?: BridgeCacheRuntime;
  } = {},
): Rig {
  // A short hold and poll, so a waiter whose job never finishes ends in tens of milliseconds
  // instead of the 50 s default (these are plain objects: the schema's floors do not apply).
  const rt = {
    ...resolveBridgeRuntime(bridgeConfigSchema.parse({})),
    maxHeld: opts.maxHeld ?? 8,
    nonstreamHoldMs: 40,
    wakePollMs: 15,
  };
  const registry = new BridgeWaiterRegistry(rt);
  const portCalls: string[] = [];
  const lookupOpen = jest.fn<Promise<unknown[]>, unknown[]>(() => Promise.resolve([]));
  // A Proxy that records ANY access: the admission gates must not touch the port at all. The
  // one accessor a lost claim insert re-reads through is real.
  // The bound row's re-read is the waiter's own: it answers an open, running job.
  const turnHead = jest.fn((_p: Principal, id: string) =>
    Promise.resolve({
      id,
      status: 'in_progress',
      cancelRequested: false,
      bridgeClosedAt: null,
      bridgeTurnId: null,
      bridgeHopDueAt: null,
      bridgeDeadlineAt: null,
    } as unknown as BatchJobRow),
  );
  const db = new Proxy(
    {},
    {
      get: (_t, name) => {
        portCalls.push(String(name));
        if (name === 'bridge') return { lookupOpen, turnHead };
        return undefined;
      },
    },
  ) as unknown as PersistencePort;
  // One entry's judgment by the service's own pure rule, over the facts the case gives it.
  const preflight = jest.fn(
    (_p: Principal, _field: string, item: PreflightItem & { entryPosition?: number }) => {
      const spec: EntrySpec = opts.entries?.[item.entryPosition ?? 0] ?? opts;
      const reason = entryRefusalOf({
        limits: spec.limits === undefined ? MULTIMODAL : spec.limits,
        request: item.request,
        maxOutputTokens: spec.cap === undefined ? null : spec.cap,
      });
      if (reason !== null) return Promise.resolve<EntryRefusal | null>({ reason });
      return Promise.resolve<EntryRefusal | null>(
        spec.unbounded === true ? { reason: 'unbounded' } : null,
      );
    },
  );
  const submitOne = jest.fn<
    Promise<unknown>,
    [Principal, string | null, unknown, { claim: BridgeSubmission }]
  >((_p, _a, _i, opts) => {
    // A claim that inserted, committed and submitted: what the real submission does.
    opts.claim.onInserted(JOB);
    opts.claim.onCommitted(JOB);
    return Promise.resolve({ row: JOB });
  });
  // The real walk over the entries, asking the faked per-entry judgment.
  const batch = {
    enabled: true,
    preflight,
    preflightEntries: (
      ...args: Parameters<BatchService['preflightEntries']>
    ): ReturnType<BatchService['preflightEntries']> =>
      BatchService.prototype.preflightEntries.apply(batch as unknown as BatchService, args),
    submitOne,
  };
  const metrics = new ProxyMetrics();
  const svc = new BridgeService(
    db,
    rt,
    batch as unknown as BatchService,
    registry,
    new InProcessBridgeWakeBus(),
    undefined,
    metrics,
    undefined,
    opts.cacheRt,
  );
  return {
    svc,
    registry,
    rt,
    preflight,
    submitOne,
    lookupOpen,
    turnHead,
    portCalls,
    batch,
    metrics,
  };
}

function ctx(over: Partial<BridgeRequestContext> = {}): BridgeRequestContext {
  return {
    principal: P,
    agentId: 'agent-1',
    bridgeReady: true,
    protocol: 'openai',
    headers: {},
    wireBody: { model: 'night' },
    signal: new AbortController().signal,
    arrivedAt: new Date(),
    ...over,
  };
}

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

const rejection = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to reject');
};

const codeOf = (e: unknown): string | null => (e instanceof ProxyError ? e.code : null);
const messageOf = (e: unknown): string => (e instanceof ProxyError ? e.publicMessage : '');

describe('BridgeService admission (add-batch-bridge task 5.4)', () => {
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

  const newWork = (
    r: Rig,
    over: Partial<BridgeRequestContext> = {},
    request?: NormalizedRequest,
  ) => {
    const h = holdControl();
    const err = new BridgeRequired<BridgeHandoff>(claim(request));
    return { err, h, run: () => r.svc.serve(err, ctx(over), h.control) };
  };

  describe('what is not the bridge’s is rethrown untouched', () => {
    it('serve and serveStream rethrow any other error', async () => {
      const r = rig();
      const boom = new Error('boom');
      await expect(r.svc.serve(boom, ctx(), holdControl().control)).rejects.toBe(boom);
      await expect(r.svc.serveStream(boom, ctx(), holdControl().control)).rejects.toBe(boom);
      // A ProxyError that is not the hand-off (a plain refusal) is not the bridge's either.
      const refusal = new ProxyError(400, 'x', 'invalid_request_error', 'bad_request');
      await expect(r.svc.serve(refusal, ctx(), holdControl().control)).rejects.toBe(refusal);
      expect(r.registry.held).toBe(0);
    });
  });

  describe('the admission order for new work', () => {
    it('BATCH_ENABLED off refuses with the batches-disabled message, before any waiter or pre-flight', async () => {
      const r = rig();
      r.batch.enabled = false;
      const { run } = newWork(r);
      const err = await rejection(run());
      expect(codeOf(err)).toBe('batch_not_supported');
      expect(messageOf(err)).toBe('batches are disabled on this instance');
      expect(r.preflight).not.toHaveBeenCalled();
      expect(r.portCalls).toEqual([]);
      expect(r.registry.held).toBe(0);
    });

    it('an unready agent gets bridge_client_unconfigured at once, header or no header', async () => {
      const r = rig();
      for (const headers of [{}, { 'x-polyrouter-bridge-hold': '3000' }]) {
        const { run } = newWork(r, { bridgeReady: false, headers });
        const err = await rejection(run());
        expect(codeOf(err)).toBe('bridge_client_unconfigured');
        expect((err as ProxyError).status).toBe(400);
      }
      expect(r.preflight).not.toHaveBeenCalled();
      expect(r.portCalls).toEqual([]);
      expect(r.registry.held).toBe(0);
    });

    it('the switch outranks readiness, and readiness outranks the held cap', async () => {
      const r = rig({ maxHeld: 1 });
      r.registry.register(); // the instance is at its cap
      r.batch.enabled = false;
      expect(codeOf(await rejection(newWork(r, { bridgeReady: false }).run()))).toBe(
        'batch_not_supported',
      );
      r.batch.enabled = true;
      expect(codeOf(await rejection(newWork(r, { bridgeReady: false }).run()))).toBe(
        'bridge_client_unconfigured',
      );
      expect(codeOf(await rejection(newWork(r).run()))).toBe('bridge_capacity');
    });

    it('past BRIDGE_MAX_HELD a new claim is bridge_capacity, retryable, before any pre-flight', async () => {
      const r = rig({ maxHeld: 1 });
      const held = r.registry.register()!;
      const err = await rejection(newWork(r).run());
      expect(codeOf(err)).toBe('bridge_capacity');
      expect((err as ProxyError).status).toBe(429);
      expect((err as ProxyError).headers['retry-after']).toBe(String(r.rt.retryAfterS));
      expect((err as ProxyError).headers['x-should-retry']).toBe('true');
      expect(r.preflight).not.toHaveBeenCalled();
      expect(r.portCalls).toEqual([]);
      // The refused request registered nothing: the one held waiter is still the only one.
      expect(r.registry.held).toBe(1);
      r.registry.deregister(held);
    });
  });

  describe('pre-flight on the candidate', () => {
    it('judges the first reserved entry by the tier key, for the principal and its agent', async () => {
      const r = rig();
      const err = await rejection(newWork(r).run());
      expect(codeOf(err)).toBe('batch_pending'); // passed: submitted, answered at once
      expect(r.preflight).toHaveBeenCalledTimes(1);
      expect(r.preflight).toHaveBeenCalledWith(P, 'night', {
        agentId: 'agent-1',
        request: TEXT,
        chars: 20,
        entryPosition: 0,
      });
      expect(r.submitOne.mock.calls[0]![2]).toMatchObject({ entryPosition: 0 });
    });

    it('a candidate with no batch seam is batch_not_supported with the no-seam message', async () => {
      const r = rig({ limits: null });
      const err = await rejection(newWork(r).run());
      expect(codeOf(err)).toBe('batch_not_supported');
      expect(messageOf(err)).toBe('the batch-reserved model this tier would use has no batch API');
      expect((err as ProxyError).status).toBe(400);
      expect(r.registry.held).toBe(0);
      expect(r.portCalls).toEqual([]);
    });

    it('image content on a text-only batch API is batch_item_invalid with the text-only message', async () => {
      const r = rig({ limits: TEXT_ONLY });
      const err = await rejection(newWork(r, {}, IMAGE).run());
      expect(codeOf(err)).toBe('batch_item_invalid');
      expect(messageOf(err)).toContain('accepts text only');
      // The bridge's message never names an item id or a custom_id.
      expect(messageOf(err)).not.toMatch(/pr-|custom_id|item/i);
      expect(r.registry.held).toBe(0);
    });

    it('text on a text-only batch API, and an image on a multimodal one, pass', async () => {
      const text = rig({ limits: TEXT_ONLY });
      expect(codeOf(await rejection(newWork(text, {}, TEXT).run()))).toBe('batch_pending');
      const image = rig({ limits: MULTIMODAL });
      expect(codeOf(await rejection(newWork(image, {}, IMAGE).run()))).toBe('batch_pending');
    });

    it('a max_tokens above the catalog output cap is batch_item_invalid with the output-cap message', async () => {
      const r = rig({ cap: 4_096 });
      const err = await rejection(newWork(r, {}, ir('hello', { max_tokens: 8_192 })).run());
      expect(codeOf(err)).toBe('batch_item_invalid');
      expect(messageOf(err)).toContain('exceed');
      expect(messageOf(err)).toContain('output limit');
      expect(r.registry.held).toBe(0);
    });

    it('at the cap, below it, absent, or against an unknown cap, it passes', async () => {
      const at = rig({ cap: 4_096 });
      expect(
        codeOf(await rejection(newWork(at, {}, ir('hello', { max_tokens: 4_096 })).run())),
      ).toBe('batch_pending');
      const none = rig({ cap: 4_096 });
      expect(codeOf(await rejection(newWork(none, {}, TEXT).run()))).toBe('batch_pending');
      const unknown = rig({ cap: null });
      expect(
        codeOf(
          await rejection(newWork(unknown, {}, ir('hello', { max_tokens: 10_000_000 })).run()),
        ),
      ).toBe('batch_pending');
    });

    it('a route failure raised by pre-flight (the tier changed) is thrown as it is, with the waiter released', async () => {
      const r = rig();
      const gone = new ProxyError(400, 'tier', 'invalid_request_error', 'empty_tier');
      r.preflight.mockRejectedValueOnce(gone);
      const err = await rejection(newWork(r).run());
      expect(err).toBe(gone);
      expect(r.registry.held).toBe(0);
    });

    it('serveStream admits exactly like serve', async () => {
      const r = rig();
      const h = holdControl();
      const unready = new BridgeRequired<BridgeHandoff>(claim());
      const err = await rejection(
        r.svc.serveStream(unready, ctx({ bridgeReady: false }), h.control),
      );
      expect(codeOf(err)).toBe('bridge_client_unconfigured');
    });
  });

  // add-bridge-fallback D2: pre-flight walks the tier's reserved entries in position order.
  describe('pre-flight walks the reserved entries', () => {
    const chain = [
      { modelId: 'm2', position: 2, mode: 'batch' as const },
      { modelId: 'm1', position: 0, mode: 'batch' as const },
    ];
    const walked = (r: Rig, request: NormalizedRequest = TEXT) => {
      const h = holdControl();
      const err = new BridgeRequired<BridgeHandoff>({ ...claim(request), entries: chain });
      return { h, run: () => r.svc.serve(err, ctx(), h.control) };
    };

    it('starts on the first serviceable entry: the skipped one leaves nothing but the gap', async () => {
      const r = rig({ entries: { 0: { limits: TEXT_ONLY }, 2: { limits: MULTIMODAL } } });
      const err = await rejection(walked(r, IMAGE).run());
      expect(codeOf(err)).toBe('batch_pending');
      expect(r.preflight.mock.calls.map((c) => c[2].entryPosition)).toEqual([0, 2]);
      expect(r.submitOne).toHaveBeenCalledTimes(1);
      expect(r.submitOne.mock.calls[0]![2]).toMatchObject({ entryPosition: 2 });
      expect(r.submitOne.mock.calls[0]![3].claim.walk).toEqual({
        attemptDeadlineMs: TIER.bridgeAttemptDeadlineMs,
        turnTotalMs: r.rt.turnTotalMs,
        hopMinRemainingMs: r.rt.hopMinRemainingMs,
      });
    });

    it.each<[string, EntrySpec, NormalizedRequest, BridgeFixedKind]>([
      ['no batch API', { limits: null }, TEXT, 'batch_not_supported_no_seam'],
      ['text only', { limits: TEXT_ONLY }, IMAGE, 'batch_item_invalid_text_only'],
      [
        'above the cap',
        { cap: 10 },
        ir('hello', { max_tokens: 11 }),
        'batch_item_invalid_max_tokens',
      ],
      ['unbounded under a block budget', { unbounded: true }, TEXT, 'batch_unbounded'],
    ])(
      "no entry serves (%s): the first entry's own refusal in both envelopes, before any claim, row or call",
      async (_label, first, request, kind) => {
        // The second entry fails too, for another reason: the first one's is the answer.
        const r = rig({ entries: { 0: first, 2: { limits: null } } });
        const { run, h } = walked(r, request);
        const err = (await rejection(run())) as ProxyError;
        // One-entry tier, same facts: the same answer, byte for byte.
        const single = rig(first);
        const alone = (await rejection(newWork(single, {}, request).run())) as ProxyError;
        for (const protocol of ['openai', 'anthropic'] as ClientProtocol[]) {
          const rendered = renderProxyError(err, protocol);
          expect(rendered).toEqual(renderProxyError(bridgeError(kind), protocol));
          expect(rendered).toEqual(renderProxyError(alone, protocol));
        }
        expect(err.headers).toEqual(bridgeError(kind).headers);
        expect(r.preflight.mock.calls.map((c) => c[2].entryPosition)).toEqual([0, 2]);
        expect(r.submitOne).not.toHaveBeenCalled();
        expect(r.portCalls).toEqual([]);
        expect(h.set).toEqual([]);
        expect(r.registry.held).toBe(0);
      },
    );
  });

  describe('the claim, the reservation and the create (design D5, D9; task 6.1)', () => {
    const openRow = (over: Record<string, unknown> = {}): BatchJobRow =>
      ({
        id: 'job-2',
        status: 'in_progress',
        submittedAt: new Date(),
        terminalAt: null,
        resultsExpireAt: null,
        cancelRequested: false,
        bridgeSlot: 0,
        bridgeClosedAt: null,
        bridgeTurnId: null,
        bridgeHopDueAt: null,
        bridgeDeadlineAt: null,
        bridgeDeliveredAt: null,
        requestedMaxTokens: null,
        completedCount: 0,
        failedCount: 0,
        ...over,
      }) as unknown as BatchJobRow;

    it('submits ONE claim through submitOne: the slot, the fingerprint, the caps and a derived item id', async () => {
      const r = rig();
      const { run, h } = newWork(r, {}, ir('hello', { max_tokens: 321 }));
      const err = await rejection(run());
      // The claimer's job never finishes here, so its short hold (the rig's bound) ends in
      // `batch_pending`, naming its own job through the hold control.
      expect(codeOf(err)).toBe('batch_pending');
      expect(h.set).toEqual(['job-1']);
      expect(r.submitOne).toHaveBeenCalledTimes(1);
      const [principal, agent, input, opts] = r.submitOne.mock.calls[0]!;
      expect(principal).toBe(P);
      expect(agent).toBe('agent-1');
      expect(input).toMatchObject({
        endpoint: '/v1/chat/completions',
        modelField: 'night',
        chars: 20,
      });
      expect((input as { customIdFor: (id: string) => string }).customIdFor('abc')).toBe('pr-abc');
      const { claim } = opts;
      expect(claim.bridgeSlot).toBe(0);
      expect(claim.bridgeKey).toMatch(/^[0-9a-f]{64}$/);
      expect(claim.limits).toEqual({
        maxOpenPerAgent: r.rt.maxOpenPerAgent,
        maxResubmits: r.rt.maxResubmits,
        resubmitWindowMs: r.rt.resubmitWindowMs,
        identicalSlots: r.rt.identicalSlots,
        retryAfterS: r.rt.retryAfterS,
      });
      expect(claim.drainHintTailMs).toBe(r.rt.claimTtlMs + r.rt.redeliveryGraceMs);
      expect(claim.retryAfterS).toBe(r.rt.retryAfterS);
      expect(r.registry.held).toBe(0);
    });

    it('uses the protocol’s own endpoint for a Messages request', async () => {
      const r = rig();
      const err = new BridgeRequired<BridgeHandoff>({ ...claim(), protocol: 'anthropic' });
      await rejection(r.svc.serve(err, ctx({ protocol: 'anthropic' }), holdControl().control));
      expect(r.submitOne.mock.calls[0]![2]).toMatchObject({ endpoint: '/v1/messages' });
    });

    it('binds the claimer provisionally inside the claim and confirms it only once the claim commits', async () => {
      const r = rig();
      const seen: string[] = [];
      r.submitOne.mockImplementationOnce((_p, _a, _i, { claim }) => {
        claim.onInserted(JOB);
        // Bound to its job from the INSERT, but provisionally, and no header yet.
        seen.push(`live:${String(r.registry.hasLiveWaiter('job-1'))}`);
        claim.onCommitted(JOB);
        seen.push('committed');
        return Promise.resolve({ row: JOB });
      });
      const { run, h } = newWork(r);
      await rejection(run());
      expect(seen).toEqual(['live:true', 'committed']);
      expect(h.set).toEqual(['job-1']);
    });

    it('a claim that never committed leaves the waiter bound to nothing and raises the sanitized failure', async () => {
      const r = rig();
      const failure = new BridgePersistenceError('55P03');
      r.submitOne.mockImplementationOnce((_p, _a, _i, { claim }) => {
        claim.onInserted(JOB);
        return Promise.reject(failure);
      });
      const { run, h } = newWork(r);
      const err = await rejection(run());
      expect(err).toBe(failure);
      // No header was ever set, and it claims nothing again.
      expect(h.set).toEqual([]);
      expect(r.submitOne).toHaveBeenCalledTimes(1);
      expect(r.registry.held).toBe(0);
      expect(r.registry.hasLiveWaiter('job-1')).toBe(false);
    });

    it('a refused reservation unbinds the claimer and removes the header: its refusal names no job', async () => {
      const r = rig();
      const refusal = new ProxyError(
        402,
        'budget exceeded',
        'invalid_request_error',
        'budget_exceeded',
      );
      r.submitOne.mockImplementationOnce((_p, _a, _i, { claim }) => {
        claim.onInserted(JOB);
        claim.onCommitted(JOB);
        claim.onDiscarded();
        return Promise.reject(refusal);
      });
      const { run, h } = newWork(r);
      const err = await rejection(run());
      expect(err).toBe(refusal);
      expect(h.set).toEqual(['job-1', null]);
      expect(r.registry.hasLiveWaiter('job-1')).toBe(false);
      expect(r.registry.held).toBe(0);
    });

    it.each([
      ['batch_item_invalid', 'batch_item_invalid', /accepts text only/],
      ['batch_not_supported', 'batch_not_supported', /has no batch API/],
      ['batch_unbounded', 'batch_unbounded', /cannot be bounded/],
    ])(
      'a %s that submitOne raises after pre-flight carries the bridge’s message, never the item-id one',
      async (code, expectedCode, message) => {
        const r = rig();
        r.submitOne.mockRejectedValueOnce(
          new ProxyError(
            400,
            'invalid batch item: "pr-job-9" cannot be served: no batch API (or batches are disabled): the batch cost cannot be bounded',
            'invalid_request_error',
            code,
          ),
        );
        const err = await rejection(newWork(r).run());
        expect(codeOf(err)).toBe(expectedCode);
        expect(messageOf(err)).toMatch(message);
        expect(messageOf(err)).not.toMatch(/pr-|custom_id/);
      },
    );

    // add-bridge-cache-policy D3: two kinds share the `batch_item_invalid` code.
    it("re-renders the single-item refusal as text-only, and leaves a refusal in the bridge's words alone", async () => {
      const r = rig();
      r.submitOne.mockRejectedValueOnce(batchItemError('pr-job-9', 'sets stream: true'));
      const rerendered = (await rejection(newWork(r).run())) as ProxyError;
      expect(renderProxyError(rerendered, 'openai')).toEqual(
        renderProxyError(bridgeError('batch_item_invalid_text_only'), 'openai'),
      );

      const layout = bridgeError('batch_item_invalid_cache_control');
      r.submitOne.mockRejectedValueOnce(layout);
      const passed = (await rejection(newWork(r).run())) as ProxyError;
      expect(passed).toBe(layout);
      expect(passed.publicMessage).toMatch(/cache_control markers break the provider's rules/);
      expect(passed.publicMessage).not.toMatch(/pr-|custom_id|job-/);
    });

    it('a rejected create or a budget refusal passes through exactly as the submission raised it', async () => {
      const r = rig();
      const rejected = new ProxyError(
        503,
        'upstream unavailable',
        'api_error',
        'upstream_unavailable',
        {
          'x-should-retry': 'true',
          'retry-after': '10',
        },
      );
      r.submitOne.mockRejectedValueOnce(rejected);
      expect(await rejection(newWork(r).run())).toBe(rejected);
      const budget = new ProxyError(
        402,
        'budget exceeded',
        'invalid_request_error',
        'budget_exceeded',
      );
      r.submitOne.mockRejectedValueOnce(budget);
      expect(await rejection(newWork(r).run())).toBe(budget);
    });

    it('a refused cap answers bridge_capacity with the store’s Retry-After', async () => {
      const r = rig();
      r.submitOne.mockResolvedValueOnce({ refused: 'bridge_capacity', retryAfterS: 37 });
      const err = await rejection(newWork(r).run());
      expect(codeOf(err)).toBe('bridge_capacity');
      expect((err as ProxyError).headers['retry-after']).toBe('37');
      expect(r.submitOne).toHaveBeenCalledTimes(1);
    });

    describe('a lost claim insert (design D5, U6 Q11, (i), (vi))', () => {
      it('re-reads the claims and attaches to the winner, bound once, naming the winner’s job', async () => {
        const r = rig();
        r.submitOne.mockResolvedValueOnce({ lost: true });
        r.lookupOpen.mockResolvedValueOnce([openRow({ id: 'winner' })]);
        const { run, h } = newWork(r);
        const err = await rejection(run());
        expect(codeOf(err)).toBe('batch_pending');
        expect(h.set).toEqual(['winner']);
        // It never claimed a second time.
        expect(r.submitOne).toHaveBeenCalledTimes(1);
        expect(r.registry.held).toBe(0);
      });

      it('a re-read that finds NO open claim ends the attempt in batch_pending with no id and claims nothing again', async () => {
        const r = rig();
        r.submitOne.mockResolvedValueOnce({ lost: true });
        r.lookupOpen.mockResolvedValueOnce([]);
        const { run, h } = newWork(r);
        const err = await rejection(run());
        expect(codeOf(err)).toBe('batch_pending');
        expect(h.set).toEqual([]);
        expect(r.submitOne).toHaveBeenCalledTimes(1);
        expect(r.registry.held).toBe(0);
      });

      it('a Stainless fresh call whose slots are all busy re-reads after EACH lost insert and claims the next free slot', async () => {
        const r = rig();
        // Slot 0 lost, then slot 1 lost, then slot 2 claimed.
        r.submitOne
          .mockResolvedValueOnce({ lost: true })
          .mockResolvedValueOnce({ lost: true })
          .mockImplementationOnce((_p, _a, _i, { claim }) => {
            claim.onInserted(JOB);
            claim.onCommitted(JOB);
            return Promise.resolve({ row: JOB });
          });
        const waiting = [
          openRow({ id: 'x0', bridgeSlot: 0 }),
          openRow({ id: 'x1', bridgeSlot: 1 }),
        ];
        // Every open row has a live waiter, so a Stainless fresh call is new work in the next slot.
        waiting.forEach((row) => {
          const w = r.registry.register()!;
          r.registry.bind(w, row.id);
        });
        r.lookupOpen
          .mockResolvedValueOnce([waiting[0]!])
          .mockResolvedValueOnce([waiting[1]!, waiting[0]!]);
        const { err: handoffErr, h } = newWork(r);
        const fresh = ctx({ headers: { 'x-stainless-retry-count': '0' } });
        const out = await rejection(r.svc.serve(handoffErr, fresh, h.control));
        expect(codeOf(out)).toBe('batch_pending');
        expect(r.submitOne.mock.calls.map((c) => c[3].claim.bridgeSlot)).toEqual([0, 1, 2]);
        expect(h.set).toEqual(['job-1']);
      });
    });
  });

  describe('re-attach (design D7, D11)', () => {
    const attach = (r: Rig, over: Partial<BridgeRequestContext> = {}) => {
      const h = holdControl();
      const err = new BridgeRequired<BridgeHandoff>(attachHandoff());
      return { h, run: () => r.svc.serve(err, ctx(over), h.control) };
    };

    it('registers a waiter bound to the matched row, sets the id header, answers batch_pending at once, and releases the waiter', async () => {
      const r = rig();
      const { h, run } = attach(r);
      const bound: Array<string | null> = [];
      const original = r.registry.bind.bind(r.registry);
      jest.spyOn(r.registry, 'bind').mockImplementation((id, jobId, opts) => {
        const ok = original(id, jobId, opts);
        bound.push(jobId);
        expect(r.registry.hasLiveWaiter('job-1')).toBe(true);
        return ok;
      });
      const err = await rejection(run());
      expect(codeOf(err)).toBe('batch_pending');
      expect((err as ProxyError).status).toBe(429);
      expect((err as ProxyError).headers['retry-after']).toBe(String(r.rt.retryAfterS));
      expect((err as ProxyError).headers['x-should-retry']).toBe('true');
      expect(bound).toEqual(['job-1']);
      expect(h.set).toEqual(['job-1']);
      expect(r.registry.hasLiveWaiter('job-1')).toBe(false);
      expect(r.registry.held).toBe(0);
    });

    it('is never gated: a disabled instance, an unready agent and an unusable pre-flight do not stop it', async () => {
      const r = rig({ limits: null });
      r.batch.enabled = false;
      const { h, run } = attach(r, { bridgeReady: false });
      const err = await rejection(run());
      expect(codeOf(err)).toBe('batch_pending');
      expect(h.set).toEqual(['job-1']);
      expect(r.preflight).not.toHaveBeenCalled();
    });

    it('over BRIDGE_MAX_HELD it is batch_pending, never bridge_capacity, and names no job', async () => {
      const r = rig({ maxHeld: 1 });
      const held = r.registry.register()!;
      const { h, run } = attach(r);
      const err = await rejection(run());
      expect(codeOf(err)).toBe('batch_pending');
      expect((err as ProxyError).headers['retry-after']).toBe(String(r.rt.retryAfterS));
      // Not registered, so not bound to any job: no header.
      expect(h.set).toEqual([]);
      expect(r.registry.held).toBe(1);
      r.registry.deregister(held);
    });

    it('serveStream re-attaches the same way', async () => {
      const r = rig();
      const h = holdControl();
      const err = await rejection(
        r.svc.serveStream(new BridgeRequired<BridgeHandoff>(attachHandoff()), ctx(), h.control),
      );
      expect(codeOf(err)).toBe('batch_pending');
      expect(h.set).toEqual(['job-1']);
    });
  });
});

// add-bridge-cache-policy D3: a layout the provider would reject only once the batch had ended is
// refused at pre-flight, after the content refusals and before any claim, and only on a seam that
// declares the TTL lever. The judgment is the service's own (`entryRefusalOf`) over real IR.
describe('the cache-layout refusal at pre-flight (add-bridge-cache-policy D3)', () => {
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

  const lever = (limits: BatchLimits, ttl: boolean, cacheKey = false): BatchLimits => ({
    ...limits,
    cacheLevers: { ttl, cacheKey },
  });
  const ANTHROPIC = lever(MULTIMODAL, true);
  const OPENAI = lever(MULTIMODAL, false, true);
  const OPENROUTER = lever(TEXT_ONLY, false);

  const MARK = { type: 'ephemeral' } as const;
  const HOUR_MARK = { type: 'ephemeral', ttl: '1h' } as const;
  const block = (text: string, cache_control?: object) => ({
    type: 'text',
    text,
    ...(cache_control !== undefined ? { cache_control } : {}),
  });
  const messages = (content: unknown, over: Record<string, unknown> = {}): NormalizedRequest =>
    getAdapter('anthropic').requestIn({
      model: 'night',
      max_tokens: 16,
      messages: [{ role: 'user', content }],
      ...over,
    });
  const marked = (n: number) => Array.from({ length: n }, (_, i) => block(`b${i}`, MARK));
  const FIVE = messages(marked(5));
  const FIVE_ASKING_TOO_MUCH = messages(marked(5), { max_tokens: 8_192 });
  const FIVE_WITH_IMAGE = messages([
    { type: 'image', source: { type: 'url', url: 'https://example.test/a.png' } },
    ...marked(5),
  ]);
  /** A marker with no `ttl` before a one-hour one: valid only after the 1-hour rewrite. */
  const SHORT_BEFORE_LONG = messages([block('a', MARK), block('b', HOUR_MARK)]);
  const FOUR_PLUS_REQUEST_LEVEL = messages(marked(4), { cache_control: MARK });

  const run = (
    r: Rig,
    request: NormalizedRequest,
    over: Partial<BridgeHandoff & { kind: 'claim' }> = {},
  ) => {
    const h = holdControl();
    const err = new BridgeRequired<BridgeHandoff>({ ...claim(request), ...over });
    return { h, done: rejection(r.svc.serve(err, ctx(), h.control)) };
  };
  const refusalOf = async (r: Rig, request: NormalizedRequest, tier: RouteTier = TIER) =>
    (await run(r, request, { tier }).done) as ProxyError;
  const expectKind = (err: ProxyError, kind: BridgeFixedKind): void => {
    for (const protocol of ['openai', 'anthropic'] as ClientProtocol[]) {
      expect(renderProxyError(err, protocol)).toEqual(
        renderProxyError(bridgeError(kind), protocol),
      );
    }
    expect(err.headers).toEqual(bridgeError(kind).headers);
  };
  const seriesOf = async (r: Rig, name: string): Promise<string[]> =>
    (await r.metrics.metricsText()).split('\n').filter((l) => l.startsWith(`${name}{`));

  it.each<[string, NormalizedRequest]>([
    ['five block markers', FIVE],
    ['four block markers and a request-level one', FOUR_PLUS_REQUEST_LEVEL],
    ['a five-minute marker before a one-hour one', SHORT_BEFORE_LONG],
  ])('refuses %s with the layout kind, before any claim, row or call', async (_label, request) => {
    const r = rig({ limits: ANTHROPIC });
    const { h, done } = run(r, request);
    expectKind((await done) as ProxyError, 'batch_item_invalid_cache_control');
    expect(r.submitOne).not.toHaveBeenCalled();
    expect(r.portCalls).toEqual([]);
    expect(h.set).toEqual([]);
    expect(r.registry.held).toBe(0);
  });

  it('counts the refusal once in each series', async () => {
    const r = rig({ limits: ANTHROPIC });
    await refusalOf(r, FIVE);
    expect(await seriesOf(r, 'polyrouter_bridge_cache_policy_total')).toEqual([
      'polyrouter_bridge_cache_policy_total{outcome="refused_layout"} 1',
    ]);
    expect(await seriesOf(r, 'polyrouter_bridge_requests_total')).toEqual([
      'polyrouter_bridge_requests_total{outcome="refused"} 1',
    ]);
  });

  it('gives an earlier refusal to a request that also breaks it: text only, then the output cap', async () => {
    const textOnly = rig({ limits: lever(TEXT_ONLY, true) });
    expectKind(await refusalOf(textOnly, FIVE_WITH_IMAGE), 'batch_item_invalid_text_only');
    const capped = rig({ limits: ANTHROPIC, cap: 4_096 });
    expectKind(await refusalOf(capped, FIVE_ASKING_TOO_MUCH), 'batch_item_invalid_max_tokens');
    const seam = rig({ limits: null });
    expectKind(await refusalOf(seam, FIVE), 'batch_not_supported_no_seam');
    for (const r of [textOnly, capped, seam]) {
      expect(await seriesOf(r, 'polyrouter_bridge_cache_policy_total')).toEqual([]);
    }
    // The layout alone, and an unbounded ceiling beside it: the layout is judged first.
    const unbounded = rig({ limits: ANTHROPIC, unbounded: true });
    expectKind(await refusalOf(unbounded, FIVE), 'batch_item_invalid_cache_control');
  });

  it('runs whatever the tier asks, and judges the request as the client sent it', async () => {
    for (const bridgeCacheTtl of ['keep', '1h'] as const) {
      const tier: RouteTier = { ...TIER, bridgeCacheTtl };
      for (const request of [FIVE, SHORT_BEFORE_LONG]) {
        const r = rig({ limits: ANTHROPIC });
        expectKind(await refusalOf(r, request, tier), 'batch_item_invalid_cache_control');
      }
    }
  });

  it.each<[string, BatchLimits]>([
    ['an OpenAI seam', OPENAI],
    ['an OpenRouter seam', OPENROUTER],
  ])('never runs for %s, whose wire drops every marker', async (_label, limits) => {
    for (const request of [FIVE, SHORT_BEFORE_LONG, FOUR_PLUS_REQUEST_LEVEL]) {
      const r = rig({ limits });
      expect(codeOf(await run(r, request).done)).toBe('batch_pending');
      expect(r.submitOne).toHaveBeenCalledTimes(1);
      expect(await seriesOf(r, 'polyrouter_bridge_cache_policy_total')).toEqual([]);
    }
  });

  it('accepts exactly four breakpoints, and does not count a marker the serializer flattens away', async () => {
    const exact = rig({ limits: ANTHROPIC });
    expect(codeOf(await run(exact, messages(marked(4))).done)).toBe('batch_pending');
    const three = rig({ limits: ANTHROPIC });
    expect(codeOf(await run(three, messages(marked(3), { cache_control: MARK })).done)).toBe(
      'batch_pending',
    );
    // Four markers, and a fifth on a block nested in an all-text tool result.
    const flattened = getAdapter('anthropic').requestIn({
      model: 'night',
      max_tokens: 16,
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'f', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 't1', content: [block('out', MARK)] },
            ...marked(4),
          ],
        },
      ],
    });
    const r = rig({ limits: ANTHROPIC });
    expect(codeOf(await run(r, flattened).done)).toBe('batch_pending');
    expect(r.submitOne).toHaveBeenCalledTimes(1);
  });

  it('is not run again for a retry that matches an open claim', async () => {
    const r = rig({ limits: ANTHROPIC });
    const h = holdControl();
    const attach = new BridgeRequired<BridgeHandoff>({
      ...(attachHandoff() as Extract<BridgeHandoff, { kind: 'attach' }>),
      request: FIVE,
      chars: 20,
    });
    expect(codeOf(await rejection(r.svc.serve(attach, ctx(), h.control)))).toBe('batch_pending');
    expect(r.preflight).not.toHaveBeenCalled();
  });

  // Under the walk (add-bridge-fallback D2) it is one more reason an entry cannot serve.
  const chain: RouteEntry[] = [
    { modelId: 'm1', position: 0, mode: 'batch' },
    { modelId: 'm2', position: 1, mode: 'batch' },
  ];

  it('passes over an entry whose layout the provider would reject, and refuses nothing', async () => {
    const r = rig({ entries: { 0: { limits: ANTHROPIC }, 1: { limits: OPENAI } } });
    expect(codeOf(await run(r, FIVE, { entries: chain }).done)).toBe('batch_pending');
    expect(r.submitOne).toHaveBeenCalledTimes(1);
    expect(r.submitOne.mock.calls[0]![2]).toMatchObject({ entryPosition: 1 });
    expect(await seriesOf(r, 'polyrouter_bridge_cache_policy_total')).toEqual([]);
    expect(await seriesOf(r, 'polyrouter_bridge_requests_total')).not.toContain(
      'polyrouter_bridge_requests_total{outcome="refused"} 1',
    );
  });

  it.each<[string, Record<number, EntrySpec>, RouteEntry[]]>([
    ['one reserved Anthropic entry', { 0: { limits: ANTHROPIC } }, chain.slice(0, 1)],
    [
      'two reserved Anthropic entries',
      { 0: { limits: ANTHROPIC }, 1: { limits: ANTHROPIC } },
      chain,
    ],
  ])('refuses when no entry can serve: %s', async (_label, entries, over) => {
    const r = rig({ entries });
    expectKind(
      (await run(r, FIVE, { entries: over }).done) as ProxyError,
      'batch_item_invalid_cache_control',
    );
    expect(r.preflight).toHaveBeenCalledTimes(over.length);
    expect(r.submitOne).not.toHaveBeenCalled();
    expect(r.portCalls).toEqual([]);
    expect(await seriesOf(r, 'polyrouter_bridge_cache_policy_total')).toEqual([
      'polyrouter_bridge_cache_policy_total{outcome="refused_layout"} 1',
    ]);
  });

  it("keeps the first entry's own refusal when the layout is only a later one's", async () => {
    const r = rig({ entries: { 0: { limits: null }, 1: { limits: ANTHROPIC } } });
    expectKind(
      (await run(r, FIVE, { entries: chain }).done) as ProxyError,
      'batch_not_supported_no_seam',
    );
    expect(await seriesOf(r, 'polyrouter_bridge_cache_policy_total')).toEqual([]);
  });
});

// add-bridge-cache-policy task 9.3: the claim carries the tier's cache setting, the owner's
// pseudonymous key only while the knob is on, the configured beta values, and the series the
// policy's decision is counted in.
describe('the claim carries the cache policy’s inputs (add-bridge-cache-policy D5, D8, D9)', () => {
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

  const knobs = (env: Record<string, string>): BridgeCacheRuntime =>
    resolveBridgeCacheRuntime(bridgeCacheConfigSchema.parse(env));

  /** One new bridged request on a tier with this setting; the rig and its claim. */
  async function claimed(
    bridgeCacheTtl: 'keep' | '1h',
    cacheRt?: BridgeCacheRuntime,
    headers: BridgeRequestContext['headers'] = {},
  ) {
    const r = rig(cacheRt === undefined ? {} : { cacheRt });
    const handoff = { ...claim(), tier: { ...TIER, bridgeCacheTtl } };
    await rejection(
      r.svc.serve(
        new BridgeRequired<BridgeHandoff>(handoff),
        ctx({ headers }),
        holdControl().control,
      ),
    );
    return { r, cache: r.submitOne.mock.calls[0]![3].claim.cache };
  }

  it.each(['keep', '1h'] as const)(
    'carries the tier’s %s setting, and by default no key and no beta value',
    async (ttl) => {
      const { cache } = await claimed(ttl);
      expect(cache).toMatchObject({ ttl, cacheKey: null, betaHeaders: [] });
    },
  );

  it('carries the derived key only while the knob is on, and the configured beta values in order', async () => {
    const off = await claimed('1h', knobs({ BRIDGE_OPENAI_CACHE_KEY: 'off' }));
    expect(off.cache.cacheKey).toBeNull();
    const on = await claimed(
      '1h',
      knobs({ BRIDGE_OPENAI_CACHE_KEY: 'on', BRIDGE_ANTHROPIC_BETA: 'beta-a,beta-b' }),
    );
    expect(on.cache.cacheKey).toBe(promptCacheKeyFor(SECRET, 'owner-1'));
    expect(on.cache.betaHeaders).toEqual(['beta-a', 'beta-b']);
    // A keep tier carries the key too: it says nothing about lifetimes.
    const kept = await claimed('keep', knobs({ BRIDGE_OPENAI_CACHE_KEY: 'on' }));
    expect(kept.cache.cacheKey).toBe(on.cache.cacheKey);
  });

  it('counts what the policy reports in the cache-policy series', async () => {
    const { r, cache } = await claimed('1h');
    const read = async () =>
      (await r.metrics.metricsText())
        .split('\n')
        .filter((line) => line.startsWith('polyrouter_bridge_cache_policy_total{'));
    expect(await read()).toEqual([]);
    cache.onOutcome('applied');
    expect(await read()).toEqual(['polyrouter_bridge_cache_policy_total{outcome="applied"} 1']);
  });

  // add-batch-admission-limits task 13.6 (design D17 "The walk", H-F3): the one boolean the
  // claim takes from the claimer's own headers.
  describe('and, from its own request, whether it declared x-polyrouter-cache-ttl: keep (D17)', () => {
    const HEADER = 'x-polyrouter-cache-ttl';

    it.each<[string, string | string[]]>([
      ['keep', 'keep'],
      ['Keep', 'Keep'],
      ['KEEP', 'KEEP'],
      ['keep with whitespace', ' keep '],
      ['keep in an array', ['keep']],
    ])('reads %s as a declaration', async (_label, value) => {
      const { cache } = await claimed('1h', undefined, { [HEADER]: value });
      expect(cache.requestKeep).toBe(true);
    });

    it.each<[string, string | string[] | undefined]>([
      ['no header', undefined],
      ['an empty value', ''],
      ['1h', '1h'],
      ['5m', '5m'],
      ['true', 'true'],
      ['keeps', 'keeps'],
      ['keep;x', 'keep;x'],
      ['a repeated header, joined', 'keep,keep'],
      ['a repeated header, as an array', ['keep', 'keep']],
    ])('reads %s as absent', async (_label, value) => {
      const headers = value === undefined ? {} : { [HEADER]: value };
      const { cache } = await claimed('1h', undefined, headers);
      expect(cache.requestKeep).toBe(false);
    });

    it('carries the declaration on a keep tier too, where the step ignores it', async () => {
      const { cache } = await claimed('keep', undefined, { [HEADER]: 'keep' });
      expect(cache).toMatchObject({ ttl: 'keep', requestKeep: true });
    });

    it('leaves the other headers out of it: the bridge’s own headers do not read as the declaration', async () => {
      const { cache } = await claimed('1h', undefined, {
        'x-polyrouter-bridge-hold': 'keep',
        'x-polyrouter-bridge-fresh': 'keep',
        'x-polyrouter-tier': 'keep',
      });
      expect(cache.requestKeep).toBe(false);
    });

    it('hands BatchService a boolean and nothing else from the headers: the value never leaves the service', async () => {
      const value = 'keep';
      for (const headers of [{ [HEADER]: value }, { [HEADER]: 'secret-looking-value-1h' }, {}]) {
        const { cache } = await claimed('1h', undefined, headers);
        expect(Object.keys(cache).sort()).toEqual(
          ['betaHeaders', 'cacheKey', 'onOutcome', 'requestKeep', 'ttl'].sort(),
        );
        expect(typeof cache.requestKeep).toBe('boolean');
        // No field of it, however nested, holds the header's text.
        expect(JSON.stringify(cache)).not.toContain('secret-looking-value');
        expect(JSON.stringify(cache)).not.toContain('x-polyrouter-cache-ttl');
      }
    });
  });
});

describe('isBridgeActive (design D3, D7)', () => {
  const NOW = new Date('2026-06-01T00:00:00Z');
  const tier = (over: Partial<RouteTier>): RouteTier => ({ ...TIER, ...over });
  const reserved: RouteEntry[] = [{ modelId: 'a', position: 0, mode: 'batch' }];
  const mixed: RouteEntry[] = [
    { modelId: 'a', position: 0, mode: 'batch' },
    { modelId: 'b', position: 1, mode: 'any' },
  ];

  it('a bridge tier with a wholly reserved stored chain is active', () => {
    expect(isBridgeActive(tier({}), reserved, NOW)).toBe(true);
  });

  it('a stored bridge whose chain is no longer wholly reserved is inert once its hint has passed', () => {
    expect(isBridgeActive(tier({}), mixed, NOW)).toBe(false);
    expect(isBridgeActive(tier({}), [], NOW)).toBe(false);
    expect(
      isBridgeActive(tier({ bridgeDrainUntil: new Date(NOW.getTime() - 1) }), mixed, NOW),
    ).toBe(false);
  });

  it('a hint ahead of now keeps the lookup running whatever the mode or the chain', () => {
    const ahead = new Date(NOW.getTime() + 1);
    expect(isBridgeActive(tier({ bridgeDrainUntil: ahead }), mixed, NOW)).toBe(true);
    expect(
      isBridgeActive(tier({ interactiveMode: 'refuse', bridgeDrainUntil: ahead }), [], NOW),
    ).toBe(true);
    // The boundary instant is not ahead of now.
    expect(
      isBridgeActive(tier({ interactiveMode: 'refuse', bridgeDrainUntil: NOW }), [], NOW),
    ).toBe(false);
  });

  it('a refuse tier with no hint is never active', () => {
    expect(isBridgeActive(tier({ interactiveMode: 'refuse' }), reserved, NOW)).toBe(false);
  });
});
