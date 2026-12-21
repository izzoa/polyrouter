import { resolveModelPrice } from '@polyrouter/shared/server';
import { batchFactoryFor } from '@polyrouter/data-plane';
import {
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import type {
  ModelInsertInput,
  ModelPriceRow,
  ModelRow,
  PersistenceFacilities,
  PersistencePort,
  Principal,
  ProviderInsertInput,
  ProviderPatch,
  ProviderRow,
  ProviderHealthPatch,
  ProviderIncarnation,
} from '@polyrouter/shared/server';
import {
  decryptSecret,
  encryptSecret,
  resolvePlainCredentialValue,
  serializePlainCredential,
} from '@polyrouter/shared/server';
import {
  KIMI_CODE_PRESET,
  OPENCODE_GO_PRESET,
  ZAI_CODING_PLAN_PRESET,
} from '../subscription-presets/key-presets';
import { CHATGPT_PRESET, CLAUDE_PRESET, OAUTH_PRESETS } from '../subscription-oauth/presets';
import type { OauthPreset } from '../subscription-oauth/presets';
import { SubscriptionOauthService as RealSubscriptionOauthService } from '../subscription-oauth/subscription-oauth.service';
import { PlanUsageCooldownException, PlanUsageStoreUnavailableError } from './providers.service';
import { planUsageHook, recorderSink } from '../plan-usage/plan-usage-hook';
import * as baseUrlGate from './base-url-gate';
import {
  FailoverPlanCooldownStore,
  FailoverPlanUsageStore,
  InMemoryPlanCooldownStore,
  InMemoryPlanUsageStore,
  MAX_PARSED_MODELS,
  PlanUsageRecorder,
  ProviderError,
  type CallContext,
  type PlanUsageMergeResult,
  type PlanUsageObservation,
  type PlanUsageRead,
  type PlanUsageReadResult,
  type PlanUsageRefreshClaim,
  type PlanUsageSource,
  type PlanUsageStore,
  type ProviderConfig,
  type PlanCooldown,
  type PlanCooldownInput,
  type PlanCooldownStore,
  type ConnectionResult,
  type ProviderAdapter,
  type ProviderModelInfo,
} from '@polyrouter/data-plane';
import {
  KEY_PRESET_PINNED_MESSAGE,
  ProvidersService,
  UNLISTED_PRUNE_AFTER_MS,
  type PlanUsageGateRow,
  type ProviderAdapterFactory,
  type ProvidersRuntime,
} from './providers.service';

const KEY = 'a'.repeat(64);
const principal = {} as Principal;
const runtime = (mode: 'selfhosted' | 'cloud'): ProvidersRuntime => ({ key: KEY, mode });

/** Positional-construction helper: supplies stub facilities (lock = passthrough) and a
 * stub subscription-oauth seam (plain unwrap only — these unit tests mint no OAuth
 * envelopes) so the specs stay focused on provider CRUD behavior. */
import type { SubscriptionOauthService } from '../subscription-oauth/subscription-oauth.service';
import type { PresetClientIdentity } from './client-identity';
function mkProvidersService(
  port: PersistencePort,
  f: ProviderAdapterFactory,
  rt: ProvidersRuntime,
  /** allow-preset-client-identity: the availability lookup this unit stubs (default: none). */
  availableClientIdentity: (row: ProviderRow) => PresetClientIdentity | null = () => null,
  /** classify-plan-quota-errors: the injected plan-cooldown store (default: none). */
  planCooldowns?: PlanCooldownStore,
): ProvidersService {
  const facilities = {
    withAdvisoryLock: (_k: number, fn: (tx: PersistencePort) => Promise<unknown>) => fn(port),
    // The unit fake never rolls back (memory notes: `withAdvisoryLock` throw rolls back in
    // production because it is a transaction; a fake does not). The rollback case below asserts
    // the CALL ORDER and the absence of a committed clear instead, and the real rollback is
    // covered by the e2e.
    withTransaction: (fn: (tx: PersistencePort) => Promise<unknown>) => fn(port),
  } as unknown as PersistenceFacilities;
  const oauth = {
    presetFor: () => undefined,
    availableClientIdentity,
    identityBindingFor: () => undefined,
    resolveCredential: (_p: Principal, row: ProviderRow) =>
      Promise.resolve({
        credential: resolvePlainCredentialValue(
          decryptSecret(row.encryptedCredentials as string, rt.key),
        ),
        authScheme: 'api_key' as const,
      }),
  } as unknown as SubscriptionOauthService;
  return new ProvidersService(port, facilities, f, rt, oauth, planCooldowns);
}

interface FakePort {
  port: PersistencePort;
  rows: Map<string, ProviderRow>;
  upsert: jest.Mock<Promise<ModelRow | null>, [Principal, string, ModelInsertInput]>;
  reconcileListing: jest.Mock<
    Promise<boolean>,
    [Principal, string, readonly string[], Date, ProviderIncarnation]
  >;
  pruneUnlisted: jest.Mock<
    Promise<number>,
    [Principal, string, Date, ProviderIncarnation, () => boolean]
  >;
}

function makePort(): FakePort {
  const rows = new Map<string, ProviderRow>();
  let seq = 0;
  const mk = (values: ProviderInsertInput): ProviderRow => ({
    id: `p${++seq}`,
    ownerUserId: 'u1',
    orgId: null,
    name: values.name,
    kind: values.kind,
    protocol: values.protocol,
    baseUrl: values.baseUrl ?? null,
    encryptedCredentials: values.encryptedCredentials ?? null,
    status: values.status ?? 'unknown',
    maxTokensSpelling: values.maxTokensSpelling ?? 'auto',
    billingMode: values.billingMode ?? 'per_token',
    oauthPreset: values.oauthPreset ?? null,
    keyPreset: values.keyPreset ?? null,
    credentialExpiresAt: values.credentialExpiresAt ?? null,
    credentialError: values.credentialError ?? null,
    lastErrorKind: values.lastErrorKind ?? null,
    statusSource: values.statusSource ?? null,
    statusChangedAt: values.statusChangedAt ?? null,
    statusRev: values.statusRev ?? null,
    trafficState: values.trafficState ?? null,
    trafficErrorKind: values.trafficErrorKind ?? null,
    trafficAt: values.trafficAt ?? null,
    trafficSeq: values.trafficSeq ?? null,
    trafficRev: values.trafficRev ?? null,
    healthRev: values.healthRev ?? 0,
    firstByteTimeoutMs: values.firstByteTimeoutMs ?? null,
    idleTimeoutMs: values.idleTimeoutMs ?? null,
    autoPruneUnlisted: values.autoPruneUnlisted ?? true,
    imitateClientIdentity: values.imitateClientIdentity ?? false,
    checkPlanUsage: values.checkPlanUsage ?? true,
    termsRiskAcknowledgedAt: values.termsRiskAcknowledgedAt ?? null,
    createdAt: new Date(),
  });
  const upsert = jest.fn(
    (_p: Principal, providerId: string, values: ModelInsertInput): Promise<ModelRow | null> =>
      Promise.resolve({
        id: `m${++seq}`,
        providerId,
        externalModelId: values.externalModelId,
        displayName: values.displayName ?? null,
        variant: values.variant ?? null,
        // capability columns dropped from the model row (honest-model-capabilities)
        inputPricePer1m: null,
        outputPricePer1m: null,
        isFree: false,
        listedInputPricePer1m: values.listedInputPricePer1m ?? null,
        listedOutputPricePer1m: values.listedOutputPricePer1m ?? null,
        listedCacheReadPricePer1m: values.listedCacheReadPricePer1m ?? null,
        listedCacheWritePricePer1m: values.listedCacheWritePricePer1m ?? null,
        listedIsFree: values.listedIsFree ?? null,
        listedPriceCapturedAt: values.listedPriceCapturedAt ?? null,
        listedSupportsTools: null,
        listedSupportsVision: null,
        listedSupportsReasoning: null,
        listedContextWindow: null,
        listedCapabilitiesCapturedAt: null,
        lastSyncedAt: values.lastSyncedAt ?? null,
        unlistedSince: null,
        ownerReasoningEfforts: null,
      }),
  );
  const reconcileListing = jest.fn(
    (
      _p: Principal,
      _id: string,
      _ids: readonly string[],
      _now: Date,
      _guard: ProviderIncarnation,
    ): Promise<boolean> => Promise.resolve(true),
  );
  const pruneUnlisted = jest.fn(
    (
      _p: Principal,
      _id: string,
      _cutoff: Date,
      _guard: ProviderIncarnation,
      _isCancelled: () => boolean,
    ): Promise<number> => Promise.resolve(0),
  );
  const port = {
    providers: {
      findById: (_p: Principal, id: string) => Promise.resolve(rows.get(id) ?? null),
      list: () => Promise.resolve([...rows.values()]),
      insert: (_p: Principal, values: ProviderInsertInput) => {
        const row = mk(values);
        rows.set(row.id, row);
        return Promise.resolve(row);
      },
      update: (_p: Principal, id: string, patch: ProviderPatch) => {
        const cur = rows.get(id);
        if (!cur) return Promise.resolve(null);
        const next = { ...cur, ...patch } as ProviderRow;
        rows.set(id, next);
        return Promise.resolve(next);
      },
      remove: (_p: Principal, id: string) => Promise.resolve(rows.delete(id)),
      // In-memory mirror of the guarded, revisioned health write (the real
      // semantics are proven against Postgres in provider-health-writes.e2e).
      setHealth: (
        _p: Principal,
        id: string,
        patch: ProviderHealthPatch,
        guard: ProviderIncarnation,
      ) => {
        const cur = rows.get(id);
        if (
          !cur ||
          cur.encryptedCredentials !== guard.envelope ||
          cur.baseUrl !== guard.baseUrl ||
          cur.protocol !== guard.protocol
        ) {
          return Promise.resolve(false);
        }
        const rev = cur.healthRev + 1;
        if (patch.record === 'check') {
          rows.set(id, {
            ...cur,
            status: patch.status,
            lastErrorKind: patch.status === 'error' ? patch.kind : null,
            statusSource: patch.source,
            statusChangedAt: new Date(),
            statusRev: rev,
            healthRev: rev,
          });
          return Promise.resolve(true);
        }
        if (cur.trafficSeq !== null && cur.trafficSeq >= patch.seq) return Promise.resolve(false);
        rows.set(id, {
          ...cur,
          trafficState: patch.state,
          trafficErrorKind: patch.state === 'failing' ? patch.kind : null,
          trafficAt: new Date(),
          trafficSeq: patch.seq,
          trafficRev: rev,
          healthRev: rev,
        });
        return Promise.resolve(true);
      },
      updateResettingHealth: (
        _p: Principal,
        id: string,
        patch: ProviderPatch,
        source: 'edit' | 'reconnect',
      ) => {
        const cur = rows.get(id);
        if (!cur) return Promise.resolve(null);
        const rev = cur.healthRev + 1;
        const next = {
          ...cur,
          ...patch,
          status: 'unknown',
          lastErrorKind: null,
          statusSource: source,
          statusChangedAt: new Date(),
          statusRev: rev,
          trafficState: null,
          trafficErrorKind: null,
          trafficAt: null,
          trafficSeq: null,
          trafficRev: null,
          healthRev: rev,
        } as ProviderRow;
        rows.set(id, next);
        return Promise.resolve(next);
      },
    },
    models: {
      upsertForProvider: upsert,
      reconcileListing,
      pruneUnlisted,
      listForPrincipal: () => Promise.resolve([]),
      clearListedPricingForProvider: () => Promise.resolve(),
      clearPricingForProvider: () => Promise.resolve(),
    },
  } as unknown as PersistencePort;
  return { port, rows, upsert, reconcileListing, pruneUnlisted };
}

function factory(overrides: Partial<ProviderAdapter> = {}): ProviderAdapterFactory {
  const adapter: ProviderAdapter = {
    protocol: 'openai_compatible',
    chat: jest.fn(),
    chatStream: jest.fn(),
    listModels: jest.fn(() => Promise.resolve([] as ProviderModelInfo[])),
    testConnection: jest.fn(() => Promise.resolve({ ok: true, models: 0 } as ConnectionResult)),
    ...overrides,
  };
  return (() => adapter) as unknown as ProviderAdapterFactory;
}

const baseCreate = {
  name: 'p',
  protocol: 'openai_compatible' as const,
};

afterEach(() => jest.restoreAllMocks());

describe('ProvidersService — credentials', () => {
  it('encrypts the credential at rest and never returns it', async () => {
    const { port, rows } = makePort();
    const svc = mkProvidersService(port, factory(), runtime('selfhosted'));
    const safe = await svc.create(principal, {
      ...baseCreate,
      kind: 'api_key',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'sk-secret-1',
    });
    expect(safe.hasCredential).toBe(true);
    expect(JSON.stringify(safe)).not.toContain('sk-secret-1');
    const stored = [...rows.values()][0]!;
    expect(stored.encryptedCredentials).toMatch(/^poly-enc:/);
    expect(stored.encryptedCredentials).not.toContain('sk-secret-1');
  });
});

describe('ProvidersService — base_url gate', () => {
  const svc = () => mkProvidersService(makePort().port, factory(), runtime('selfhosted'));

  it('rejects userinfo and query/fragment', async () => {
    await expect(
      svc().create(principal, { ...baseCreate, kind: 'custom', baseUrl: 'https://u:p@1.1.1.1/v1' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    await expect(
      svc().create(principal, { ...baseCreate, kind: 'custom', baseUrl: 'https://1.1.1.1/v1?x=1' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('rejects a private/metadata address', async () => {
    await expect(
      svc().create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: 'http://169.254.169.254/v1',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
  });

  it('accepts an arbitrary public HTTPS endpoint (no allow-list)', async () => {
    const created = await svc().create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
    });
    expect(created.kind).toBe('custom');
  });

  it('gates local on self-host mode', async () => {
    const cloud = mkProvidersService(makePort().port, factory(), runtime('cloud'));
    await expect(
      cloud.create(principal, { ...baseCreate, kind: 'local', baseUrl: 'http://127.0.0.1:11434' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    const ok = await svc().create(principal, {
      ...baseCreate,
      kind: 'local',
      baseUrl: 'http://127.0.0.1:11434',
    });
    expect(ok.kind).toBe('local');
  });
});

describe('ProvidersService — actions never leak the credential', () => {
  const CRED = 'sk-reflected-9Z';

  it('sanitizes a reflected message and upstream requestId in both actions', async () => {
    const { port } = makePort();
    const seed = mkProvidersService(port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: CRED,
    });
    const reflecting = factory({
      testConnection: () =>
        Promise.resolve({ ok: false, kind: 'bad_request', message: `upstream: ${CRED}` }),
      listModels: () => {
        throw new ProviderError('bad_request', `echo ${CRED}`, { requestId: CRED });
      },
    });
    const svc = mkProvidersService(port, reflecting, runtime('selfhosted'));
    const logs: string[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        logs.push(a.map(String).join(' '));
      });
    }

    const tc = await svc.testConnection(principal, prov.id);
    expect(tc.ok).toBe(false);
    expect(tc.message).toBe('invalid request to provider');
    expect(JSON.stringify(tc)).not.toContain(CRED);

    const sync = await svc.syncModels(principal, prov.id);
    expect(sync.ok).toBe(false);
    expect(JSON.stringify(sync)).not.toContain(CRED);
    expect(logs.join('\n')).not.toContain(CRED);
  });

  it('rejects an auth-requiring provider with no credential before any adapter call', async () => {
    const { port } = makePort();
    const built = jest.fn();
    const trackingFactory = ((cfg: unknown) => {
      built(cfg);
      return factory()(cfg as never);
    }) as unknown as ProviderAdapterFactory;
    const svc = mkProvidersService(port, trackingFactory, runtime('selfhosted'));
    const prov = await svc.create(principal, {
      ...baseCreate,
      kind: 'api_key',
      baseUrl: 'https://1.1.1.1/v1',
    });
    await expect(svc.testConnection(principal, prov.id)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(built).not.toHaveBeenCalled();
  });
});

describe('ProvidersService — update merged validation & credential preservation', () => {
  it('validates the merged tuple and preserves/clears the credential', async () => {
    const { port, rows } = makePort();
    const svc = mkProvidersService(port, factory(), runtime('selfhosted'));

    const local = await svc.create(principal, {
      ...baseCreate,
      kind: 'local',
      baseUrl: 'http://127.0.0.1:11434',
    });
    // local→custom without a new base_url validates (custom, loopback) → rejected
    await expect(svc.update(principal, local.id, { kind: 'custom' })).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );

    const cust = await svc.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'orig',
    });
    const before = rows.get(cust.id)!.encryptedCredentials;
    await svc.update(principal, cust.id, { name: 'renamed' }); // omit credential → preserved
    expect(rows.get(cust.id)!.encryptedCredentials).toBe(before);
    await svc.update(principal, cust.id, { credential: '' }); // empty → cleared
    expect(rows.get(cust.id)!.encryptedCredentials).toBeNull();
  });
});

describe('ProvidersService — sync-models', () => {
  it('dedupes ids and upserts with no prices', async () => {
    const { port, upsert } = makePort();
    const seed = mkProvidersService(port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    const listing: ProviderModelInfo[] = [
      { id: 'm1', displayName: 'M1' },
      { id: 'm1' },
      { id: 'm2' },
    ];
    const svc = mkProvidersService(
      port,
      factory({ listModels: () => Promise.resolve(listing) }),
      runtime('selfhosted'),
    );
    const res = await svc.syncModels(principal, prov.id);
    expect(res.ok).toBe(true);
    expect(res.synced).toBe(2);
    expect(upsert).toHaveBeenCalledTimes(2);
    for (const call of upsert.mock.calls) {
      const values = call[2];
      expect(values).not.toHaveProperty('inputPricePer1m');
      expect(values).not.toHaveProperty('isFree');
    }
  });

  it('captures a provider capability claim, and clears a stale one on a claimless sync', async () => {
    // honest-model-capabilities: the claim follows the SAME freshness rule as the
    // listed price — written for every admitted model on every sync, set or
    // cleared — so a later claimless response cannot leave a stale capability
    // attached to the id.
    const { port, upsert } = makePort();
    const seed = mkProvidersService(port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    const withClaim: ProviderModelInfo[] = [
      {
        id: 'm1',
        // States vision and denies tools; says NOTHING about reasoning.
        capabilities: { supportsVision: true, supportsTools: false, contextWindow: 128_000 },
      },
    ];
    const svc = (listing: ProviderModelInfo[]) =>
      mkProvidersService(
        port,
        factory({ listModels: () => Promise.resolve(listing) }),
        runtime('selfhosted'),
      );

    await svc(withClaim).syncModels(principal, prov.id);
    const captured = upsert.mock.calls.at(-1)![2];
    expect(captured).toMatchObject({
      listedSupportsVision: true,
      listedSupportsTools: false, // the provider's asserted negative is real information
      listedContextWindow: 128_000,
    });
    // Silence stays null — never coerced into a denial.
    expect(captured.listedSupportsReasoning).toBeNull();
    expect(captured.listedCapabilitiesCapturedAt).toBeInstanceOf(Date);

    // A later sync that states nothing CLEARS the claim rather than preserving it.
    upsert.mockClear();
    await svc([{ id: 'm1' }]).syncModels(principal, prov.id);
    const cleared = upsert.mock.calls.at(-1)![2];
    expect(cleared).toMatchObject({
      listedSupportsTools: null,
      listedSupportsVision: null,
      listedSupportsReasoning: null,
      listedContextWindow: null,
      listedCapabilitiesCapturedAt: null,
    });
  });

  it('derives the variant for an aggregator provider and clears it when the id stops yielding one', async () => {
    // add-model-variant-detection: written on EVERY sync, set or cleared, so a
    // classification can never outlive the id that produced it.
    const { port, upsert } = makePort();
    const seed = mkProvidersService(port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'api_key',
      baseUrl: 'https://openrouter.ai/api/v1',
      credential: 'k',
    });
    const svc = (listing: ProviderModelInfo[]) =>
      mkProvidersService(
        port,
        factory({ listModels: () => Promise.resolve(listing) }),
        runtime('selfhosted'),
      );

    await svc([{ id: 'openai/gpt-6-astra:batch' }, { id: 'openai/gpt-6-astra' }]).syncModels(
      principal,
      prov.id,
    );
    expect(upsert.mock.calls[0]![2].variant).toBe('batch');
    expect(upsert.mock.calls[1]![2].variant).toBeNull();

    upsert.mockClear();
    // The same row, now listed without the suffix: the column is CLEARED, not left.
    await svc([{ id: 'openai/gpt-6-astra' }]).syncModels(principal, prov.id);
    expect(upsert.mock.calls[0]![2].variant).toBeNull();
  });

  it('never classifies a non-aggregator provider, however the id is shaped', async () => {
    const { port, upsert } = makePort();
    const seed = mkProvidersService(port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    const svc = mkProvidersService(
      port,
      factory({ listModels: () => Promise.resolve([{ id: 'openai/gpt-6-astra:batch' }]) }),
      runtime('selfhosted'),
    );
    await svc.syncModels(principal, prov.id);
    // A self-hosted gateway may legitimately serve this id — blocking it would be
    // wrong, not conservative.
    expect(upsert.mock.calls[0]![2].variant).toBeNull();
  });

  it('caps the upsert count at MAX_SYNCED_MODELS — no partial 10k flood (E11.1)', async () => {
    const { port, upsert } = makePort();
    const seed = mkProvidersService(port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    const listing: ProviderModelInfo[] = Array.from({ length: 10_000 }, (_v, i) => ({
      id: `m-${String(i)}`,
    }));
    const svc = mkProvidersService(
      port,
      factory({ listModels: () => Promise.resolve(listing) }),
      runtime('selfhosted'),
    );
    const res = await svc.syncModels(principal, prov.id);
    expect(upsert).toHaveBeenCalledTimes(2_000); // MAX_SYNCED_MODELS
    expect(res.synced).toBe(2_000);
  });

  it('skips an over-long id and truncates an over-long display name before upserting (E11.1)', async () => {
    const { port, upsert } = makePort();
    const seed = mkProvidersService(port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    // Special entries first so they fall within the cap and are actually processed.
    const listing: ProviderModelInfo[] = [
      { id: 'z'.repeat(600) }, // > MAX_MODEL_ID_LEN → skipped (a truncated id is a wrong id)
      { id: 'longname', displayName: 'n'.repeat(600) }, // name truncated to MAX_MODEL_NAME_LEN
      { id: 'ok', displayName: 'fine' },
    ];
    const svc = mkProvidersService(
      port,
      factory({ listModels: () => Promise.resolve(listing) }),
      runtime('selfhosted'),
    );
    const res = await svc.syncModels(principal, prov.id);
    // The 600-char id contributed no upsert; the two valid ids did.
    expect(res.synced).toBe(2);
    const ids = upsert.mock.calls.map((c) => (c[2] as ModelInsertInput).externalModelId);
    expect(ids).toEqual(['longname', 'ok']);
    const longNameCall = upsert.mock.calls.find(
      (c) => (c[2] as ModelInsertInput).externalModelId === 'longname',
    );
    expect((longNameCall?.[2] as ModelInsertInput).displayName?.length).toBe(512);
  });
});

describe('ProvidersService — listed cache rates (add-batch-cache-pricing)', () => {
  // The listed cache-read / cache-write rates ride the listed price's lifecycle: written
  // for every admitted model on every sync (set or cleared), cleared on an endpoint change,
  // and part of the upsert's conflict-update set (the last proven against Postgres in
  // test/providers/provider-management.e2e-spec.ts — this fake upsert cannot show it).
  async function setup() {
    const made = makePort();
    const seed = mkProvidersService(made.port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'api_key',
      baseUrl: 'https://openrouter.ai/api/v1',
      credential: 'k',
    });
    const svc = (listing: ProviderModelInfo[], beforeReturn?: () => Promise<unknown>) =>
      mkProvidersService(
        made.port,
        factory({
          listModels: async () => {
            await beforeReturn?.();
            return listing;
          },
        }),
        runtime('selfhosted'),
      );
    return { ...made, prov, svc };
  }
  const priced = (over: Partial<NonNullable<ProviderModelInfo['pricing']>> = {}) => ({
    inputPricePer1m: 2,
    outputPricePer1m: 10,
    ...over,
  });

  it('sets the listed cache rates beside the listed price, on the base model and its :batch twin', async () => {
    const { upsert, prov, svc } = await setup();
    await svc([
      {
        id: 'vendor/m',
        pricing: priced({ cacheReadPricePer1m: 0.1, cacheWritePricePer1m: 2.5 }),
      },
      {
        id: 'vendor/m:batch',
        pricing: priced({
          inputPricePer1m: 1,
          outputPricePer1m: 5,
          cacheReadPricePer1m: 0.05,
          cacheWritePricePer1m: 1.25,
        }),
      },
    ]).syncModels(principal, prov.id);
    const byId = (id: string) =>
      upsert.mock.calls.map((c) => c[2]).find((v) => v.externalModelId === id)!;
    expect(byId('vendor/m')).toMatchObject({
      listedInputPricePer1m: 2,
      listedOutputPricePer1m: 10,
      listedCacheReadPricePer1m: 0.1,
      listedCacheWritePricePer1m: 2.5,
    });
    expect(byId('vendor/m:batch')).toMatchObject({
      listedInputPricePer1m: 1,
      listedOutputPricePer1m: 5,
      listedCacheReadPricePer1m: 0.05,
      listedCacheWritePricePer1m: 1.25,
    });
  });

  it('writes null for a cache rate the listing omits, so a priced model without one is explicit', async () => {
    const { upsert, prov, svc } = await setup();
    await svc([{ id: 'vendor/m', pricing: priced() }]).syncModels(principal, prov.id);
    const values = upsert.mock.calls.at(-1)![2];
    // Present-with-null, not absent: the upsert's conflict set only rewrites a key it is given.
    expect(values).toHaveProperty('listedCacheReadPricePer1m', null);
    expect(values).toHaveProperty('listedCacheWritePricePer1m', null);
    expect(values.listedInputPricePer1m).toBe(2);
  });

  it('clears a stale cache-write rate on a re-sync that still lists prompt and completion', async () => {
    const { upsert, prov, svc } = await setup();
    await svc([
      { id: 'vendor/m', pricing: priced({ cacheReadPricePer1m: 0.1, cacheWritePricePer1m: 2.5 }) },
    ]).syncModels(principal, prov.id);
    upsert.mockClear();
    // Same model: the price moves, the cache-write rate is gone, the read rate stays.
    await svc([
      { id: 'vendor/m', pricing: priced({ inputPricePer1m: 3, cacheReadPricePer1m: 0.1 }) },
    ]).syncModels(principal, prov.id);
    expect(upsert.mock.calls[0]![2]).toMatchObject({
      listedInputPricePer1m: 3,
      listedCacheReadPricePer1m: 0.1,
      listedCacheWritePricePer1m: null,
    });
  });

  it('clears both cache rates, with the listed price, when a re-sync lists no pricing at all', async () => {
    const { upsert, prov, svc } = await setup();
    await svc([
      { id: 'vendor/m', pricing: priced({ cacheReadPricePer1m: 0.1, cacheWritePricePer1m: 2.5 }) },
    ]).syncModels(principal, prov.id);
    upsert.mockClear();
    await svc([{ id: 'vendor/m' }]).syncModels(principal, prov.id);
    expect(upsert.mock.calls[0]![2]).toMatchObject({
      listedInputPricePer1m: null,
      listedOutputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
      listedPriceCapturedAt: null,
    });
  });

  it('persists null cache rates when the endpoint moved while the listing was in flight', async () => {
    const { upsert, prov, svc, port } = await setup();
    const res = await svc(
      [
        {
          id: 'vendor/m',
          pricing: priced({ cacheReadPricePer1m: 0.1, cacheWritePricePer1m: 2.5 }),
        },
      ],
      // A concurrent PATCH lands while listModels() is in flight.
      () => port.providers.update(principal, prov.id, { baseUrl: 'https://openrouter.ai/v1' }),
    ).syncModels(principal, prov.id);
    expect(res.pricesCaptured).toBe(0); // the moved endpoint voids the capture
    expect(upsert.mock.calls[0]![2]).toMatchObject({
      listedInputPricePer1m: null,
      listedCacheReadPricePer1m: null,
      listedCacheWritePricePer1m: null,
    });
  });

  it('a PATCH that changes base_url or protocol clears the listed pricing, a name-only edit does not', async () => {
    const { port, prov } = await setup();
    const clear = jest.spyOn(port.models, 'clearListedPricingForProvider');
    const svc = mkProvidersService(port, factory(), runtime('selfhosted'));
    await svc.update(principal, prov.id, { name: 'renamed' });
    expect(clear).not.toHaveBeenCalled();
    await svc.update(principal, prov.id, { baseUrl: 'https://openrouter.ai/v1' });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(clear).toHaveBeenLastCalledWith(principal, prov.id);
    await svc.update(principal, prov.id, { protocol: 'anthropic_compatible' });
    expect(clear).toHaveBeenCalledTimes(2);
  });
});

describe('ProvidersService — unlisted reconciliation (add-live-subscription-models)', () => {
  async function setup(listModels: ProviderAdapter['listModels']) {
    const made = makePort();
    const seed = mkProvidersService(made.port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    const setHealth = jest.spyOn(made.port.providers, 'setHealth');
    const svc = mkProvidersService(made.port, factory({ listModels }), runtime('selfhosted'));
    return { ...made, prov, svc, setHealth };
  }
  const ids = (n: number, prefix = 'm'): ProviderModelInfo[] =>
    Array.from({ length: n }, (_, i) => ({ id: `${prefix}${String(i)}` }));

  it('reconciles against the FULL deduped listing — beyond the upsert cap too', async () => {
    const listing = [...ids(2_001), { id: 'm0' }]; // one repeat; 2,001 distinct
    const { svc, prov, reconcileListing, upsert } = await setup(() => Promise.resolve(listing));
    await svc.syncModels(principal, prov.id);
    expect(upsert).toHaveBeenCalledTimes(2_000); // MAX_SYNCED_MODELS
    expect(reconcileListing).toHaveBeenCalledTimes(1);
    const [, providerId, listed] = reconcileListing.mock.calls[0]!;
    expect(providerId).toBe(prov.id);
    expect(listed).toHaveLength(2_001);
    // Guarded by the incarnation the listing was made with (checked in the port).
    expect(reconcileListing.mock.calls[0]![4]).toEqual({
      envelope: expect.any(String) as unknown,
      baseUrl: 'https://1.1.1.1/v1',
      protocol: 'openai_compatible',
    });
    expect(listed).toContain('m2000'); // offered but never upserted: still not flagged
  });

  it('skips reconciliation for an empty listing, a listing at the parse cap, or a failed listing', async () => {
    const empty = await setup(() => Promise.resolve([]));
    await empty.svc.syncModels(principal, empty.prov.id);
    expect(empty.reconcileListing).not.toHaveBeenCalled();

    // Blank ids name no model: a listing of only blanks is an EMPTY listing.
    const blanks = await setup(() => Promise.resolve([{ id: '' }, { id: '  ' }]));
    await blanks.svc.syncModels(principal, blanks.prov.id);
    expect(blanks.upsert).not.toHaveBeenCalled();
    expect(blanks.reconcileListing).not.toHaveBeenCalled();

    const capped = await setup(() => Promise.resolve(ids(MAX_PARSED_MODELS)));
    await capped.svc.syncModels(principal, capped.prov.id);
    expect(capped.reconcileListing).not.toHaveBeenCalled();

    // A listing the adapter marked partial (stuck cursor / page bound) is not the catalog.
    const partial = await setup(() =>
      Promise.resolve(Object.assign(ids(3), { truncated: true as const })),
    );
    await partial.svc.syncModels(principal, partial.prov.id);
    expect(partial.upsert).toHaveBeenCalledTimes(3); // what was read is still synced
    expect(partial.reconcileListing).not.toHaveBeenCalled();

    const failed = await setup(() => Promise.reject(new ProviderError('unavailable', 'down')));
    const r = await failed.svc.syncModels(principal, failed.prov.id);
    expect(r.ok).toBe(false);
    expect(failed.reconcileListing).not.toHaveBeenCalled();
  });

  it('skips reconciliation when the endpoint moved while the listing was in flight', async () => {
    const ref: { rows?: Map<string, ProviderRow>; id: string } = { id: '' };
    const moved = await setup(() => {
      const cur = ref.rows!.get(ref.id)!;
      ref.rows!.set(ref.id, { ...cur, baseUrl: 'https://8.8.8.8/v1' });
      return Promise.resolve(ids(3));
    });
    ref.rows = moved.rows;
    ref.id = moved.prov.id;
    await moved.svc.syncModels(principal, moved.prov.id);
    expect(moved.upsert).toHaveBeenCalledTimes(3); // rows still synced, priceless
    expect(moved.reconcileListing).not.toHaveBeenCalled();
  });

  it('a listing aborted by its caller (shutdown) writes nothing', async () => {
    const stop = new AbortController();
    const { svc, prov, upsert, reconcileListing } = await setup(() => {
      stop.abort(); // shutdown lands while the listing is in flight
      return Promise.resolve(ids(2));
    });
    const r = await svc.refreshCatalog(principal, prov.id, stop.signal);
    expect(r.ok).toBe(false);
    expect(upsert).not.toHaveBeenCalled();
    expect(reconcileListing).not.toHaveBeenCalled();
  });

  it('a caller that aborts mid-write stops upserting and never reconciles', async () => {
    const stop = new AbortController();
    const made = await setup(() => Promise.resolve(ids(5)));
    made.upsert.mockImplementationOnce((_p, providerId, values) => {
      stop.abort(); // the deadline lands while the first write is in flight
      return Promise.resolve({
        id: 'x',
        providerId,
        externalModelId: values.externalModelId,
      } as never);
    });
    await made.svc.refreshCatalog(principal, made.prov.id, stop.signal);
    expect(made.upsert).toHaveBeenCalledTimes(1);
    expect(made.reconcileListing).not.toHaveBeenCalled();
  });

  it('refreshCatalog is the same sync but writes no health record, success or failure', async () => {
    const ok = await setup(() => Promise.resolve(ids(2)));
    const r = await ok.svc.refreshCatalog(principal, ok.prov.id);
    expect(r.ok).toBe(true);
    expect(ok.reconcileListing).toHaveBeenCalledTimes(1);
    expect(ok.setHealth).not.toHaveBeenCalled();
    // A manual sync of the same provider DOES record its check.
    await ok.svc.syncModels(principal, ok.prov.id);
    expect(ok.setHealth).toHaveBeenCalledTimes(1);

    const bad = await setup(() => Promise.reject(new ProviderError('auth', 'nope')));
    const f = await bad.svc.refreshCatalog(principal, bad.prov.id);
    expect(f.ok).toBe(false);
    expect(bad.setHealth).not.toHaveBeenCalled();
  });
});

describe('ProvidersService — auto-prune of unlisted models (add-auto-prune-unlisted-models)', () => {
  async function setup(
    listModels: ProviderAdapter['listModels'],
    create: { autoPruneUnlisted?: boolean } = {},
  ) {
    const made = makePort();
    const seed = mkProvidersService(made.port, factory(), runtime('selfhosted'));
    const prov = await seed.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
      ...create,
    });
    const svc = mkProvidersService(made.port, factory({ listModels }), runtime('selfhosted'));
    return { ...made, prov, svc };
  }
  const ids = (n: number): ProviderModelInfo[] =>
    Array.from({ length: n }, (_, i) => ({ id: `m${String(i)}` }));

  it('prunes after an applied reconcile, with the 7-day cutoff and the listing incarnation', async () => {
    const { svc, prov, reconcileListing, pruneUnlisted } = await setup(() =>
      Promise.resolve(ids(3)),
    );
    pruneUnlisted.mockResolvedValueOnce(4);
    const before = Date.now();
    const r = await svc.syncModels(principal, prov.id);
    const after = Date.now();
    expect(r).toMatchObject({ ok: true, synced: 3, pruned: 4 });
    expect(pruneUnlisted).toHaveBeenCalledTimes(1);
    const [, providerId, cutoff, guard, isCancelled] = pruneUnlisted.mock.calls[0]!;
    expect(providerId).toBe(prov.id);
    // Exactly seven days before the sync's own clock.
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before - UNLISTED_PRUNE_AFTER_MS);
    expect(cutoff.getTime()).toBeLessThanOrEqual(after - UNLISTED_PRUNE_AFTER_MS);
    expect(guard).toEqual(reconcileListing.mock.calls[0]![4]); // same incarnation
    expect(isCancelled()).toBe(false);
  });

  it('a successful sync that pruned nothing still reports pruned: 0; a failed one reports none', async () => {
    const ok = await setup(() => Promise.resolve(ids(2)));
    expect((await ok.svc.syncModels(principal, ok.prov.id)).pruned).toBe(0);
    const bad = await setup(() => Promise.reject(new ProviderError('unavailable', 'down')));
    const f = await bad.svc.syncModels(principal, bad.prov.id);
    expect(f.ok).toBe(false);
    expect('pruned' in f).toBe(false);
  });

  it('never prunes when reconciliation was skipped or did not apply', async () => {
    const empty = await setup(() => Promise.resolve([]));
    expect((await empty.svc.syncModels(principal, empty.prov.id)).pruned).toBe(0);
    expect(empty.pruneUnlisted).not.toHaveBeenCalled();

    const capped = await setup(() => Promise.resolve(ids(MAX_PARSED_MODELS)));
    await capped.svc.syncModels(principal, capped.prov.id);
    expect(capped.pruneUnlisted).not.toHaveBeenCalled();

    const partial = await setup(() =>
      Promise.resolve(Object.assign(ids(3), { truncated: true as const })),
    );
    await partial.svc.syncModels(principal, partial.prov.id);
    expect(partial.pruneUnlisted).not.toHaveBeenCalled();

    // The port refused the reconcile (a replaced credential, another tenant, an edit).
    const refused = await setup(() => Promise.resolve(ids(3)));
    refused.reconcileListing.mockResolvedValueOnce(false);
    expect((await refused.svc.syncModels(principal, refused.prov.id)).pruned).toBe(0);
    expect(refused.pruneUnlisted).not.toHaveBeenCalled();

    // The endpoint moved while the listing was in flight.
    const ref: { rows?: Map<string, ProviderRow>; id: string } = { id: '' };
    const moved = await setup(() => {
      const cur = ref.rows!.get(ref.id)!;
      ref.rows!.set(ref.id, { ...cur, baseUrl: 'https://8.8.8.8/v1' });
      return Promise.resolve(ids(3));
    });
    ref.rows = moved.rows;
    ref.id = moved.prov.id;
    await moved.svc.syncModels(principal, moved.prov.id);
    expect(moved.pruneUnlisted).not.toHaveBeenCalled();
  });

  it('never prunes while the provider switch is off', async () => {
    const { svc, prov, reconcileListing, pruneUnlisted } = await setup(
      () => Promise.resolve(ids(3)),
      { autoPruneUnlisted: false },
    );
    const r = await svc.syncModels(principal, prov.id);
    expect(r).toMatchObject({ ok: true, pruned: 0 });
    expect(reconcileListing).toHaveBeenCalledTimes(1); // still flags and clears
    expect(pruneUnlisted).not.toHaveBeenCalled();
  });

  it('a caller that aborts before the prune never reaches the port; one that aborts later is told', async () => {
    const stop = new AbortController();
    const early = await setup(() => Promise.resolve(ids(2)));
    early.reconcileListing.mockImplementationOnce(() => {
      stop.abort(); // the deadline lands between the reconcile and the prune
      return Promise.resolve(true);
    });
    await early.svc.refreshCatalog(principal, early.prov.id, stop.signal);
    expect(early.pruneUnlisted).not.toHaveBeenCalled();

    // The port is handed a live view of the signal, so it can stop at its own last moment.
    const late = new AbortController();
    const made = await setup(() => Promise.resolve(ids(2)));
    await made.svc.refreshCatalog(principal, made.prov.id, late.signal);
    const isCancelled = made.pruneUnlisted.mock.calls[0]![4];
    expect(isCancelled()).toBe(false);
    late.abort();
    expect(isCancelled()).toBe(true);
  });

  it('a prune that throws is logged and reported as zero; the sync still succeeded', async () => {
    const { svc, prov, pruneUnlisted } = await setup(() => Promise.resolve(ids(2)));
    pruneUnlisted.mockRejectedValueOnce(new Error('connection reset'));
    const r = await svc.syncModels(principal, prov.id);
    expect(r).toMatchObject({ ok: true, synced: 2, pruned: 0 });
  });

  it('the switch defaults on, is set on create, and is preserved or changed on update', async () => {
    const { port } = makePort();
    const svc = mkProvidersService(port, factory(), runtime('selfhosted'));
    const base = { ...baseCreate, kind: 'custom' as const, baseUrl: 'https://1.1.1.1/v1' };
    const dflt = await svc.create(principal, { ...base, credential: 'k' });
    expect(dflt.autoPruneUnlisted).toBe(true);
    const off = await svc.create(principal, { ...base, credential: 'k', autoPruneUnlisted: false });
    expect(off.autoPruneUnlisted).toBe(false);

    // Omitted preserves, in both directions.
    expect((await svc.update(principal, off.id, { name: 'renamed' })).autoPruneUnlisted).toBe(
      false,
    );
    expect((await svc.update(principal, dflt.id, { name: 'renamed' })).autoPruneUnlisted).toBe(
      true,
    );
    // An explicit value changes it, and the safe view reads it back.
    expect(
      (await svc.update(principal, dflt.id, { autoPruneUnlisted: false })).autoPruneUnlisted,
    ).toBe(false);
    expect((await svc.get(principal, dflt.id)).autoPruneUnlisted).toBe(false);
    expect(
      (await svc.update(principal, off.id, { autoPruneUnlisted: true })).autoPruneUnlisted,
    ).toBe(true);
  });
});

describe('listModels — native-family display batch (add-native-price-fallback)', () => {
  it('one priceAtMany with BOTH keys; native_family effectivePrice; listedPrice alongside', async () => {
    const provider = {
      id: 'p-or',
      ownerUserId: 'u1',
      orgId: null,
      name: 'Openrouter',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
      encryptedCredentials: null,
      status: 'ok',
      oauthPreset: null,
      credentialExpiresAt: null,
      credentialError: null,
      createdAt: new Date(),
    };
    const model = {
      id: 'm1',
      providerId: 'p-or',
      externalModelId: 'minimax/minimax-m3',
      displayName: null,
      // capability columns dropped from the model row (honest-model-capabilities)
      isFree: false,
      inputPricePer1m: null,
      outputPricePer1m: null,
      listedInputPricePer1m: 0.3,
      listedOutputPricePer1m: 1.1,
      listedIsFree: false,
      listedPriceCapturedAt: new Date('2026-07-19T00:00:00Z'),
      listedSupportsTools: null,
      listedSupportsVision: null,
      listedSupportsReasoning: null,
      listedContextWindow: null,
      listedCapabilitiesCapturedAt: null,
      variant: null,
      lastSyncedAt: null,
    };
    const nativeRow = {
      id: 'v-native',
      modelKey: 'minimax:minimax-m3',
      inputPricePer1m: 0.3,
      outputPricePer1m: 1.2,
      cacheReadPricePer1m: 0.06,
      cacheWritePricePer1m: null,
      // capability columns dropped from the model row (honest-model-capabilities)
      isFree: false,
      source: 'refresh',
      validFrom: new Date('2026-07-01T00:00:00Z'),
      createdAt: new Date('2026-07-01T00:00:00Z'),
    };
    const priceAtMany = jest.fn((keys: string[]) =>
      Promise.resolve(keys.includes('minimax:minimax-m3') ? [nativeRow] : []),
    );
    const port = {
      providers: { list: () => Promise.resolve([provider]) },
      models: { listForPrincipal: () => Promise.resolve([model]) },
      pricing: { priceAtMany },
    } as unknown as PersistencePort;
    const svc = mkProvidersService(port, factory(), runtime('selfhosted'));
    const out = await svc.listModels(principal, {});

    // Exactly ONE batch query carrying BOTH the exact and native keys (no N+1).
    expect(priceAtMany).toHaveBeenCalledTimes(1);
    const keys = priceAtMany.mock.calls[0]![0] as string[];
    expect(keys).toEqual(
      expect.arrayContaining(['openrouter:minimax/minimax-m3', 'minimax:minimax-m3']),
    );
    // The effective price is the flagged native-family estimate...
    expect(out[0]!.effectivePrice).toMatchObject({
      source: 'native_family',
      estimated: true,
      inputPricePer1m: 0.3,
      outputPricePer1m: 1.2,
    });
    // ...with the provider-listed channel figure carried ALONGSIDE, not replaced.
    expect(out[0]!.listedPrice).toMatchObject({ inputPricePer1m: 0.3, outputPricePer1m: 1.1 });
  });
});

describe('listModels — cache rates ride each effective price (add-batch-bridge task 14.1)', () => {
  const provider = {
    id: 'p-anth',
    ownerUserId: 'u1',
    orgId: null,
    name: 'Anthropic',
    kind: 'api_key',
    protocol: 'anthropic_compatible',
    baseUrl: 'https://api.anthropic.com',
    encryptedCredentials: null,
    status: 'ok',
    oauthPreset: null,
    credentialExpiresAt: null,
    credentialError: null,
    createdAt: new Date(),
  };
  const model = (id: string, externalModelId: string) => ({
    id,
    providerId: 'p-anth',
    externalModelId,
    displayName: null,
    isFree: false,
    inputPricePer1m: null,
    outputPricePer1m: null,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedIsFree: false,
    listedPriceCapturedAt: null,
    listedSupportsTools: null,
    listedSupportsVision: null,
    listedSupportsReasoning: null,
    listedContextWindow: null,
    listedCapabilitiesCapturedAt: null,
    variant: null,
    lastSyncedAt: null,
  });
  const catalogRow = (modelKey: string, over: Record<string, unknown> = {}) => ({
    id: `v-${modelKey}`,
    modelKey,
    inputPricePer1m: 3,
    outputPricePer1m: 15,
    cacheReadPricePer1m: 0.3,
    cacheWritePricePer1m: 3.75,
    cacheWrite1hPricePer1m: null,
    isFree: false,
    batchInputPricePer1m: 1.5,
    batchOutputPricePer1m: 7.5,
    batchCacheReadPricePer1m: 0.15,
    batchCacheWritePricePer1m: null,
    batchCacheWrite1hPricePer1m: null,
    source: 'bundled',
    validFrom: new Date('2026-07-01T00:00:00Z'),
    createdAt: new Date('2026-07-01T00:00:00Z'),
    ...over,
  });

  it('carries both rates on the synchronous and the batch price, adding no port call', async () => {
    const providersList = jest.fn(() => Promise.resolve([provider]));
    const listForPrincipal = jest.fn(() =>
      Promise.resolve([
        model('m-cached', 'claude-sonnet-4-5'),
        // No batch pair at all: the batch price stays null, the synchronous one rides on.
        model('m-nobatch', 'claude-haiku-4-5'),
      ]),
    );
    const priceAtMany = jest.fn((keys: string[]) =>
      Promise.resolve(
        [
          catalogRow('anthropic:claude-sonnet-4-5'),
          catalogRow('anthropic:claude-haiku-4-5', {
            batchInputPricePer1m: null,
            batchOutputPricePer1m: null,
            batchCacheReadPricePer1m: null,
          }),
        ].filter((r) => keys.includes(r.modelKey)),
      ),
    );
    // A Proxy that throws on any port member the read is not already known to use:
    // an added query would surface as a failed read, not a silently different count.
    const known = {
      providers: { list: providersList },
      models: { listForPrincipal },
      pricing: { priceAtMany },
    };
    const port = new Proxy(known, {
      get: (t, k: string) => {
        if (!(k in t)) throw new Error(`unexpected port access: ${k}`);
        return t[k as keyof typeof t];
      },
    }) as unknown as PersistencePort;
    const svc = mkProvidersService(port, factory(), runtime('selfhosted'));
    const out = await svc.listModels(principal, {});

    const cached = out.find((m) => m.id === 'm-cached')!;
    expect(cached.effectivePrice).toMatchObject({
      inputPricePer1m: 3,
      cacheReadPricePer1m: 0.3,
      cacheWritePricePer1m: 3.75,
    });
    expect(cached.batchEffectivePrice).toMatchObject({
      inputPricePer1m: 1.5,
      cacheReadPricePer1m: 0.15,
      // The batch pair states no write rate: null, never the synchronous 3.75.
      cacheWritePricePer1m: null,
    });
    const nobatch = out.find((m) => m.id === 'm-nobatch')!;
    expect(nobatch.effectivePrice).toMatchObject({ cacheReadPricePer1m: 0.3 });
    expect(nobatch.batchEffectivePrice).toBeNull();

    // The same one providers read, one models read and one key-filtered catalog read
    // as before: the rates sit on rows already fetched.
    expect(providersList).toHaveBeenCalledTimes(1);
    expect(listForPrincipal).toHaveBeenCalledTimes(1);
    expect(priceAtMany).toHaveBeenCalledTimes(1);
  });
});

describe('ProvidersService — max-tokens spelling resolution (add-max-tokens-spelling)', () => {
  function trackingSvc() {
    const { port } = makePort();
    const cfgs: { quirks?: { maxTokensSpelling?: string } }[] = [];
    const trackingFactory = ((cfg: unknown) => {
      cfgs.push(cfg as { quirks?: { maxTokensSpelling?: string } });
      return factory()(cfg as never);
    }) as unknown as ProviderAdapterFactory;
    return { svc: mkProvidersService(port, trackingFactory, runtime('selfhosted')), cfgs };
  }

  it('auto resolves openai_compatible by kind (local→max_tokens, api_key→max_completion_tokens)', async () => {
    const { svc, cfgs } = trackingSvc();
    const local = await svc.create(principal, {
      ...baseCreate,
      kind: 'local',
      baseUrl: 'http://localhost:11434/v1',
    });
    const hosted = await svc.create(principal, {
      ...baseCreate,
      kind: 'api_key',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'sk-x',
    });
    await svc.testConnection(principal, local.id);
    await svc.testConnection(principal, hosted.id);
    expect(cfgs[0]!.quirks?.maxTokensSpelling).toBe('max_tokens');
    expect(cfgs[1]!.quirks?.maxTokensSpelling).toBe('max_completion_tokens');
  });

  it('an explicit spelling overrides the kind default and round-trips on the safe shape', async () => {
    const { svc, cfgs } = trackingSvc();
    const p = await svc.create(principal, {
      ...baseCreate,
      kind: 'local',
      baseUrl: 'http://localhost:11434/v1',
      maxTokensSpelling: 'max_completion_tokens',
    });
    expect(p.maxTokensSpelling).toBe('max_completion_tokens'); // persisted + returned on the safe shape
    expect((await svc.get(principal, p.id)).maxTokensSpelling).toBe('max_completion_tokens');
    await svc.testConnection(principal, p.id);
    expect(cfgs[0]!.quirks?.maxTokensSpelling).toBe('max_completion_tokens');
  });

  it('defaults the persisted value to auto', async () => {
    const { svc } = trackingSvc();
    const p = await svc.create(principal, {
      ...baseCreate,
      kind: 'api_key',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'sk-z',
    });
    expect(p.maxTokensSpelling).toBe('auto');
  });

  it('is inert for anthropic_compatible providers (undefined quirks)', async () => {
    const { svc, cfgs } = trackingSvc();
    const p = await svc.create(principal, {
      ...baseCreate,
      protocol: 'anthropic_compatible' as const,
      kind: 'api_key',
      baseUrl: 'https://1.1.1.1',
      credential: 'sk-y',
    });
    await svc.testConnection(principal, p.id);
    expect(cfgs[0]!.quirks).toBeUndefined();
  });
});

describe('batchCapable on the model view (add-batch-mode-routing task 2.3)', () => {
  // Derived server-side from the SUBMISSION predicate, so the dashboard's control and
  // the batch path can never disagree about what is reservable.
  const cases: [string, { kind: string; protocol: string; baseUrl: string | null }, boolean][] = [
    [
      'OpenRouter api-key',
      { kind: 'api_key', protocol: 'openai_compatible', baseUrl: 'https://openrouter.ai/api/v1' },
      true,
    ],
    [
      'Anthropic api-key',
      { kind: 'api_key', protocol: 'anthropic_compatible', baseUrl: 'https://api.anthropic.com' },
      true,
    ],
    [
      'OpenAI api-key',
      { kind: 'api_key', protocol: 'openai_compatible', baseUrl: 'https://api.openai.com/v1' },
      true,
    ],
    // The shape that shipped carrying a seam: identical to the Anthropic row above
    // on family and protocol, separated only by `kind`.
    [
      'Claude subscription',
      {
        kind: 'subscription',
        protocol: 'anthropic_compatible',
        baseUrl: 'https://api.anthropic.com',
      },
      false,
    ],
    [
      'ChatGPT subscription',
      { kind: 'subscription', protocol: 'openai_responses', baseUrl: 'https://chatgpt.com/' },
      false,
    ],
    [
      'local',
      { kind: 'local', protocol: 'openai_compatible', baseUrl: 'http://127.0.0.1:11434/v1' },
      false,
    ],
    [
      'custom',
      { kind: 'custom', protocol: 'openai_compatible', baseUrl: 'https://example.invalid/v1' },
      false,
    ],
    ['no base url', { kind: 'api_key', protocol: 'openai_compatible', baseUrl: null }, false],
  ];

  it.each(cases)('%s -> %s', (_label, provider, expected) => {
    // Exercised through the exported predicate the service delegates to, so this test
    // cannot pass while the service consults something else.
    const seam =
      provider.baseUrl === null
        ? undefined
        : batchFactoryFor({
            kind: provider.kind as never,
            protocol: provider.protocol as never,
            baseUrl: provider.baseUrl,
          });
    expect(seam !== undefined).toBe(expected);
  });
});

describe('batchEffectivePrice on the model read (add-batch-mode-help tasks 1.1/1.2)', () => {
  // Exercised through the shared resolver the service delegates to, so these cannot
  // pass while the service resolves something else.
  const base = {
    providerKind: 'api_key',
    modelInputPricePer1m: 10,
    modelOutputPricePer1m: 30,
    modelIsFree: false,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedCacheReadPricePer1m: null,
    listedCacheWritePricePer1m: null,
    listedIsFree: false,
  };
  const catalogRow = (over: Record<string, unknown> = {}) =>
    ({
      // A NOT NULL column: batch resolution reads its family (add-bridge-cache-policy).
      modelKey: 'openai:gpt-4o',
      inputPricePer1m: 10,
      outputPricePer1m: 30,
      batchInputPricePer1m: null,
      batchOutputPricePer1m: null,
      isFree: false,
      source: 'catalog',
      ...over,
    }) as never;

  it('resolves the catalog batch pair off the row already fetched', () => {
    const snap = resolveModelPrice(
      base,
      catalogRow({ batchInputPricePer1m: 5, batchOutputPricePer1m: 15 }),
      null,
      { mode: 'batch' },
    );
    expect(snap).toMatchObject({ inputPricePer1m: 5, outputPricePer1m: 15, mode: 'batch' });
  });

  it("falls back to the sibling TWIN's captured rate, flagged as an estimate", () => {
    // The path the first draft of this change would have missed: the rate is on the
    // twin's OWN row, so a resolution passing only the catalog row reports null for
    // exactly the aggregator models whose batch rate is most often knowable.
    const snap = resolveModelPrice(base, catalogRow(), null, {
      mode: 'batch',
      listedBatchInputPricePer1m: 5,
      listedBatchOutputPricePer1m: 15,
    });
    expect(snap).toMatchObject({ inputPricePer1m: 5, outputPricePer1m: 15, source: 'listed' });
  });

  it('is null — never the SYNCHRONOUS rate — when nothing resolves', () => {
    // The failure that would matter most: silently showing the sync price as though it
    // were the batch price would misstate the trade the control exists to disclose.
    const snap = resolveModelPrice(base, catalogRow(), null, { mode: 'batch' });
    expect(snap).toBeNull();
    // ...while the SYNC resolution over the same inputs is not null, so this is a real
    // absence rather than a broken fixture.
    expect(resolveModelPrice(base, catalogRow(), null)).not.toBeNull();
  });

  it('prefers the catalog pair over the twin estimate', () => {
    const snap = resolveModelPrice(
      base,
      catalogRow({ batchInputPricePer1m: 4, batchOutputPricePer1m: 12 }),
      null,
      { mode: 'batch', listedBatchInputPricePer1m: 5, listedBatchOutputPricePer1m: 15 },
    );
    // The catalog pair wins and carries the ROW's source, not the twin's `listed` —
    // which is what proves the estimate did not shadow an authoritative rate.
    expect(snap).toMatchObject({ inputPricePer1m: 4, outputPricePer1m: 12 });
    expect(snap?.source).not.toBe('listed');
  });
});

// The bug: `batchCapable` was derived per PROVIDER, so every model on a batch-capable
// provider inherited it. On OpenRouter batch is a per-model SKU that a minority of the
// catalog carries, so the control appeared on models whose reservation was accepted and
// then refused at submission (fix-batch-capability-and-chain-alignment).
describe('listModels — batchCapable follows the MODEL on an aggregator', () => {
  const prov = (over: Record<string, unknown>) => ({
    ownerUserId: 'u1',
    orgId: null,
    name: 'p',
    kind: 'api_key',
    encryptedCredentials: null,
    status: 'ok',
    oauthPreset: null,
    credentialExpiresAt: null,
    credentialError: null,
    createdAt: new Date(),
    ...over,
  });
  const model = (over: Record<string, unknown>) => ({
    displayName: null,
    // capability columns dropped from the model row (honest-model-capabilities)
    isFree: false,
    inputPricePer1m: null,
    outputPricePer1m: null,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedIsFree: false,
    listedPriceCapturedAt: null,
    listedSupportsTools: null,
    listedSupportsVision: null,
    listedSupportsReasoning: null,
    listedContextWindow: null,
    listedCapabilitiesCapturedAt: null,
    variant: null,
    lastSyncedAt: null,
    ...over,
  });
  const providers = [
    prov({
      id: 'p-or',
      protocol: 'openai_compatible',
      baseUrl: 'https://openrouter.ai/api/v1',
    }),
    prov({
      id: 'p-anth',
      protocol: 'anthropic_compatible',
      baseUrl: 'https://api.anthropic.com',
    }),
    prov({
      id: 'p-local',
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
    }),
  ];
  const models = [
    // An aggregator model the catalog DOES sell a batch tier for, and its twin.
    model({ id: 'm-twinned', providerId: 'p-or', externalModelId: 'openai/gpt-6-astra' }),
    model({
      id: 'm-twin',
      providerId: 'p-or',
      externalModelId: 'openai/gpt-6-astra:batch',
      variant: 'batch',
    }),
    // An aggregator model it does not. The seam is identical; the catalog is not.
    model({ id: 'm-bare', providerId: 'p-or', externalModelId: 'minimax/minimax-m3' }),
    // A twin on the SAME provider but for a DIFFERENT model — the pairing must be by
    // base id, not merely "this provider has some twin somewhere".
    model({
      id: 'm-other-twin',
      providerId: 'p-or',
      externalModelId: 'deepseek/deepseek-v4:batch',
      variant: 'batch',
    }),
    // Native: no batch rate in the bundled catalog and no twin convention at all.
    model({ id: 'm-anth', providerId: 'p-anth', externalModelId: 'claude-sonnet-4-5' }),
    model({ id: 'm-local', providerId: 'p-local', externalModelId: 'qwen3' }),
  ];
  /** `prices` seeds the GLOBAL catalog these models resolve against — capability
   * lives there now (honest-model-capabilities), never on the model row. */
  const mkPort = (rows = models, prices: Partial<ModelPriceRow>[] = []) =>
    ({
      providers: { list: () => Promise.resolve(providers) },
      models: { listForPrincipal: () => Promise.resolve(rows) },
      pricing: {
        priceAtMany: (keys: readonly string[]) =>
          Promise.resolve(prices.filter((r) => keys.includes(r.modelKey!))),
      },
    }) as unknown as PersistencePort;
  const byId = (out: { id: string; batchCapable: boolean }[]) =>
    new Map(out.map((m) => [m.id, m.batchCapable]));

  it('requires a sibling twin on the aggregator and nowhere else', async () => {
    const svc = mkProvidersService(mkPort(), factory(), runtime('selfhosted'));
    const flags = byId(await svc.listModels(principal, {}));
    expect(flags.get('m-twinned')).toBe(true);
    // The regression this whole change exists for: same provider, same seam, no SKU.
    expect(flags.get('m-bare')).toBe(false);
    // A native provider that publishes no batch rate is still capable — deriving this
    // from a resolved batch price instead would have made every Anthropic model false.
    expect(flags.get('m-anth')).toBe(true);
    expect(flags.get('m-local')).toBe(false);
    // A non-routable twin is not itself reservable, so it reports false.
    expect(flags.get('m-twin')).toBe(false);
  });

  it('does not let a display filter narrow what the catalog is known to contain', async () => {
    // The twin index fed a display price before it fed a capability; built from the
    // FILTERED rows, `?supportsVision=true` would drop a twin whose flags differ from
    // its base's and report a batchable model as unbatchable — for a reason with nothing
    // to do with batch.
    //
    // honest-model-capabilities: the vehicle changed — capability now resolves from
    // the CATALOG rather than a model-row column that never had a writer — but the
    // invariant is identical, so it is still asserted here through catalog rows.
    const rows = [
      model({ id: 'm-vis', providerId: 'p-or', externalModelId: 'openai/gpt-6-astra' }),
      model({
        id: 'm-vis-twin',
        providerId: 'p-or',
        externalModelId: 'openai/gpt-6-astra:batch',
        variant: 'batch',
      }),
      // The mirror case, for the sibling-base index the twin shortcut reads: here the
      // filter keeps the TWIN and drops its base.
      model({ id: 'm-hid', providerId: 'p-or', externalModelId: 'deepseek/deepseek-v4' }),
      model({
        id: 'm-hid-twin',
        providerId: 'p-or',
        externalModelId: 'deepseek/deepseek-v4:batch',
        variant: 'batch',
      }),
    ];
    const vis = (modelKey: string, supportsVision: boolean): Partial<ModelPriceRow> => ({
      modelKey,
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      supportsVision,
      supportsTools: null,
      supportsReasoning: null,
      contextWindow: null,
      maxOutputTokens: null,
      batchInputPricePer1m: null,
      batchOutputPricePer1m: null,
      isFree: false,
    });
    // A base and its twin deliberately DISAGREE on vision, in both directions.
    const svc = mkProvidersService(
      mkPort(rows, [
        vis('openrouter:openai/gpt-6-astra', true),
        vis('openrouter:openai/gpt-6-astra:batch', false),
        vis('openrouter:deepseek/deepseek-v4', false),
        vis('openrouter:deepseek/deepseek-v4:batch', true),
      ]),
      factory(),
      runtime('selfhosted'),
    );
    const out = await svc.listModels(principal, { supportsVision: true });
    expect(out.map((m) => m.id).sort()).toEqual(['m-hid-twin', 'm-vis']);
    expect(out.find((m) => m.id === 'm-vis')?.batchCapable).toBe(true);
    expect(out.find((m) => m.id === 'm-hid-twin')?.baseExternalModelId).toBe(
      'deepseek/deepseek-v4',
    );
  });

  it('matches a capability filter on the RESOLVED value, and never on unknown', async () => {
    const rows = [
      model({ id: 'm-yes', providerId: 'p-or', externalModelId: 'openai/gpt-6-astra' }),
      model({ id: 'm-no', providerId: 'p-or', externalModelId: 'minimax/minimax-m3' }),
      // No catalog row at all -> the ladder answers UNKNOWN for this one.
      model({ id: 'm-unknown', providerId: 'p-or', externalModelId: 'deepseek/deepseek-v4' }),
    ];
    const row = (modelKey: string, supportsTools: boolean | null): Partial<ModelPriceRow> => ({
      modelKey,
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      supportsTools,
      supportsVision: null,
      supportsReasoning: null,
      contextWindow: null,
      maxOutputTokens: null,
      batchInputPricePer1m: null,
      batchOutputPricePer1m: null,
      isFree: false,
    });
    const port = mkPort(rows, [
      row('openrouter:openai/gpt-6-astra', true),
      row('openrouter:minimax/minimax-m3', false),
    ]);
    const svc = mkProvidersService(port, factory(), runtime('selfhosted'));

    // Before this change these filters ran against a model-row column no code
    // path ever wrote, so BOTH of them matched nothing for every tenant.
    expect((await svc.listModels(principal, { supportsTools: true })).map((m) => m.id)).toEqual([
      'm-yes',
    ]);
    // `false` means ASSERTED false — the unknown model is not a negative answer.
    expect((await svc.listModels(principal, { supportsTools: false })).map((m) => m.id)).toEqual([
      'm-no',
    ]);
    // Unfiltered, the unknown model is present and simply carries no flag.
    const all = await svc.listModels(principal, {});
    expect(all.map((m) => m.id).sort()).toEqual(['m-no', 'm-unknown', 'm-yes']);
    expect(all.find((m) => m.id === 'm-unknown')).not.toHaveProperty('supportsTools');
  });
});

describe('ProvidersService — identity-imitation switch (allow-preset-client-identity)', () => {
  const FIXTURE: PresetClientIdentity = {
    label: 'Fixture Client',
    apiHeaders: { 'User-Agent': 'fixture-client/1.0' },
    tokenHeaders: { 'User-Agent': 'fixture-auth/1.0' },
  };
  const PIN = 'https://1.1.1.1/pin';

  /** A row bound to the fixture preset, availability decided by a pin check like the real
   * rule: kind=subscription, a preset binding and the pinned endpoint. */
  function setup() {
    const made = makePort();
    const available = jest.fn((row: ProviderRow): PresetClientIdentity | null =>
      row.kind === 'subscription' && row.oauthPreset === 'stub-identity' && row.baseUrl === PIN
        ? FIXTURE
        : null,
    );
    const svc = mkProvidersService(made.port, factory(), runtime('selfhosted'), available);
    const seed = (over: Partial<ProviderRow>): ProviderRow => {
      const row = {
        id: `seed-${String(made.rows.size + 1)}`,
        ownerUserId: 'u1',
        orgId: null,
        name: 'seeded',
        kind: 'subscription',
        protocol: 'openai_compatible',
        baseUrl: PIN,
        encryptedCredentials: null,
        status: 'ok',
        maxTokensSpelling: 'auto',
        oauthPreset: 'stub-identity',
        keyPreset: null,
        credentialExpiresAt: null,
        credentialError: null,
        lastErrorKind: null,
        statusSource: 'test',
        statusChangedAt: null,
        statusRev: null,
        trafficState: null,
        trafficErrorKind: null,
        trafficAt: null,
        trafficSeq: null,
        trafficRev: null,
        healthRev: 0,
        firstByteTimeoutMs: null,
        idleTimeoutMs: null,
        autoPruneUnlisted: true,
        imitateClientIdentity: false,
        createdAt: new Date(),
        ...over,
      } as ProviderRow;
      made.rows.set(row.id, row);
      return row;
    };
    return { ...made, svc, available, seed };
  }

  it('defaults to off; the safe view carries {label} only (no other key) while available', async () => {
    const { svc, seed } = setup();
    const row = seed({});
    const view = await svc.get(principal, row.id);
    expect(view.imitateClientIdentity).toBe(false);
    expect(view.clientIdentity).toEqual({ label: 'Fixture Client' });
    expect(Object.keys(view.clientIdentity!)).toEqual(['label']);
    expect(JSON.stringify(view)).not.toContain('fixture-client/1.0');
    const created = await svc.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    expect(created.imitateClientIdentity).toBe(false);
    expect(created.clientIdentity).toBeNull();
    expect((await svc.list(principal)).map((p) => p.clientIdentity)).toContainEqual({
      label: 'Fixture Client',
    });
  });

  it('the safe view is null for Claude (no declaration) and a plain row, flag or not', async () => {
    const { svc, seed } = setup();
    const claude = seed({ oauthPreset: 'claude', imitateClientIdentity: true });
    const plain = seed({ oauthPreset: null, kind: 'api_key' });
    expect((await svc.get(principal, claude.id)).clientIdentity).toBeNull();
    expect((await svc.get(principal, plain.id)).clientIdentity).toBeNull();
    // The stored switch is still echoed, so a stale `true` is visible rather than hidden.
    expect((await svc.get(principal, claude.id)).imitateClientIdentity).toBe(true);
  });

  it('true succeeds when available, persists, and does not reset health', async () => {
    const { svc, seed, rows } = setup();
    const row = seed({});
    const updated = await svc.update(principal, row.id, { imitateClientIdentity: true });
    expect(updated.imitateClientIdentity).toBe(true);
    expect(rows.get(row.id)!.imitateClientIdentity).toBe(true);
    // Health untouched: status/source/health revision are exactly as seeded.
    expect(rows.get(row.id)).toMatchObject({ status: 'ok', statusSource: 'test', healthRev: 0 });
  });

  it('the flag write calls update, not updateResettingHealth', async () => {
    const { svc, seed, port } = setup();
    const row = seed({});
    const upd = jest.spyOn(port.providers, 'update');
    const reset = jest.spyOn(port.providers, 'updateResettingHealth');
    await svc.update(principal, row.id, { imitateClientIdentity: true });
    expect(upd).toHaveBeenCalledTimes(1);
    expect(reset).not.toHaveBeenCalled();
  });

  it('true on Claude, a plain subscription row, or an api_key row is a 422; false succeeds', async () => {
    const { svc, seed, rows } = setup();
    const claude = seed({ oauthPreset: 'claude' });
    const plainSub = seed({ oauthPreset: null });
    const apiKey = seed({ kind: 'api_key', oauthPreset: null });
    for (const r of [claude, plainSub, apiKey]) {
      await expect(
        svc.update(principal, r.id, { imitateClientIdentity: true }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(rows.get(r.id)!.imitateClientIdentity).toBe(false);
      await expect(
        svc.update(principal, r.id, { imitateClientIdentity: false }),
      ).resolves.toMatchObject({ imitateClientIdentity: false });
    }
  });

  it('omitting the field preserves it', async () => {
    const { svc, seed } = setup();
    const row = seed({ imitateClientIdentity: true });
    const updated = await svc.update(principal, row.id, { name: 'renamed' });
    expect(updated.imitateClientIdentity).toBe(true);
  });

  it('a credential conversion clears the switch', async () => {
    const { svc, seed, rows } = setup();
    const row = seed({ imitateClientIdentity: true });
    const updated = await svc.update(principal, row.id, { credential: 'pasted-key' });
    expect(updated.imitateClientIdentity).toBe(false);
    expect(updated.oauthPreset).toBeNull();
    expect(rows.get(row.id)!.imitateClientIdentity).toBe(false);
  });

  it('true together with a credential is judged on the converted row (oauthPreset null) -> 422', async () => {
    const { svc, seed, available, rows } = setup();
    const row = seed({});
    await expect(
      svc.update(principal, row.id, { imitateClientIdentity: true, credential: 'pasted-key' }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    const arg = available.mock.calls.find((c) => c[0].oauthPreset === null)?.[0];
    expect(arg).toBeDefined();
    expect(rows.get(row.id)!.oauthPreset).toBe('stub-identity');
  });

  it('the 422 check is called with the patched row (the normalized new baseUrl)', async () => {
    const { svc, seed, available } = setup();
    // A non-OAuth subscription row may change endpoint; the check sees the NEW url.
    const row = seed({ oauthPreset: null, baseUrl: 'https://1.1.1.1/v1' });
    await expect(
      svc.update(principal, row.id, {
        imitateClientIdentity: true,
        baseUrl: 'https://1.1.1.1/v2',
      }),
    ).rejects.toBeInstanceOf(UnprocessableEntityException);
    const last = available.mock.calls[available.mock.calls.length - 1]![0];
    expect(last.baseUrl).toBe('https://1.1.1.1/v2');
    expect(last.kind).toBe('subscription');
    // Not consulted when the field is absent or false.
    available.mockClear();
    await svc.update(principal, row.id, { name: 'x' });
    await svc.update(principal, row.id, { imitateClientIdentity: false });
    const patchedChecks = available.mock.calls.length;
    // toSafe derives the view through the same lookup (one call per returned row); no 422 probe.
    expect(patchedChecks).toBe(2);
  });
});

// add-key-subscription-presets (task 4.3): a key-preset row is a plain pasted credential, so
// a Test that returns 401 reports `auth` as-is — no repair claim, no forced refresh, and so
// no token-endpoint call — and records the check with kind `auth`.
describe('ProvidersService — Test on a key-preset row never enters the OAuth repair', () => {
  it('a 401 makes no repair claim and no token-endpoint call and records kind auth', async () => {
    const made = makePort();
    const claimTestRepair = jest.fn(() => Promise.resolve(true));
    const forceRefresh = jest.fn(() => Promise.resolve('refreshed' as const));
    const resolveCredential = jest.fn((_p: Principal, row: ProviderRow) =>
      Promise.resolve({
        credential: resolvePlainCredentialValue(
          decryptSecret(row.encryptedCredentials as string, KEY),
        ),
        authScheme: 'api_key' as const,
        envelope: row.encryptedCredentials,
      }),
    );
    const oauth = {
      presetFor: () => undefined,
      availableClientIdentity: () => null,
      identityBindingFor: () => undefined,
      resolveCredential,
      claimTestRepair,
      forceRefresh,
      requestForcedRefresh: forceRefresh,
    } as unknown as SubscriptionOauthService;
    const facilities = {
      withAdvisoryLock: (_k: number, fn: (tx: PersistencePort) => Promise<unknown>) =>
        fn(made.port),
    } as unknown as PersistenceFacilities;
    const testConnection = jest.fn(() =>
      Promise.resolve({ ok: false, kind: 'auth', message: 'rejected' } as ConnectionResult),
    );
    const svc = new ProvidersService(
      made.port,
      facilities,
      factory({ testConnection }),
      runtime('selfhosted'),
      oauth,
    );
    const region = KIMI_CODE_PRESET.regions[0]!;
    const row = await made.port.providers.insert(principal, {
      name: 'key-preset',
      kind: 'subscription',
      protocol: region.protocol,
      baseUrl: region.baseUrl,
      keyPreset: KIMI_CODE_PRESET.id,
      encryptedCredentials: encryptSecret('sk-plain-key', KEY),
      status: 'unknown',
    });

    const result = await svc.testConnection(principal, row.id);

    expect(result).toMatchObject({ ok: false, kind: 'auth' });
    expect(testConnection).toHaveBeenCalledTimes(1); // one probe, never a re-probe
    expect(claimTestRepair).not.toHaveBeenCalled();
    expect(forceRefresh).not.toHaveBeenCalled();
    // The plain key resolves as an api_key credential (no bearer/OAuth scheme).
    expect(resolveCredential).toHaveBeenCalledTimes(1);
    const stored = made.rows.get(row.id)!;
    expect(stored.status).toBe('error');
    expect(stored.lastErrorKind).toBe('auth');
    expect(stored.statusSource).toBe('test');
    expect(stored.keyPreset).toBe(KIMI_CODE_PRESET.id);
  });
});

describe('ProvidersService — key-preset pinned edits (add-key-subscription-presets 6.1)', () => {
  const PIN = 'https://1.1.1.1/v1';

  /** A key-preset row on a literal public IP, so the SSRF gate needs no DNS. The pin guard
   * compares against the ROW's own endpoint, so any stored endpoint exercises it. */
  async function setup() {
    const made = makePort();
    const svc = mkProvidersService(made.port, factory(), runtime('selfhosted'));
    const row = await made.port.providers.insert(principal, {
      name: 'preset',
      kind: 'subscription',
      protocol: 'openai_compatible',
      baseUrl: PIN,
      keyPreset: KIMI_CODE_PRESET.id,
      encryptedCredentials: encryptSecret(serializePlainCredential('old-key'), KEY),
      imitateClientIdentity: false,
    });
    const reset = jest.spyOn(made.port.providers, 'updateResettingHealth');
    const plain = jest.spyOn(made.port.providers, 'update');
    return { ...made, svc, row, reset, plain };
  }
  const key = (row: ProviderRow): string =>
    resolvePlainCredentialValue(decryptSecret(row.encryptedCredentials as string, KEY));

  it.each([
    ['a different base_url', { baseUrl: 'https://8.8.8.8/v1' }],
    ['a trailing-slash respelling of the pin', { baseUrl: `${PIN}/` }],
    ['a different protocol', { protocol: 'anthropic_compatible' as const }],
    ['a different kind', { kind: 'custom' as const }],
    ['a drifted base_url together with a name edit', { name: 'x', baseUrl: 'https://8.8.8.8/v1' }],
    [
      'a drifted base_url together with a key rotation',
      { credential: 'k2', baseUrl: 'https://8.8.8.8/v1' },
    ],
  ])('rejects %s with the fixed 422 and writes nothing', async (_n, dto) => {
    const { svc, row, reset, plain, rows } = await setup();
    const before = rows.get(row.id)!;
    await expect(svc.update(principal, row.id, dto)).rejects.toThrow(KEY_PRESET_PINNED_MESSAGE);
    await expect(svc.update(principal, row.id, dto)).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    expect(reset).not.toHaveBeenCalled();
    expect(plain).not.toHaveBeenCalled();
    expect(rows.get(row.id)).toBe(before);
  });

  it('a drifted URL gets the pinned message, not the SSRF one, even when the new host is private', async () => {
    const { svc, row } = await setup();
    await expect(svc.update(principal, row.id, { baseUrl: 'http://10.0.0.1/v1' })).rejects.toThrow(
      KEY_PRESET_PINNED_MESSAGE,
    );
  });

  it('repeating the same endpoint (in any canonical spelling) is not drift', async () => {
    const { svc, row, rows } = await setup();
    await svc.update(principal, row.id, {
      baseUrl: 'HTTPS://1.1.1.1/v1',
      protocol: 'openai_compatible',
      kind: 'subscription',
      name: 'same',
    });
    expect(rows.get(row.id)!.name).toBe('same');
  });

  it('name, timeouts, max-tokens spelling and auto-prune edits succeed and keep the marker', async () => {
    const { svc, row, rows, reset, plain } = await setup();
    const view = await svc.update(principal, row.id, {
      name: 'renamed',
      firstByteTimeoutMs: 5000,
      idleTimeoutMs: 6000,
      maxTokensSpelling: 'max_tokens',
      autoPruneUnlisted: false,
    });
    const stored = rows.get(row.id)!;
    expect(stored).toMatchObject({
      name: 'renamed',
      firstByteTimeoutMs: 5000,
      idleTimeoutMs: 6000,
      maxTokensSpelling: 'max_tokens',
      autoPruneUnlisted: false,
      keyPreset: KIMI_CODE_PRESET.id,
      baseUrl: PIN,
    });
    expect(view.keyPreset).toBe(KIMI_CODE_PRESET.id);
    expect(plain).toHaveBeenCalledTimes(1); // no incarnation change, no health reset
    expect(reset).not.toHaveBeenCalled();
  });

  it('a supplied key rotates as a plain credential, keeps the marker and switch, and resets health as an edit', async () => {
    const { svc, row, rows, reset } = await setup();
    await svc.update(principal, row.id, { credential: 'new-key', name: 'rotated' });
    const stored = rows.get(row.id)!;
    expect(key(stored)).toBe('new-key');
    expect(stored.encryptedCredentials).not.toBe(row.encryptedCredentials);
    expect(stored).toMatchObject({
      keyPreset: KIMI_CODE_PRESET.id,
      oauthPreset: null,
      name: 'rotated',
      baseUrl: PIN,
      imitateClientIdentity: false,
      statusSource: 'edit',
    });
    expect(reset).toHaveBeenCalledWith(principal, row.id, expect.anything(), 'edit');
  });

  it('a rotated key never takes the OAuth conversion branch or its advisory lock', async () => {
    const made = makePort();
    const lock = jest.fn((_k: number, fn: (tx: PersistencePort) => Promise<unknown>) =>
      fn(made.port),
    );
    const oauth = {
      presetFor: () => undefined,
      availableClientIdentity: () => null,
      identityBindingFor: () => undefined,
    } as unknown as SubscriptionOauthService;
    const svc = new ProvidersService(
      made.port,
      { withAdvisoryLock: lock } as unknown as PersistenceFacilities,
      factory(),
      runtime('selfhosted'),
      oauth,
    );
    const row = await made.port.providers.insert(principal, {
      name: 'preset',
      kind: 'subscription',
      protocol: 'openai_compatible',
      baseUrl: PIN,
      keyPreset: KIMI_CODE_PRESET.id,
      encryptedCredentials: encryptSecret(serializePlainCredential('old-key'), KEY),
      imitateClientIdentity: true,
    });
    await svc.update(principal, row.id, { credential: 'new-key' });
    expect(lock).not.toHaveBeenCalled();
    const stored = made.rows.get(row.id)!;
    // The OAuth conversion would have forced the switch false and cleared expiry metadata.
    expect(stored.imitateClientIdentity).toBe(true);
    expect(stored.keyPreset).toBe(KIMI_CODE_PRESET.id);
  });

  it('an explicit empty credential clears the key and keeps the marker', async () => {
    const { svc, row, rows } = await setup();
    const view = await svc.update(principal, row.id, { credential: '' });
    expect(rows.get(row.id)!.encryptedCredentials).toBeNull();
    expect(rows.get(row.id)!.keyPreset).toBe(KIMI_CODE_PRESET.id);
    expect(view.hasCredential).toBe(false);
    expect(view.keyPreset).toBe(KIMI_CODE_PRESET.id);
  });

  it('does not constrain an ordinary row (the guard keys on the marker)', async () => {
    const made = makePort();
    const svc = mkProvidersService(made.port, factory(), runtime('selfhosted'));
    const created = await svc.create(principal, {
      ...baseCreate,
      kind: 'custom',
      baseUrl: 'https://1.1.1.1/v1',
    });
    await svc.update(principal, created.id, { baseUrl: 'https://8.8.8.8/v1' });
    expect(made.rows.get(created.id)!.baseUrl).toBe('https://8.8.8.8/v1');
  });
});

// classify-plan-quota-errors tasks 7.1: the provider view carries the plan cooldown, and an
// incarnation change lifts it.
describe('ProvidersService — plan cooldown view and lift (classify-plan-quota-errors 7.1)', () => {
  /** A real in-memory store whose every call is counted. */
  class SpyStore implements PlanCooldownStore {
    readonly inner = new InMemoryPlanCooldownStore();
    readonly calls = { check: 0, checkMany: 0, record: 0, lift: 0 };
    liftError: Error | null = null;
    checkManyError: Error | null = null;
    check(id: string): Promise<PlanCooldown | null> {
      this.calls.check += 1;
      return this.inner.check(id);
    }
    checkMany(ids: readonly string[]): Promise<ReadonlyMap<string, PlanCooldown | null>> {
      this.calls.checkMany += 1;
      if (this.checkManyError) return Promise.reject(this.checkManyError);
      return this.inner.checkMany(ids);
    }
    record(id: string, input: PlanCooldownInput): Promise<PlanCooldown> {
      this.calls.record += 1;
      return this.inner.record(id, input);
    }
    lift(id: string): Promise<void> {
      this.calls.lift += 1;
      if (this.liftError) return Promise.reject(this.liftError);
      return this.inner.lift(id);
    }
    total(): number {
      return this.calls.check + this.calls.checkMany + this.calls.record + this.calls.lift;
    }
  }

  const zai = ZAI_CODING_PLAN_PRESET.regions[0]!; // declares the `zai` dialect
  const opencode = OPENCODE_GO_PRESET.regions[0]!; // declares none

  beforeEach(() => {
    // The pinned hosts are real names; keep the SSRF gate off DNS (it has its own suite).
    jest
      .spyOn(baseUrlGate, 'normalizeAndGateBaseUrl')
      .mockImplementation((_mode, _kind, url) => Promise.resolve(new URL(url).href));
  });

  async function setup(opts: { withStore?: boolean; adapter?: Partial<ProviderAdapter> } = {}) {
    const made = makePort();
    const store = new SpyStore();
    const svc = mkProvidersService(
      made.port,
      factory(opts.adapter),
      runtime('selfhosted'),
      () => null,
      opts.withStore === false ? undefined : store,
    );
    const mkRow = (
      region: { baseUrl: string; protocol: 'openai_compatible' },
      presetId: string,
      name = 'preset',
    ): Promise<ProviderRow> =>
      made.port.providers.insert(principal, {
        name,
        kind: 'subscription',
        protocol: region.protocol,
        baseUrl: region.baseUrl,
        keyPreset: presetId,
        encryptedCredentials: encryptSecret(serializePlainCredential('old-key'), KEY),
      });
    const dialectRow = await mkRow(zai, ZAI_CODING_PLAN_PRESET.id);
    return { ...made, store, svc, mkRow, dialectRow };
  }
  const MINUTE = 60_000;

  it('shows a provider-sourced and a default-sourced pause, with until as an ISO string', async () => {
    const { svc, store, dialectRow, mkRow } = await setup();
    const second = await mkRow(zai, ZAI_CODING_PLAN_PRESET.id, 'second');
    const a = await store.inner.record(dialectRow.id, {
      kind: 'quota_exhausted',
      abs: Date.now() + 90 * MINUTE,
    });
    const b = await store.inner.record(second.id, { kind: 'risk_control', default: 30 * MINUTE });

    const list = await svc.list(principal);
    const byId = new Map(list.map((p) => [p.id, p]));
    expect(byId.get(dialectRow.id)!.planCooldown).toEqual({
      kind: 'quota_exhausted',
      until: new Date(a.until).toISOString(),
      untilSource: 'provider',
    });
    expect(byId.get(second.id)!.planCooldown).toEqual({
      kind: 'risk_control',
      until: new Date(b.until).toISOString(),
      untilSource: 'default',
    });
    expect(typeof byId.get(second.id)!.planCooldown!.until).toBe('string');
    expect((await svc.get(principal, dialectRow.id)).planCooldown).toMatchObject({
      kind: 'quota_exhausted',
      untilSource: 'provider',
    });
    // The list read every dialect row in ONE batch.
    expect(store.calls.checkMany).toBe(2); // one for list(), one for get()
    expect(store.calls.check).toBe(0);
  });

  it('rows without a dialect read null without a store call', async () => {
    const { svc, store, mkRow } = await setup();
    const plain = await mkRow(opencode, OPENCODE_GO_PRESET.id, 'opencode');
    const unbound = await svc.create(principal, {
      name: 'custom',
      kind: 'custom',
      protocol: 'openai_compatible',
      baseUrl: 'https://example.invalid/v1',
    } as never);
    // Remove the dialect row so neither list nor get has anything to ask about.
    await svc.remove(principal, (await svc.list(principal)).find((p) => p.name === 'preset')!.id);
    const before = store.total();
    const list = await svc.list(principal);
    expect(list.map((p) => p.planCooldown)).toEqual([null, null]);
    expect((await svc.get(principal, plain.id)).planCooldown).toBeNull();
    expect((await svc.get(principal, unbound.id)).planCooldown).toBeNull();
    expect(store.total()).toBe(before);
  });

  it('a throwing store gives null, never an error', async () => {
    const { svc, store, dialectRow } = await setup();
    await store.inner.record(dialectRow.id, { kind: 'plan_inactive', default: 60 * MINUTE });
    store.checkManyError = new Error('redis down');
    expect((await svc.get(principal, dialectRow.id)).planCooldown).toBeNull();
    expect((await svc.list(principal))[0]!.planCooldown).toBeNull();
    expect(
      (await svc.update(principal, dialectRow.id, { name: 'still ok' })).planCooldown,
    ).toBeNull();
  });

  it('a missing store gives null everywhere', async () => {
    const { svc, dialectRow } = await setup({ withStore: false });
    expect((await svc.get(principal, dialectRow.id)).planCooldown).toBeNull();
    expect((await svc.list(principal))[0]!.planCooldown).toBeNull();
    await expect(svc.update(principal, dialectRow.id, { credential: 'k2' })).resolves.toBeDefined();
    await expect(svc.liftPlanCooldown(principal, dialectRow.id)).resolves.toBeUndefined();
  });

  it('a credential patch lifts the pause, and its response carries none', async () => {
    const { svc, store, dialectRow } = await setup();
    await store.inner.record(dialectRow.id, { kind: 'quota_exhausted', default: 15 * MINUTE });
    const view = await svc.update(principal, dialectRow.id, { credential: 'new-key' });
    expect(store.calls.lift).toBe(1);
    expect(view.planCooldown).toBeNull();
    expect(await store.inner.check(dialectRow.id)).toBeNull();
  });

  it('a name-only patch keeps the pause and its response still carries it', async () => {
    const { svc, store, dialectRow } = await setup();
    const rec = await store.inner.record(dialectRow.id, {
      kind: 'quota_exhausted',
      default: 15 * MINUTE,
    });
    const view = await svc.update(principal, dialectRow.id, { name: 'renamed' });
    expect(store.calls.lift).toBe(0);
    expect(view.planCooldown).toEqual({
      kind: 'quota_exhausted',
      until: new Date(rec.until).toISOString(),
      untilSource: 'default',
    });
    expect(await store.inner.check(dialectRow.id)).not.toBeNull();
  });

  it('a credential patch whose lift throws still returns the updated provider', async () => {
    const { svc, store, dialectRow, rows } = await setup();
    await store.inner.record(dialectRow.id, { kind: 'quota_exhausted', default: 15 * MINUTE });
    store.liftError = new Error('redis down');
    const view = await svc.update(principal, dialectRow.id, {
      name: 'edited',
      credential: 'new-key',
    });
    expect(view.name).toBe('edited');
    expect(rows.get(dialectRow.id)!.name).toBe('edited');
    expect(store.calls.lift).toBe(1);
  });

  it('create returns planCooldown null with zero store calls', async () => {
    const { svc, store } = await setup();
    const before = store.total();
    const created = await svc.create(principal, {
      name: 'fresh',
      kind: 'api_key',
      protocol: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
      credential: 'sk-x',
    } as never);
    expect(created.planCooldown).toBeNull();
    expect(store.total()).toBe(before);
  });

  it('liftPlanCooldown lifts the shared record and is idempotent', async () => {
    const { svc, store, dialectRow } = await setup();
    await store.inner.record(dialectRow.id, { kind: 'risk_control', default: 30 * MINUTE });
    await svc.liftPlanCooldown(principal, dialectRow.id);
    expect(await store.inner.check(dialectRow.id)).toBeNull();
    await expect(svc.liftPlanCooldown(principal, dialectRow.id)).resolves.toBeUndefined();
  });

  it('liftPlanCooldown on an unknown id is a 404 and touches no key', async () => {
    const { svc, store } = await setup();
    await expect(svc.liftPlanCooldown(principal, 'nope')).rejects.toBeInstanceOf(NotFoundException);
    expect(store.calls.lift).toBe(0);
  });

  it('a rejecting shared lift is a 503, never a silent success', async () => {
    const { svc, store, dialectRow } = await setup();
    store.liftError = new Error('redis down');
    await expect(svc.liftPlanCooldown(principal, dialectRow.id)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
  });

  it('with the real failover store, a rejected shared lift is a 503 and still clears the fallback record', async () => {
    const primary: PlanCooldownStore = {
      check: () => Promise.reject(new Error('redis down')),
      checkMany: () => Promise.reject(new Error('redis down')),
      record: () => Promise.reject(new Error('redis down')),
      lift: () => Promise.reject(new Error('redis down')),
    };
    const fallback = new InMemoryPlanCooldownStore();
    const onError = jest.fn();
    const failover = new FailoverPlanCooldownStore(primary, fallback, onError);
    const made = makePort();
    const svc = mkProvidersService(
      made.port,
      factory(),
      runtime('selfhosted'),
      () => null,
      failover,
    );
    const row = await made.port.providers.insert(principal, {
      name: 'preset',
      kind: 'subscription',
      protocol: zai.protocol,
      baseUrl: zai.baseUrl,
      keyPreset: ZAI_CODING_PLAN_PRESET.id,
      encryptedCredentials: encryptSecret(serializePlainCredential('k'), KEY),
    });
    // Routing on this instance recorded the pause in the fallback while Redis was down.
    await failover.record(row.id, { kind: 'quota_exhausted', default: 15 * MINUTE });
    expect((await svc.get(principal, row.id)).planCooldown).toMatchObject({
      kind: 'quota_exhausted',
    });

    await expect(svc.liftPlanCooldown(principal, row.id)).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    );
    expect(await fallback.check(row.id)).toBeNull(); // this instance's record is gone
  });

  // Design D12: Test and sync are how the operator checks a paused provider.
  it('Test and sync on a paused provider still call the adapter and never touch the store', async () => {
    const testConnection = jest.fn(() =>
      Promise.resolve({ ok: true, models: 1 } as ConnectionResult),
    );
    const listModels = jest.fn(() => Promise.resolve([{ id: 'glm-5' }] as ProviderModelInfo[]));
    const { svc, store, dialectRow } = await setup({ adapter: { testConnection, listModels } });
    await store.inner.record(dialectRow.id, { kind: 'quota_exhausted', default: 15 * MINUTE });
    const before = { ...store.calls };

    const tested = await svc.testConnection(principal, dialectRow.id);
    const synced = await svc.syncModels(principal, dialectRow.id);

    expect(tested.ok).toBe(true);
    expect(synced.ok).toBe(true);
    expect(testConnection).toHaveBeenCalledTimes(1);
    expect(listModels).toHaveBeenCalledTimes(1);
    expect(store.calls).toEqual(before);
  });
});

describe('ProvidersService — plan usage (add-subscription-quota-display 6.2-6.5)', () => {
  type StoreOp = 'readMany' | 'claimRefresh' | 'merge' | 'extendRefresh' | 'clear';

  /** A real in-memory store whose every call is counted, with injectable faults and hooks. */
  class SpyUsageStore implements PlanUsageStore {
    readonly inner = new InMemoryPlanUsageStore();
    readonly calls: Record<StoreOp, number> = {
      readMany: 0,
      claimRefresh: 0,
      merge: 0,
      extendRefresh: 0,
      clear: 0,
    };
    readonly readManyIds: Array<readonly string[]> = [];
    readonly readManyCooldownIds: Array<readonly string[]> = [];
    readonly merges: Array<{ id: string; gen: number; source: PlanUsageSource }> = [];
    fail: Partial<Record<StoreOp, Error>> = {};
    afterClaim: (() => Promise<void>) | null = null;
    private maybeFail(op: StoreOp): Promise<never> | null {
      this.calls[op] += 1;
      const err = this.fail[op];
      return err === undefined ? null : Promise.reject(err);
    }
    merge(
      id: string,
      obs: PlanUsageObservation,
      gen: number,
      source: PlanUsageSource,
    ): Promise<PlanUsageMergeResult> {
      const failed = this.maybeFail('merge');
      if (failed) return failed;
      this.merges.push({ id, gen, source });
      return this.inner.merge(id, obs, gen, source);
    }
    readMany(
      ids: readonly string[],
      withCooldown?: readonly string[],
    ): Promise<ReadonlyMap<string, PlanUsageRead>> {
      const failed = this.maybeFail('readMany');
      if (failed) return failed;
      this.readManyIds.push([...ids]);
      this.readManyCooldownIds.push([...(withCooldown ?? [])]);
      return this.inner.readMany(ids, withCooldown);
    }
    async claimRefresh(id: string): Promise<PlanUsageRefreshClaim> {
      const failed = this.maybeFail('claimRefresh');
      if (failed) return failed;
      const claim = await this.inner.claimRefresh(id);
      if (claim.claimed && this.afterClaim !== null) await this.afterClaim();
      return claim;
    }
    extendRefresh(id: string, ms: number): Promise<void> {
      const failed = this.maybeFail('extendRefresh');
      if (failed) return failed;
      return this.inner.extendRefresh(id, ms);
    }
    clear(id: string): Promise<number> {
      const failed = this.maybeFail('clear');
      if (failed) return failed;
      return this.inner.clear(id);
    }
    total(): number {
      return Object.values(this.calls).reduce((a, b) => a + b, 0);
    }
  }

  const realOauth = Object.create(
    RealSubscriptionOauthService.prototype,
  ) as RealSubscriptionOauthService;
  (realOauth as unknown as { presets: unknown }).presets = {
    find: (id: string): OauthPreset | undefined => OAUTH_PRESETS.find((p) => p.id === id),
    list: (): readonly OauthPreset[] => OAUTH_PRESETS,
  };

  const kimi = KIMI_CODE_PRESET.regions[0]!;
  const go = OPENCODE_GO_PRESET.regions[0]!;
  const FUTURE = { inMs: 3_600_000 };
  const OBS: PlanUsageObservation = {
    windows: [
      {
        key: 'account:5h',
        group: 'account',
        span: '5h',
        minutes: 300,
        scope: null,
        usedPercent: 42,
        reset: FUTURE,
      },
    ],
    billing: 'plan',
  };
  const BILLING_ONLY: PlanUsageObservation = { windows: [], billing: 'extra_usage' };

  beforeEach(() => {
    jest
      .spyOn(baseUrlGate, 'normalizeAndGateBaseUrl')
      .mockImplementation((_mode, _kind, url) => Promise.resolve(new URL(url).href));
  });

  interface SetupOpts {
    /** Force every usage probe ON (they ship enabled since add-subscription-usage-history; kept so
     * a test states the precondition it relies on). */
    enableProbes?: boolean;
    /** Force every usage probe OFF: a WITHDRAWN endpoint (add-subscription-usage-history, D3). */
    withdrawProbes?: boolean;
    withStore?: boolean;
    reader?: jest.Mock<Promise<PlanUsageReadResult>, [ProviderConfig, unknown]>;
    /** Wrap the store the service sees (a failover over a failing primary, etc.). */
    wrapStore?: (store: SpyUsageStore) => PlanUsageStore;
    /** Replace the OAuth credential seam (the coalesced refresh lives behind it). */
    resolveCredential?: (
      p: Principal,
      row: ProviderRow,
    ) => Promise<{ credential: string; authScheme: 'api_key' | 'oauth_bearer' }>;
  }

  function setup(opts: SetupOpts = {}) {
    const made = makePort();
    const spy = new SpyUsageStore();
    const store: PlanUsageStore = opts.wrapStore ? opts.wrapStore(spy) : spy;
    const recorder = new PlanUsageRecorder(store);
    const offered: Array<{ id: string; gen: number }> = [];
    const offer = recorder.offer.bind(recorder);
    jest.spyOn(recorder, 'offer').mockImplementation((id, obs, gen) => {
      offered.push({ id, gen });
      offer(id, obs, gen);
    });
    const reader =
      opts.reader ??
      jest.fn((_c: ProviderConfig, _p: unknown) =>
        Promise.resolve<PlanUsageReadResult>({ ok: true, observation: OBS }),
      );
    const seen: Array<{ config: ProviderConfig }> = [];
    const adapterCalls: Array<{ op: 'test' | 'list'; ctx: CallContext | undefined }> = [];
    let fire: PlanUsageObservation | null = OBS;
    const f = ((config: ProviderConfig) => {
      seen.push({ config });
      return {
        protocol: config.protocol,
        chat: jest.fn(),
        chatStream: jest.fn(),
        listModels: jest.fn((ctx?: CallContext) => {
          adapterCalls.push({ op: 'list', ctx });
          if (fire !== null) ctx?.onPlanUsage?.(fire);
          return Promise.resolve([] as ProviderModelInfo[]);
        }),
        testConnection: jest.fn((ctx?: CallContext) => {
          adapterCalls.push({ op: 'test', ctx });
          if (fire !== null) ctx?.onPlanUsage?.(fire);
          return Promise.resolve({ ok: true, models: 0 } as ConnectionResult);
        }),
      } as unknown as ProviderAdapter;
    }) as unknown as ProviderAdapterFactory;
    const oauth = {
      presetFor: () => undefined,
      availableClientIdentity: () => null,
      identityBindingFor: (row: ProviderRow) => {
        const real = realOauth.identityBindingFor(row);
        const forced =
          opts.withdrawProbes === true ? false : opts.enableProbes === true ? true : undefined;
        if (forced !== undefined && real?.usage?.probe !== undefined) {
          return {
            ...real,
            usage: { ...real.usage, probe: { ...real.usage.probe, enabled: forced } },
          };
        }
        return real;
      },
      resolveCredential:
        opts.resolveCredential ??
        ((_p: Principal, row: ProviderRow) =>
          Promise.resolve({
            credential: resolvePlainCredentialValue(
              decryptSecret(row.encryptedCredentials as string, KEY),
            ),
            authScheme: 'api_key' as const,
          })),
    } as unknown as SubscriptionOauthService;
    const facilities = {
      withAdvisoryLock: (_k: number, fn: (tx: PersistencePort) => Promise<unknown>) =>
        fn(made.port),
    } as unknown as PersistenceFacilities;
    const svc = new ProvidersService(
      made.port,
      facilities,
      f,
      runtime('selfhosted'),
      oauth,
      undefined,
      opts.withStore === false ? undefined : store,
      opts.withStore === false ? undefined : recorder,
      reader as unknown as ConstructorParameters<typeof ProvidersService>[8],
    );
    const insert = (
      name: string,
      region: { baseUrl: string; protocol: ProviderRow['protocol'] },
      over: Partial<ProviderInsertInput> = {},
    ): Promise<ProviderRow> =>
      made.port.providers.insert(principal, {
        name,
        kind: 'subscription',
        protocol: region.protocol,
        baseUrl: region.baseUrl,
        encryptedCredentials: encryptSecret(serializePlainCredential('old-key'), KEY),
        ...over,
      });
    const kimiRow = (name = 'kimi') => insert(name, kimi, { keyPreset: KIMI_CODE_PRESET.id });
    const goRow = (name = 'go') => insert(name, go, { keyPreset: OPENCODE_GO_PRESET.id });
    const claudeRow = (name = 'claude') =>
      insert(name, CLAUDE_PRESET, { oauthPreset: CLAUDE_PRESET.id });
    const chatgptRow = (name = 'chatgpt') =>
      insert(name, CHATGPT_PRESET, { oauthPreset: CHATGPT_PRESET.id });
    const plainRow = (name = 'plain') =>
      made.port.providers.insert(principal, {
        name,
        kind: 'api_key',
        protocol: 'openai_compatible',
        baseUrl: 'https://api.example.test/v1',
        encryptedCredentials: encryptSecret(serializePlainCredential('k'), KEY),
      });
    return {
      ...made,
      spy,
      store,
      recorder,
      offered,
      reader,
      seen,
      adapterCalls,
      svc,
      kimiRow,
      goRow,
      claudeRow,
      chatgptRow,
      plainRow,
      insert,
      silence: () => {
        fire = null;
      },
    };
  }

  // ---------------------------------------------------------------- 6.2 capture on Test and sync

  describe('capture on Test and manual sync (6.2)', () => {
    it('Test and manual sync offer through the recorder; the catalog refresh never does', async () => {
      const t = setup();
      const claude = await t.claudeRow();
      await t.svc.testConnection(principal, claude.id);
      expect(t.offered.map((o) => o.id)).toEqual([claude.id]);
      await t.svc.syncModels(principal, claude.id);
      expect(t.offered.map((o) => o.id)).toEqual([claude.id, claude.id]);
      await t.svc.refreshCatalog(principal, claude.id);
      // refreshCatalog is the unattended job: no callback reaches the adapter, nothing is offered.
      expect(t.offered).toHaveLength(2);
      const catalogCall = t.adapterCalls.filter((c) => c.op === 'list').at(-1)!;
      expect(catalogCall.ctx?.onPlanUsage).toBeUndefined();
      const manualCall = t.adapterCalls.filter((c) => c.op === 'list').at(-2)!;
      expect(manualCall.ctx?.onPlanUsage).toBeInstanceOf(Function);
    });

    it('the catalog refresh still passes its abort signal', async () => {
      const t = setup();
      const claude = await t.claudeRow();
      const ac = new AbortController();
      await t.svc.refreshCatalog(principal, claude.id, ac.signal);
      const call = t.adapterCalls.at(-1)!;
      expect(call.ctx?.signal).toBe(ac.signal);
      expect(call.ctx?.onPlanUsage).toBeUndefined();
    });

    it('carries the generation read BEFORE the row load, for Test and for sync', async () => {
      const t = setup();
      const claude = await t.claudeRow();
      t.recorder.noteCleared(claude.id, 4);
      // A clear lands while the row loads: 4 -> 9. The earlier value must be used.
      const load = t.port.providers.findById.bind(t.port.providers);
      jest.spyOn(t.port.providers, 'findById').mockImplementation(async (p, id) => {
        t.recorder.noteCleared(claude.id, 9);
        return load(p, id);
      });
      await t.svc.testConnection(principal, claude.id);
      expect(t.offered).toEqual([{ id: claude.id, gen: 4 }]);
      t.recorder.noteCleared(claude.id, 4);
      await t.svc.syncModels(principal, claude.id);
      expect(t.offered.at(-1)).toEqual({ id: claude.id, gen: 4 });
    });

    it('rows without a usage dialect get no callback at all', async () => {
      const t = setup();
      const plain = await t.plainRow();
      const kimiRow = await t.kimiRow(); // a usage ENDPOINT but no passive dialect
      await t.svc.testConnection(principal, plain.id);
      await t.svc.syncModels(principal, kimiRow.id);
      expect(t.offered).toEqual([]);
      for (const c of t.adapterCalls) expect(c.ctx?.onPlanUsage).toBeUndefined();
    });

    it('builds the adapter config with a dialect only for a coherent row', async () => {
      const t = setup();
      const claude = await t.claudeRow();
      const drifted = await t.insert(
        'drifted',
        { baseUrl: 'https://proxy.example.test/', protocol: 'anthropic_compatible' },
        { oauthPreset: CLAUDE_PRESET.id },
      );
      await t.svc.testConnection(principal, claude.id);
      await t.svc.testConnection(principal, drifted.id);
      expect(t.seen[0]!.config.usageDialect).toBe('anthropic_unified');
      expect(t.seen[1]!.config.usageDialect).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------- 6.3 the view

  describe('the provider view (6.3)', () => {
    it('toSafe-created rows carry null for both fields with no store call', async () => {
      const t = setup();
      const created = await t.svc.create(principal, {
        ...baseCreate,
        name: 'new',
        kind: 'custom',
        baseUrl: 'https://1.1.1.1/v1',
      } as never);
      expect(created.planUsage).toBeNull();
      expect(created.planUsageRefresh).toBeNull();
      expect(t.spy.total()).toBe(0);
    });

    it('one readMany per list, carrying only the rows with a source', async () => {
      const t = setup({ enableProbes: true });
      const sourced = [
        await t.claudeRow(),
        await t.chatgptRow(),
        await t.goRow(),
        await t.kimiRow(),
      ];
      for (let i = 0; i < 16; i += 1) await t.plainRow(`plain-${String(i)}`);
      expect(t.spy.calls.readMany).toBe(0);
      const list = await t.svc.list(principal);
      expect(list).toHaveLength(20);
      expect(t.spy.calls.readMany).toBe(1);
      expect([...t.spy.readManyIds[0]!].sort()).toEqual(sourced.map((r) => r.id).sort());
      // The cooldown is asked for only on rows with an ENABLED endpoint: every sourced row here,
      // Claude and ChatGPT included since add-subscription-usage-history.
      expect([...t.spy.readManyCooldownIds[0]!].sort()).toEqual(sourced.map((r) => r.id).sort());
      expect(t.spy.total()).toBe(1);
    });

    it('makes no store call when no row has a source', async () => {
      const t = setup();
      await t.plainRow();
      await t.plainRow('two');
      const list = await t.svc.list(principal);
      expect(list.every((p) => p.planUsage === null && p.planUsageRefresh === null)).toBe(true);
      expect(t.spy.total()).toBe(0);
    });

    it('a Claude provider carries its windows with ISO instants, source and billing, and offers refresh', async () => {
      const t = setup();
      const claude = await t.claudeRow();
      await t.store.merge(claude.id, OBS, 0, 'traffic');
      const view = await t.svc.get(principal, claude.id);
      // add-subscription-usage-history: the Claude preset now declares a usage endpoint.
      expect(view.planUsageRefresh).toEqual({ availableAt: null });
      expect(view.planUsage).not.toBeNull();
      const w = view.planUsage!.windows[0]!;
      expect(w).toMatchObject({ span: '5h', usedPercent: 42, source: 'traffic' });
      expect(new Date(w.resetAt!).toISOString()).toBe(w.resetAt);
      expect(new Date(w.observedAt).toISOString()).toBe(w.observedAt);
      expect(view.planUsage!.billing!.state).toBe('plan');
      expect(new Date(view.planUsage!.billing!.observedAt).toISOString()).toBe(
        view.planUsage!.billing!.observedAt,
      );
    });

    it('an enabled refreshable row with no snapshot offers refresh now (availableAt null)', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      const view = await t.svc.get(principal, row.id);
      expect(view.planUsage).toBeNull();
      expect(view.planUsageRefresh).toEqual({ availableAt: null });
    });

    it('a shipped usage endpoint offers refresh now, Claude and ChatGPT included (add-subscription-usage-history)', async () => {
      const t = setup(); // the shipped flags
      for (const row of [await t.kimiRow(), await t.claudeRow(), await t.chatgptRow()]) {
        expect((await t.svc.get(principal, row.id)).planUsageRefresh).toEqual({
          availableAt: null,
        });
      }
    });

    it('a withdrawn usage endpoint offers no refresh and keeps the view', async () => {
      const t = setup({ withdrawProbes: true });
      const row = await t.kimiRow();
      await t.store.merge(row.id, OBS, 0, 'refresh');
      const view = await t.svc.get(principal, row.id);
      expect(view.planUsageRefresh).toBeNull();
      expect(view.planUsage!.windows[0]!.usedPercent).toBe(42);
    });

    it('availableAt comes from the cooldown', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      const claim = await t.store.claimRefresh(row.id);
      const view = await t.svc.get(principal, row.id);
      expect(view.planUsageRefresh).toEqual({
        availableAt: new Date(claim.availableAt).toISOString(),
      });
    });

    it('a throwing store keeps the list answering, with refresh still offered on enabled rows', async () => {
      const t = setup({ enableProbes: true });
      const claude = await t.claudeRow();
      const row = await t.kimiRow();
      t.spy.fail.readMany = new Error('redis down');
      const list = await t.svc.list(principal);
      const byId = new Map(list.map((p) => [p.id, p]));
      expect(byId.get(claude.id)!.planUsage).toBeNull();
      expect(byId.get(row.id)!.planUsage).toBeNull();
      expect(byId.get(row.id)!.planUsageRefresh).toEqual({ availableAt: null });
    });

    it('a missing store reads as no usage', async () => {
      const t = setup({ withStore: false });
      const claude = await t.claudeRow();
      expect((await t.svc.get(principal, claude.id)).planUsage).toBeNull();
    });

    it('a drifted key-preset row and an "Other subscription" row carry nothing', async () => {
      const t = setup({ enableProbes: true });
      const drifted = await t.insert(
        'drifted',
        { baseUrl: 'https://evil.example.test/', protocol: kimi.protocol },
        { keyPreset: KIMI_CODE_PRESET.id },
      );
      const other = await t.insert('other', kimi, {});
      const list = await t.svc.list(principal);
      for (const row of [drifted, other]) {
        const v = list.find((p) => p.id === row.id)!;
        expect(v.planUsage).toBeNull();
        expect(v.planUsageRefresh).toBeNull();
      }
      expect(t.spy.calls.readMany).toBe(0);
    });

    it('never exposes a dialect, endpoint url or auth style', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      await t.store.merge(row.id, OBS, 0, 'refresh');
      const json = JSON.stringify(await t.svc.get(principal, row.id));
      expect(json).not.toMatch(/dialect|usages|parser|bearer|probe/i);
    });
  });

  // ---------------------------------------------------------------- 6.4 refresh

  describe('refresh endpoint (6.4)', () => {
    const noneSent = (t: ReturnType<typeof setup>): void => {
      expect(t.reader).not.toHaveBeenCalled();
    };

    it('404 for an unknown id is checked first, whatever the store does, and sends nothing', async () => {
      const t = setup({ enableProbes: true });
      t.spy.fail.claimRefresh = new Error('down');
      await expect(t.svc.refreshPlanUsage(principal, 'nope')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(t.spy.calls.claimRefresh).toBe(0);
      noneSent(t);
    });

    it('422 for a provider with no enabled usage endpoint, with no claim and no read', async () => {
      const t = setup({ withdrawProbes: true }); // withdrawn endpoints
      const row = await t.kimiRow();
      const plain = await t.plainRow();
      const claude = await t.claudeRow();
      for (const r of [row, plain, claude]) {
        await expect(t.svc.refreshPlanUsage(principal, r.id)).rejects.toBeInstanceOf(
          UnprocessableEntityException,
        );
      }
      expect(t.spy.calls.claimRefresh).toBe(0);
      noneSent(t);
    });

    it('429 with the retry-after seconds and availableAt while the cooldown holds', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      await t.svc.refreshPlanUsage(principal, row.id);
      expect(t.reader).toHaveBeenCalledTimes(1);
      const err = await t.svc.refreshPlanUsage(principal, row.id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlanUsageCooldownException);
      const cooldown = err as PlanUsageCooldownException;
      expect(cooldown.getStatus()).toBe(429);
      expect(cooldown.retryAfterSeconds).toBeGreaterThan(0);
      expect(cooldown.retryAfterSeconds).toBeLessThanOrEqual(300);
      expect(cooldown.getResponse()).toMatchObject({ statusCode: 429 });
      expect(t.reader).toHaveBeenCalledTimes(1);
    });

    it('Retry-After comes from the store-measured remainder, never from this instance clock', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      // A store clock a day away from this instance: `availableAt - Date.now()` would be ~1 day.
      const skewed = Date.now() + 24 * 60 * 60_000;
      jest.spyOn(t.spy.inner, 'claimRefresh').mockResolvedValueOnce({
        claimed: false,
        availableAt: skewed,
        gen: 0,
        retryAfterMs: 300_000,
      });
      const err = await t.svc.refreshPlanUsage(principal, row.id).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlanUsageCooldownException);
      expect((err as PlanUsageCooldownException).retryAfterSeconds).toBe(300);
      expect((err as PlanUsageCooldownException).getResponse()).toMatchObject({
        availableAt: new Date(skewed).toISOString(),
      });
      expect(t.reader).not.toHaveBeenCalled();
    });

    it('503 when the store cannot be reached or is missing, with no read', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      t.spy.fail.claimRefresh = new Error('down');
      await expect(t.svc.refreshPlanUsage(principal, row.id)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      const bare = setup({ enableProbes: true, withStore: false });
      const bareRow = await bare.kimiRow();
      await expect(bare.svc.refreshPlanUsage(principal, bareRow.id)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      noneSent(t);
      noneSent(bare);
    });

    it('re-loads the row after the claim and builds the config from that row', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      // A key rotation lands between the claim and the re-load.
      t.spy.afterClaim = async () => {
        t.rows.set(row.id, {
          ...t.rows.get(row.id)!,
          encryptedCredentials: encryptSecret(serializePlainCredential('rotated-key'), KEY),
        });
        await Promise.resolve();
      };
      await t.svc.refreshPlanUsage(principal, row.id);
      expect(t.reader.mock.calls[0]![0].credential).toBe('rotated-key');
    });

    it('a row deleted between the claim and the re-load answers 404 with no read', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      t.spy.afterClaim = async () => {
        t.rows.delete(row.id);
        await Promise.resolve();
      };
      await expect(t.svc.refreshPlanUsage(principal, row.id)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      noneSent(t);
    });

    it('success merges source refresh at the generation the claim returned, and answers the view', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      await t.spy.inner.clear(row.id); // generation 1
      const out = await t.svc.refreshPlanUsage(principal, row.id);
      expect(out.ok).toBe(true);
      expect(t.spy.merges).toEqual([{ id: row.id, gen: 1, source: 'refresh' }]);
      expect(out.provider.planUsage!.windows[0]).toMatchObject({
        usedPercent: 42,
        source: 'refresh',
      });
      const waitMs = new Date(out.provider.planUsageRefresh!.availableAt!).getTime() - Date.now();
      expect(waitMs).toBeGreaterThan(290_000);
      expect(waitMs).toBeLessThanOrEqual(300_000);
    });

    it('drops the merge when a key rotation raises the generation while the read is in flight', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      t.reader.mockImplementationOnce(async () => {
        await t.spy.inner.clear(row.id); // the rotation's clear lands mid-read
        return { ok: true, observation: OBS };
      });
      const out = await t.svc.refreshPlanUsage(principal, row.id);
      expect(out.ok).toBe(false);
      expect(out.provider.planUsage).toBeNull();
      expect((await t.spy.inner.readMany([row.id])).get(row.id)!.snapshot).toBeNull();
    });

    it('a read failure keeps the snapshot and the cooldown, with the failure kind and message', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      await t.store.merge(row.id, OBS, 0, 'traffic');
      t.reader.mockResolvedValueOnce({
        ok: false,
        kind: 'auth',
        message: 'The provider rejected the credential for its usage endpoint.',
      });
      const out = await t.svc.refreshPlanUsage(principal, row.id);
      expect(out).toMatchObject({ ok: false, kind: 'auth' });
      expect(out.message).toMatch(/rejected the credential/);
      expect(out.provider.planUsage!.windows[0]!.usedPercent).toBe(42);
      expect(out.provider.planUsageRefresh!.availableAt).not.toBeNull();
      await expect(t.svc.refreshPlanUsage(principal, row.id)).rejects.toBeInstanceOf(
        PlanUsageCooldownException,
      );
    });

    it('an upstream 429 extends the cooldown by its Retry-After', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      t.reader.mockResolvedValueOnce({
        ok: false,
        kind: 'rate_limit',
        message: 'The usage endpoint is rate limiting reads.',
        retryAfterMs: 900_000,
      });
      const out = await t.svc.refreshPlanUsage(principal, row.id);
      expect(t.spy.calls.extendRefresh).toBe(1);
      const waitMs = new Date(out.provider.planUsageRefresh!.availableAt!).getTime() - Date.now();
      expect(waitMs).toBeGreaterThan(890_000);
      expect(waitMs).toBeLessThanOrEqual(900_000);
    });

    it('a cooldown-extension fault is logged and never replaces the outcome', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      t.spy.fail.extendRefresh = new Error('down');
      t.reader.mockResolvedValueOnce({
        ok: false,
        kind: 'rate_limit',
        message: 'm',
        retryAfterMs: 900_000,
      });
      const out = await t.svc.refreshPlanUsage(principal, row.id);
      expect(out).toMatchObject({ ok: false, kind: 'rate_limit' });
    });

    it('a missing credential and a throwing reader both read as a failed refresh, never a 500', async () => {
      const t = setup({ enableProbes: true });
      const keyless = await t.kimiRow('keyless');
      t.rows.set(keyless.id, { ...t.rows.get(keyless.id)!, encryptedCredentials: null });
      const out = await t.svc.refreshPlanUsage(principal, keyless.id);
      expect(out).toMatchObject({ ok: false, kind: 'credential' });
      noneSent(t);
      const row = await t.kimiRow('two');
      t.reader.mockRejectedValueOnce(new Error('boom'));
      expect(await t.svc.refreshPlanUsage(principal, row.id)).toMatchObject({ ok: false });
    });

    it('never touches health, breaker or plan-cooldown paths', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      const setHealth = jest.spyOn(t.port.providers, 'setHealth');
      const reset = jest.spyOn(t.port.providers, 'updateResettingHealth');
      await t.svc.refreshPlanUsage(principal, row.id);
      t.reader.mockResolvedValueOnce({ ok: false, kind: 'unavailable', message: 'm' });
      await t.svc.refreshPlanUsage(principal, row.id).catch(() => undefined);
      expect(setHealth).not.toHaveBeenCalled();
      expect(reset).not.toHaveBeenCalled();
      expect(t.rows.get(row.id)!.status).toBe('unknown');
      expect(t.rows.get(row.id)!.trafficState).toBeNull();
    });
  });

  // ---------------------------------------------------------------- the unattended read

  describe('readUsageUnattended (add-subscription-usage-history, task 3.1)', () => {
    const owner = (row: ProviderRow) => ({ id: row.id, ownerUserId: row.ownerUserId });
    /** Every health-bearing column of a row, so "no health was written" is one comparison. */
    const healthOf = (row: ProviderRow | undefined) => ({
      status: row?.status,
      lastErrorKind: row?.lastErrorKind,
      statusSource: row?.statusSource,
      statusChangedAt: row?.statusChangedAt,
      statusRev: row?.statusRev,
      trafficState: row?.trafficState,
      trafficErrorKind: row?.trafficErrorKind,
      trafficAt: row?.trafficAt,
      healthRev: row?.healthRev,
      credentialError: row?.credentialError,
    });

    it('a success claims the shared cooldown, reads once and merges source refresh', async () => {
      const t = setup();
      const row = await t.kimiRow();
      await expect(t.svc.readUsageUnattended(owner(row))).resolves.toEqual({
        status: 'read',
        ok: true,
      });
      expect(t.spy.calls.claimRefresh).toBe(1);
      expect(t.reader).toHaveBeenCalledTimes(1);
      expect(t.spy.merges).toEqual([{ id: row.id, gen: 0, source: 'refresh' }]);
      // The same claim a click makes: Refresh usage is now refused until the cooldown ends.
      await expect(t.svc.refreshPlanUsage(principal, row.id)).rejects.toBeInstanceOf(
        PlanUsageCooldownException,
      );
      expect(t.reader).toHaveBeenCalledTimes(1);
    });

    it('a held cooldown (a click, or another instance) sends nothing', async () => {
      const t = setup();
      const row = await t.kimiRow();
      await t.svc.refreshPlanUsage(principal, row.id); // the click
      expect(t.reader).toHaveBeenCalledTimes(1);
      await expect(t.svc.readUsageUnattended(owner(row))).resolves.toEqual({
        status: 'skipped',
        reason: 'cooldown',
      });
      expect(t.reader).toHaveBeenCalledTimes(1);
      expect(t.spy.merges).toHaveLength(1);
    });

    it('a 429 Retry-After extends the shared cooldown, and changes no snapshot', async () => {
      const reader = jest.fn((_c: ProviderConfig, _p: unknown) =>
        Promise.resolve<PlanUsageReadResult>({
          ok: false,
          kind: 'rate_limit',
          message: 'The usage endpoint is rate limiting reads.',
          retryAfterMs: 15 * 60_000,
        }),
      );
      const t = setup({ reader });
      const row = await t.kimiRow();
      const before = Date.now();
      await expect(t.svc.readUsageUnattended(owner(row))).resolves.toEqual({
        status: 'read',
        ok: false,
        kind: 'rate_limit',
      });
      expect(t.spy.calls.extendRefresh).toBe(1);
      expect(t.spy.merges).toEqual([]);
      const ends = (await t.store.readMany([row.id], [row.id])).get(row.id)!.cooldownEndsAt!;
      expect(ends - before).toBeGreaterThanOrEqual(15 * 60_000 - 1_000);
      expect(ends - before).toBeLessThanOrEqual(15 * 60_000 + 1_000);
    });

    it('a 401 changes no snapshot and no health record, and touches no other provider', async () => {
      const reader = jest.fn((config: ProviderConfig, _p: unknown) =>
        Promise.resolve<PlanUsageReadResult>(
          config.credential === 'bad-key'
            ? {
                ok: false,
                kind: 'auth',
                message: 'The provider rejected the credential for its usage endpoint.',
              }
            : { ok: true, observation: OBS },
        ),
      );
      const t = setup({ reader });
      const bad = await t.kimiRow('bad');
      t.rows.set(bad.id, {
        ...t.rows.get(bad.id)!,
        encryptedCredentials: encryptSecret(serializePlainCredential('bad-key'), KEY),
      });
      const good = await t.goRow('good');
      await t.store.merge(bad.id, OBS, 0, 'traffic');
      const snapBefore = (await t.store.readMany([bad.id])).get(bad.id)!.snapshot;
      const healthBefore = healthOf(t.rows.get(bad.id));
      await expect(t.svc.readUsageUnattended(owner(bad))).resolves.toEqual({
        status: 'read',
        ok: false,
        kind: 'auth',
      });
      expect((await t.store.readMany([bad.id])).get(bad.id)!.snapshot).toEqual(snapBefore);
      expect(healthOf(t.rows.get(bad.id))).toEqual(healthBefore);
      // The next provider still reads.
      await expect(t.svc.readUsageUnattended(owner(good))).resolves.toMatchObject({ ok: true });
      expect(healthOf(t.rows.get(good.id))).toEqual(healthOf(good));
    });

    it('an OAuth token resolves through the credential seam once per read, and the read uses it', async () => {
      let resolved = 0;
      const t = setup({
        // The coalesced refresh lives behind `resolveCredential`: an expired token is refreshed
        // there and the new one returned (the e2e drives the real one).
        resolveCredential: () => {
          resolved += 1;
          return Promise.resolve({ credential: 'at-refreshed', authScheme: 'oauth_bearer' });
        },
      });
      const claude = await t.claudeRow();
      await expect(t.svc.readUsageUnattended(owner(claude))).resolves.toMatchObject({ ok: true });
      expect(resolved).toBe(1);
      expect(t.reader).toHaveBeenCalledTimes(1);
      expect(t.reader.mock.calls[0]![0].credential).toBe('at-refreshed');
      expect(t.reader.mock.calls[0]![1]).toBe(CLAUDE_PRESET.usageProbe);
    });

    it('a credential that cannot resolve sends nothing and is reported, never thrown', async () => {
      const t = setup({
        resolveCredential: () =>
          Promise.reject(new ProviderError('credential', 'needs reauthorization')),
      });
      const chatgpt = await t.chatgptRow();
      await expect(t.svc.readUsageUnattended(owner(chatgpt))).resolves.toMatchObject({
        status: 'read',
        ok: false,
      });
      expect(t.reader).not.toHaveBeenCalled();
    });

    it('skips an ineligible row before any claim: switch off, reconnect needed, no endpoint, drifted', async () => {
      const t = setup();
      const off = await t.kimiRow('off');
      t.rows.set(off.id, { ...t.rows.get(off.id)!, checkPlanUsage: false });
      const reconnect = await t.claudeRow('reconnect');
      t.rows.set(reconnect.id, {
        ...t.rows.get(reconnect.id)!,
        credentialError: 'reauthorize_required',
      });
      const plain = await t.plainRow();
      const other = await t.insert('other', kimi, {});
      const drifted = await t.insert(
        'drifted',
        { baseUrl: 'https://proxy.example.test/', protocol: 'anthropic_compatible' },
        { oauthPreset: CLAUDE_PRESET.id },
      );
      for (const row of [off, reconnect, plain, other, drifted]) {
        await expect(t.svc.readUsageUnattended(owner(row))).resolves.toEqual({
          status: 'skipped',
          reason: 'ineligible',
        });
      }
      await expect(t.svc.readUsageUnattended({ id: 'gone', ownerUserId: 'u1' })).resolves.toEqual({
        status: 'skipped',
        reason: 'missing',
      });
      expect(t.spy.calls.claimRefresh).toBe(0);
      expect(t.reader).not.toHaveBeenCalled();
    });

    it('a withdrawn endpoint is neither scheduled nor claimed', async () => {
      const t = setup({ withdrawProbes: true });
      const row = await t.kimiRow();
      await expect(t.svc.readUsageUnattended(owner(row))).resolves.toEqual({
        status: 'skipped',
        reason: 'ineligible',
      });
      expect(t.svc.canScheduleUsageRead(row)).toBe(false);
      // Its snapshot may still be sampled (a passive source or an old reading).
      expect(t.svc.canSampleUsage(row)).toBe(true);
      expect(t.spy.calls.claimRefresh).toBe(0);
    });

    it('an unreachable store ends the read with a typed error and sends nothing', async () => {
      const t = setup();
      const row = await t.kimiRow();
      t.spy.fail.claimRefresh = new Error('redis down');
      await expect(t.svc.readUsageUnattended(owner(row))).rejects.toBeInstanceOf(
        PlanUsageStoreUnavailableError,
      );
      const none = setup({ withStore: false });
      const r2 = await none.kimiRow();
      await expect(none.svc.readUsageUnattended(owner(r2))).rejects.toBeInstanceOf(
        PlanUsageStoreUnavailableError,
      );
      expect(t.reader).not.toHaveBeenCalled();
      expect(none.reader).not.toHaveBeenCalled();
    });

    it('the gates: read needs the switch, no reconnect and an enabled endpoint; sample needs the switch and a source', () => {
      const t = setup();
      const gate = (over: Partial<ProviderRow>): PlanUsageGateRow => ({
        kind: 'subscription',
        baseUrl: CLAUDE_PRESET.baseUrl,
        protocol: CLAUDE_PRESET.protocol,
        oauthPreset: CLAUDE_PRESET.id,
        keyPreset: null,
        checkPlanUsage: true,
        credentialError: null,
        ...over,
      });
      expect(t.svc.canScheduleUsageRead(gate({}))).toBe(true);
      expect(t.svc.canSampleUsage(gate({}))).toBe(true);
      expect(t.svc.canScheduleUsageRead(gate({ checkPlanUsage: false }))).toBe(false);
      expect(t.svc.canSampleUsage(gate({ checkPlanUsage: false }))).toBe(false);
      expect(t.svc.canScheduleUsageRead(gate({ credentialError: 'reauthorize_required' }))).toBe(
        false,
      );
      expect(t.svc.canScheduleUsageRead(gate({ kind: 'api_key' }))).toBe(false);
      expect(t.svc.canSampleUsage(gate({ kind: 'api_key' }))).toBe(false);
      expect(t.svc.canScheduleUsageRead(gate({ oauthPreset: null }))).toBe(false); // pasted
    });
  });

  // ---------------------------------------------------------------- 6.5 clearing

  describe('a credential change clears the snapshot and raises its generation (6.5)', () => {
    it('a credential patch clears; a name-only patch does not', async () => {
      const t = setup();
      const row = await t.goRow();
      await t.store.merge(row.id, BILLING_ONLY, 0, 'traffic');
      await t.svc.update(principal, row.id, { name: 'renamed' });
      expect(t.spy.calls.clear).toBe(0);
      expect((await t.spy.inner.readMany([row.id])).get(row.id)!.snapshot).not.toBeNull();
      await t.svc.update(principal, row.id, { credential: 'new-key' });
      expect(t.spy.calls.clear).toBe(1);
      expect((await t.spy.inner.readMany([row.id])).get(row.id)!.snapshot).toBeNull();
      expect(t.spy.inner.generation(row.id)).toBe(1);
    });

    it('an explicit empty credential also clears', async () => {
      const t = setup();
      const row = await t.goRow();
      await t.store.merge(row.id, BILLING_ONLY, 0, 'traffic');
      await t.svc.update(principal, row.id, { credential: '' });
      expect(t.spy.calls.clear).toBe(1);
    });

    it('a credential patch, even with the identical key, keeps the cooldown', async () => {
      const t = setup({ enableProbes: true });
      const row = await t.kimiRow();
      const claim = await t.store.claimRefresh(row.id);
      await t.svc.update(principal, row.id, { credential: 'old-key' });
      expect(t.spy.calls.clear).toBe(1);
      const view = await t.svc.get(principal, row.id);
      expect(view.planUsageRefresh).toEqual({
        availableAt: new Date(claim.availableAt).toISOString(),
      });
      await expect(t.svc.refreshPlanUsage(principal, row.id)).rejects.toBeInstanceOf(
        PlanUsageCooldownException,
      );
    });

    it('a row with no usage source never costs a clear', async () => {
      const t = setup();
      const plain = await t.plainRow();
      await t.svc.update(principal, plain.id, { credential: 'other' });
      expect(t.spy.calls.clear).toBe(0);
    });

    it('teaches the recorder the new generation, so the next observation is written at once', async () => {
      const t = setup();
      const row = await t.goRow();
      await t.svc.update(principal, row.id, { credential: 'new-key' });
      expect(t.recorder.generationOf(row.id)).toBe(1);
    });

    it('a clear failure does not fail the edit, and is retried once off the request', async () => {
      const scheduled: Array<() => void> = [];
      const logs: string[] = [];
      const t = setup({
        wrapStore: () => {
          const failing = new SpyUsageStore();
          failing.fail.clear = new Error('redis down');
          // The service sees a failover whose PRIMARY clear fails; the retry is scheduled once.
          return new FailoverPlanUsageStore(failing, new InMemoryPlanUsageStore(), undefined, {
            schedule: (fn) => void scheduled.push(fn),
            log: (m) => void logs.push(m),
            clearRetryMs: 5,
          });
        },
      });
      const row = await t.goRow();
      const view = await t.svc.update(principal, row.id, { credential: 'new-key' });
      expect(view.name).toBe('go');
      expect(scheduled).toHaveLength(1);
      scheduled[0]!();
      await new Promise((r) => setImmediate(r));
      expect(logs).toEqual(['plan usage: clearing a provider snapshot failed after one retry']);
    });

    it('a store that throws outright is logged, never failing the edit', async () => {
      const t = setup();
      const row = await t.goRow();
      t.spy.fail.clear = new Error('boom');
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      await expect(t.svc.update(principal, row.id, { credential: 'k2' })).resolves.toBeDefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('plan usage: clearing'));
    });

    it('an OpenCode Go stream that captured the pre-clear generation records nothing after the clear', async () => {
      const t = setup();
      const row = await t.goRow();
      // The attempt was built (and its hook captured the generation) BEFORE the rotation.
      const gen = t.recorder.generationOf(row.id);
      const hook = planUsageHook(recorderSink(t.recorder), row.id, gen);
      await t.svc.update(principal, row.id, { credential: 'rotated' });
      hook(BILLING_ONLY); // the stream's end-of-stream billing arrives after the clear
      await new Promise((r) => setImmediate(r));
      expect((await t.spy.inner.readMany([row.id])).get(row.id)!.snapshot).toBeNull();
      // The next attempt built after the clear carries the new generation and IS recorded.
      planUsageHook(
        recorderSink(t.recorder),
        row.id,
        t.recorder.generationOf(row.id),
      )(BILLING_ONLY);
      await new Promise((r) => setImmediate(r));
      expect((await t.spy.inner.readMany([row.id])).get(row.id)!.snapshot?.billing?.state).toBe(
        'extra_usage',
      );
    });
  });
});

describe('ProvidersService — terms-risk acknowledgment (add-dismissible-terms-risk 2.1-2.4)', () => {
  async function setup() {
    const made = makePort();
    const svc = mkProvidersService(made.port, factory(), runtime('selfhosted'));
    const sub = await svc.create(principal, {
      ...baseCreate,
      kind: 'subscription',
      baseUrl: 'https://1.1.1.1/v1',
      credential: 'k',
    });
    return { ...made, svc, sub };
  }

  it('the view carries termsRiskAcknowledgedAt, null until acknowledged (2.1)', async () => {
    const { svc, sub } = await setup();
    expect(sub.termsRiskAcknowledgedAt).toBeNull();
    expect((await svc.get(principal, sub.id)).termsRiskAcknowledgedAt).toBeNull();
    expect((await svc.list(principal))[0]!.termsRiskAcknowledgedAt).toBeNull();
  });

  it('records the first instant, keeps it on a repeat, and writes nothing else (2.2)', async () => {
    const { svc, sub, rows } = await setup();
    const before = { ...rows.get(sub.id)! };
    const t0 = Date.now();
    const first = await svc.acknowledgeTermsRisk(principal, sub.id);
    expect(first.termsRiskAcknowledgedAt).toBeInstanceOf(Date);
    const at = first.termsRiskAcknowledgedAt!.getTime();
    expect(at).toBeGreaterThanOrEqual(t0);
    // Only the acknowledgment changed: no health record, revision or other column.
    const { termsRiskAcknowledgedAt: _a, ...restAfter } = rows.get(sub.id)!;
    const { termsRiskAcknowledgedAt: _b, ...restBefore } = before;
    expect(restAfter).toEqual(restBefore);

    const update = jest.spyOn((svc as unknown as { db: PersistencePort }).db.providers, 'update');
    const again = await svc.acknowledgeTermsRisk(principal, sub.id);
    expect(again.termsRiskAcknowledgedAt!.getTime()).toBe(at);
    expect(update).not.toHaveBeenCalled();
    expect((await svc.get(principal, sub.id)).termsRiskAcknowledgedAt!.getTime()).toBe(at);
  });

  it('a missing id is 404, and a provider that is not a subscription is 422 (2.2)', async () => {
    const { svc, rows } = await setup();
    await expect(svc.acknowledgeTermsRisk(principal, 'nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    for (const [kind, baseUrl] of [
      ['api_key', 'https://1.1.1.1/v1'],
      ['custom', 'https://1.1.1.1/v1'],
      ['local', 'http://127.0.0.1:11434'],
    ] as const) {
      const p = await svc.create(principal, { ...baseCreate, kind, baseUrl, credential: 'k' });
      await expect(svc.acknowledgeTermsRisk(principal, p.id)).rejects.toBeInstanceOf(
        UnprocessableEntityException,
      );
      expect(rows.get(p.id)!.termsRiskAcknowledgedAt).toBeNull();
    }
  });

  it('a kind change clears it in the same write; a rename, a rotation and a timeout keep it (2.4)', async () => {
    const { svc, sub, rows } = await setup();
    const at = (await svc.acknowledgeTermsRisk(principal, sub.id)).termsRiskAcknowledgedAt;
    expect(at).not.toBeNull();

    await svc.update(principal, sub.id, { name: 'renamed' });
    await svc.update(principal, sub.id, { credential: 'rotated' });
    await svc.update(principal, sub.id, { firstByteTimeoutMs: 90_000 });
    await svc.update(principal, sub.id, { kind: 'subscription' }); // the same kind is no change
    expect(rows.get(sub.id)!.termsRiskAcknowledgedAt).toEqual(at);

    const moved = await svc.update(principal, sub.id, { kind: 'api_key' });
    expect(moved.termsRiskAcknowledgedAt).toBeNull();
    const back = await svc.update(principal, sub.id, { kind: 'subscription' });
    expect(back.termsRiskAcknowledgedAt).toBeNull();
  });
});

describe('ProvidersService — billing mode (stop-pricing-subscriptions D13)', () => {
  const CUSTOM_URL = 'https://1.1.1.1/v1';

  /** A fake port whose model-own-price clear is observable, and whose `update` calls are counted. */
  function billingSetup() {
    const made = makePort();
    const clearPricing = jest.fn((): Promise<void> => Promise.resolve());
    const models = made.port.models as unknown as { clearPricingForProvider: typeof clearPricing };
    models.clearPricingForProvider = clearPricing;
    const update = jest.fn(made.port.providers.update.bind(made.port.providers));
    const resetting = jest.fn(made.port.providers.updateResettingHealth.bind(made.port.providers));
    const findById = jest.fn(made.port.providers.findById.bind(made.port.providers));
    const providers = made.port.providers as unknown as {
      update: typeof update;
      updateResettingHealth: typeof resetting;
      findById: typeof findById;
    };
    providers.update = update;
    providers.updateResettingHealth = resetting;
    providers.findById = findById;
    const svc = mkProvidersService(made.port, factory(), runtime('selfhosted'));
    return { ...made, svc, clearPricing, update, resetting, findById };
  }

  describe('create', () => {
    it('stores and returns each billing mode on a custom provider; none given reads per_token', async () => {
      const { svc, rows } = billingSetup();
      for (const mode of ['per_token', 'flat_rate', 'free'] as const) {
        const p = await svc.create(principal, {
          ...baseCreate,
          kind: 'custom',
          baseUrl: CUSTOM_URL,
          credential: 'k',
          billingMode: mode,
        });
        expect(p.billingMode).toBe(mode);
        expect(rows.get(p.id)!.billingMode).toBe(mode);
        expect((await svc.get(principal, p.id)).billingMode).toBe(mode);
      }
      const bare = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      expect(bare.billingMode).toBe('per_token');
    });

    it.each([
      ['api_key', CUSTOM_URL],
      ['subscription', CUSTOM_URL],
      ['local', 'http://127.0.0.1:11434/v1'],
    ] as const)(
      'refuses flat_rate and free on a %s provider with a 422 that names the kind, and writes nothing',
      async (kind, baseUrl) => {
        const { svc, rows } = billingSetup();
        for (const mode of ['flat_rate', 'free'] as const) {
          const attempt = svc.create(principal, {
            ...baseCreate,
            kind,
            baseUrl,
            credential: 'k',
            billingMode: mode,
          });
          await expect(attempt).rejects.toBeInstanceOf(UnprocessableEntityException);
          await expect(attempt).rejects.toThrow(new RegExp(`a ${kind} provider`));
        }
        expect(rows.size).toBe(0);
      },
    );

    it('accepts per_token on every kind', async () => {
      const { svc } = billingSetup();
      for (const [kind, baseUrl] of [
        ['api_key', CUSTOM_URL],
        ['subscription', CUSTOM_URL],
        ['custom', CUSTOM_URL],
        ['local', 'http://127.0.0.1:11434/v1'],
      ] as const) {
        const p = await svc.create(principal, {
          ...baseCreate,
          kind,
          baseUrl,
          credential: 'k',
          billingMode: 'per_token',
        });
        expect(p.billingMode).toBe('per_token');
      }
    });

    it('refuses before the SSRF gate runs, so a refused request costs no address lookup', async () => {
      const { svc } = billingSetup();
      const gate = jest.spyOn(baseUrlGate, 'normalizeAndGateBaseUrl');
      await expect(
        svc.create(principal, {
          ...baseCreate,
          kind: 'api_key',
          baseUrl: CUSTOM_URL,
          credential: 'k',
          billingMode: 'flat_rate',
        }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(gate).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('sets and changes the mode on a custom provider; an update that omits it preserves it', async () => {
      const { svc, rows } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      expect((await svc.update(principal, p.id, { billingMode: 'flat_rate' })).billingMode).toBe(
        'flat_rate',
      );
      expect((await svc.update(principal, p.id, { name: 'renamed' })).billingMode).toBe(
        'flat_rate',
      );
      expect(rows.get(p.id)!.billingMode).toBe('flat_rate');
      expect((await svc.update(principal, p.id, { billingMode: 'free' })).billingMode).toBe('free');
      expect((await svc.update(principal, p.id, { billingMode: 'per_token' })).billingMode).toBe(
        'per_token',
      );
    });

    it.each(['api_key', 'subscription'] as const)(
      'refuses flat_rate on a stored %s provider (the resulting kind), and writes nothing',
      async (kind) => {
        const { svc, rows, update, resetting } = billingSetup();
        const p = await svc.create(principal, {
          ...baseCreate,
          kind,
          baseUrl: CUSTOM_URL,
          credential: 'k',
        });
        const attempt = svc.update(principal, p.id, { billingMode: 'flat_rate' });
        await expect(attempt).rejects.toBeInstanceOf(UnprocessableEntityException);
        await expect(attempt).rejects.toThrow(new RegExp(`a ${kind} provider`));
        expect(rows.get(p.id)!.billingMode).toBe('per_token');
        expect(update).not.toHaveBeenCalled();
        expect(resetting).not.toHaveBeenCalled();
      },
    );

    it('judges the RESULTING kind: a patch that moves a provider to custom may set a mode, one that moves it away may not', async () => {
      const { svc, rows } = billingSetup();
      const keyed = await svc.create(principal, {
        ...baseCreate,
        kind: 'api_key',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      // api_key -> custom with a mode in the same patch: the resulting kind is custom.
      const moved = await svc.update(principal, keyed.id, {
        kind: 'custom',
        billingMode: 'flat_rate',
      });
      expect(moved.kind).toBe('custom');
      expect(moved.billingMode).toBe('flat_rate');
      // custom -> api_key carrying a non-default mode: refused, and the stored row is untouched.
      await expect(
        svc.update(principal, keyed.id, { kind: 'api_key', billingMode: 'free' }),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(rows.get(keyed.id)!.kind).toBe('custom');
      expect(rows.get(keyed.id)!.billingMode).toBe('flat_rate');
      // custom -> api_key carrying per_token is accepted (per_token is valid on every kind).
      const back = await svc.update(principal, keyed.id, {
        kind: 'api_key',
        billingMode: 'per_token',
      });
      expect(back.kind).toBe('api_key');
      expect(back.billingMode).toBe('per_token');
    });

    it.each([
      ['flat_rate', 'api_key'],
      ['free', 'api_key'],
      ['flat_rate', 'subscription'],
      ['free', 'subscription'],
    ] as const)(
      'a kind change away from custom resets %s to per_token in the same provider write (to %s), and clears model prices',
      async (mode, to) => {
        const { svc, rows, clearPricing, update, resetting } = billingSetup();
        const p = await svc.create(principal, {
          ...baseCreate,
          kind: 'custom',
          baseUrl: CUSTOM_URL,
          credential: 'k',
          billingMode: mode,
        });
        update.mockClear();
        resetting.mockClear();
        const moved = await svc.update(principal, p.id, { kind: to });
        expect(moved.billingMode).toBe('per_token');
        expect(rows.get(p.id)!.billingMode).toBe('per_token');
        // ONE provider write carried both the kind and the reset (no window with a mode on a kind
        // that cannot hold one), and the models' own prices cleared beside it.
        const writes = [...update.mock.calls, ...resetting.mock.calls];
        expect(writes).toHaveLength(1);
        expect(writes[0]![2]).toMatchObject({ kind: to, billingMode: 'per_token' });
        expect(clearPricing).toHaveBeenCalledTimes(1);
      },
    );

    it('custom -> local also resets the mode (a local provider is free by its kind, never by a mode)', async () => {
      const { svc } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      const moved = await svc.update(principal, p.id, {
        kind: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
      });
      expect(moved.kind).toBe('local');
      expect(moved.billingMode).toBe('per_token');
    });

    it('a change that stays within custom keeps the mode, and a kind change away from custom resets it', async () => {
      const { svc, update } = billingSetup();
      const flat = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      expect((await svc.update(principal, flat.id, { kind: 'custom' })).billingMode).toBe(
        'flat_rate',
      );
      const plain = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      update.mockClear();
      await svc.update(principal, plain.id, { kind: 'api_key' });
      // Stated even though the row read as per_token: the write never depends on a read that two
      // overlapping PATCHes can both have made before either wrote (see the next case).
      expect(update.mock.calls[0]![2]).toMatchObject({ kind: 'api_key', billingMode: 'per_token' });
      // ...and a plain rename names neither kind nor mode, so it writes NO mode: a stray value the
      // row may hold is inert (the resolver reads the mode for `custom` only) and the next move to
      // custom overwrites it. Writing `per_token` here would overwrite a mode a concurrent PATCH
      // just committed.
      update.mockClear();
      const renamed = await svc.update(principal, plain.id, { name: 'renamed' });
      expect(update.mock.calls[0]![2]).not.toHaveProperty('billingMode');
      expect(renamed.billingMode).toBe('per_token'); // the safe shape: an api_key provider is always per_token
    });

    it.each(['api_key', 'subscription', 'local'] as const)(
      'a rename that read a %s row cannot overwrite the flat_rate a concurrent PATCH just committed',
      async (startKind) => {
        const { svc, rows, findById, update, resetting } = billingSetup();
        const p = await svc.create(principal, {
          ...baseCreate,
          kind: startKind,
          baseUrl: startKind === 'local' ? 'http://127.0.0.1:11434/v1' : CUSTOM_URL,
          credential: 'k',
        });
        // P1 reads the row as NOT custom, then P2 moves it to custom/flat_rate and commits. The
        // PATCH names the kind it moved from, so the endpoint stays what that kind allows.
        const stale = { ...rows.get(p.id)! };
        expect(stale.kind).toBe(startKind);
        await svc.update(principal, p.id, {
          kind: 'custom',
          billingMode: 'flat_rate',
          ...(startKind === 'local' ? { baseUrl: CUSTOM_URL } : {}),
        });
        expect(rows.get(p.id)).toMatchObject({ kind: 'custom', billingMode: 'flat_rate' });
        // P1 (a name-only rename) now writes from its stale read. It names neither kind nor mode,
        // so it must not write a mode: the owner's Flat-rate choice survives.
        findById.mockResolvedValueOnce(stale);
        update.mockClear();
        resetting.mockClear();
        const renamed = await svc.update(principal, p.id, { name: 'renamed' });
        const writes = [...update.mock.calls, ...resetting.mock.calls];
        expect(writes).toHaveLength(1);
        expect(writes[0]![2]).not.toHaveProperty('billingMode');
        expect(renamed.billingMode).toBe('flat_rate');
        expect(rows.get(p.id)!.billingMode).toBe('flat_rate');
      },
    );

    it('a patch naming neither kind nor billingMode writes NO mode, so it cannot overwrite one a concurrent PATCH just set', async () => {
      const { svc, rows, findById, update, resetting } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      // P1 reads the row as custom/per_token, then P2 sets flat_rate on it and commits.
      const stale = { ...rows.get(p.id)! };
      await svc.update(principal, p.id, { billingMode: 'flat_rate' });
      expect(rows.get(p.id)!.billingMode).toBe('flat_rate');
      // P1 (a name-only rename) now writes from its stale read. It names neither kind nor mode,
      // so it must not write a mode: the owner's Flat-rate choice survives.
      findById.mockResolvedValueOnce(stale);
      update.mockClear();
      resetting.mockClear();
      const renamed = await svc.update(principal, p.id, { name: 'renamed' });
      const writes = [...update.mock.calls, ...resetting.mock.calls];
      expect(writes).toHaveLength(1);
      expect(writes[0]![2]).not.toHaveProperty('billingMode');
      expect(renamed.billingMode).toBe('flat_rate');
      expect(rows.get(p.id)!.billingMode).toBe('flat_rate');
    });

    it('a failed model-price clear rolls the kind change back: no committed kind beside a stale price', async () => {
      // The provider update and the required model-price clear ride ONE transaction. The unit
      // fake does not roll back, so this asserts the coupling: the clear runs INSIDE the same
      // transaction-bound port as the write, so a throw there aborts both in production. The e2e
      // proves the rollback itself.
      const { svc, clearPricing } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      clearPricing.mockRejectedValueOnce(new Error('db down'));
      await expect(svc.update(principal, p.id, { kind: 'api_key' })).rejects.toThrow('db down');
    });

    it('custom -> local KEEPS the models own prices (a local provider honors a model-own price)', async () => {
      const { svc, clearPricing } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      clearPricing.mockClear();
      const moved = await svc.update(principal, p.id, {
        kind: 'local',
        baseUrl: 'http://127.0.0.1:11434/v1',
      });
      expect(moved.kind).toBe('local');
      expect(moved.billingMode).toBe('per_token');
      expect(clearPricing).not.toHaveBeenCalled();
    });

    it('two overlapping PATCHes (a mode set, a kind change) that both read the row first cannot leave flat_rate on a non-custom row', async () => {
      const { svc, rows, findById } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      const stale = { ...rows.get(p.id)! }; // custom / per_token: what BOTH requests read
      // P1 commits first: the provider becomes flat-rate.
      await svc.update(principal, p.id, { billingMode: 'flat_rate' });
      expect(rows.get(p.id)!.billingMode).toBe('flat_rate');
      // P2 read the row BEFORE P1 wrote, so its read still says custom / per_token. Its write must
      // not rest on that read: the row ends api_key / per_token, not api_key / flat_rate.
      findById.mockResolvedValueOnce(stale);
      await svc.update(principal, p.id, { kind: 'api_key' });
      expect(rows.get(p.id)).toMatchObject({ kind: 'api_key', billingMode: 'per_token' });
    });

    it('a stray mode on a row that is not custom reads per_token, and a move back to custom does not revive it', async () => {
      const { svc, rows } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'api_key',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      // The state two overlapping PATCHes could once leave behind: a mode on an api_key row.
      rows.set(p.id, { ...rows.get(p.id)!, billingMode: 'flat_rate' });
      expect((await svc.get(principal, p.id)).billingMode).toBe('per_token');
      expect((await svc.list(principal))[0]!.billingMode).toBe('per_token');
      // PATCH {kind: 'custom'} that states no mode starts at per_token: the stray never carries over.
      const moved = await svc.update(principal, p.id, { kind: 'custom' });
      expect(moved.billingMode).toBe('per_token');
      expect(rows.get(p.id)!.billingMode).toBe('per_token');
      // A move to custom that states a mode takes it.
      rows.set(p.id, { ...rows.get(p.id)!, kind: 'api_key', billingMode: 'flat_rate' });
      const stated = await svc.update(principal, p.id, { kind: 'custom', billingMode: 'free' });
      expect(stated.billingMode).toBe('free');
    });

    it('moving a provider back to custom starts at per_token: a mode never outlives its kind', async () => {
      const { svc } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
        billingMode: 'flat_rate',
      });
      await svc.update(principal, p.id, { kind: 'api_key' });
      expect((await svc.update(principal, p.id, { kind: 'custom' })).billingMode).toBe('per_token');
    });
  });

  describe('the safe provider shape', () => {
    it('reports a stored value the resolver would not recognise as per_token, never a fourth state', async () => {
      const { svc, rows } = billingSetup();
      const p = await svc.create(principal, {
        ...baseCreate,
        kind: 'custom',
        baseUrl: CUSTOM_URL,
        credential: 'k',
      });
      rows.set(p.id, { ...rows.get(p.id)!, billingMode: 'bogus' });
      expect((await svc.get(principal, p.id)).billingMode).toBe('per_token');
      rows.set(p.id, { ...rows.get(p.id)!, billingMode: 'FLAT_RATE' });
      expect((await svc.get(principal, p.id)).billingMode).toBe('per_token');
      expect((await svc.list(principal))[0]!.billingMode).toBe('per_token');
    });
  });

  describe('the models read resolves each price under the provider mode', () => {
    const provider = (over: Record<string, unknown>) => ({
      id: 'p-cu',
      ownerUserId: 'u1',
      orgId: null,
      name: 'Custom',
      kind: 'custom',
      protocol: 'openai_compatible',
      baseUrl: 'https://1.1.1.1/v1',
      encryptedCredentials: null,
      status: 'ok',
      billingMode: 'per_token',
      oauthPreset: null,
      credentialExpiresAt: null,
      credentialError: null,
      createdAt: new Date(),
      ...over,
    });
    const model = (id: string, over: Record<string, unknown> = {}) => ({
      id,
      providerId: 'p-cu',
      externalModelId: id,
      displayName: null,
      isFree: false,
      inputPricePer1m: null,
      outputPricePer1m: null,
      listedInputPricePer1m: 7,
      listedOutputPricePer1m: 9,
      listedIsFree: false,
      listedPriceCapturedAt: new Date('2026-07-19T00:00:00Z'),
      listedSupportsTools: null,
      listedSupportsVision: null,
      listedSupportsReasoning: null,
      listedContextWindow: null,
      listedCapabilitiesCapturedAt: null,
      variant: null,
      lastSyncedAt: null,
      ...over,
    });
    const svcFor = (p: ReturnType<typeof provider>, models: ReturnType<typeof model>[]) => {
      const port = {
        providers: { list: () => Promise.resolve([p]), findById: () => Promise.resolve(p) },
        models: { listForPrincipal: () => Promise.resolve(models) },
        pricing: { priceAtMany: () => Promise.resolve([]) },
      } as unknown as PersistencePort;
      return mkProvidersService(port, factory(), runtime('selfhosted'));
    };
    const priceOf = async (mode: string, m: ReturnType<typeof model>, kind = 'custom') =>
      (await svcFor(provider({ kind, billingMode: mode }), [m]).listModels(principal, {}))[0]!
        .effectivePrice;

    it('flat_rate reads included for every model, including one a later sync adds, with no per-model action', async () => {
      const svc = svcFor(provider({ billingMode: 'flat_rate' }), [
        model('first'),
        model('added-by-a-later-sync', {
          listedInputPricePer1m: null,
          listedOutputPricePer1m: null,
        }),
      ]);
      const out = await svc.listModels(principal, {});
      expect(out).toHaveLength(2);
      for (const m of out) {
        expect(m.effectivePrice).toEqual({
          inputPricePer1m: 0,
          outputPricePer1m: 0,
          cacheReadPricePer1m: 0,
          cacheWritePricePer1m: 0,
          cacheWrite1hPricePer1m: 0,
          cacheWrite1hBasis: null,
          isFree: false,
          source: 'included',
          estimated: false,
        });
      }
      // The captured listed claim stays the channel's own claim, never the model's price.
      expect(out[0]!.listedPrice).toMatchObject({ inputPricePer1m: 7, outputPricePer1m: 9 });
    });

    it('a plan model states no batch price, whatever batch pair the catalog holds, and a per_token one still does (provider-management)', async () => {
      // A catalog row WITH a batch pair for the model the provider serves: the batch resolution
      // never reads the billing mode (D13), so without the service's own nulling a flat-rate custom
      // model would still carry it beside its included synchronous price.
      const batchRow = {
        id: 'v-gpt-4o',
        modelKey: 'openai:gpt-4o',
        inputPricePer1m: 2.5,
        outputPricePer1m: 10,
        cacheReadPricePer1m: 1.25,
        cacheWritePricePer1m: null,
        cacheWrite1hPricePer1m: null,
        isFree: false,
        batchInputPricePer1m: 1.25,
        batchOutputPricePer1m: 5,
        batchCacheReadPricePer1m: null,
        batchCacheWritePricePer1m: null,
        batchCacheWrite1hPricePer1m: null,
        source: 'bundled',
        validFrom: new Date('2026-07-01T00:00:00Z'),
        createdAt: new Date('2026-07-01T00:00:00Z'),
      };
      const batchSvc = (p: ReturnType<typeof provider>, m: ReturnType<typeof model>) =>
        mkProvidersService(
          {
            providers: { list: () => Promise.resolve([p]), findById: () => Promise.resolve(p) },
            models: { listForPrincipal: () => Promise.resolve([m]) },
            pricing: {
              priceAtMany: (keys: string[]) =>
                Promise.resolve(keys.includes(batchRow.modelKey) ? [batchRow] : []),
            },
          } as unknown as PersistencePort,
          factory(),
          runtime('selfhosted'),
        );
      const read = async (over: Record<string, unknown>, m: ReturnType<typeof model>) =>
        (
          await batchSvc(provider({ baseUrl: 'https://api.openai.com/v1', ...over }), m).listModels(
            principal,
            {},
          )
        )[0]!;
      const catalogModel = model('gpt-4o', {
        listedInputPricePer1m: null,
        listedOutputPricePer1m: null,
      });
      // The control: a per_token custom provider keeps the catalog batch pair, so the fixture does
      // reach a non-null batch price (a null below is the nulling's doing, not a broken fixture).
      const control = await read({ billingMode: 'per_token' }, catalogModel);
      expect(control.effectivePrice).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 });
      expect(control.batchEffectivePrice).toMatchObject({ inputPricePer1m: 1.25 });
      // flat_rate: included synchronously, no batch price.
      const flat = await read({ billingMode: 'flat_rate' }, catalogModel);
      expect(flat.effectivePrice).toMatchObject({ source: 'included' });
      expect(flat.batchEffectivePrice).toBeNull();
      // A subscription is null by the resolver's own batch rung.
      const sub = await read({ kind: 'subscription', billingMode: 'per_token' }, catalogModel);
      expect(sub.effectivePrice).toMatchObject({ source: 'included' });
      expect(sub.batchEffectivePrice).toBeNull();
      // A flat-rate model with its OWN price keeps that statement and what batch resolution found.
      const own = await read(
        { billingMode: 'flat_rate' },
        model('gpt-4o', { inputPricePer1m: 1.5, outputPricePer1m: 3 }),
      );
      expect(own.effectivePrice).toMatchObject({ source: 'model' });
      expect(own.batchEffectivePrice).toMatchObject({ inputPricePer1m: 1.25 });
    });

    it('free reads as the provider-free zero and matches ?isFree, which a flat_rate provider does not', async () => {
      expect(await priceOf('free', model('m'))).toMatchObject({
        inputPricePer1m: 0,
        outputPricePer1m: 0,
        isFree: true,
        source: 'provider',
        estimated: false,
      });
      const free = svcFor(provider({ billingMode: 'free' }), [model('m')]);
      expect(await free.listModels(principal, { isFree: true })).toHaveLength(1);
      const flat = svcFor(provider({ billingMode: 'flat_rate' }), [model('m')]);
      expect(await flat.listModels(principal, { isFree: true })).toHaveLength(0);
      expect(await flat.listModels(principal, { isFree: false })).toHaveLength(1);
    });

    it('a model with its own price or its Free tick keeps it under either mode, and a sibling still follows the mode', async () => {
      for (const mode of ['flat_rate', 'free']) {
        const svc = svcFor(provider({ billingMode: mode }), [
          model('own', { inputPricePer1m: 1.5, outputPricePer1m: 3 }),
          model('ticked', { isFree: true, inputPricePer1m: 0, outputPricePer1m: 0 }),
          model('sibling'),
        ]);
        const out = await svc.listModels(principal, {});
        expect(out.find((m) => m.id === 'own')!.effectivePrice).toMatchObject({
          inputPricePer1m: 1.5,
          outputPricePer1m: 3,
          source: 'model',
        });
        expect(out.find((m) => m.id === 'ticked')!.effectivePrice).toMatchObject({
          isFree: true,
          source: 'model',
        });
        expect(out.find((m) => m.id === 'sibling')!.effectivePrice).toMatchObject({
          source: mode === 'flat_rate' ? 'included' : 'provider',
        });
      }
    });

    it('flipping back to per_token restores each model price state; no model row is touched by a mode', async () => {
      const own = model('own', { inputPricePer1m: 1.5, outputPricePer1m: 3 });
      const listedOnly = model('listed');
      const bare = model('bare', { listedInputPricePer1m: null, listedOutputPricePer1m: null });
      // A model's own price is its own statement: the mode never changes it, either way.
      expect(await priceOf('per_token', own)).toMatchObject({
        source: 'model',
        inputPricePer1m: 1.5,
      });
      expect(await priceOf('flat_rate', own)).toMatchObject({
        source: 'model',
        inputPricePer1m: 1.5,
      });
      expect(await priceOf('per_token', own)).toMatchObject({
        source: 'model',
        inputPricePer1m: 1.5,
      });
      // A model with only a listed estimate: the estimate, then included, then the estimate again.
      const estimate = { source: 'listed', inputPricePer1m: 7, estimated: true };
      expect(await priceOf('per_token', listedOnly)).toMatchObject(estimate);
      expect(await priceOf('flat_rate', listedOnly)).toMatchObject({ source: 'included' });
      expect(await priceOf('free', listedOnly)).toMatchObject({ source: 'provider' });
      expect(await priceOf('per_token', listedOnly)).toMatchObject(estimate);
      // A model with nothing at all: absent, then included, then absent again.
      expect(await priceOf('per_token', bare)).toBeNull();
      expect(await priceOf('flat_rate', bare)).toMatchObject({ source: 'included' });
      expect(await priceOf('per_token', bare)).toBeNull();
      // No row was rewritten by any of it: the inputs are the very same objects, unmodified.
      expect(own).toMatchObject({ inputPricePer1m: 1.5, outputPricePer1m: 3, isFree: false });
      expect(listedOnly).toMatchObject({ inputPricePer1m: null, listedInputPricePer1m: 7 });
    });

    it('a mode on a provider that is not custom is never read (a stored value cannot make an api_key or local provider free or included)', async () => {
      // The model carries a listed estimate, so a price that ignored the mode is `listed` (api_key)
      // and the kind's own rule is `local`: a stored `free` / `flat_rate` changes neither.
      for (const [kind, expected] of [
        ['api_key', { source: 'listed', inputPricePer1m: 7, isFree: false }],
        ['local', { source: 'local', isFree: true }],
      ] as const) {
        for (const billingMode of ['free', 'flat_rate']) {
          expect(await priceOf(billingMode, model('m'), kind)).toMatchObject(expected);
        }
      }
    });

    it('the PATCH /models pricing response resolves under the mode too, and the own price wins', async () => {
      const p = provider({ billingMode: 'flat_rate' });
      const m = model('own');
      const updated = { ...m, inputPricePer1m: 2, outputPricePer1m: 4 };
      const port = {
        providers: { findById: () => Promise.resolve(p) },
        models: {
          findById: () => Promise.resolve(m),
          update: () => Promise.resolve(updated),
          listForPrincipal: () => Promise.resolve([updated]),
        },
        pricing: { priceAt: () => Promise.resolve(null) },
      } as unknown as PersistencePort;
      const svc = mkProvidersService(port, factory(), runtime('selfhosted'));
      const out = await svc.updateModelPricing(principal, 'own', {
        inputPricePer1m: 2,
        outputPricePer1m: 4,
      });
      expect(out.effectivePrice).toMatchObject({ source: 'model', inputPricePer1m: 2 });
      // A model with no own price on the same provider reads included on this path as well.
      const bare = { ...m, inputPricePer1m: null, outputPricePer1m: null, isFree: false };
      const port2 = {
        providers: { findById: () => Promise.resolve(p) },
        models: {
          findById: () => Promise.resolve(m),
          update: () => Promise.resolve(bare),
          listForPrincipal: () => Promise.resolve([bare]),
        },
        pricing: { priceAt: () => Promise.resolve(null) },
      } as unknown as PersistencePort;
      const svc2 = mkProvidersService(port2, factory(), runtime('selfhosted'));
      const cleared = await svc2.updateModelPricing(principal, 'own', {
        inputPricePer1m: 0,
        outputPricePer1m: 0,
      });
      expect(cleared.effectivePrice).toMatchObject({ source: 'included' });
    });
  });
});

// stop-pricing-subscriptions (provider-management, task 3.2): a subscription model carries the
// included zero on `/api/models`, never a catalog, native-family or captured-listing figure, and a
// price cannot be set on it. The fixtures hold EVERY source a price could have come from before this
// change at once (a catalog row with a batch pair, a native-family row, a captured listing and a
// stale model-own price), so a zero that came from "nothing resolved" cannot pass.
describe('ProvidersService — a subscription model carries the included price (stop-pricing-subscriptions)', () => {
  const CATALOG_KEY = 'openai:gpt-4o';
  const catalogRow = {
    id: 'v-gpt-4o',
    modelKey: CATALOG_KEY,
    inputPricePer1m: 2.5,
    outputPricePer1m: 10,
    cacheReadPricePer1m: 1.25,
    cacheWritePricePer1m: 3.75,
    cacheWrite1hPricePer1m: null,
    contextWindow: 128_000,
    supportsTools: true,
    supportsVision: false,
    supportsReasoning: null,
    isFree: false,
    batchInputPricePer1m: 1.25,
    batchOutputPricePer1m: 5,
    batchCacheReadPricePer1m: null,
    batchCacheWritePricePer1m: null,
    batchCacheWrite1hPricePer1m: null,
    source: 'bundled',
    validFrom: new Date('2026-07-01T00:00:00Z'),
    createdAt: new Date('2026-07-01T00:00:00Z'),
  };
  const provider = (over: Record<string, unknown> = {}) => ({
    id: 'p-sub',
    ownerUserId: 'u1',
    orgId: null,
    name: 'Plan',
    kind: 'subscription',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.openai.com/v1',
    encryptedCredentials: null,
    status: 'ok',
    billingMode: 'per_token',
    oauthPreset: null,
    credentialExpiresAt: null,
    credentialError: null,
    createdAt: new Date(),
    ...over,
  });
  const model = (id: string, over: Record<string, unknown> = {}) => ({
    id: `m-${id}`,
    providerId: 'p-sub',
    externalModelId: id,
    displayName: null,
    isFree: false,
    inputPricePer1m: null,
    outputPricePer1m: null,
    listedInputPricePer1m: 7,
    listedOutputPricePer1m: 9,
    listedIsFree: false,
    listedPriceCapturedAt: new Date('2026-07-19T00:00:00Z'),
    listedSupportsTools: null,
    listedSupportsVision: null,
    listedSupportsReasoning: null,
    listedContextWindow: null,
    listedCapabilitiesCapturedAt: null,
    variant: null,
    lastSyncedAt: null,
    ...over,
  });
  const svcFor = (providers: ReturnType<typeof provider>[], models: ReturnType<typeof model>[]) =>
    mkProvidersService(
      {
        providers: {
          list: () => Promise.resolve(providers),
          findById: (_p: unknown, id: string) =>
            Promise.resolve(providers.find((p) => p.id === id) ?? null),
        },
        models: { listForPrincipal: () => Promise.resolve(models) },
        pricing: {
          priceAtMany: (keys: string[]) =>
            Promise.resolve(keys.includes(CATALOG_KEY) ? [catalogRow] : []),
        },
      } as unknown as PersistencePort,
      factory(),
      runtime('selfhosted'),
    );
  const INCLUDED = {
    inputPricePer1m: 0,
    outputPricePer1m: 0,
    cacheReadPricePer1m: 0,
    cacheWritePricePer1m: 0,
    cacheWrite1hPricePer1m: 0,
    cacheWrite1hBasis: null,
    isFree: false,
    source: 'included',
    estimated: false,
  };

  it('reads the included zero, with zero cache rates and no batch price, beside a catalog row, a captured listing and a stale own price', async () => {
    const out = await svcFor(
      [provider()],
      [
        model('gpt-4o'), // exact catalog row (2.5 / 10, batch 1.25 / 5) AND a captured listing (7 / 9)
        model('stale-own', { inputPricePer1m: 11, outputPricePer1m: 12 }), // restored own price
        model('listed-only'), // no catalog row, a captured listing
      ],
    ).listModels(principal, {});
    expect(out).toHaveLength(3);
    for (const m of out) {
      expect(m.effectivePrice).toEqual(INCLUDED);
      expect(m.batchEffectivePrice).toBeNull();
    }
    // The captured listing stays the channel's own claim and is never the model's price.
    expect(out[0]!.listedPrice).toMatchObject({ inputPricePer1m: 7, outputPricePer1m: 9 });
    // The catalog still DESCRIBES the model (capabilities and context window), only the price left it.
    expect(out[0]).toMatchObject({ contextWindow: 128_000, supportsTools: true });
    // The control: the same rows on an api_key provider are priced from the catalog, with a batch pair.
    const control = (
      await svcFor([provider({ kind: 'api_key' })], [model('gpt-4o')]).listModels(principal, {})
    )[0]!;
    expect(control.effectivePrice).toMatchObject({ source: 'bundled', inputPricePer1m: 2.5 });
    expect(control.batchEffectivePrice).toMatchObject({ inputPricePer1m: 1.25 });
  });

  it('?isFree=true never matches an included model and does match a model of a free-billed provider', async () => {
    const plan = provider({ id: 'p-sub' });
    const free = provider({ id: 'p-free', kind: 'custom', billingMode: 'free' });
    const flat = provider({ id: 'p-flat', kind: 'custom', billingMode: 'flat_rate' });
    const all = [
      model('on-plan'),
      model('on-free', { providerId: 'p-free' }),
      model('on-flat', { providerId: 'p-flat' }),
    ];
    const svc = svcFor([plan, free, flat], all);
    const free1 = await svc.listModels(principal, { isFree: true });
    expect(free1.map((m) => m.externalModelId)).toEqual(['on-free']);
    expect(free1[0]!.effectivePrice).toMatchObject({ source: 'provider', isFree: true });
    // The other side of the filter: plan models are the not-free ones, never dropped from it.
    const notFree = await svc.listModels(principal, { isFree: false });
    expect(notFree.map((m) => m.externalModelId).sort()).toEqual(['on-flat', 'on-plan']);
    for (const m of notFree) expect(m.effectivePrice).toMatchObject({ source: 'included' });
  });

  it("a custom provider's own Free tick and per-model price are unchanged, and still match as before", async () => {
    // Default (per_token) mode: the explicit per-model statement is what it always was.
    const custom = provider({ id: 'p-cu', kind: 'custom', baseUrl: 'https://1.1.1.1/v1' });
    const svc = svcFor(
      [custom],
      [
        model('ticked', {
          providerId: 'p-cu',
          isFree: true,
          inputPricePer1m: 0,
          outputPricePer1m: 0,
        }),
        model('priced', { providerId: 'p-cu', inputPricePer1m: 1.5, outputPricePer1m: 3 }),
      ],
    );
    const out = await svc.listModels(principal, {});
    expect(out.find((m) => m.externalModelId === 'ticked')!.effectivePrice).toMatchObject({
      source: 'model',
      isFree: true,
    });
    expect(out.find((m) => m.externalModelId === 'priced')!.effectivePrice).toMatchObject({
      source: 'model',
      inputPricePer1m: 1.5,
      outputPricePer1m: 3,
      isFree: false,
    });
    expect(
      (await svc.listModels(principal, { isFree: true })).map((m) => m.externalModelId),
    ).toEqual(['ticked']);
  });

  describe('a price cannot be set on a plan model', () => {
    const setup = (kind: string) => {
      const p = provider({ kind, baseUrl: 'https://1.1.1.1/v1' });
      const update = jest.fn(() => Promise.resolve(null));
      const svc = mkProvidersService(
        {
          providers: { findById: () => Promise.resolve(p) },
          models: { findById: () => Promise.resolve(model('m1')), update },
          pricing: { priceAt: () => Promise.resolve(null) },
        } as unknown as PersistencePort,
        factory(),
        runtime('selfhosted'),
      );
      return { svc, update };
    };
    const body = { inputPricePer1m: 1, outputPricePer1m: 2 };

    it('a subscription model refuses a price and a Free tick with a 422 that says why, and writes nothing', async () => {
      const { svc, update } = setup('subscription');
      for (const dto of [body, { isFree: true }]) {
        const err = await svc.updateModelPricing(principal, 'm-m1', dto).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(UnprocessableEntityException);
        const message = (err as UnprocessableEntityException).message;
        // It names the plan, and does not tell the owner the price "comes from the catalog".
        expect(message).toMatch(/subscription model has no per-token price/);
        expect(message).toMatch(/included with the plan/);
        expect(message).not.toMatch(/catalog/);
      }
      expect(update).not.toHaveBeenCalled();
    });

    it('an api_key model still says its price comes from the catalog, and writes nothing', async () => {
      const { svc, update } = setup('api_key');
      const err = await svc.updateModelPricing(principal, 'm-m1', body).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UnprocessableEntityException);
      expect((err as UnprocessableEntityException).message).toMatch(
        /known-provider prices come from the catalog/,
      );
      expect(update).not.toHaveBeenCalled();
    });
  });
});

// add-reasoning-effort-mapping (provider-management): the owner states a model's supported
// reasoning-effort levels through the same PATCH, on a model of ANY provider kind.
describe('ProvidersService — owner reasoning-effort levels (add-reasoning-effort-mapping)', () => {
  const provider = (over: Record<string, unknown> = {}) => ({
    id: 'p-eff',
    ownerUserId: 'u1',
    orgId: null,
    name: 'P',
    kind: 'custom',
    protocol: 'openai_compatible',
    baseUrl: 'https://1.1.1.1/v1',
    encryptedCredentials: null,
    status: 'ok',
    billingMode: 'per_token',
    oauthPreset: null,
    credentialExpiresAt: null,
    credentialError: null,
    createdAt: new Date(),
    ...over,
  });
  const model = (id: string, over: Record<string, unknown> = {}) => ({
    id: `m-${id}`,
    providerId: 'p-eff',
    externalModelId: id,
    displayName: null,
    isFree: false,
    inputPricePer1m: null,
    outputPricePer1m: null,
    listedInputPricePer1m: null,
    listedOutputPricePer1m: null,
    listedIsFree: null,
    listedPriceCapturedAt: null,
    listedSupportsTools: null,
    listedSupportsVision: null,
    listedSupportsReasoning: null,
    listedContextWindow: null,
    listedCapabilitiesCapturedAt: null,
    variant: null,
    lastSyncedAt: null,
    unlistedSince: null,
    ownerReasoningEfforts: null,
    ...over,
  });
  const setup = (
    kind: string,
    baseUrl: string,
    externalModelId = 'm1',
    siblings: readonly string[] = [],
  ) => {
    const p = provider({ kind, baseUrl });
    const m = model(externalModelId);
    const update = jest.fn((_pr: unknown, _id: string, patch: Record<string, unknown>) =>
      Promise.resolve({ ...m, ...patch }),
    );
    const svc = mkProvidersService(
      {
        providers: { findById: () => Promise.resolve(p) },
        models: {
          findById: () => Promise.resolve(m),
          update,
          listForPrincipal: () =>
            Promise.resolve([
              m,
              ...siblings.map((id) => ({ ...model(id), variant: 'batch' as const })),
            ]),
        },
        pricing: { priceAt: () => Promise.resolve(null) },
      } as unknown as PersistencePort,
      factory(),
      runtime('selfhosted'),
    );
    return { svc, update };
  };

  it('answers with the same batch capability the list reports, which needs the twin', async () => {
    const openrouter = 'https://openrouter.ai/api/v1';
    const alone = setup('api_key', openrouter, 'vendor/x');
    const a = await alone.svc.updateModelPricing(principal, 'x', { reasoningEfforts: ['low'] });
    expect(a.batchCapable).toBe(false);
    const paired = setup('api_key', openrouter, 'vendor/x', ['vendor/x:batch']);
    const b = await paired.svc.updateModelPricing(principal, 'x', { reasoningEfforts: ['low'] });
    expect(b.batchCapable).toBe(true);
  });

  it('sets the levels on an api_key model with no price field, reading source owner', async () => {
    const { svc, update } = setup('api_key', 'https://api.anthropic.com/v1');
    const out = await svc.updateModelPricing(principal, 'm-m1', {
      reasoningEfforts: ['low', 'medium'],
    });
    expect(update).toHaveBeenCalledWith(principal, 'm-m1', {
      ownerReasoningEfforts: ['low', 'medium'],
    });
    expect(out.reasoningEfforts).toEqual(['low', 'medium']);
    expect(out.reasoningEffortsSource).toBe('owner');
  });

  it('sets the levels on a subscription model (no custom/local gate)', async () => {
    const { svc } = setup('subscription', 'https://chatgpt.com/backend-api/codex', 'gpt-6-luna');
    const out = await svc.updateModelPricing(principal, 'm-gpt-6-luna', {
      reasoningEfforts: ['low'],
    });
    expect(out.reasoningEffortsSource).toBe('owner');
  });

  it('clearing with null returns the bundled levels, else none', async () => {
    const bundled = setup('subscription', 'https://chatgpt.com/backend-api/codex', 'gpt-6-luna');
    const a = await bundled.svc.updateModelPricing(principal, 'x', { reasoningEfforts: null });
    expect(bundled.update).toHaveBeenCalledWith(principal, 'x', { ownerReasoningEfforts: null });
    expect(a.reasoningEffortsSource).toBe('bundled');
    expect(a.reasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);

    const unknown = setup('custom', 'https://1.1.1.1/v1', 'mystery');
    const b = await unknown.svc.updateModelPricing(principal, 'x', { reasoningEfforts: null });
    expect(b).not.toHaveProperty('reasoningEfforts');
    expect(b).not.toHaveProperty('reasoningEffortsSource');
  });

  it('an empty list is the owner saying the model takes no effort, distinct from unknown', async () => {
    const { svc } = setup('custom', 'https://1.1.1.1/v1');
    const out = await svc.updateModelPricing(principal, 'x', { reasoningEfforts: [] });
    expect(out.reasoningEfforts).toEqual([]);
    expect(out.reasoningEffortsSource).toBe('owner');
  });

  it('the pricing rules and the plan-model refusal are unchanged without reasoningEfforts', async () => {
    const { svc, update } = setup('subscription', 'https://chatgpt.com/backend-api/codex');
    const err = await svc
      .updateModelPricing(principal, 'x', { inputPricePer1m: 1, outputPricePer1m: 2 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    const empty = await svc.updateModelPricing(principal, 'x', {}).catch((e: unknown) => e);
    expect(empty).toBeInstanceOf(UnprocessableEntityException);
    expect(update).not.toHaveBeenCalled();
  });

  it('a price body sent with reasoningEfforts still passes the custom/local gate and pairs', async () => {
    const { svc, update } = setup('custom', 'https://1.1.1.1/v1');
    await svc.updateModelPricing(principal, 'x', {
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      reasoningEfforts: ['high'],
    });
    expect(update).toHaveBeenCalledWith(principal, 'x', {
      inputPricePer1m: 1,
      outputPricePer1m: 2,
      isFree: false,
      ownerReasoningEfforts: ['high'],
    });
    const api = setup('api_key', 'https://api.openai.com/v1');
    const err = await api.svc
      .updateModelPricing(principal, 'x', {
        inputPricePer1m: 1,
        outputPricePer1m: 2,
        reasoningEfforts: ['high'],
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect(api.update).not.toHaveBeenCalled();
  });

  it('a model absent for the caller is a 404 and writes nothing', async () => {
    const update = jest.fn();
    const svc = mkProvidersService(
      {
        providers: { findById: () => Promise.resolve(null) },
        models: { findById: () => Promise.resolve(null), update },
      } as unknown as PersistencePort,
      factory(),
      runtime('selfhosted'),
    );
    await expect(
      svc.updateModelPricing(principal, 'other-tenants', { reasoningEfforts: ['low'] }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(update).not.toHaveBeenCalled();
  });

  it('lists the resolved levels with their source, and none for an unknown model', async () => {
    const p = provider({ kind: 'subscription', baseUrl: 'https://chatgpt.com/backend-api/codex' });
    const known = model('gpt-6-sol');
    const owned = model('gpt-6-luna', { ownerReasoningEfforts: ['low'] });
    const unknown = model('mystery');
    const svc = mkProvidersService(
      {
        providers: { list: () => Promise.resolve([p]), findById: () => Promise.resolve(p) },
        models: { listForPrincipal: () => Promise.resolve([known, owned, unknown]) },
        pricing: { priceAtMany: () => Promise.resolve([]) },
      } as unknown as PersistencePort,
      factory(),
      runtime('selfhosted'),
    );
    const out = await svc.listModels(principal, {});
    const by = (id: string) => out.find((m) => m.externalModelId === id)!;
    expect(by('gpt-6-sol')).toMatchObject({ reasoningEffortsSource: 'bundled' });
    expect(by('gpt-6-luna')).toMatchObject({
      reasoningEfforts: ['low'],
      reasoningEffortsSource: 'owner',
    });
    expect(by('mystery')).not.toHaveProperty('reasoningEfforts');
  });
});
