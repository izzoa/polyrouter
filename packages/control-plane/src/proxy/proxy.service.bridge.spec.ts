// The batch bridge's seam in ProxyService (add-batch-bridge task 5.3, design D3 and D7): a
// per-call hook, a typed hand-off thrown at the branch point, and a budget-refusal probe. The
// service is built bare (its constructor is NOT widened: the inference-proxy e2e hand-wires it),
// with only the collaborators the seam reads, against an in-memory port that counts every read.
import { getAdapter } from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS, userPrincipal } from '@polyrouter/shared/server';
import { BudgetEnforcementUnavailableError } from '../budgets/budget-service';
import type { BridgeHandoff, BridgeHook, BridgeLookupInput } from '../bridge/bridge.types';
import { isBridgeActive } from '../bridge/bridge.service';
import { BridgeRequired, ProxyError } from './proxy-errors';
import { ProxyService } from './proxy.service';

const P: Principal = userPrincipal('owner-1');
const AGENT = 'agent-1';
const NOW = Date.now();
const HOUR = 3_600_000;
const FUTURE = new Date(NOW + HOUR);
const PAST = new Date(NOW - HOUR);

interface TierSeed {
  readonly id: string;
  readonly key: string;
  readonly mode: 'refuse' | 'bridge';
  readonly hint?: Date | null;
  /** [model id, entry mode] in position order. */
  readonly entries: ReadonlyArray<readonly [string, 'any' | 'batch']>;
}

const MODELS = [
  { id: 'm1', providerId: 'p1', externalModelId: 'gpt-x', variant: null },
  // A batch-priced twin: non-routable, so a tier holding it and a reserved entry leaves
  // synchronous resolution with nothing (the mixed tier's `empty_tier`).
  { id: 'm_twin', providerId: 'p1', externalModelId: 'gpt-y:batch', variant: 'batch' },
  // An owned model whose id is also a tier key below: the model wins phase 1.
  { id: 'm_collide', providerId: 'p1', externalModelId: 'collide', variant: 'batch' },
];

const TIERS: readonly TierSeed[] = [
  { id: 't_default', key: 'default', mode: 'refuse', entries: [['m1', 'batch']] },
  { id: 't_night', key: 'night', mode: 'bridge', entries: [['m1', 'batch']] },
  { id: 't_refuse', key: 'refuse-tier', mode: 'refuse', entries: [['m1', 'batch']] },
  // Stored `bridge`, but its chain gained an unreserved (non-routable) entry.
  {
    id: 't_inert',
    key: 'inert',
    mode: 'bridge',
    hint: PAST,
    entries: [
      ['m1', 'batch'],
      ['m_twin', 'any'],
    ],
  },
  // The same, with the drain hint still ahead: an open claim may still answer.
  {
    id: 't_draining',
    key: 'draining',
    mode: 'bridge',
    hint: FUTURE,
    entries: [
      ['m1', 'batch'],
      ['m_twin', 'any'],
    ],
  },
  // Stored `bridge` whose chain was emptied, drain hint ahead.
  { id: 't_empty', key: 'emptied', mode: 'bridge', hint: FUTURE, entries: [] },
  // Refuse-mode tier whose hint is still ahead (switched off mid-turn).
  { id: 't_off', key: 'switched-off', mode: 'refuse', hint: FUTURE, entries: [['m1', 'batch']] },
  // A tier whose key is also an owned (non-routable) model id.
  { id: 't_collide', key: 'collide', mode: 'bridge', entries: [['m1', 'batch']] },
];

/** An in-memory port serving exactly the reads `loadRoutingSnapshot` makes, counting each. */
function makePort(opts: { rules?: unknown[]; tiers?: readonly TierSeed[] } = {}) {
  const tiers = opts.tiers ?? TIERS;
  const reads = { tiers: 0, rules: 0, models: 0, entries: 0 };
  const db = {
    tiers: {
      list: () => {
        reads.tiers += 1;
        return Promise.resolve(
          tiers.map((t) => ({
            id: t.id,
            key: t.key,
            interactiveMode: t.mode,
            bridgeDrainUntil: t.hint ?? null,
            bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
            bridgeCacheTtl: 'keep',
          })),
        );
      },
    },
    routingRules: {
      list: () => {
        reads.rules += 1;
        return Promise.resolve(opts.rules ?? []);
      },
    },
    models: {
      listForPrincipal: () => {
        reads.models += 1;
        return Promise.resolve(MODELS);
      },
    },
    routingEntries: {
      listForTier: (_p: Principal, tierId: string) => {
        reads.entries += 1;
        const t = tiers.find((x) => x.id === tierId);
        return Promise.resolve(
          (t?.entries ?? []).map(([modelId, mode], position) => ({ modelId, mode, position })),
        );
      },
    },
  };
  const total = (): number => reads.tiers + reads.rules + reads.models + reads.entries;
  return { db: db as unknown as PersistencePort, reads, total };
}

