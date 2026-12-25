import { ConflictException, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import type {
  ModelRow,
  PersistencePort,
  PriceSnapshot,
  Principal,
  ReplaceEntriesResult,
  RoutingEntryRow,
  RoutingRuleRow,
  TierRow,
  ReplaceEntryInput,
} from '@polyrouter/shared/server';
import {
  replaceEntryModelId,
  TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  userPrincipal,
} from '@polyrouter/shared/server';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PricingService } from '../pricing/pricing.service';
import { CreateTierDto, UpdateTierDto } from './routing-config.dto';
import { RoutingConfigService } from './routing-config.service';

const P: Principal = userPrincipal('u1');
/** An instance total below the database's ceiling, so the two bounds can be told apart. */
const TURN_TOTAL_MS = 43_200_000;

function tier(key: string, over: Partial<TierRow> = {}): TierRow {
  return {
    id: over.id ?? `t_${key}`,
    ownerUserId: 'u1',
    orgId: null,
    key,
    displayName: null,
    description: null,
    interactiveMode: 'refuse',
    bridgeDrainUntil: null,
    bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
    bridgeCacheTtl: 'keep',
    createdAt: over.createdAt ?? new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

function model(id: string, variant: string | null = null, externalModelId?: string): ModelRow {
  return {
    id,
    providerId: 'p1',
    externalModelId: externalModelId ?? id,
    displayName: null,
    // capability columns dropped from the model row (honest-model-capabilities)
    inputPricePer1m: null,
    outputPricePer1m: null,
    isFree: false,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedCacheReadPricePer1m: null,
    listedCacheWritePricePer1m: null,
    listedIsFree: null,
    listedPriceCapturedAt: null,
    listedSupportsTools: null,
    listedSupportsVision: null,
    listedSupportsReasoning: null,
    listedContextWindow: null,
    listedCapabilitiesCapturedAt: null,
    variant,
    lastSyncedAt: null,
    unlistedSince: null,
    ownerReasoningEfforts: null,
  };
}

function rule(over: Partial<RoutingRuleRow> = {}): RoutingRuleRow {
  return {
    workloadClass: null,
    id: over.id ?? 'r1',
    ownerUserId: 'u1',
    orgId: null,
    matchType: 'header',
    headerName: 'x-polyrouter-tier',
    headerValue: 'fast',
    target: 'tier:default',
    priority: 0,
    createdAt: over.createdAt ?? new Date('2026-01-01T00:00:00Z'),
    ...over,
  };
}

/** In-memory port covering exactly what the service touches. */
function makePort(seed: { tiers: TierRow[]; models: ModelRow[]; rules?: RoutingRuleRow[] }) {
  const tiers = [...seed.tiers];
  const models = [...seed.models];
  const rules = [...(seed.rules ?? [])];
  const entriesByTier = new Map<string, RoutingEntryRow[]>();
  // Model ids the locking rule writes report as gone, though `models.findById` still
  // finds them: a prune that wins the race between the service's check and its write.
  const lockGone = new Set<string>();
  // A batch-capable OpenRouter provider by default, so the existing cases are unaffected;
  // a test may add a provider that carries no batch seam (add-batch-bridge).
  const providerRows: { id: string; kind: string; protocol: string; baseUrl: string | null }[] = [
    {
      id: 'p1',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
    },
  ];
  const openBridged = new Map<string, number>();
  const openCountCalls: string[] = [];
  const targetGone = (target: string | undefined): boolean => {
    const id = target?.startsWith('model:') ? target.slice('model:'.length) : null;
    return id !== null && (lockGone.has(id) || !models.some((m) => m.id === id));
  };
  let seq = 0;
  // The tier accessors are owner-scoped, as the real ones are: another principal sees nothing.
  const owned = (p: Principal, t: TierRow): boolean =>
    p.kind === 'user' && t.ownerUserId === p.userId;
  const port = {
    tiers: {
      list: () => Promise.resolve([...tiers]),
      findById: (p: Principal, id: string) =>
        Promise.resolve(tiers.find((t) => t.id === id && owned(p, t)) ?? null),
      insert: (_p: Principal, values: { key: string; displayName?: string }) => {
        if (tiers.some((t) => t.key === values.key)) {
          return Promise.reject(Object.assign(new Error('dup'), { code: '23505' }));
        }
        const row = tier(values.key, {
          id: `t_new${++seq}`,
          displayName: values.displayName ?? null,
        });
        tiers.push(row);
        return Promise.resolve(row);
      },
      update: (p: Principal, id: string, patch: Partial<TierRow>) => {
        const t = tiers.find((x) => x.id === id && owned(p, x));
        if (!t) return Promise.resolve(null);
        Object.assign(t, patch);
        return Promise.resolve(t);
      },
      remove: (_p: Principal, id: string) => {
        const i = tiers.findIndex((t) => t.id === id);
        if (i < 0) return Promise.resolve(false);
        tiers.splice(i, 1);
        return Promise.resolve(true);
      },
    },
    routingRules: {
      list: () => Promise.resolve([...rules]),
      findById: (_p: Principal, id: string) =>
        Promise.resolve(rules.find((r) => r.id === id) ?? null),
      insert: (_p: Principal, values: Partial<RoutingRuleRow>) => {
        const row = rule({ ...values, id: `r_new${++seq}` });
        rules.push(row);
        return Promise.resolve(row);
      },
      update: (_p: Principal, id: string, patch: Partial<RoutingRuleRow>) => {
        const r = rules.find((x) => x.id === id);
        if (!r) return Promise.resolve(null);
        Object.assign(r, patch);
        return Promise.resolve(r);
      },
      remove: (_p: Principal, id: string) => {
        const i = rules.findIndex((r) => r.id === id);
        if (i < 0) return Promise.resolve(false);
        rules.splice(i, 1);
        return Promise.resolve(true);
      },
      insertLockingTarget: (_p: Principal, values: Partial<RoutingRuleRow>) => {
        if (targetGone(values.target)) return Promise.resolve('target_gone' as const);
        const row = rule({ ...values, id: `r_new${++seq}` });
        rules.push(row);
        return Promise.resolve(row);
      },
      updateLockingTarget: (_p: Principal, id: string, patch: Partial<RoutingRuleRow>) => {
        if (targetGone(patch.target)) return Promise.resolve('target_gone' as const);
        const r = rules.find((x) => x.id === id);
        if (!r) return Promise.resolve(null);
        Object.assign(r, patch);
        return Promise.resolve(r);
      },
    },
    // The seam check reads providers (add-batch-mode-routing): a batch-capable
    // OpenRouter provider by default, so the existing cases are unaffected.
    providers: {
      list: () => Promise.resolve(providerRows),
      findById: (_p: Principal, id: string) =>
        Promise.resolve(providerRows.find((r) => r.id === id) ?? null),
    },
    // add-batch-bridge: the open-bridged-job count a switch-off and a delete report. The
    // fake records what it was asked, so a test can pin the tier KEY and the principal.
    bridge: {
      openCountForTier: (_p: Principal, tierKey: string) => {
        openCountCalls.push(tierKey);
        return Promise.resolve(openBridged.get(tierKey) ?? 0);
      },
    },
    models: {
      listForPrincipal: () => Promise.resolve([...models]),
      findById: (_p: Principal, id: string) =>
        Promise.resolve(models.find((m) => m.id === id) ?? null),
    },
    routingEntries: {
      listForTier: (_p: Principal, tierId: string) =>
        Promise.resolve(
          entriesByTier.get(tierId)?.map((e) => ({ ...e })) ?? ([] as RoutingEntryRow[]),
        ),
      replaceForTier: (
        _p: Principal,
        tierId: string,
        ordered: readonly ReplaceEntryInput[],
      ): Promise<ReplaceEntriesResult> => {
        if (!tiers.some((t) => t.id === tierId)) {
          return Promise.resolve({ status: 'tier_not_found' });
        }
        const ids = ordered.map(replaceEntryModelId);
        const unknown = ids.filter((id) => !models.some((m) => m.id === id));
        if (unknown.length > 0) {
          return Promise.resolve({ status: 'unknown_models', modelIds: unknown });
        }
        // Mirrors the real port: a member that does not STATE a mode keeps the one
        // already stored for that model in this tier (add-batch-mode-routing D11).
        const prior = new Map(
          (entriesByTier.get(tierId) ?? []).map((e) => [e.modelId, e.mode] as const),
        );
        const entries = ordered.map((e, position) => {
          const modelId = replaceEntryModelId(e);
          const stated = typeof e === 'string' ? undefined : e.mode;
          return {
            id: `e${++seq}`,
            tierId,
            modelId,
            position,
            mode: stated ?? prior.get(modelId) ?? 'any',
          };
        });
        entriesByTier.set(tierId, entries);
        return Promise.resolve({ status: 'ok', entries });
      },
    },
  };
  return {
    port: port as unknown as PersistencePort,
    tiers,
    rules,
    lockGone,
    providerRows,
    openBridged,
    openCountCalls,
    entriesByTier,
  };
}

/** The one pricing call the service makes (the tier's one-hour gate): what each model's batch
 * snapshot carries, by external model id, and every argument it was asked with. A model with no
 * entry has no batch price at all. */
function makePricing() {
  const snapshots = new Map<string, PriceSnapshot>();
  const calls: Parameters<PricingService['resolveBatchPricing']>[] = [];
  const pricing: Pick<PricingService, 'resolveBatchPricing'> = {
    resolveBatchPricing: (...args) => {
      calls.push(args);
      const snapshot = snapshots.get(args[0].externalModelId) ?? null;
      return Promise.resolve({ snapshot, syncSnapshot: null, maxOutputTokens: null });
    },
  };
  return { pricing: pricing as PricingService, snapshots, calls };
}

function svcWith(seed: Parameters<typeof makePort>[0]) {
  const built = makePort(seed);
  const priced = makePricing();
  return {
    svc: new RoutingConfigService(built.port, { turnTotalMs: TURN_TOTAL_MS }, priced.pricing),
    rates: priced.snapshots,
    pricingCalls: priced.calls,
    ...built,
  };
}

describe('RoutingConfigService — tiers', () => {
  it('rejects the reserved `auto` key and a duplicate key', async () => {
    const { svc } = svcWith({ tiers: [tier('default')], models: [] });
    await expect(svc.createTier(P, { key: 'auto' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    await expect(svc.createTier(P, { key: 'default' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('creates a tier and never writes a key on update (key immutable)', async () => {
    const { svc } = svcWith({ tiers: [tier('default')], models: [] });
    const created = await svc.createTier(P, { key: 'fast', displayName: 'Fast' });
    // UpdateTierDto has no `key`; even a stray field is ignored by the typed patch.
    const updated = await svc.updateTier(P, created.id, {
      displayName: 'Renamed',
    } as never);
    expect(updated.key).toBe('fast');
    expect(updated.displayName).toBe('Renamed');
  });

  it('forbids deleting the default tier but allows others', async () => {
    const { svc } = svcWith({ tiers: [tier('default'), tier('fast')], models: [] });
    await expect(svc.deleteTier(P, 't_default')).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    await expect(svc.deleteTier(P, 't_fast')).resolves.toEqual({
      deleted: true,
      openBridgedJobs: 0,
    });
  });
});

describe("a tier's per-attempt deadline (add-bridge-fallback D13)", () => {
  const seed = () => ({ tiers: [tier('default'), tier('fast')], models: [] });
  const bodyErrors = async (cls: new () => object, body: object): Promise<string[]> =>
    (
      await validate(plainToInstance(cls, body) as object, {
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    ).map((e) => e.property);

  it('reads the default and the instance total on every read, the seeded default included', async () => {
    const { svc } = svcWith(seed());
    const read = {
      bridgeAttemptDeadlineMs: 10_800_000,
      bridgeTurnTotalMs: TURN_TOTAL_MS,
    };
    for (const row of await svc.listTiers(P)) expect(row).toMatchObject(read);
    await expect(svc.getTier(P, 't_default')).resolves.toMatchObject(read);
    await expect(svc.createTier(P, { key: 'new' })).resolves.toMatchObject(read);
  });

  it('sets a value inside its bounds, alone', async () => {
    const { svc } = svcWith(seed());
    for (const value of [600_000, 7_200_000, TURN_TOTAL_MS]) {
      await expect(
        svc.updateTier(P, 't_fast', { bridgeAttemptDeadlineMs: value }),
      ).resolves.toMatchObject({ bridgeAttemptDeadlineMs: value, interactiveMode: 'refuse' });
    }
  });

  it('refuses a value above the instance total by name, storing nothing, and another tenant is a 404', async () => {
    const { svc } = svcWith(seed());
    // Inside the database's ceiling, above this instance's total.
    const refused = svc.updateTier(P, 't_fast', {
      displayName: 'Changed',
      bridgeAttemptDeadlineMs: TURN_TOTAL_MS + 1,
    });
    await expect(refused).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(refused).rejects.toThrow(/BRIDGE_TURN_TOTAL_MS \(43200000\)/);
    await expect(svc.getTier(P, 't_fast')).resolves.toMatchObject({
      displayName: null,
      bridgeAttemptDeadlineMs: 10_800_000,
    });
    await expect(
      svc.updateTier(P, 'nope', { bridgeAttemptDeadlineMs: TURN_TOTAL_MS + 1 }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it.each<[string, unknown]>([
    ['below the floor', 599_999],
    ['above the ceiling', 86_400_001],
    ['a fraction', 700_000.5],
    ['text', '700000'],
    ['an explicit null', null],
  ])('a PATCH body with %s is refused by the DTO', async (_label, value) => {
    await expect(bodyErrors(UpdateTierDto, { bridgeAttemptDeadlineMs: value })).resolves.toEqual([
      'bridgeAttemptDeadlineMs',
    ]);
  });

  it('accepts the bounds, refuses the read-only total, and refuses both on a create', async () => {
    await expect(bodyErrors(UpdateTierDto, { bridgeAttemptDeadlineMs: 600_000 })).resolves.toEqual(
      [],
    );
    await expect(
      bodyErrors(UpdateTierDto, { bridgeAttemptDeadlineMs: 86_400_000 }),
    ).resolves.toEqual([]);
    await expect(bodyErrors(UpdateTierDto, { bridgeTurnTotalMs: 7_200_000 })).resolves.toEqual([
      'bridgeTurnTotalMs',
    ]);
    for (const field of ['bridgeAttemptDeadlineMs', 'bridgeTurnTotalMs']) {
      await expect(bodyErrors(CreateTierDto, { key: 'x', [field]: 7_200_000 })).resolves.toEqual([
        field,
      ]);
    }
  });
});

describe('RoutingConfigService — entries', () => {
  const seed = { tiers: [tier('default')], models: [model('m1'), model('m2'), model('m3')] };

  it('rejects over-cap and duplicate model lists before touching the DB', async () => {
    const { svc } = svcWith(seed);
    await expect(
      svc.replaceEntries(P, 't_default', ['m1', 'm2', 'm3', 'm1', 'm2', 'm3']),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(svc.replaceEntries(P, 't_default', ['m1', 'm1'])).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });

  it('maps tier_not_found → 404 and unknown_models → 422', async () => {
    const { svc } = svcWith(seed);
    await expect(svc.replaceEntries(P, 'nope', ['m1'])).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.replaceEntries(P, 't_default', ['ghost'])).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });

  it('assigns positions 0..N-1 in order', async () => {
    const { svc } = svcWith(seed);
    const entries = await svc.replaceEntries(P, 't_default', ['m2', 'm1']);
    expect(entries.map((e) => [e.position, e.modelId])).toEqual([
      [0, 'm2'],
      [1, 'm1'],
    ]);
  });
});

describe('non-routable targets are refused at write time (add-model-variant-detection)', () => {
  const twin = model('m_twin', 'batch', 'openai/gpt-6-astra:batch');
  const seed = () => ({ tiers: [tier('default')], models: [model('m1'), twin] });

  it('rejects a tier-entry PUT naming a batch-only model, naming the base id', async () => {
    const { svc } = svcWith(seed());
    await expect(svc.replaceEntries(P, 't_default', ['m1', 'm_twin'])).rejects.toThrow(
      /batch-priced variant/,
    );
    await expect(svc.replaceEntries(P, 't_default', ['m1', 'm_twin'])).rejects.toThrow(
      /openai\/gpt-6-astra/,
    );
  });

  it('rejects the whole list even when the offending member was already stored', async () => {
    // A PUT is a full replacement: accepting it would re-affirm an unservable member.
    const { svc } = svcWith(seed());
    await expect(svc.replaceEntries(P, 't_default', ['m_twin'])).rejects.toThrow(
      /batch-priced variant/,
    );
  });

  it('rejects a rule whose model: target is batch-only, but not a tier: target', async () => {
    const { svc } = svcWith(seed());
    await expect(
      svc.createRule(P, { matchType: 'default', target: 'model:m_twin' }),
    ).rejects.toThrow(/batch-priced variant/);
    await expect(
      svc.createRule(P, { matchType: 'default', target: 'tier:default' }),
    ).resolves.toBeDefined();
  });

  it('still accepts a routable model target', async () => {
    const { svc } = svcWith(seed());
    await expect(svc.replaceEntries(P, 't_default', ['m1'])).resolves.toBeDefined();
  });
});

describe('RoutingConfigService — rules', () => {
  it('refuses a rule keyed on the client tag, on create and on patch (add-request-id-echo-and-tag)', async () => {
    const { svc } = svcWith({ tiers: [tier('default')], models: [], rules: [rule()] });
    await expect(
      svc.createRule(P, {
        matchType: 'header',
        headerName: 'X-Polyrouter-Tag',
        headerValue: 'x',
        target: 'tier:default',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      svc.updateRule(P, rule().id, { headerName: 'x-polyrouter-tag' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  const seed = () => ({ tiers: [tier('default'), tier('fast')], models: [model('m1')] });

  it('validates target existence and structure', async () => {
    const { svc } = svcWith(seed());
    await expect(
      svc.createRule(P, { matchType: 'header', headerValue: 'x', target: 'tier:ghost' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      svc.createRule(P, { matchType: 'header', headerValue: 'x', target: 'bogus' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    const ok = await svc.createRule(P, {
      matchType: 'header',
      headerValue: 'x',
      target: 'model:m1',
    });
    expect(ok.target).toBe('model:m1');
  });

  it('rejects a rule whose model target is deleted between the check and the write', async () => {
    // add-auto-prune-unlisted-models: the existence check passes, then a prune wins the
    // row lock; the locking write reports the model gone and nothing is saved.
    const { svc, rules, lockGone } = svcWith({
      ...seed(),
      rules: [rule({ id: 'r1', matchType: 'default', headerValue: null, target: 'tier:default' })],
    });
    lockGone.add('m1');
    await expect(
      svc.createRule(P, { matchType: 'default', target: 'model:m1' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(svc.updateRule(P, 'r1', { target: 'model:m1' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(rules).toHaveLength(1);
    expect(rules[0]!.target).toBe('tier:default');
    // An update that leaves the target alone never reports a gone target.
    await expect(svc.updateRule(P, 'r1', { priority: 5 })).resolves.toMatchObject({
      priority: 5,
    });
  });

  it('requires header_value for header rules and normalizes header_name', async () => {
    const { svc } = svcWith(seed());
    await expect(
      svc.createRule(P, { matchType: 'header', target: 'tier:fast' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    const created = await svc.createRule(P, {
      matchType: 'header',
      headerName: 'X-My-Header',
      headerValue: 'v',
      target: 'tier:fast',
    });
    expect(created.headerName).toBe('x-my-header');
  });

  it('validates the effective merged row on PATCH', async () => {
    const { svc } = svcWith({
      ...seed(),
      rules: [rule({ id: 'r1', matchType: 'default', headerValue: null, target: 'tier:default' })],
    });
    // default → header without a header_value must be rejected.
    await expect(svc.updateRule(P, 'r1', { matchType: 'header' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    // Supplying the value in the same PATCH is accepted.
    await expect(
      svc.updateRule(P, 'r1', { matchType: 'header', headerValue: 'go' }),
    ).resolves.toMatchObject({ matchType: 'header', headerValue: 'go' });
  });

  it('lists rules in priority-desc, created-asc, id-asc order', async () => {
    const { svc } = svcWith({
      ...seed(),
      rules: [
        rule({ id: 'b', priority: 1, createdAt: new Date('2026-01-02T00:00:00Z') }),
        rule({ id: 'a', priority: 1, createdAt: new Date('2026-01-01T00:00:00Z') }),
        rule({ id: 'c', priority: 5, createdAt: new Date('2026-01-03T00:00:00Z') }),
      ],
    });
    const ids = (await svc.listRules(P)).map((r) => r.id);
    expect(ids).toEqual(['c', 'a', 'b']);
  });
});

describe('entry mode at write time (add-batch-mode-routing tasks 4.1/4.2/4.3)', () => {
  // A provider set the tests can steer: `p1` is batch-capable, `p2` is not.
  type Prov = { id: string; kind: string; protocol: string; baseUrl: string | null };
  const withProviders = (provs: Prov[]) => {
    const built = svcWith({ tiers: [tier('t1')], models: [model('m1'), model('m2')] });
    (built.port as unknown as { providers: { list: () => Promise<Prov[]> } }).providers = {
      list: () => Promise.resolve(provs),
    };
    return built;
  };
  const setProviders = (built: { port: unknown }, provs: Prov[]): void => {
    (built.port as { providers: { list: () => Promise<Prov[]> } }).providers = {
      list: () => Promise.resolve(provs),
    };
  };
  // NATIVE, deliberately: these tests are about the provider SEAM, and on a native
  // family the seam settles batchability on its own. An aggregator would additionally
  // need a per-model twin (fix-batch-capability-and-chain-alignment), which is the
  // subject of its own describe below.
  const CAPABLE = {
    id: 'p1',
    kind: 'api_key',
    protocol: 'anthropic_compatible',
    baseUrl: 'https://api.anthropic.com',
  };
  const LOCAL = {
    id: 'p1',
    kind: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
  };

  it('stores a stated mode, and defaults a model the tier did not hold', async () => {
    const { svc } = withProviders([CAPABLE]);
    const out = await svc.replaceEntries(P, 't_t1', [
      { modelId: 'm1', mode: 'batch' },
      { modelId: 'm2' },
    ]);
    expect(out.map((e) => [e.modelId, e.mode])).toEqual([
      ['m1', 'batch'],
      ['m2', 'any'],
    ]);
  });

  it('refuses a reservation whose provider has no batch API, naming the model', async () => {
    const { svc } = withProviders([LOCAL]);
    await expect(svc.replaceEntries(P, 't_t1', [{ modelId: 'm1', mode: 'batch' }])).rejects.toThrow(
      /cannot be reserved for batch/,
    );
    // The same list unreserved is fine — the refusal is about the reservation, not
    // about the model being unusable.
    await expect(svc.replaceEntries(P, 't_t1', [{ modelId: 'm1' }])).resolves.toBeDefined();
  });

  it('lets a tenant UNRESERVE an entry whose provider has since lost its seam', async () => {
    // The deadlock this exemption exists to prevent: the entry is stored as `batch`,
    // the provider no longer qualifies, and a PUT resubmits every entry — so a
    // blanket check would refuse every edit to that tier, leaving the tenant no way
    // out but deleting the model.
    const built = withProviders([CAPABLE]);
    const { svc } = built;
    await svc.replaceEntries(P, 't_t1', [{ modelId: 'm1', mode: 'batch' }]);

    setProviders(built, [LOCAL]);
    // Retaining it is refused...
    await expect(svc.replaceEntries(P, 't_t1', [{ modelId: 'm1', mode: 'batch' }])).rejects.toThrow(
      /cannot be reserved for batch/,
    );
    // ...and so is a bare-id write, because omitting the mode PRESERVES `batch`.
    await expect(svc.replaceEntries(P, 't_t1', ['m1'])).rejects.toThrow(
      /cannot be reserved for batch/,
    );
    // But moving it to `any` always succeeds, which is the way out.
    const out = await svc.replaceEntries(P, 't_t1', [{ modelId: 'm1', mode: 'any' }]);
    expect(out.map((e) => e.mode)).toEqual(['any']);
  });

  it('still refuses the same model at two modes as a duplicate', async () => {
    const { svc } = withProviders([CAPABLE]);
    await expect(
      svc.replaceEntries(P, 't_t1', [
        { modelId: 'm1', mode: 'batch' },
        { modelId: 'm1', mode: 'any' },
      ]),
    ).rejects.toThrow(/duplicates/);
  });
});

// The write path answers batch-capability with the SAME shared rule the dashboard's
// control is gated on (fix-batch-capability-and-chain-alignment). Without this the
// endpoint accepted exactly the reservation the interface had stopped offering, and the
// tenant met it as a refused submission — or, under a block budget, as a job discarded
// for having no computable ceiling.
describe('a reservation on an aggregator needs a batch tier for THAT model', () => {
  const AGG = {
    id: 'p1',
    kind: 'api_key',
    protocol: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
  };
  const NATIVE = {
    id: 'p1',
    kind: 'api_key',
    protocol: 'anthropic_compatible',
    baseUrl: 'https://api.anthropic.com',
  };
  // `m-sku` is sold with a batch tier (its `:batch` twin is the aggregator's record of
  // that); `m-bare` is not. Same provider, same seam. `m-elsewhere:batch` proves the
  // pairing is by BASE ID and not merely "this provider has some twin".
  const build = (provs: { id: string; kind: string; protocol: string; baseUrl: string }[]) => {
    const built = svcWith({
      tiers: [tier('t1')],
      models: [
        model('m-sku', null, 'openai/gpt-6-astra'),
        model('m-twin', 'batch', 'openai/gpt-6-astra:batch'),
        model('m-bare', null, 'minimax/minimax-m3'),
        model('m-other-twin', 'batch', 'deepseek/deepseek-v4:batch'),
      ],
    });
    (built.port as unknown as { providers: { list: () => Promise<unknown[]> } }).providers = {
      list: () => Promise.resolve(provs),
    };
    return built;
  };

  it('accepts the model with a twin and refuses the one without, naming it', async () => {
    const { svc } = build([AGG]);
    await expect(
      svc.replaceEntries(P, 't_t1', [{ modelId: 'm-sku', mode: 'batch' }]),
    ).resolves.toMatchObject([{ modelId: 'm-sku', mode: 'batch' }]);
    await expect(
      svc.replaceEntries(P, 't_t1', [{ modelId: 'm-bare', mode: 'batch' }]),
    ).rejects.toThrow(/"minimax\/minimax-m3" cannot be reserved for batch/);
  });

  it('says WHY it refused — the provider has the API, this model has no tier', async () => {
    const { svc } = build([AGG]);
    // Distinct from the seam refusal: telling a tenant with a working OpenRouter key
    // that "its provider has no batch API" describes a configuration they do not have.
    await expect(
      svc.replaceEntries(P, 't_t1', [{ modelId: 'm-bare', mode: 'batch' }]),
    ).rejects.toThrow(/publishes no batch tier for this model/);
  });

  it('accepts a native model with no published batch rate at all', async () => {
    // The check that must NOT be "a batch price resolved": Anthropic publishes none.
    const { svc } = build([NATIVE]);
    await expect(
      svc.replaceEntries(P, 't_t1', [{ modelId: 'm-bare', mode: 'batch' }]),
    ).resolves.toMatchObject([{ modelId: 'm-bare', mode: 'batch' }]);
  });

  it('lets a tenant unreserve an entry whose model lost its batch tier', async () => {
    // Capability now tracks the CATALOG, so a sync that drops a twin is a second way to
    // reach the state the seam-loss exemption exists for. Same escape hatch.
    const built = build([AGG]);
    await built.svc.replaceEntries(P, 't_t1', [{ modelId: 'm-sku', mode: 'batch' }]);
    (built.port as unknown as { models: { listForPrincipal: () => Promise<unknown[]> } }).models = {
      listForPrincipal: () =>
        Promise.resolve([model('m-sku', null, 'openai/gpt-6-astra'), model('m-bare')]),
    };
    // Retaining it — including through a bare-id reorder, which PRESERVES `batch` — is
    // refused...
    await expect(built.svc.replaceEntries(P, 't_t1', ['m-sku'])).rejects.toThrow(
      /cannot be reserved for batch/,
    );
    // ...and unreserving is always reachable.
    await expect(
      built.svc.replaceEntries(P, 't_t1', [{ modelId: 'm-sku', mode: 'any' }]),
    ).resolves.toMatchObject([{ modelId: 'm-sku', mode: 'any' }]);
  });

  it('never claims a twin it does not have: a twin for a DIFFERENT model does not count', async () => {
    // `deepseek/deepseek-v4:batch` is on this very provider. Keying the evidence by
    // provider alone — or by "any twin exists" — would have made `m-bare` reservable.
    const { svc } = build([AGG]);
    await expect(
      svc.replaceEntries(P, 't_t1', [{ modelId: 'm-bare', mode: 'batch' }]),
    ).rejects.toThrow(/cannot be reserved for batch/);
  });
});

describe('tier interactive mode (add-batch-bridge task 5.2)', () => {
  const NO_SEAM = 'p_plain';
  const seed = () => ({
    tiers: [tier('default'), tier('nightly')],
    // On an aggregator a reservation also needs the model's own batch twin (the provider's
    // record of which models it sells a batch tier for).
    models: [
      model('m1'),
      model('m1_twin', 'batch', 'm1:batch'),
      model('m2'),
      model('m2_twin', 'batch', 'm2:batch'),
      { ...model('m_plain'), providerId: NO_SEAM },
    ],
  });
  /** A tier wholly reserved for batch, led by `m1` on the seam-bearing provider. */
  async function reserved(
    built: ReturnType<typeof svcWith>,
    tierId: string,
    ids: readonly string[] = ['m1'],
  ): Promise<void> {
    await built.svc.replaceEntries(
      P,
      tierId,
      ids.map((modelId) => ({ modelId, mode: 'batch' as const })),
    );
  }
  const withPlainProvider = (built: ReturnType<typeof svcWith>): void => {
    built.providerRows.push({
      id: NO_SEAM,
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://plain.example.test/v1',
    });
  };

  it('every tier read carries interactiveMode, and a new tier is created refusing', async () => {
    const built = svcWith(seed());
    const created = await built.svc.createTier(P, { key: 'fresh' });
    expect(created.interactiveMode).toBe('refuse');
    const listed = await built.svc.listTiers(P);
    expect(listed.every((t) => t.interactiveMode === 'refuse')).toBe(true);
    expect((await built.svc.getTier(P, 't_nightly')).interactiveMode).toBe('refuse');
  });

  it('an unknown stored value reads as refuse (fail closed), never as bridge', async () => {
    const built = svcWith({
      tiers: [tier('default'), tier('odd', { interactiveMode: 'maybe' })],
      models: [model('m1')],
    });
    expect((await built.svc.getTier(P, 't_odd')).interactiveMode).toBe('refuse');
  });

  it('opts a wholly reserved, seam-led tier in and reads it back as bridge', async () => {
    const built = svcWith(seed());
    await reserved(built, 't_nightly', ['m1', 'm2']);
    const out = await built.svc.updateTier(P, 't_nightly', { interactiveMode: 'bridge' });
    expect(out.interactiveMode).toBe('bridge');
    // Opting IN reports no open count: that is what a switch-off states.
    expect(out.openBridgedJobs).toBeUndefined();
    expect((await built.svc.getTier(P, 't_nightly')).interactiveMode).toBe('bridge');
    expect(built.openCountCalls).toEqual([]);
  });

  it('refuses an empty tier, naming the condition, and changes nothing', async () => {
    const built = svcWith(seed());
    await expect(
      built.svc.updateTier(P, 't_nightly', { interactiveMode: 'bridge', displayName: 'X' }),
    ).rejects.toThrow(/no entries/);
    const after = await built.svc.getTier(P, 't_nightly');
    expect(after.interactiveMode).toBe('refuse');
    // Not even a display name sent in the same body is written by a refused opt-in.
    expect(after.displayName).toBeNull();
  });

  it('refuses a mixed tier (one unreserved entry), naming the condition', async () => {
    const built = svcWith(seed());
    await built.svc.replaceEntries(P, 't_nightly', [
      { modelId: 'm1', mode: 'batch' },
      { modelId: 'm2', mode: 'any' },
    ]);
    await expect(
      built.svc.updateTier(P, 't_nightly', { interactiveMode: 'bridge' }),
    ).rejects.toThrow(/reserved for batch/);
    expect((await built.svc.getTier(P, 't_nightly')).interactiveMode).toBe('refuse');
  });

  it('refuses a tier whose lowest-position reserved entry has no batch seam', async () => {
    const built = svcWith(seed());
    withPlainProvider(built);
    // The PUT itself refuses a reservation on a seam-less provider, so seed the stored chain
    // directly: the point here is what the PATCH decides about it. The plain model leads
    // (position 0), so the seam-bearing m1 behind it is not the candidate.
    built.entriesByTier.set('t_nightly', [
      { id: 'e1', tierId: 't_nightly', modelId: 'm_plain', position: 0, mode: 'batch' },
      { id: 'e2', tierId: 't_nightly', modelId: 'm1', position: 1, mode: 'batch' },
    ] as never);
    await expect(
      built.svc.updateTier(P, 't_nightly', { interactiveMode: 'bridge' }),
    ).rejects.toThrow(/no batch API/);
    expect((await built.svc.getTier(P, 't_nightly')).interactiveMode).toBe('refuse');
  });

  it('reads the candidate by POSITION, not by the order storage returns the entries in', async () => {
    const built = svcWith(seed());
    withPlainProvider(built);
    // Storage returns the seam-bearing entry first, but the plain one holds position 0.
    built.entriesByTier.set('t_nightly', [
      { id: 'e2', tierId: 't_nightly', modelId: 'm1', position: 1, mode: 'batch' },
      { id: 'e1', tierId: 't_nightly', modelId: 'm_plain', position: 0, mode: 'batch' },
    ] as never);
    await expect(
      built.svc.updateTier(P, 't_nightly', { interactiveMode: 'bridge' }),
    ).rejects.toThrow(/no batch API/);
  });

  it('refuses the default tier even when every entry is reserved', async () => {
    const built = svcWith(seed());
    await reserved(built, 't_default');
    await expect(
      built.svc.updateTier(P, 't_default', { interactiveMode: 'bridge' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    expect((await built.svc.getTier(P, 't_default')).interactiveMode).toBe('refuse');
  });

  it("another tenant's (missing) tier is a 404 before any content is judged", async () => {
    const built = svcWith(seed());
    await expect(
      built.svc.updateTier(P, 'nope', { interactiveMode: 'bridge' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('accepts refuse on any chain and reports the open count, read by the tier KEY', async () => {
    const built = svcWith(seed());
    built.openBridged.set('nightly', 3);
    // Not bridged, empty chain: refuse is still always accepted.
    const out = await built.svc.updateTier(P, 't_nightly', { interactiveMode: 'refuse' });
    expect(out.interactiveMode).toBe('refuse');
    expect(out.openBridgedJobs).toBe(3);
    expect(built.openCountCalls).toEqual(['nightly']);
  });

  it('a chain edit never fails on the mode: an emptied or mixed bridge tier stays bridge', async () => {
    const built = svcWith(seed());
    await reserved(built, 't_nightly');
    await built.svc.updateTier(P, 't_nightly', { interactiveMode: 'bridge' });
    // Add an unreserved entry, then empty the chain: both accepted under the chain rules.
    await built.svc.replaceEntries(P, 't_nightly', [
      { modelId: 'm1', mode: 'batch' },
      { modelId: 'm2', mode: 'any' },
    ]);
    expect((await built.svc.getTier(P, 't_nightly')).interactiveMode).toBe('bridge');
    await built.svc.replaceEntries(P, 't_nightly', []);
    expect((await built.svc.getTier(P, 't_nightly')).interactiveMode).toBe('bridge');
  });

  it('a delete states the open bridged jobs it ends, read before the delete', async () => {
    const built = svcWith(seed());
    built.openBridged.set('nightly', 2);
    await expect(built.svc.deleteTier(P, 't_nightly')).resolves.toEqual({
      deleted: true,
      openBridgedJobs: 2,
    });
    expect(built.openCountCalls).toEqual(['nightly']);
    // The default tier is still refused, and reports nothing.
    await expect(built.svc.deleteTier(P, 't_default')).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
  });
});

describe("a tier's cache lifetime (add-bridge-cache-policy D5, D7)", () => {
  const ANT = 'p_ant';
  const OAI = 'p_oai';
  const SUB = 'p_sub';
  const providersOf = [
    {
      id: ANT,
      kind: 'api_key',
      protocol: 'anthropic_compatible',
      baseUrl: 'https://api.anthropic.com',
    },
    {
      id: OAI,
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
    },
    {
      id: SUB,
      kind: 'subscription',
      protocol: 'anthropic_compatible',
      baseUrl: 'https://api.anthropic.com',
    },
  ];
  const on = (providerId: string, id: string, displayName: string | null = null): ModelRow => ({
    ...model(id),
    providerId,
    displayName,
  });
  /** A batch snapshot that carries a 1-hour write rate (sourced unless a basis is given), or
   * none at all (`null`). Only the two fields the gate and these cases read matter. */
  const snapshot = (
    rate: number | null,
    basis: PriceSnapshot['cacheWrite1hBasis'] = null,
  ): PriceSnapshot =>
    ({
      cacheWrite1hPricePer1m: rate,
      cacheWrite1hBasis: basis,
    }) as PriceSnapshot;

  function setup() {
    const built = svcWith({
      tiers: [tier('default'), tier('nightly')],
      models: [
        on(ANT, 'claude-a', 'Claude A'),
        on(ANT, 'claude-b'),
        on(OAI, 'gpt-x'),
        on(SUB, 'claude-sub'),
        model('or-model'),
        model('or-model_twin', 'batch', 'or-model:batch'),
      ],
    });
    built.providerRows.push(...providersOf);
    /** Store a chain directly: the point is what the PATCH decides about it. */
    const chain = (tierId: string, ids: readonly string[], mode: 'any' | 'batch' = 'batch') => {
      built.entriesByTier.set(
        tierId,
        ids.map((modelId, position) => ({
          id: `${tierId}_${String(position)}`,
          tierId,
          modelId,
          position,
          mode,
        })),
      );
    };
    const ttlOf = async (id = 't_nightly'): Promise<string> =>
      (await built.svc.getTier(P, id)).bridgeCacheTtl;
    const oneHour = (id = 't_nightly') => built.svc.updateTier(P, id, { bridgeCacheTtl: '1h' });
    return { ...built, chain, ttlOf, oneHour };
  }

  const bodyErrors = async (cls: new () => object, body: object): Promise<string[]> =>
    (
      await validate(plainToInstance(cls, body) as object, {
        whitelist: true,
        forbidNonWhitelisted: true,
      })
    ).map((e) => e.property);

  it('every tier read carries keep until it is set, a new tier included', async () => {
    const s = setup();
    const created = await s.svc.createTier(P, { key: 'fresh' });
    expect(created.bridgeCacheTtl).toBe('keep');
    expect((await s.svc.listTiers(P)).map((t) => t.bridgeCacheTtl)).toEqual([
      'keep',
      'keep',
      'keep',
    ]);
    expect(await s.ttlOf()).toBe('keep');
  });

  it('an unknown stored value reads as keep, never as 1h', async () => {
    const s = svcWith({ tiers: [tier('odd', { bridgeCacheTtl: '2h' })], models: [] });
    expect((await s.svc.getTier(P, 't_odd')).bridgeCacheTtl).toBe('keep');
  });

  it('is a PATCH field only: the create body and every other value are refused by the DTO', async () => {
    for (const value of ['keep', '1h']) {
      await expect(bodyErrors(UpdateTierDto, { bridgeCacheTtl: value })).resolves.toEqual([]);
      await expect(bodyErrors(CreateTierDto, { key: 'x', bridgeCacheTtl: value })).resolves.toEqual(
        ['bridgeCacheTtl'],
      );
    }
    for (const value of ['5m', '2h', '', null, 1]) {
      await expect(bodyErrors(UpdateTierDto, { bridgeCacheTtl: value })).resolves.toEqual([
        'bridgeCacheTtl',
      ]);
    }
  });

  it('accepts 1h when every reserved lever entry resolves a rate, and asks as a submission does', async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a', 'claude-b']);
    s.rates.set('claude-a', snapshot(6));
    s.rates.set('claude-b', snapshot(2));
    await expect(s.oneHour()).resolves.toMatchObject({ bridgeCacheTtl: '1h' });
    expect(await s.ttlOf()).toBe('1h');
    expect((await s.svc.listTiers(P)).find((t) => t.key === 'nightly')?.bridgeCacheTtl).toBe('1h');
    expect(s.pricingCalls.map((c) => [c[0].externalModelId, c[1], c[2], c[4]])).toEqual([
      ['claude-a', 'https://api.anthropic.com', 'api_key', null],
      ['claude-b', 'https://api.anthropic.com', 'api_key', null],
    ]);
    for (const call of s.pricingCalls) expect(call[3]).toBeInstanceOf(Date);
  });

  it("passes the model's listed batch twin, as the submission snapshot does", async () => {
    const twin: ModelRow = {
      ...on(ANT, 'claude-a_twin'),
      externalModelId: 'claude-a:batch',
      variant: 'batch',
      listedInputPricePer1m: 1,
      listedOutputPricePer1m: 5,
    };
    const s = svcWith({ tiers: [tier('nightly')], models: [on(ANT, 'claude-a'), twin] });
    s.providerRows.push(...providersOf);
    s.entriesByTier.set('t_nightly', [
      { id: 'e1', tierId: 't_nightly', modelId: 'claude-a', position: 0, mode: 'batch' },
    ]);
    s.rates.set('claude-a', snapshot(6));
    await s.svc.updateTier(P, 't_nightly', { bridgeCacheTtl: '1h' });
    expect(s.pricingCalls.map((c) => c[4])).toEqual([
      {
        inputPricePer1m: 1,
        outputPricePer1m: 5,
        cacheReadPricePer1m: null,
        cacheWritePricePer1m: null,
      },
    ]);
  });

  it('accepts a rate computed by the documented rule, with no override anywhere', async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a']);
    s.rates.set('claude-a', snapshot(2, 'documented_rule'));
    await expect(s.oneHour()).resolves.toMatchObject({ bridgeCacheTtl: '1h' });
  });

  it('refuses the default tier, whatever its chain and prices, naming it', async () => {
    const s = setup();
    s.chain('t_default', ['claude-a']);
    s.rates.set('claude-a', snapshot(6));
    const refused = s.oneHour('t_default');
    await expect(refused).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(refused).rejects.toThrow(/default tier/);
    expect(await s.ttlOf('t_default')).toBe('keep');
  });

  it.each<[string, readonly string[]]>([
    ['an OpenAI-shaped provider', ['gpt-x']],
    ['an OpenRouter-shaped provider', ['or-model']],
    ['a subscription provider, which has no batch seam', ['claude-sub']],
    ['no entry at all', []],
  ])('refuses a tier whose reserved entries sit on %s, naming the lever', async (_label, ids) => {
    const s = setup();
    s.chain('t_nightly', ids);
    for (const id of ids) s.rates.set(id, snapshot(6));
    const refused = s.oneHour();
    await expect(refused).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(refused).rejects.toThrow(/cache lifetime.*reserve such a model for batch/);
    expect(await s.ttlOf()).toBe('keep');
  });

  it('does not count an unreserved lever entry as one the bridge could serve from', async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a'], 'any');
    s.rates.set('claude-a', snapshot(6));
    await expect(s.oneHour()).rejects.toThrow(/reserve such a model for batch/);
  });

  it.each<[string, PriceSnapshot | null]>([
    ['no batch price at all', null],
    ['a batch price with no 1-hour write rate', snapshot(null)],
  ])(
    'refuses a reserved Anthropic entry with %s, naming it and the docs, and writes nothing',
    async (_label, found) => {
      const s = setup();
      s.chain('t_nightly', ['claude-a']);
      if (found !== null) s.rates.set('claude-a', found);
      const refused = s.svc.updateTier(P, 't_nightly', {
        bridgeCacheTtl: '1h',
        displayName: 'Changed',
      });
      await expect(refused).rejects.toBeInstanceOf(UnprocessableEntityException);
      // The display label, the unknown price, and where to supply one.
      await expect(refused).rejects.toThrow(/batch price of "Claude A" is unknown/);
      await expect(refused).rejects.toThrow(/docs\/batch-bridge\.md.*"Cache lifetime"/);
      const after = await s.svc.getTier(P, 't_nightly');
      expect(after.bridgeCacheTtl).toBe('keep');
      expect(after.displayName).toBeNull();
    },
  );

  it('checks every lever entry, not only the first, and names the one without a rate', async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a', 'claude-b']);
    s.rates.set('claude-a', snapshot(6));
    // No display name: the external model id is the label.
    await expect(s.oneHour()).rejects.toThrow(/batch price of "claude-b" is unknown/);
    expect(await s.ttlOf()).toBe('keep');
  });

  it('is not blocked by an entry the bridge never serves, or one with no lever', async () => {
    const s = setup();
    s.entriesByTier.set('t_nightly', [
      { id: 'e1', tierId: 't_nightly', modelId: 'claude-a', position: 0, mode: 'batch' },
      // Unreserved, on a lever provider, with no batch price.
      { id: 'e2', tierId: 't_nightly', modelId: 'claude-b', position: 1, mode: 'any' },
      // Reserved, on a provider whose seam declares no TTL lever, with no batch price.
      { id: 'e3', tierId: 't_nightly', modelId: 'gpt-x', position: 2, mode: 'batch' },
    ]);
    s.rates.set('claude-a', snapshot(6));
    await expect(s.oneHour()).resolves.toMatchObject({ bridgeCacheTtl: '1h' });
    expect(s.pricingCalls.map((c) => c[0].externalModelId)).toEqual(['claude-a']);
  });

  it('accepts keep on every tier whatever its chain or prices, asking no price', async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a']);
    for (const id of ['t_default', 't_nightly']) {
      await expect(s.svc.updateTier(P, id, { bridgeCacheTtl: 'keep' })).resolves.toMatchObject({
        bridgeCacheTtl: 'keep',
      });
    }
    // And turning it back from 1h after the price vanished.
    s.rates.set('claude-a', snapshot(6));
    await s.oneHour();
    s.rates.clear();
    s.pricingCalls.length = 0;
    await expect(
      s.svc.updateTier(P, 't_nightly', { bridgeCacheTtl: 'keep' }),
    ).resolves.toMatchObject({ bridgeCacheTtl: 'keep' });
    expect(s.pricingCalls).toEqual([]);
  });

  it('is stored beside a refusing tier and untouched by switching the bridge', async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a']);
    s.rates.set('claude-a', snapshot(6));
    await expect(s.oneHour()).resolves.toMatchObject({
      interactiveMode: 'refuse',
      bridgeCacheTtl: '1h',
    });
    s.pricingCalls.length = 0;
    await expect(
      s.svc.updateTier(P, 't_nightly', { interactiveMode: 'bridge' }),
    ).resolves.toMatchObject({ interactiveMode: 'bridge', bridgeCacheTtl: '1h' });
    await expect(
      s.svc.updateTier(P, 't_nightly', { interactiveMode: 'refuse' }),
    ).resolves.toMatchObject({ interactiveMode: 'refuse', bridgeCacheTtl: '1h' });
    // Neither switch consulted the setting's gate.
    expect(s.pricingCalls).toEqual([]);
  });

  it('never fails a later chain write or price change: the setting stays 1h', async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a']);
    s.rates.set('claude-a', snapshot(6));
    await s.oneHour();
    // A reserved Anthropic entry with no batch price joins the chain, then the price goes.
    await s.svc.replaceEntries(P, 't_nightly', [
      { modelId: 'claude-b', mode: 'batch' },
      { modelId: 'claude-a', mode: 'batch' },
    ]);
    expect(await s.ttlOf()).toBe('1h');
    s.rates.clear();
    await expect(s.svc.updateTier(P, 't_nightly', { displayName: 'Later' })).resolves.toMatchObject(
      { bridgeCacheTtl: '1h', displayName: 'Later' },
    );
  });

  it("another tenant's PATCH is a 404 before anything is judged, and changes nothing", async () => {
    const s = setup();
    s.chain('t_nightly', ['claude-a']);
    s.rates.set('claude-a', snapshot(6));
    const other = userPrincipal('u2');
    for (const bridgeCacheTtl of ['1h', 'keep'] as const) {
      await expect(s.svc.updateTier(other, 't_nightly', { bridgeCacheTtl })).rejects.toBeInstanceOf(
        NotFoundException,
      );
    }
    expect(s.pricingCalls).toEqual([]);
    expect(await s.ttlOf()).toBe('keep');
  });
});