interface BudgetFake {
  hit: unknown;
  unavailable: boolean;
  notified: number;
}

function makeService(port: ReturnType<typeof makePort>, budget: Partial<BudgetFake> = {}) {
  const state: BudgetFake = { hit: null, unavailable: false, notified: 0, ...budget };
  const svc = Object.create(ProxyService.prototype) as ProxyService;
  Object.assign(svc, {
    db: port.db,
    budgets: {
      checkBlocked: () => {
        if (state.unavailable) return Promise.reject(new BudgetEnforcementUnavailableError());
        return Promise.resolve(state.hit);
      },
      notifyBlocked: () => {
        state.notified += 1;
      },
    },
  });
  return { svc, state };
}

const JOB = { id: 'job-1', bridgeSlot: 0 } as unknown as BatchJobRow;

interface HookFake extends BridgeHook {
  readonly lookups: BridgeLookupInput[];
  result: Awaited<ReturnType<BridgeHook['lookup']>>;
  fault: boolean;
}

function makeHook(result: HookFake['result'] = { kind: 'miss', slot: 0 }): HookFake {
  const hook: HookFake = {
    lookups: [],
    result,
    fault: false,
    // The REAL predicate, so a mutation of it is caught here too.
    isActive: (tier, entries, now) => isBridgeActive(tier, entries, now),
    lookup: (input) => {
      hook.lookups.push(input);
      if (hook.fault) return Promise.reject(new Error('lookup fault'));
      return Promise.resolve(hook.result);
    },
  };
  return hook;
}

const ATTACH_RESULT: HookFake['result'] = {
  kind: 'attach',
  decision: { action: 'attach', row: JOB },
};

function body(model: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { model, messages: [{ role: 'user', content: 'hello' }], ...extra };
}

const signal = new AbortController().signal;

function call(
  svc: ProxyService,
  wire: unknown,
  opts: { agentId?: string | null; hook?: BridgeHook; headers?: Record<string, string> } = {},
): Promise<unknown> {
  return svc.completion(
    P,
    'openai',
    wire,
    opts.headers ?? {},
    opts.agentId === undefined ? AGENT : opts.agentId,
    signal,
    null,
    opts.hook,
  );
}

const rejection = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    await p;
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to reject');
};

const codeOf = (err: unknown): string | null => (err instanceof ProxyError ? err.code : null);

describe('ProxyService bridge seam (add-batch-bridge task 5.3)', () => {
  describe('the branch point', () => {
    it('without a hook, a wholly reserved bridge tier is exactly today: batch_reserved_tier', async () => {
      const { svc } = makeService(makePort());
      const err = await rejection(call(svc, body('night')));
      expect(err).not.toBeInstanceOf(BridgeRequired);
      expect(codeOf(err)).toBe('batch_reserved_tier');
    });

    it('a tier that is not bridge-active costs nothing: no lookup and no extra port read', async () => {
      const bare = makePort();
      await rejection(call(makeService(bare).svc, body('refuse-tier')));
      const hooked = makePort();
      const hook = makeHook();
      const err = await rejection(call(makeService(hooked).svc, body('refuse-tier'), { hook }));
      expect(codeOf(err)).toBe('batch_reserved_tier');
      expect(hook.lookups).toHaveLength(0);
      // The hook adds no I/O of its own to a request that reaches no bridge-active tier.
      expect(hooked.total()).toBe(bare.total());
    });

    it('a stored bridge whose chain gained an unreserved entry, with the hint past, runs no lookup', async () => {
      const port = makePort();
      const hook = makeHook();
      const err = await rejection(call(makeService(port).svc, body('inert'), { hook }));
      // Today's flow: nothing is routable, so the tier is empty for a synchronous request.
      expect(codeOf(err)).toBe('empty_tier');
      expect(hook.lookups).toHaveLength(0);
    });

    it('a colliding owned model is served as a model: no lookup, the tier is never claimed', async () => {
      const hook = makeHook();
      const err = await rejection(call(makeService(makePort()).svc, body('collide'), { hook }));
      expect(err).not.toBeInstanceOf(BridgeRequired);
      // The owned model wins phase 1; it is a batch-priced twin, refused by name.
      expect(codeOf(err)).toBe('batch_only_model');
      expect(hook.lookups).toHaveLength(0);
    });

    it('a hit throws the attach hand-off, naming the job, the tier and the decision', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const err = await rejection(call(makeService(makePort()).svc, body('night'), { hook }));
      expect(err).toBeInstanceOf(BridgeRequired);
      const payload = (err as BridgeRequired<BridgeHandoff>).payload;
      expect(payload.kind).toBe('attach');
      if (payload.kind !== 'attach') return;
      expect(payload.job).toBe(JOB);
      expect(payload.tier.key).toBe('night');
      expect(payload.decision.action).toBe('attach');
      expect(hook.lookups).toHaveLength(1);
      expect(hook.lookups[0]).toMatchObject({
        agentId: AGENT,
        tierKey: 'night',
        protocol: 'openai',
      });
    });

    // add-bridge-fallback (D5): an attached waiter can only hop a request it holds.
    it('a hit carries the request the proxy already parsed, and its wire length: nothing is parsed twice', async () => {
      const parse = jest.spyOn(getAdapter('openai'), 'requestIn');
      try {
        const wire = body('night', { max_tokens: 64 });
        const err = await rejection(
          call(makeService(makePort()).svc, wire, { hook: makeHook(ATTACH_RESULT) }),
        );
        const payload = (err as BridgeRequired<BridgeHandoff>).payload;
        if (payload.kind !== 'attach') throw new Error(`expected an attach, got ${payload.kind}`);
        expect(parse).toHaveBeenCalledTimes(1);
        expect(payload.request).toBe(parse.mock.results[0]!.value);
        expect(payload.chars).toBe(JSON.stringify(wire).length);
      } finally {
        parse.mockRestore();
      }
    });

    it('an eligible miss throws the claim hand-off with the request, the stored chain and the slot', async () => {
      const hook = makeHook({ kind: 'miss', slot: 2 });
      const wire = body('night', { max_tokens: 64 });
      const err = await rejection(call(makeService(makePort()).svc, wire, { hook }));
      expect(err).toBeInstanceOf(BridgeRequired);
      const payload = (err as BridgeRequired<BridgeHandoff>).payload;
      expect(payload.kind).toBe('claim');
      if (payload.kind !== 'claim') return;
      expect(payload.tier.key).toBe('night');
      expect(payload.entries.map((e) => e.modelId)).toEqual(['m1']);
      expect(payload.protocol).toBe('openai');
      expect(payload.wireBody).toBe(wire);
      expect(payload.slot).toBe(2);
      expect(payload.request.model).toBe('night');
      expect(payload.chars).toBeGreaterThan(0);
    });

    it('an ineligible miss (a bridge tier made inert, hint ahead) falls through to the synchronous flow', async () => {
      const hook = makeHook();
      // Mixed chain: the lookup runs (an open claim may still answer), misses, and the request
      // gets what it would get without the bridge: nothing is routable.
      const mixed = await rejection(call(makeService(makePort()).svc, body('draining'), { hook }));
      expect(codeOf(mixed)).toBe('empty_tier');
      expect(hook.lookups).toHaveLength(1);
      // Emptied chain, same.
      const emptied = await rejection(call(makeService(makePort()).svc, body('emptied'), { hook }));
      expect(codeOf(emptied)).toBe('empty_tier');
      expect(hook.lookups).toHaveLength(2);
      // Switched back to refuse with a hint ahead: lookup, miss, today's refusal.
      const off = await rejection(
        call(makeService(makePort()).svc, body('switched-off'), { hook }),
      );
      expect(codeOf(off)).toBe('batch_reserved_tier');
      expect(hook.lookups).toHaveLength(3);
    });

    it('a stored-inert tier still re-attaches to an open claim', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const err = await rejection(call(makeService(makePort()).svc, body('draining'), { hook }));
      expect(err).toBeInstanceOf(BridgeRequired);
      expect((err as BridgeRequired<BridgeHandoff>).payload.kind).toBe('attach');
    });

    it('a session-plane caller (no agent) never reaches the hook and keeps batch_reserved_tier', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const err = await rejection(
        call(makeService(makePort()).svc, body('night'), { hook, agentId: null }),
      );
      expect(err).not.toBeInstanceOf(BridgeRequired);
      expect(codeOf(err)).toBe('batch_reserved_tier');
      expect(hook.lookups).toHaveLength(0);
    });

    it('the header, rule and default-tier paths never call the hook', async () => {
      const hook = makeHook(ATTACH_RESULT);
      // The default tier is wholly reserved here; an empty model field resolves to it.
      const byDefault = await rejection(call(makeService(makePort()).svc, body(''), { hook }));
      expect(codeOf(byDefault)).toBe('batch_reserved_tier');
      // `auto` falls to the default tier too.
      const auto = await rejection(call(makeService(makePort()).svc, body('auto'), { hook }));
      expect(codeOf(auto)).toBe('batch_reserved_tier');
      // The tier header names the bridge-active tier, but only the MODEL field may bridge it.
      const byHeader = await rejection(
        call(makeService(makePort()).svc, body(''), {
          hook,
          headers: { 'x-polyrouter-tier': 'night' },
        }),
      );
      expect(codeOf(byHeader)).toBe('batch_reserved_tier');
      // A `default` rule targeting it, likewise.
      const rule = {
        id: 'r1',
        matchType: 'default',
        headerName: 'x-polyrouter-tier',
        headerValue: null,
        workloadClass: null,
        target: 'tier:night',
        priority: 0,
        createdAt: new Date(),
      };
      const byRule = await rejection(
        call(makeService(makePort({ rules: [rule] })).svc, body(''), { hook }),
      );
      expect(codeOf(byRule)).toBe('batch_reserved_tier');
      expect(hook.lookups).toHaveLength(0);
    });

    it('an unknown name is the resolver’s model_not_found: no lookup', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const err = await rejection(call(makeService(makePort()).svc, body('no-such'), { hook }));
      expect(codeOf(err)).toBe('model_not_found');
      expect(hook.lookups).toHaveLength(0);
    });
  });

  describe('the budget-refusal probe (D7)', () => {
    const HIT = { budget: { name: 'monthly' }, resetAt: new Date(0) };

    it('a hit after a 402 attaches, and the owner is not alerted about a request that attaches', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const { svc, state } = makeService(makePort(), { hit: HIT });
      const err = await rejection(call(svc, body('night'), { hook }));
      expect(err).toBeInstanceOf(BridgeRequired);
      const payload = (err as BridgeRequired<BridgeHandoff>).payload;
      expect(payload.kind).toBe('attach');
      // The probe attaches before the body is parsed: its waiter holds no request.
      expect(payload).not.toHaveProperty('request');
      expect(payload).not.toHaveProperty('chars');
      expect(state.notified).toBe(0);
    });

    it('a miss rethrows the original 402 and still alerts', async () => {
      const hook = makeHook({ kind: 'miss', slot: 0 });
      const { svc, state } = makeService(makePort(), { hit: HIT });
      const err = await rejection(call(svc, body('night'), { hook }));
      expect(err).toBeInstanceOf(ProxyError);
      expect(codeOf(err)).toBe('budget_exceeded');
      expect(state.notified).toBe(1);
      expect(hook.lookups).toHaveLength(1);
    });

    it('the fail-closed 503 is probed the same way', async () => {
      const hit = makeHook(ATTACH_RESULT);
      const attached = await rejection(
        call(makeService(makePort(), { unavailable: true }).svc, body('night'), { hook: hit }),
      );
      expect(attached).toBeInstanceOf(BridgeRequired);
      const miss = makeHook();
      const refused = await rejection(
        call(makeService(makePort(), { unavailable: true }).svc, body('night'), { hook: miss }),
      );
      expect(codeOf(refused)).toBe('budget_enforcement_unavailable');
    });

    it('never runs without a refusal: an unrefused request makes no probe read', async () => {
      const probed = makePort();
      const hook = makeHook();
      await rejection(call(makeService(probed).svc, body('refuse-tier'), { hook }));
      // One snapshot load, by resolvePlan: the probe added none.
      expect(probed.reads.tiers).toBe(1);
    });

    it('a refusal for a tier that is not bridge-active, a colliding model, or no agent is not probed', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const budgeted = { hit: HIT };
      const notActive = await rejection(
        call(makeService(makePort(), budgeted).svc, body('refuse-tier'), { hook }),
      );
      expect(codeOf(notActive)).toBe('budget_exceeded');
      const colliding = await rejection(
        call(makeService(makePort(), budgeted).svc, body('collide'), { hook }),
      );
      expect(codeOf(colliding)).toBe('budget_exceeded');
      const sessionPlane = await rejection(
        call(makeService(makePort(), budgeted).svc, body('night'), { hook, agentId: null }),
      );
      expect(codeOf(sessionPlane)).toBe('budget_exceeded');
      expect(hook.lookups).toHaveLength(0);
    });

    it('a fault inside the probe never replaces the refusal it was asked about', async () => {
      const hook = makeHook();
      hook.fault = true;
      const { svc } = makeService(makePort(), { hit: HIT });
      const err = await rejection(call(svc, body('night'), { hook }));
      expect(codeOf(err)).toBe('budget_exceeded');
      expect(hook.lookups).toHaveLength(1);
    });

    it('without a hook a refusal is exactly today’s', async () => {
      const { svc, state } = makeService(makePort(), { hit: HIT });
      const err = await rejection(call(svc, body('night')));
      expect(codeOf(err)).toBe('budget_exceeded');
      expect(state.notified).toBe(1);
    });
  });

  describe('a tier alias names its tier for the bridge (add-tier-aliases)', () => {
    const remap = (headerValue: string, target: string) => ({
      id: `r-${headerValue}`,
      matchType: 'header',
      headerName: 'x-polyrouter-tier',
      headerValue,
      target,
      priority: 0,
      createdAt: new Date(0),
    });
    const rules = [
      remap('overnight-chat', 'tier:night'),
      remap('pinned-model', 'model:m1'),
      remap('gpt-x', 'tier:night'),
      // A value equal to another tier's key: phase 1 reads the key, never this target.
      remap('refuse-tier', 'tier:night'),
      // A tier whose key is an owned model id: the bridge could not address it by key.
      remap('collide-chat', 'tier:collide'),
    ];
    const HIT = { budget: { name: 'monthly' }, resetAt: new Date(0) };
    const port = () => makePort({ rules });

    it('an eligible miss claims the alias’s tier, keeping the client’s own string', async () => {
      const hook = makeHook();
      const err = await rejection(call(makeService(port()).svc, body('overnight-chat'), { hook }));
      expect(err).toBeInstanceOf(BridgeRequired);
      const payload = (err as BridgeRequired<BridgeHandoff>).payload;
      if (payload.kind !== 'claim') throw new Error(`expected a claim, got ${payload.kind}`);
      expect(payload.tier.key).toBe('night');
      expect(payload.request.model).toBe('overnight-chat');
      expect(hook.lookups[0]).toMatchObject({ tierKey: 'night' });
    });

    it('a hit attaches through the alias, also after a budget refusal', async () => {
      for (const budget of [{}, { hit: HIT }]) {
        const hook = makeHook(ATTACH_RESULT);
        const { svc, state } = makeService(port(), budget);
        const err = await rejection(call(svc, body('overnight-chat'), { hook }));
        expect((err as BridgeRequired<BridgeHandoff>).payload.kind).toBe('attach');
        expect(hook.lookups).toHaveLength(1);
        expect(state.notified).toBe(0);
      }
    });

    it('a refused alias with no open job gets the original refusal', async () => {
      const hook = makeHook();
      const { svc } = makeService(port(), { hit: HIT });
      const err = await rejection(call(svc, body('overnight-chat'), { hook }));
      expect(codeOf(err)).toBe('budget_exceeded');
      expect(hook.lookups).toHaveLength(1);
    });

    it.each([
      ['targets a model', 'pinned-model'],
      ['equals an owned model id', 'gpt-x'],
      ['equals another tier’s key', 'refuse-tier'],
      ['targets a tier whose key is an owned model id', 'collide-chat'],
    ])('an alias that %s is never looked up as an alias', async (_name, field) => {
      for (const budget of [{}, { hit: HIT }]) {
        const hook = makeHook(ATTACH_RESULT);
        const err = await rejection(call(makeService(port(), budget).svc, body(field), { hook }));
        expect(err).not.toBeInstanceOf(BridgeRequired);
        expect(hook.lookups).toHaveLength(0);
      }
    });

    it('an alias of a tier whose key is a model id is refused as without the bridge', async () => {
      const hook = makeHook();
      const err = await rejection(call(makeService(port()).svc, body('collide-chat'), { hook }));
      expect(err).not.toBeInstanceOf(BridgeRequired);
      expect(codeOf(err)).toBe('batch_reserved_tier');
    });

    it('the same value sent as the header is not bridged', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const err = await rejection(
        call(makeService(port()).svc, body('auto'), {
          hook,
          headers: { 'x-polyrouter-tier': 'overnight-chat' },
        }),
      );
      expect(codeOf(err)).toBe('batch_reserved_tier');
      expect(hook.lookups).toHaveLength(0);
    });
  });

  describe('streaming takes the same seam', () => {
    it('stream() hands off exactly like completion()', async () => {
      const hook = makeHook(ATTACH_RESULT);
      const { svc } = makeService(makePort());
      const err = await rejection(
        svc.stream(P, 'openai', body('night', { stream: true }), {}, signal, AGENT, null, hook),
      );
      expect(err).toBeInstanceOf(BridgeRequired);
      expect((err as BridgeRequired<BridgeHandoff>).payload.kind).toBe('attach');
    });
  });
});
