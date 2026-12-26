import {
  explicitTierOf,
  listTierAliases,
  resolveRoute,
  resolveBandTarget,
  resolveTarget,
  resolveWorkloadTarget,
  isRouteError,
  ROUTE_ERROR_KINDS,
  DECISION_LAYERS,
  tierAskResolves,
  type EntryMode,
  type RouteDecision,
  type RouteModel,
  type RouteRule,
  type RouteEntry,
  type RouteTier,
  type RoutingSnapshot,
  bandRuleIsScoped,
} from './resolve';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS } from '@polyrouter/shared/server';

const model = (
  id: string,
  providerId: string,
  externalModelId: string,
  variant: string | null = null,
): RouteModel => ({
  id,
  providerId,
  externalModelId,
  variant,
});

/** A refusing tier with no drain hint: what every tier is until an owner opts one in to the
 * batch bridge (add-batch-bridge). The two fields are required on `RouteTier`. */
const routeTier = (
  id: string,
  key: string,
  over: Partial<
    Pick<RouteTier, 'interactiveMode' | 'bridgeDrainUntil' | 'bridgeAttemptDeadlineMs'>
  > = {},
): RouteTier => ({
  id,
  key,
  interactiveMode: 'refuse',
  bridgeDrainUntil: null,
  bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  bridgeCacheTtl: 'keep',
  ...over,
});

const rule = (over: Partial<RouteRule>): RouteRule => ({
  id: over.id ?? 'r1',
  matchType: over.matchType ?? 'header',
  headerName: over.headerName ?? 'x-polyrouter-tier',
  headerValue: over.headerValue ?? null,
  target: over.target ?? 'tier:default',
  priority: over.priority ?? 0,
  createdAt: over.createdAt ?? new Date('2026-01-01T00:00:00Z'),
});

const entry = (modelId: string, position: number, mode: EntryMode = 'any'): RouteEntry => ({
  modelId,
  position,
  mode,
});

function snap(over: Partial<RoutingSnapshot> = {}): RoutingSnapshot {
  const entries = new Map<string, RouteEntry[]>([
    ['t_default', [{ modelId: 'm_def', position: 0, mode: 'any' }]],
    ['t_fast', [{ modelId: 'm_fast', position: 0, mode: 'any' }]],
  ]);
  return {
    tiers: [routeTier('t_default', 'default'), routeTier('t_fast', 'fast')],
    entriesByTierId: over.entriesByTierId ?? entries,
    rules: over.rules ?? [],
    models: over.models ?? [model('m_def', 'p1', 'gpt-4o-mini'), model('m_fast', 'p1', 'gpt-4o')],
    ...(over.tiers ? { tiers: over.tiers } : {}),
  };
}

const parse = (modelField: string, headers: Record<string, string> = {}) => ({
  modelField,
  headers,
});

describe('resolveRoute — phase 1 (model field)', () => {
  it('routes a bare unambiguous model explicitly', () => {
    const r = resolveRoute(snap(), parse('gpt-4o'));
    expect(r).toMatchObject({ modelId: 'm_fast', decisionLayer: 'explicit' });
  });

  it('routes a provider-qualified model', () => {
    const r = resolveRoute(snap(), parse('p1:gpt-4o'));
    expect(r).toMatchObject({ modelId: 'm_fast', externalModelId: 'gpt-4o' });
  });

  it('routes a tier key in the model field', () => {
    const r = resolveRoute(snap(), parse('fast'));
    expect(r).toMatchObject({ modelId: 'm_fast', decisionLayer: 'explicit' });
  });

  it('errors ambiguous_model when a bare id is on two providers', () => {
    const s = snap({
      models: [model('m1', 'p1', 'gpt-4o'), model('m2', 'p2', 'gpt-4o'), model('m_def', 'p1', 'x')],
    });
    expect(resolveRoute(s, parse('gpt-4o'))).toEqual({
      error: 'ambiguous_model',
      detail: 'gpt-4o',
    });
    // ...but the provider-qualified form disambiguates.
    expect(resolveRoute(s, parse('p2:gpt-4o'))).toMatchObject({ modelId: 'm2' });
  });

  it('errors unknown_model for a non-empty unrecognized value (never silent default)', () => {
    expect(resolveRoute(snap(), parse('typo-model'))).toEqual({
      error: 'unknown_model',
      detail: 'typo-model',
    });
  });

  it('resolves a name that is both a model id and a tier key to the model', () => {
    const s = snap({
      tiers: [routeTier('t_default', 'default'), routeTier('t_clash', 'clash')],
      models: [model('m_def', 'p1', 'x'), model('m_clash', 'p1', 'clash')],
      entriesByTierId: new Map([
        ['t_default', [{ modelId: 'm_def', position: 0, mode: 'any' }]],
        ['t_clash', [{ modelId: 'm_def', position: 0, mode: 'any' }]],
      ]),
    });
    expect(resolveRoute(s, parse('clash'))).toMatchObject({ modelId: 'm_clash' });
  });
});

describe('resolveRoute — auto / header / default cascade', () => {
  it('auto alone resolves to the default tier', () => {
    const r = resolveRoute(snap(), parse('auto'));
    expect(r).toMatchObject({ modelId: 'm_def', decisionLayer: 'default' });
  });

  it('auto still honors an x-polyrouter-tier header', () => {
    const r = resolveRoute(snap(), parse('auto', { 'x-polyrouter-tier': 'fast' }));
    expect(r).toMatchObject({ modelId: 'm_fast', decisionLayer: 'header' });
  });

  it('empty model falls through to default', () => {
    expect(resolveRoute(snap(), parse(''))).toMatchObject({ modelId: 'm_def' });
  });

  it('a custom header rule matches by header name/value', () => {
    const s = snap({
      rules: [rule({ headerName: 'x-tenant', headerValue: 'vip', target: 'tier:fast' })],
    });
    const r = resolveRoute(s, parse('auto', { 'x-tenant': 'vip' }));
    expect(r).toMatchObject({ modelId: 'm_fast', decisionLayer: 'header' });
  });

  it('a header rule keyed on the client tag never matches (add-request-id-echo-and-tag)', () => {
    const s = snap({
      rules: [
        rule({ headerName: 'X-Polyrouter-Tag', headerValue: 'nightly', target: 'tier:fast' }),
      ],
    });
    const untagged = resolveRoute(s, parse('', {}));
    expect(resolveRoute(s, parse('', { 'x-polyrouter-tag': 'nightly' }))).toEqual(untagged);
    expect(untagged).toMatchObject({ decisionLayer: 'default' });
  });

  it('a header rule can target a model directly', () => {
    const s = snap({
      rules: [rule({ headerName: 'x-tenant', headerValue: 'vip', target: 'model:m_fast' })],
    });
    expect(resolveRoute(s, parse('auto', { 'x-tenant': 'vip' }))).toMatchObject({
      modelId: 'm_fast',
    });
  });

  it('the built-in header beats a default rule', () => {
    const s = snap({ rules: [rule({ id: 'd', matchType: 'default', target: 'tier:fast' })] });
    // default rule would pick fast; the built-in header forces default tier.
    const r = resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'default' }));
    expect(r).toMatchObject({ modelId: 'm_def', decisionLayer: 'header' });
  });

  it('applies rule order (priority desc, created asc, id asc) over shuffled input', () => {
    const s = snap({
      rules: [
        rule({ id: 'b', headerName: 'x', headerValue: 'v', target: 'tier:default', priority: 1 }),
        rule({ id: 'a', headerName: 'x', headerValue: 'v', target: 'tier:fast', priority: 5 }),
      ],
    });
    // highest priority (a → fast) wins regardless of array order.
    expect(resolveRoute(s, parse('', { x: 'v' }))).toMatchObject({ modelId: 'm_fast' });
  });

  it('selects position 0 as primary regardless of entry array order', () => {
    const s = snap({
      entriesByTierId: new Map([
        [
          't_default',
          [
            { modelId: 'm_fast', position: 2, mode: 'any' },
            { modelId: 'm_def', position: 0, mode: 'any' },
          ],
        ],
      ]),
    });
    expect(resolveRoute(s, parse('auto'))).toMatchObject({ modelId: 'm_def' });
  });
});

describe('resolveRoute — chain (#12 fallback order)', () => {
  it('a tier resolves to all entries in position order (primary first)', () => {
    const s = snap({
      entriesByTierId: new Map([
        [
          't_default',
          [
            { modelId: 'm_fast', position: 1, mode: 'any' },
            { modelId: 'm_def', position: 0, mode: 'any' },
          ],
        ],
      ]),
    });
    const r = resolveRoute(s, parse('auto'));
    if (isRouteError(r)) throw new Error('unexpected error');
    expect(r.chain.map((c) => c.modelId)).toEqual(['m_def', 'm_fast']); // position order
    expect(r.chain[0]!.modelId).toBe(r.modelId); // chain[0] is the primary
  });

  it('an explicit model has a single-element chain', () => {
    const r = resolveRoute(snap(), parse('gpt-4o'));
    if (isRouteError(r)) throw new Error('unexpected error');
    expect(r.chain).toHaveLength(1);
    expect(r.chain[0]!.externalModelId).toBe('gpt-4o');
  });
});

describe('resolveRoute — tierKey (tier_assigned producer)', () => {
  it('is the tier key for tier paths and null for a direct model', () => {
    expect(resolveRoute(snap(), parse('gpt-4o'))).toMatchObject({ tierKey: null }); // explicit model
    expect(resolveRoute(snap(), parse('fast'))).toMatchObject({ tierKey: 'fast' }); // tier key
    expect(resolveRoute(snap(), parse('auto'))).toMatchObject({ tierKey: 'default' }); // auto → default
    expect(resolveRoute(snap(), parse('auto', { 'x-polyrouter-tier': 'fast' }))).toMatchObject({
      tierKey: 'fast',
    }); // header
    const modelRule = snap({
      rules: [rule({ headerName: 'x', headerValue: 'v', target: 'model:m_fast' })],
    });
    expect(resolveRoute(modelRule, parse('auto', { x: 'v' }))).toMatchObject({ tierKey: null }); // model-target rule
  });
});

describe('resolveRoute — tier-header precedence (add-tier-header-precedence)', () => {
  it('a resolving x-polyrouter-tier beats a HIGHER-priority rule on another header (direct lookup)', () => {
    const s = snap({
      rules: [
        rule({ headerName: 'x-env', headerValue: 'prod', target: 'tier:fast', priority: 999 }),
      ],
    });
    const r = resolveRoute(s, parse('auto', { 'x-env': 'prod', 'x-polyrouter-tier': 'default' }));
    expect(r).toMatchObject({
      tierKey: 'default', // the tier header won, not the x-env rule
      decisionLayer: 'header',
      routingReason: 'x-polyrouter-tier: default',
      matchedHeader: { name: 'x-polyrouter-tier', value: 'default' },
    });
  });

  it('a tier-header REMAP also beats a higher-priority other-header rule', () => {
    const s = snap({
      rules: [
        rule({
          id: 'a',
          headerName: 'x-env',
          headerValue: 'prod',
          target: 'tier:fast',
          priority: 999,
        }),
        rule({ id: 'b', headerValue: 'shopping', target: 'tier:default', priority: 0 }),
      ],
    });
    const r = resolveRoute(s, parse('auto', { 'x-env': 'prod', 'x-polyrouter-tier': 'shopping' }));
    expect(r).toMatchObject({
      tierKey: 'default',
      routingReason: 'header rule x-polyrouter-tier', // unchanged rule-reason shape
      // record-tier-header-value: a tier-header remap records the matched OWNED
      // rule value (the tier-ask category), not name-only.
      matchedHeader: { name: 'x-polyrouter-tier', value: 'shopping' },
    });
  });

  it('a remap still beats the direct lookup when its value collides with a real tier key', () => {
    const s = snap({ rules: [rule({ headerValue: 'fast', target: 'tier:default' })] });
    const r = resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'fast' }));
    expect(r).toMatchObject({ tierKey: 'default', routingReason: 'header rule x-polyrouter-tier' });
  });

  it('an advisory tier header still lets an other-header rule match, then default', () => {
    const s = snap({
      rules: [rule({ headerName: 'x-env', headerValue: 'prod', target: 'tier:fast' })],
    });
    const withRule = resolveRoute(
      s,
      parse('auto', { 'x-polyrouter-tier': 'no-such-tier', 'x-env': 'prod' }),
    );
    expect(withRule).toMatchObject({
      tierKey: 'fast',
      matchedHeader: { name: 'x-env', value: null },
    });
    expect(JSON.stringify(withRule)).not.toContain('no-such-tier'); // advisory value never captured
    const noRule = resolveRoute(snap(), parse('auto', { 'x-polyrouter-tier': 'no-such-tier' }));
    expect(noRule).toMatchObject({ decisionLayer: 'default', tierKey: 'default' });
  });

  it('a corrupt empty-string tier-header rule no longer matches an empty header (hardening, D4)', () => {
    const s = snap({ rules: [rule({ headerValue: '', target: 'tier:fast' })] });
    const r = resolveRoute(s, parse('auto', { 'x-polyrouter-tier': '' }));
    expect(r).toMatchObject({ tierKey: 'default', decisionLayer: 'default' }); // not tier fast
  });

  // Fail-closed error precedence (clink re-review 2026-07-20): a MATCHED tier
  // header that cannot serve surfaces its error — never a silent reroute via an
  // other-header rule or default.
  it('an empty explicitly-asked tier errors even when an other-header rule matches', () => {
    const s = snap({
      tiers: [routeTier('t_default', 'default'), routeTier('t_empty', 'empty')],
      entriesByTierId: new Map([['t_default', [{ modelId: 'm_def', position: 0, mode: 'any' }]]]),
      rules: [
        rule({ headerName: 'x-env', headerValue: 'prod', target: 'tier:default', priority: 999 }),
      ],
    });
    expect(
      resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'empty', 'x-env': 'prod' })),
    ).toEqual({ error: 'empty_tier', detail: 'empty' }); // the x-env rule did not rescue it
  });

  it('a matched remap with an unresolved target errors — no direct-lookup or other-rule rescue', () => {
    const s = snap({
      rules: [
        rule({ id: 'remap', headerValue: 'fast', target: 'tier:ghost' }), // target deleted
        rule({
          id: 'other',
          headerName: 'x-env',
          headerValue: 'prod',
          target: 'tier:default',
          priority: 999,
        }),
      ],
    });
    // 'fast' is ALSO a real tier — the broken remap still owns the match.
    expect(
      resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'fast', 'x-env': 'prod' })),
    ).toMatchObject({ error: 'unresolved_target' });
  });

  it('two remaps matching the same sent value are ordered by priority', () => {
    const s = snap({
      rules: [
        rule({ id: 'lo', headerValue: 'shopping', target: 'tier:default', priority: 1 }),
        rule({ id: 'hi', headerValue: 'shopping', target: 'tier:fast', priority: 5 }),
      ],
    });
    expect(resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'shopping' }))).toMatchObject({
      tierKey: 'fast', // priority still totally orders WITHIN the phase
    });
  });
});

describe('resolveRoute — matchedHeader (add-routing-header-visibility)', () => {
  it('the built-in header emits its name + the matched OWNED tier key, reason unchanged', () => {
    const r = resolveRoute(snap(), parse('auto', { 'x-polyrouter-tier': 'fast' }));
    expect(r).toMatchObject({
      decisionLayer: 'header',
      matchedHeader: { name: 'x-polyrouter-tier', value: 'fast' },
      routingReason: 'x-polyrouter-tier: fast', // byte-for-byte as before
    });
  });

  it('a custom rule emits its name with a NULL value — the configured value appears nowhere', () => {
    const secret = 'Bearer sk-live-EXTREMELY-SECRET';
    const s = snap({
      rules: [rule({ headerName: 'authorization', headerValue: secret, target: 'tier:fast' })],
    });
    const r = resolveRoute(s, parse('auto', { authorization: secret }));
    expect(r).toMatchObject({
      decisionLayer: 'header',
      matchedHeader: { name: 'authorization', value: null },
      routingReason: 'header rule authorization', // unchanged, value-free
    });
    // Fail-closed: the secret is in NO field of the decision.
    expect(JSON.stringify(r)).not.toContain(secret);
  });

  it('a model-target custom rule also emits name-only', () => {
    const s = snap({
      rules: [rule({ headerName: 'x-tenant', headerValue: 'vip', target: 'model:m_fast' })],
    });
    expect(resolveRoute(s, parse('auto', { 'x-tenant': 'vip' }))).toMatchObject({
      matchedHeader: { name: 'x-tenant', value: null },
    });
  });

  it('is null for explicit, default-rule, default-tier, and auto paths', () => {
    expect(resolveRoute(snap(), parse('gpt-4o'))).toMatchObject({ matchedHeader: null });
    expect(resolveRoute(snap(), parse('fast'))).toMatchObject({ matchedHeader: null }); // explicit tier
    expect(resolveRoute(snap(), parse('auto'))).toMatchObject({ matchedHeader: null });
    expect(resolveRoute(snap(), parse(''))).toMatchObject({ matchedHeader: null });
    const s = snap({ rules: [rule({ id: 'd', matchType: 'default', target: 'tier:fast' })] });
    expect(resolveRoute(s, parse(''))).toMatchObject({ matchedHeader: null }); // default rule
  });

  it('is null on the advisory fall-through — the non-matching client value is never captured', () => {
    const r = resolveRoute(snap(), parse('auto', { 'x-polyrouter-tier': 'no-such-tier' }));
    expect(r).toMatchObject({ decisionLayer: 'default', matchedHeader: null });
    expect(JSON.stringify(r)).not.toContain('no-such-tier');
  });

  it('is null on band-target decisions (structural/cascade reuse)', () => {
    const s = snap({ rules: [rule({ id: 'h', matchType: 'auto_high', target: 'tier:fast' })] });
    const d = resolveBandTarget(s, 'auto_high', 'structural', 'structural:high');
    expect(d).toMatchObject({ matchedHeader: null });
  });
});

describe('non-routable variants (add-model-variant-detection)', () => {
  const twin = model('m_twin', 'p1', 'openai/gpt-6-astra:batch', 'batch');
  const base = model('m_base', 'p1', 'openai/gpt-6-astra');

  it('refuses an explicit ask by name, offering the base when it is routable', () => {
    const s = snap({ models: [twin, base] });
    expect(resolveRoute(s, parse('openai/gpt-6-astra:batch'))).toEqual({
      error: 'batch_only_model',
      detail: 'openai/gpt-6-astra:batch',
      baseModelId: 'openai/gpt-6-astra',
      baseIsRoutable: true,
    });
    // ...and the base model itself still routes normally.
    expect(resolveRoute(s, parse('openai/gpt-6-astra'))).toMatchObject({ modelId: 'm_base' });
  });

  it('names the base WITHOUT claiming it routes when the twin is an orphan', () => {
    const s = snap({ models: [twin] });
    expect(resolveRoute(s, parse('openai/gpt-6-astra:batch'))).toEqual({
      error: 'batch_only_model',
      detail: 'openai/gpt-6-astra:batch',
      baseModelId: 'openai/gpt-6-astra',
      baseIsRoutable: false,
    });
  });

  it('counts bare-id ambiguity over ROUTABLE matches only', () => {
    // A non-routable twin on p1 and a routable literal `x:batch` on p2: the bare
    // ask resolves to the routable one instead of reporting ambiguity, so listing
    // and resolution agree about the id `/v1/models` advertises.
    const lookalike = model('m_look', 'p2', 'openai/gpt-6-astra:batch');
    expect(
      resolveRoute(snap({ models: [twin, lookalike] }), parse('openai/gpt-6-astra:batch')),
    ).toMatchObject({ modelId: 'm_look', decisionLayer: 'explicit' });
    // Two ROUTABLE matches remain ambiguous, exactly as before.
    const second = model('m_look2', 'p3', 'openai/gpt-6-astra:batch');
    expect(
      resolveRoute(snap({ models: [lookalike, second] }), parse('openai/gpt-6-astra:batch')),
    ).toMatchObject({ error: 'ambiguous_model' });
  });

  it('a qualified ask decides on its exact row, even when a routable twin-id exists elsewhere', () => {
    const lookalike = model('m_look', 'p2', 'openai/gpt-6-astra:batch');
    expect(
      resolveRoute(snap({ models: [twin, lookalike] }), parse('p1:openai/gpt-6-astra:batch')),
    ).toMatchObject({ error: 'batch_only_model' });
  });

  it('excludes a non-routable member from a tier chain BEFORE the position-0 rule', () => {
    // `[twin@0, base@1]` works today only by spending a failed upstream attempt;
    // it must promote `base`, not break.
    const s = snap({
      models: [twin, base],
      entriesByTierId: new Map([
        [
          't_default',
          [
            { modelId: 'm_twin', position: 0, mode: 'any' },
            { modelId: 'm_base', position: 1, mode: 'any' },
          ],
        ],
      ]),
    });
    const r = resolveRoute(s, parse('auto'));
    expect(r).toMatchObject({ modelId: 'm_base', tierKey: 'default' });
    expect(isRouteError(r)).toBe(false);
    if (!isRouteError(r)) {
      expect(r.chain.map((c) => c.modelId)).toEqual(['m_base']);
      // The promotion is visible, never silent.
      expect(r.routingReason).toContain('excluded 1 batch-only');
    }
  });

  it('a MISSING position 0 still errors — only an exclusion buys a promotion', () => {
    // The no-silent-promotion rule protects a deleted primary. An unrelated
    // non-routable member elsewhere must not quietly buy that promotion.
    const s = snap({
      models: [twin, base],
      entriesByTierId: new Map([
        [
          't_default',
          [
            { modelId: 'm_twin', position: 1, mode: 'any' },
            { modelId: 'm_base', position: 2, mode: 'any' },
          ],
        ],
      ]),
    });
    expect(resolveRoute(s, parse('auto'))).toEqual({ error: 'empty_tier', detail: 'default' });
  });

  it('empty_tier when every member is non-routable', () => {
    const s = snap({
      models: [twin],
      entriesByTierId: new Map([['t_default', [{ modelId: 'm_twin', position: 0, mode: 'any' }]]]),
    });
    expect(resolveRoute(s, parse('auto'))).toEqual({ error: 'empty_tier', detail: 'default' });
  });

  it('Layer-0 errors by name while a smart-layer band DEGRADES (invariant 1)', () => {
    // The same stored `model:` target, two rule classes, two behaviours: an
    // explicit/Layer-0 ask must say what is wrong; an optional band refinement must
    // never fail a request it was only trying to improve.
    const s = snap({
      models: [twin, base],
      rules: [rule({ id: 'd', matchType: 'default', target: 'model:m_twin' })],
    });
    expect(resolveRoute(s, parse('auto'))).toMatchObject({ error: 'batch_only_model' });

    const banded = snap({
      models: [twin, base],
      rules: [rule({ id: 'h', matchType: 'auto_high', target: 'model:m_twin' })],
    });
    // resolveBandTarget hands back null (no claim) rather than an error, so the
    // caller falls through to the Layer-0 default decision.
    expect(resolveBandTarget(banded, 'auto_high', 'structural', 'structural:high')).toBeNull();
  });

  it('leaves a routable variant (`:free`) fully routable', () => {
    const free = model('m_free', 'p1', 'meta/llama:free', 'free');
    expect(resolveRoute(snap({ models: [free] }), parse('meta/llama:free'))).toMatchObject({
      modelId: 'm_free',
      decisionLayer: 'explicit',
    });
  });
});

describe('resolveRoute — typed errors', () => {
  it('empty_tier when the resolved tier has no entries', () => {
    const s = snap({ entriesByTierId: new Map() });
    expect(resolveRoute(s, parse('auto'))).toEqual({ error: 'empty_tier', detail: 'default' });
  });

  it('empty_tier when position 0 is gone (no silent promotion of a fallback)', () => {
    const s = snap({
      entriesByTierId: new Map([['t_default', [{ modelId: 'm_fast', position: 1, mode: 'any' }]]]),
    });
    expect(resolveRoute(s, parse('auto'))).toEqual({ error: 'empty_tier', detail: 'default' });
  });

  it('unresolved_target when a rule points at a missing tier', () => {
    const s = snap({ rules: [rule({ id: 'd', matchType: 'default', target: 'tier:ghost' })] });
    expect(resolveRoute(s, parse('auto', {}))).toMatchObject({ error: 'unresolved_target' });
  });

  it('no_default when there is no default tier', () => {
    const s = snap({ tiers: [routeTier('t_fast', 'fast')] });
    expect(resolveRoute(s, parse(''))).toEqual({ error: 'no_default' });
  });

  it('isRouteError narrows the union', () => {
    const r = resolveRoute(snap(), parse('nope'));
    expect(isRouteError(r)).toBe(true);
  });
});

describe('resolveWorkloadTarget (add-workload-routing)', () => {
  // The shared rule() helper builds only the pre-existing fields — add the class on top.
  const wl = (
    id: string,
    cls: string,
    target: string,
    priority = 0,
    createdAt?: Date,
  ): RouteRule => ({
    ...rule({
      id,
      matchType: 'auto_workload',
      target,
      priority,
      ...(createdAt ? { createdAt } : {}),
    }),
    workloadClass: cls,
  });
  const chainSnap = () =>
    snap({
      tiers: [routeTier('t_default', 'default'), routeTier('t_coding', 'coding')],
      entriesByTierId: new Map([
        ['t_default', [{ modelId: 'm_def', position: 0, mode: 'any' }]],
        [
          't_coding',
          [
            { modelId: 'm_fast', position: 0, mode: 'any' },
            { modelId: 'm_def', position: 1, mode: 'any' },
          ],
        ],
      ]),
    });

  it('a tier target carries the chain, layer workload, the verdict reason verbatim', () => {
    const s = { ...chainSnap(), rules: [wl('w', 'code', 'tier:coding')] };
    const d = resolveWorkloadTarget(
      s,
      'code',
      'workload:code score=0.42 share=0.42 codechars=500 mm=0 rf=0',
    );
    expect(d).toMatchObject({
      decisionLayer: 'workload',
      tierKey: 'coding',
      modelId: 'm_fast',
      routingReason: 'workload:code score=0.42 share=0.42 codechars=500 mm=0 rf=0',
      matchedHeader: null,
    });
    expect(d!.chain).toHaveLength(2);
  });

  it('a model target is that single model (no chain)', () => {
    const s = snap({ rules: [wl('w', 'vision', 'model:m_fast')] });
    const d = resolveWorkloadTarget(s, 'vision', 'workload:vision score=1.00');
    expect(d).toMatchObject({ decisionLayer: 'workload', modelId: 'm_fast', tierKey: null });
    expect(d!.chain).toHaveLength(1);
  });

  it('duplicates resolve by priority desc, then createdAt, then id — within the class only', () => {
    const early = new Date('2026-01-01T00:00:00Z');
    const late = new Date('2026-02-01T00:00:00Z');
    const s = snap({
      rules: [
        wl('b', 'code', 'tier:default', 0, late),
        wl('a', 'code', 'tier:fast', 0, early), // same priority, older → wins over b
        wl('c', 'code', 'model:m_fast', 5), // higher priority → wins overall
        wl('v', 'vision', 'tier:default', 9), // another class — never consulted for code
      ],
    });
    expect(resolveWorkloadTarget(s, 'code', 'r')).toMatchObject({
      modelId: 'm_fast',
      tierKey: null,
    });
    const s2 = snap({
      rules: [wl('b', 'code', 'tier:default', 0, late), wl('a', 'code', 'tier:fast', 0, early)],
    });
    expect(resolveWorkloadTarget(s2, 'code', 'r')).toMatchObject({ tierKey: 'fast' });
    const s3 = snap({ rules: [wl('b', 'code', 'tier:default'), wl('a', 'code', 'tier:fast')] });
    expect(resolveWorkloadTarget(s3, 'code', 'r')).toMatchObject({ tierKey: 'fast' }); // id tie-break (a < b)
  });

  it('is null for no rule, another class only, an unresolved target, an empty tier, and none', () => {
    expect(resolveWorkloadTarget(snap(), 'code', 'r')).toBeNull();
    expect(
      resolveWorkloadTarget(snap({ rules: [wl('v', 'vision', 'tier:fast')] }), 'code', 'r'),
    ).toBeNull();
    expect(
      resolveWorkloadTarget(snap({ rules: [wl('w', 'code', 'tier:ghost')] }), 'code', 'r'),
    ).toBeNull();
    expect(
      resolveWorkloadTarget(snap({ rules: [wl('w', 'code', 'model:nope')] }), 'code', 'r'),
    ).toBeNull();
    const empty = snap({
      rules: [wl('w', 'code', 'tier:fast')],
      entriesByTierId: new Map([['t_default', [{ modelId: 'm_def', position: 0, mode: 'any' }]]]),
    });
    expect(resolveWorkloadTarget(empty, 'code', 'r')).toBeNull();
    expect(
      resolveWorkloadTarget(snap({ rules: [wl('w', 'none', 'tier:fast')] }), 'none', 'r'),
    ).toMatchObject({ tierKey: 'fast' }); // the resolver is class-agnostic; the CALLER never passes none
  });

  it('band rules and auto_workload rules never see each other', () => {
    const s = snap({
      rules: [
        rule({ id: 'h', matchType: 'auto_high', target: 'tier:fast' }),
        wl('w', 'code', 'tier:default'),
      ],
    });
    expect(resolveBandTarget(s, 'auto_high', 'structural', 'x')).toMatchObject({ tierKey: 'fast' });
    expect(resolveWorkloadTarget(s, 'code', 'r')).toMatchObject({ tierKey: 'default' });
  });
});

describe('resolveBandTarget with a workload SCOPE (add-workload-scoped-bands)', () => {
  const band = (
    id: string,
    matchType: 'auto_high' | 'auto_low',
    target: string,
    scope: string | null = null,
    priority = 0,
  ): RouteRule => ({ ...rule({ id, matchType, target, priority }), workloadClass: scope });
  const twoTiers = () =>
    snap({
      tiers: [
        routeTier('t_default', 'default'),
        routeTier('t_fast', 'fast'),
        routeTier('t_code', 'strong-code'),
        routeTier('t_empty', 'empty'),
      ],
      entriesByTierId: new Map([
        ['t_default', [{ modelId: 'm_def', position: 0, mode: 'any' }]],
        ['t_fast', [{ modelId: 'm_fast', position: 0, mode: 'any' }]],
        [
          't_code',
          [
            { modelId: 'm_fast', position: 0, mode: 'any' },
            { modelId: 'm_def', position: 1, mode: 'any' },
          ],
        ],
        ['t_empty', []],
      ]),
    });

  it('without a scope (or with null) the generic rule decides exactly as before — scoped rules are ignored', () => {
    const s = {
      ...twoTiers(),
      rules: [
        band('g', 'auto_high', 'tier:fast'),
        band('c', 'auto_high', 'tier:strong-code', 'code', 99),
      ],
    };
    for (const scope of [undefined, null]) {
      const d = resolveBandTarget(s, 'auto_high', 'structural', 'structural:high s=0.7', scope);
      expect(d).toMatchObject({ tierKey: 'fast', routingReason: 'structural:high s=0.7' });
    }
    expect(bandRuleIsScoped(s, 'auto_high', null)).toBe(false);
  });

  it('a scoped rule decides for its class even against a higher-priority generic rule, with the reason suffixed', () => {
    const s = {
      ...twoTiers(),
      rules: [
        band('g', 'auto_high', 'tier:fast', null, 99),
        band('c', 'auto_high', 'tier:strong-code', 'code', 0),
      ],
    };
    const d = resolveBandTarget(s, 'auto_high', 'structural', 'structural:high s=0.7', 'code');
    expect(d).toMatchObject({
      tierKey: 'strong-code',
      decisionLayer: 'structural',
      routingReason: 'structural:high s=0.7',
      scope: 'code',
    });
    expect(d!.chain).toHaveLength(2);
    expect(bandRuleIsScoped(s, 'auto_high', 'code')).toBe(true);
    // another class has no scoped rule → generic, no suffix
    const v = resolveBandTarget(s, 'auto_high', 'structural', 'structural:high s=0.7', 'vision');
    expect(v).toMatchObject({ tierKey: 'fast', routingReason: 'structural:high s=0.7' });
    expect(bandRuleIsScoped(s, 'auto_high', 'vision')).toBe(false);
  });

  it('an existing scoped rule whose target is unresolvable makes the band UNROUTABLE for the class — no silent fall-back', () => {
    const s = {
      ...twoTiers(),
      rules: [
        band('g', 'auto_high', 'tier:fast'),
        band('c', 'auto_high', 'tier:empty', 'code'),
        band('d', 'auto_low', 'tier:ghost', 'code'),
        band('gl', 'auto_low', 'tier:fast'),
      ],
    };
    expect(resolveBandTarget(s, 'auto_high', 'structural', 'r', 'code')).toBeNull(); // empty scoped tier
    expect(resolveBandTarget(s, 'auto_low', 'structural', 'r', 'code')).toBeNull(); // deleted scoped target
    expect(resolveBandTarget(s, 'auto_high', 'structural', 'r', 'vision')).toMatchObject({
      tierKey: 'fast',
    }); // generic for others
  });

  it('duplicates within a scope resolve by the shared comparator (priority, createdAt, id)', () => {
    const s = {
      ...twoTiers(),
      rules: [
        band('old', 'auto_high', 'tier:fast', 'code', 0),
        band('prio', 'auto_high', 'tier:strong-code', 'code', 5),
        band('g', 'auto_high', 'tier:default'),
      ],
    };
    expect(
      resolveBandTarget(s, 'auto_high', 'cascade', 'cascade strong tier', 'code'),
    ).toMatchObject({
      tierKey: 'strong-code',
      routingReason: 'cascade strong tier',
      scope: 'code',
    });
  });
});

describe('entry mode — the two exclusions and the single batch candidate', () => {
  const models = [
    model('m_a', 'p1', 'alpha'),
    model('m_b', 'p1', 'beta'),
    model('m_c', 'p1', 'gamma'),
  ];
  const tier = (entries: RouteEntry[]) =>
    snap({ entriesByTierId: new Map([['t_default', entries]]), models });
  const sync = (s: RoutingSnapshot) => resolveRoute(s, { modelField: 'default', headers: {} });
  const batch = (s: RoutingSnapshot) =>
    resolveRoute(s, { modelField: 'default', headers: {}, mode: 'batch' });

  it('withholds a reserved entry from a synchronous walk and promotes the next', () => {
    const r = sync(tier([entry('m_a', 0, 'batch'), entry('m_b', 1)]));
    expect(r).toMatchObject({ modelId: 'm_b' });
    // Promotion is never silent: the reason names it, and names it as a RESERVATION
    // rather than as "batch-only", which would report the tenant's own configuration
    // as a catalog defect.
    expect((r as RouteDecision).routingReason).toContain('1 batch-reserved');
    expect((r as RouteDecision).routingReason).not.toContain('batch-only');
    // A synchronous chain never carries a reserved member as a fallback either.
    expect((r as RouteDecision).chain.map((c) => c.modelId)).toEqual(['m_b']);
  });

  it('counts a non-routable exclusion and a reservation separately', () => {
    const r = sync(
      snap({
        entriesByTierId: new Map([
          ['t_default', [entry('m_a', 0, 'batch'), entry('m_twin', 1), entry('m_b', 2)]],
        ]),
        models: [...models, model('m_twin', 'p1', 'alpha:batch', 'batch')],
      }),
    );
    expect((r as RouteDecision).modelId).toBe('m_b');
    expect((r as RouteDecision).routingReason).toContain('1 batch-only');
    expect((r as RouteDecision).routingReason).toContain('1 batch-reserved');
  });

  it('refuses a wholly reserved tier to sync, and serves it to batch', () => {
    const t = tier([entry('m_a', 0, 'batch'), entry('m_b', 1, 'batch')]);
    // The loud failure of a tier with no capacity for interactive traffic, named as the
    // RESERVATION it is (clarify-batch-reserved-tier-refusal) — not `empty_tier`, whose
    // message would deny entries the tenant can see — and never a silent use of
    // reserved capacity.
    expect(sync(t)).toEqual({ error: 'batch_reserved_tier', detail: 'default' });
    // The very configuration a batch is entitled to use: the exclusion is not applied.
    expect(batch(t)).toMatchObject({ modelId: 'm_a' });
  });

  it('a batch claims the lowest-position reservation, even from behind an unreserved one', () => {
    // The gesture the picker actually produces: appending a reservation to a chain.
    const r = batch(tier([entry('m_a', 0), entry('m_b', 1, 'batch')]));
    expect(r).toMatchObject({ modelId: 'm_b' });
    // And it resolves to ONE candidate: a longer chain would imply a promotion.
    expect((r as RouteDecision).chain.map((c) => c.modelId)).toEqual(['m_b']);
  });

  it('a batch falls back to position 0 only when NO entry is reserved', () => {
    const r = batch(tier([entry('m_a', 0), entry('m_b', 1)]));
    // Byte-identical to the behaviour before the column existed.
    expect(r).toMatchObject({ modelId: 'm_a' });
    expect((r as RouteDecision).chain.map((c) => c.modelId)).toEqual(['m_a']);
  });

  it('never promotes past a reservation, even to another reserved member', () => {
    // "The chain holds a reservation" is literal. If the lowest reserved entry turns
    // out to be unserviceable the submission is refused — a later member can be a
    // different provider at a different price, and moving bulk work onto billable
    // capacity the tenant did not name is not the router's decision to make.
    const r = batch(tier([entry('m_a', 0, 'batch'), entry('m_b', 1, 'batch')]));
    expect(r).toMatchObject({ modelId: 'm_a' });
  });

  it('refuses a non-routable batch candidate by name, never dispatching the twin', () => {
    // A chain CAN hold a twin: classification never rewrites a stored entry, so an
    // entry stored before its model was classified — and reserved while it still
    // looked routable — ends up exactly here. Skipping it would be the promotion D3
    // forbids; selecting it would dispatch `alpha:batch` upstream, which
    // `model-variants` forbids through any path. So it is refused BY NAME.
    const twinModels = [...models, model('m_twin', 'p1', 'alpha:batch', 'batch')];
    const reserved = snap({
      entriesByTierId: new Map([['t_default', [entry('m_twin', 0, 'batch'), entry('m_b', 1)]]]),
      models: twinModels,
    });
    expect(batch(reserved)).toMatchObject({ error: 'batch_only_model', baseModelId: 'alpha' });

    // The same holds for an UNRESERVED twin at position 0 with nothing reserved: the
    // tier does hold an entry, so `empty_tier` would misreport it.
    const plain = snap({
      entriesByTierId: new Map([['t_default', [entry('m_twin', 0), entry('m_b', 1)]]]),
      models: twinModels,
    });
    expect(batch(plain)).toMatchObject({ error: 'batch_only_model' });
    // Sync still EXCLUDES rather than refuses, and serves from the routable member.
    expect(sync(plain)).toMatchObject({ modelId: 'm_b' });
  });

  it('picks the lowest-position reservation, not merely position 0 or the last one', () => {
    // Position-independent by construction: the reservation is neither first nor last,
    // so a rule that hardcoded position 0 — or took the last match — fails here.
    const r = batch(tier([entry('m_a', 0), entry('m_b', 1, 'batch'), entry('m_c', 2, 'batch')]));
    expect(r).toMatchObject({ modelId: 'm_b' });
  });

  it('orders interleaved reservations by position, however storage returned them', () => {
    // prepare-bridge-seams: the batch candidate is the first member of the shared
    // `batchReservedEntries` order. `[any@0, batch@3, any@1, batch@2]` supplied OUT of
    // position order resolves, in batch mode, to the reserved entry at position 2 —
    // neither position 0, nor the first reserved entry in array order, nor the last.
    const orders: RouteEntry[][] = [
      [entry('m_a', 0), entry('m_d', 3, 'batch'), entry('m_b', 1), entry('m_c', 2, 'batch')],
      [entry('m_d', 3, 'batch'), entry('m_c', 2, 'batch'), entry('m_b', 1), entry('m_a', 0)],
      [entry('m_c', 2, 'batch'), entry('m_b', 1), entry('m_d', 3, 'batch'), entry('m_a', 0)],
    ];
    const interleaved = (entries: RouteEntry[]) =>
      snap({
        entriesByTierId: new Map([['t_default', entries]]),
        models: [...models, model('m_d', 'p1', 'delta')],
      });
    for (const entries of orders) {
      const s = interleaved(entries);
      const r = batch(s);
      // Position 2 is `m_c`; a rule that took the array's first reserved entry, the
      // last one, or position 0 returns a different model.
      expect(r).toMatchObject({ modelId: 'm_c' });
      expect((r as RouteDecision).chain.map((c) => c.modelId)).toEqual(['m_c']);
      // The synchronous resolution is untouched: it still serves position 0 (the
      // unreserved primary), with both reservations withheld.
      expect(sync(s)).toMatchObject({ modelId: 'm_a' });
      expect((sync(s) as RouteDecision).chain.map((c) => c.modelId)).toEqual(['m_a', 'm_b']);
    }
  });

  // ── add-bridge-fallback: the walk asks for ONE reserved entry by its position ──
  describe('batchEntryPosition (add-bridge-fallback D2)', () => {
    const reserved = [entry('m_a', 0, 'batch'), entry('m_b', 2, 'batch'), entry('m_c', 3, 'batch')];
    const at = (s: RoutingSnapshot, batchEntryPosition: number) =>
      resolveRoute(s, { modelField: 'default', headers: {}, mode: 'batch', batchEntryPosition });

    it('resolves to the reserved entry at that position, as a one-member chain', () => {
      for (const [position, modelId] of [
        [0, 'm_a'],
        [2, 'm_b'],
        [3, 'm_c'],
      ] as const) {
        const r = at(tier(reserved), position);
        expect(r).toMatchObject({ modelId, tierKey: 'default', decisionLayer: 'explicit' });
        expect((r as RouteDecision).chain.map((c) => c.modelId)).toEqual([modelId]);
      }
    });

    it('reads position, not index, over an interleaved chain in any storage order', () => {
      const entries = [entry('m_c', 4, 'batch'), entry('m_a', 1), entry('m_b', 2, 'batch')];
      expect(at(tier(entries), 2)).toMatchObject({ modelId: 'm_b' });
      expect(at(tier(entries), 4)).toMatchObject({ modelId: 'm_c' });
    });

    it('is unresolved for a position that is absent or holds an unreserved entry', () => {
      const mixed = tier([entry('m_a', 0), entry('m_b', 2, 'batch')]);
      const unresolved = { error: 'unresolved_target', detail: 'default' };
      // Absent: neither the next reserved entry nor the first is promoted into its place.
      expect(at(tier(reserved), 1)).toEqual(unresolved);
      expect(at(tier(reserved), 4)).toEqual(unresolved);
      // Unreserved, position 0 included.
      expect(at(mixed, 0)).toEqual(unresolved);
      // A chain with no reservation at all never falls back to position 0 on an exact ask.
      expect(at(tier([entry('m_a', 0)]), 0)).toEqual(unresolved);
      // An empty tier asked by position is unresolved too: the asked entry is not there.
      expect(at(tier([]), 0)).toEqual(unresolved);
    });

    it('absent, a batch still resolves to the first reserved entry', () => {
      expect(batch(tier(reserved))).toMatchObject({ modelId: 'm_a' });
      expect(batch(tier([entry('m_a', 0), entry('m_b', 2, 'batch')]))).toMatchObject({
        modelId: 'm_b',
      });
    });

    it('still refuses a non-routable entry at the asked position by name', () => {
      const s = snap({
        entriesByTierId: new Map([
          ['t_default', [entry('m_a', 0, 'batch'), entry('m_twin', 1, 'batch')]],
        ]),
        models: [...models, model('m_twin', 'p1', 'alpha:batch', 'batch')],
      });
      expect(at(s, 1)).toMatchObject({ error: 'batch_only_model', baseModelId: 'alpha' });
    });

    it('is ignored by a synchronous resolution', () => {
      const mixed = tier([entry('m_a', 0), entry('m_b', 2, 'batch')]);
      for (const batchEntryPosition of [0, 2, 9]) {
        const r = resolveRoute(mixed, { modelField: 'default', headers: {}, batchEntryPosition });
        expect(r).toMatchObject({ modelId: 'm_a' });
        expect((r as RouteDecision).chain.map((c) => c.modelId)).toEqual(['m_a']);
      }
      // A wholly reserved tier stays refused to a synchronous request, whatever is asked.
      expect(
        resolveRoute(tier(reserved), {
          modelField: 'default',
          headers: {},
          mode: 'sync',
          batchEntryPosition: 2,
        }),
      ).toEqual({ error: 'batch_reserved_tier', detail: 'default' });
    });
  });

  it('leaves an explicitly named model untouched by any reservation', () => {
    // Mode lives on an ENTRY, so an explicit ask has none to consult. Reserving a
    // model in a tier is a routing preference, never an authorization control.
    const r = resolveRoute(tier([entry('m_a', 0, 'batch')]), {
      modelField: 'alpha',
      headers: {},
    });
    expect(r).toMatchObject({ modelId: 'm_a', decisionLayer: 'explicit' });
  });

  // ── clarify-batch-reserved-tier-refusal ──────────────────────────────────────
  // The kind means EXACTLY "every stored entry is reserved" (the bridge will key
  // off it), decided from the stored chain. Each case is one row of design D1.
  describe('batch_reserved_tier — read from the stored chain (design D1)', () => {
    const twin = model('m_twin', 'p1', 'alpha:batch', 'batch');
    const withTwin = (entries: RouteEntry[]) =>
      snap({ entriesByTierId: new Map([['t_default', entries]]), models: [...models, twin] });

    it('a wholly reserved chain with NO position-0 entry still reports the reservation', () => {
      // The position-0 rule guards a config accident; here no member could serve a
      // synchronous request whatever sits at position 0, so `empty_tier` would repeat
      // the false message.
      expect(sync(tier([entry('m_a', 1, 'batch'), entry('m_b', 2, 'batch')]))).toEqual({
        error: 'batch_reserved_tier',
        detail: 'default',
      });
    });

    it('a reserved NON-ROUTABLE entry alone counts as reserved in sync, and is refused by name in batch', () => {
      const t = withTwin([entry('m_twin', 0, 'batch')]);
      expect(sync(t)).toEqual({ error: 'batch_reserved_tier', detail: 'default' });
      expect(batch(t)).toMatchObject({ error: 'batch_only_model', baseModelId: 'alpha' });
    });

    it('a reserved entry mixed with an UNRESERVED non-routable twin is NOT a reservation', () => {
      // The tenant never reserved the twin, so labelling the chain a reservation
      // would be wrong (and the bridge would later bridge a chain it must not).
      expect(sync(withTwin([entry('m_a', 0, 'batch'), entry('m_twin', 1)]))).toEqual({
        error: 'empty_tier',
        detail: 'default',
      });
      expect(sync(withTwin([entry('m_twin', 0), entry('m_a', 1, 'batch')]))).toEqual({
        error: 'empty_tier',
        detail: 'default',
      });
    });

    it('an unreserved non-routable chain keeps empty_tier', () => {
      expect(sync(withTwin([entry('m_twin', 0)]))).toEqual({
        error: 'empty_tier',
        detail: 'default',
      });
    });

    it('an empty tier keeps empty_tier (no entries is not a reservation)', () => {
      expect(sync(tier([]))).toEqual({ error: 'empty_tier', detail: 'default' });
    });

    it('a chain with no position 0 that is NOT wholly reserved keeps empty_tier (no silent promotion)', () => {
      expect(sync(tier([entry('m_a', 1, 'batch'), entry('m_b', 2)]))).toEqual({
        error: 'empty_tier',
        detail: 'default',
      });
    });

    it('[reserved@0, any@1] still serves the unreserved member', () => {
      const r = sync(tier([entry('m_a', 0, 'batch'), entry('m_b', 1)]));
      expect(r).toMatchObject({ modelId: 'm_b' });
      expect(isRouteError(r)).toBe(false);
    });

    it('a batch NEVER yields batch_reserved_tier, over every wholly reserved fixture', () => {
      const fixtures: RoutingSnapshot[] = [
        tier([entry('m_a', 0, 'batch')]),
        tier([entry('m_a', 0, 'batch'), entry('m_b', 1, 'batch')]),
        tier([entry('m_a', 1, 'batch'), entry('m_b', 2, 'batch')]),
        tier([entry('m_a', 0, 'batch'), entry('m_b', 1, 'batch'), entry('m_c', 2, 'batch')]),
        withTwin([entry('m_twin', 0, 'batch')]),
        withTwin([entry('m_twin', 0, 'batch'), entry('m_a', 1, 'batch')]),
        tier([]),
      ];
      for (const f of fixtures) {
        const r = batch(f);
        if (isRouteError(r)) expect(r.error).not.toBe('batch_reserved_tier');
      }
      // ...and the three non-empty reserved fixtures a batch is entitled to DO resolve.
      expect(batch(fixtures[2]!)).toMatchObject({ modelId: 'm_a' });
    });
  });

  describe('batch_reserved_tier — every Layer-0 path to a wholly reserved tier', () => {
    const tiers = [
      routeTier('t_default', 'default'),
      routeTier('t_fast', 'fast'),
      routeTier('t_bo', 'batchonly'),
    ];
    const pathModels = [
      model('m_def', 'p1', 'gpt-4o-mini'),
      model('m_fast', 'p1', 'gpt-4o'),
      model('m_a', 'p1', 'alpha'),
      model('m_b', 'p1', 'beta'),
    ];
    const boEntries = [entry('m_a', 0, 'batch'), entry('m_b', 1, 'batch')];
    const world = (over: { rules?: RouteRule[]; defaultEntries?: RouteEntry[] } = {}) =>
      snap({
        tiers,
        models: pathModels,
        rules: over.rules ?? [],
        entriesByTierId: new Map([
          ['t_default', over.defaultEntries ?? [entry('m_def', 0)]],
          ['t_fast', [entry('m_fast', 0)]],
          ['t_bo', boEntries],
        ]),
      });
    const refused = { error: 'batch_reserved_tier', detail: 'batchonly' };

    it('the model field naming the tier', () => {
      expect(resolveRoute(world(), parse('batchonly'))).toEqual(refused);
    });

    it('the x-polyrouter-tier direct lookup, with `auto` and with an empty model', () => {
      const h = { 'x-polyrouter-tier': 'batchonly' };
      expect(resolveRoute(world(), parse('auto', h))).toEqual(refused);
      expect(resolveRoute(world(), parse('', h))).toEqual(refused);
    });

    it('a tier-header remap rule (and it does not fall through to an other-header rule)', () => {
      const s = world({
        rules: [
          rule({ id: 'r1', headerValue: 'bulk', target: 'tier:batchonly', priority: 1 }),
          rule({ id: 'r2', headerName: 'x-env', headerValue: 'prod', target: 'tier:fast' }),
        ],
      });
      const r = resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'bulk', 'x-env': 'prod' }));
      expect(r).toEqual(refused);
    });

    it('the direct lookup does not fall through to an other-header rule either', () => {
      const s = world({
        rules: [rule({ id: 'r2', headerName: 'x-env', headerValue: 'prod', target: 'tier:fast' })],
      });
      const r = resolveRoute(
        s,
        parse('auto', { 'x-polyrouter-tier': 'batchonly', 'x-env': 'prod' }),
      );
      expect(r).toEqual(refused);
    });

    it('an other-header rule (and it does not fall through to a default-match rule)', () => {
      const s = world({
        rules: [
          rule({ id: 'r1', headerName: 'x-tenant', headerValue: 'vip', target: 'tier:batchonly' }),
          rule({ id: 'd', matchType: 'default', target: 'tier:fast' }),
        ],
      });
      expect(resolveRoute(s, parse('auto', { 'x-tenant': 'vip' }))).toEqual(refused);
    });

    it('a default-match rule', () => {
      const s = world({
        rules: [rule({ id: 'd', matchType: 'default', target: 'tier:batchonly' })],
      });
      expect(resolveRoute(s, parse('auto'))).toEqual(refused);
      expect(resolveRoute(s, parse(''))).toEqual(refused);
    });

    it('the seeded default tier, with `auto` and with an empty model', () => {
      const s = world({ defaultEntries: [entry('m_def', 0, 'batch')] });
      const expected = { error: 'batch_reserved_tier', detail: 'default' };
      expect(resolveRoute(s, parse('auto'))).toEqual(expected);
      expect(resolveRoute(s, parse(''))).toEqual(expected);
    });

    it('an explicitly named reserved model still resolves (a reservation is not an ACL)', () => {
      expect(resolveRoute(world(), parse('alpha'))).toMatchObject({
        modelId: 'm_a',
        decisionLayer: 'explicit',
      });
    });
  });

  describe('batch_reserved_tier — the smart layers degrade, Layer 0 refuses', () => {
    const smartSnap = (rules: RouteRule[]) =>
      snap({
        tiers: [routeTier('t_default', 'default'), routeTier('t_bo', 'batchonly')],
        models: [model('m_def', 'p1', 'gpt-4o-mini'), model('m_a', 'p1', 'alpha')],
        rules,
        entriesByTierId: new Map([
          ['t_default', [entry('m_def', 0)]],
          ['t_bo', [entry('m_a', 0, 'batch')]],
        ]),
      });

    it('resolveBandTarget returns null for a generic and a scoped band rule', () => {
      const generic = smartSnap([
        rule({ id: 'h', matchType: 'auto_high', target: 'tier:batchonly' }),
        rule({ id: 'l', matchType: 'auto_low', target: 'tier:batchonly' }),
      ]);
      expect(resolveBandTarget(generic, 'auto_high', 'structural', 'r')).toBeNull();
      expect(resolveBandTarget(generic, 'auto_low', 'structural', 'r')).toBeNull();
      const scoped = smartSnap([
        {
          ...rule({ id: 'hs', matchType: 'auto_high', target: 'tier:batchonly' }),
          workloadClass: 'code',
        },
      ]);
      expect(resolveBandTarget(scoped, 'auto_high', 'structural', 'r', 'code')).toBeNull();
    });

    it('resolveWorkloadTarget returns null for a workload rule targeting the tier', () => {
      const s = smartSnap([
        {
          ...rule({ id: 'w', matchType: 'auto_workload', target: 'tier:batchonly' }),
          workloadClass: 'code',
        },
      ]);
      expect(resolveWorkloadTarget(s, 'code', 'workload:code')).toBeNull();
    });

    it('resolveTarget itself returns the typed error (Layer 0 surfaces it)', () => {
      expect(resolveTarget(smartSnap([]), 'tier:batchonly', 'default', 'r')).toEqual({
        error: 'batch_reserved_tier',
        detail: 'batchonly',
      });
    });
  });

  it('ROUTE_ERROR_KINDS lists the new kind beside every existing one', () => {
    expect([...ROUTE_ERROR_KINDS]).toEqual([
      'unknown_model',
      'ambiguous_model',
      'empty_tier',
      'unresolved_target',
      'no_default',
      'batch_only_model',
      'batch_reserved_tier',
      'unknown_tier',
    ]);
  });
});

describe('explicitTierOf — the phase-1 precedence the batch bridge shares (add-batch-bridge)', () => {
  // A bridged tier is the case that matters: an opted-in tier whose key a model also answers
  // to must never be reached as a tier.
  const bridged = (id: string, key: string): RouteTier =>
    routeTier(id, key, { interactiveMode: 'bridge' });
  const base = model('m_base', 'p1', 'gpt-4o');
  const twin = model('m_twin', 'p1', 'gpt-4o:batch', 'batch');

  it('selects the tier for a pure tier key', () => {
    const s = snap({ tiers: [routeTier('t_default', 'default'), bridged('t_night', 'overnight')] });
    expect(explicitTierOf(s, 'overnight')).toEqual({
      kind: 'tier',
      tier: expect.objectContaining({ id: 't_night', key: 'overnight' }),
    });
    expect(explicitTierOf(s, 'default')).toMatchObject({ kind: 'tier' });
  });

  it('selects the model for a bare id even when a tier carries the same key', () => {
    const s = snap({
      tiers: [routeTier('t_default', 'default'), bridged('t_clash', 'gpt-4o')],
      models: [base],
    });
    expect(explicitTierOf(s, 'gpt-4o')).toEqual({
      kind: 'model',
      models: [base],
      qualified: false,
    });
    // ...and resolution agrees: it serves the model, never the tier.
    expect(resolveRoute(s, parse('gpt-4o'))).toMatchObject({
      modelId: 'm_base',
      decisionLayer: 'explicit',
    });
  });

  it('selects the model for a provider-qualified id matching an owned row', () => {
    const s = snap({
      tiers: [routeTier('t_default', 'default'), bridged('t_clash', 'p1:gpt-4o')],
      models: [base],
    });
    expect(explicitTierOf(s, 'p1:gpt-4o')).toEqual({
      kind: 'model',
      models: [base],
      qualified: true,
    });
    expect(resolveRoute(s, parse('p1:gpt-4o'))).toMatchObject({ modelId: 'm_base' });
  });

  it('selects the model for a NON-routable colliding id, which is refused by name, never bridged', () => {
    const s = snap({
      tiers: [routeTier('t_default', 'default'), bridged('t_clash', 'gpt-4o:batch')],
      models: [base, twin],
    });
    expect(explicitTierOf(s, 'gpt-4o:batch')).toEqual({
      kind: 'model',
      models: [twin],
      qualified: false,
    });
    expect(explicitTierOf(s, 'p1:gpt-4o:batch')).toEqual({
      kind: 'model',
      models: [twin],
      qualified: true,
    });
    expect(resolveRoute(s, parse('gpt-4o:batch'))).toMatchObject({ error: 'batch_only_model' });
    expect(resolveRoute(s, parse('p1:gpt-4o:batch'))).toMatchObject({ error: 'batch_only_model' });
  });

  it('selects the model for an AMBIGUOUS colliding id, carrying every owned match', () => {
    const second = model('m_second', 'p2', 'gpt-4o');
    const s = snap({
      tiers: [routeTier('t_default', 'default'), bridged('t_clash', 'gpt-4o')],
      models: [base, second],
    });
    expect(explicitTierOf(s, 'gpt-4o')).toEqual({
      kind: 'model',
      models: [base, second],
      qualified: false,
    });
    expect(resolveRoute(s, parse('gpt-4o'))).toMatchObject({ error: 'ambiguous_model' });
  });

  it('falls through a colon that is part of a bare id, and selects a tier whose key is that string', () => {
    // `acme:fast` matches no (providerId, externalId) pair, no bare id and no tier here.
    const s = snap({ tiers: [routeTier('t_default', 'default'), bridged('t_night', 'overnight')] });
    expect(explicitTierOf(s, 'acme:fast')).toBeNull();
    // A bare external id containing a colon is still found by the bare-id pass.
    const colon = model('m_colon', 'p1', 'llama3:8b');
    expect(explicitTierOf(snap({ models: [colon] }), 'llama3:8b')).toEqual({
      kind: 'model',
      models: [colon],
      qualified: false,
    });
  });

  it('selects nothing for auto, an empty field or an unknown name', () => {
    const s = snap();
    expect(explicitTierOf(s, 'auto')).toBeNull();
    expect(explicitTierOf(s, '')).toBeNull();
    expect(explicitTierOf(s, 'no-such-model')).toBeNull();
    // resolution keeps its own outcome for each: auto/empty fall through, unknown is an error.
    expect(resolveRoute(s, parse('no-such-model'))).toEqual({
      error: 'unknown_model',
      detail: 'no-such-model',
    });
  });

  it('RouteTier carries the bridge mode and drain hint through untouched', () => {
    const until = new Date('2026-12-01T00:00:00Z');
    const t = routeTier('t_night', 'overnight', {
      interactiveMode: 'bridge',
      bridgeDrainUntil: until,
    });
    const sel = explicitTierOf(
      snap({ tiers: [routeTier('t_default', 'default'), t] }),
      'overnight',
    );
    expect(sel).toEqual({ kind: 'tier', tier: t });
    expect(sel !== null && sel.kind === 'tier' ? sel.tier.bridgeDrainUntil : null).toBe(until);
  });
});

describe('DECISION_LAYERS', () => {
  it('pins the full layer vocabulary, path and agent included', () => {
    expect([...DECISION_LAYERS]).toEqual([
      'explicit',
      'header',
      'default',
      'structural',
      'cascade',
      'semantic',
      'workload',
      'path',
      'agent',
      'sticky',
    ]);
  });
});

describe('resolveRoute — tier path pin (add-tier-path-prefix)', () => {
  const rules: RouteRule[] = [
    // the remap value collides with the literal tier key `fast`
    rule({ id: 'remap', headerValue: 'fast', target: 'tier:heavy' }),
    rule({ id: 'shop', headerValue: 'shopping', target: 'tier:fast' }),
    rule({ id: 'toModel', headerValue: 'one', target: 'model:m_heavy' }),
    rule({ id: 'gone', headerValue: 'gone', target: 'model:nope' }),
    rule({ id: 'other', headerName: 'x-team', headerValue: 'a', target: 'tier:fast' }),
    rule({ id: 'dflt', matchType: 'default', target: 'tier:fast' }),
  ];
  const s = snap({
    tiers: [
      routeTier('t_default', 'default'),
      routeTier('t_fast', 'fast'),
      routeTier('t_heavy', 'heavy'),
      routeTier('t_code', 'code'),
      routeTier('t_empty', 'empty'),
      routeTier('t_night', 'night'),
    ],
    entriesByTierId: new Map<string, RouteEntry[]>([
      ['t_default', [entry('m_def', 0)]],
      ['t_fast', [entry('m_fast', 0)]],
      ['t_heavy', [entry('m_heavy', 0)]],
      ['t_code', [entry('m_fast', 0)]],
      ['t_night', [entry('m_def', 0, 'batch')]],
    ]),
    models: [
      model('m_def', 'p1', 'gpt-4o-mini'),
      model('m_fast', 'p1', 'gpt-4o'),
      model('m_heavy', 'p1', 'big'),
    ],
    rules,
  });
  const pinned = (pinnedTier: string, modelField = 'auto', headers: Record<string, string> = {}) =>
    resolveRoute(s, { modelField, headers, pinnedTier });

  it.each(['auto', ''])('a tier key pin records the path layer (model %j)', (modelField) => {
    expect(pinned('code', modelField)).toMatchObject({
      modelId: 'm_fast',
      tierKey: 'code',
      decisionLayer: 'path',
      routingReason: 'tier path: code',
      matchedHeader: null,
    });
  });

  it('a remap value pin beats a colliding tier key and names the owned value', () => {
    expect(pinned('fast')).toMatchObject({
      tierKey: 'heavy',
      decisionLayer: 'path',
      routingReason: 'tier path rule: fast',
      matchedHeader: null,
    });
    expect(pinned('one')).toMatchObject({
      modelId: 'm_heavy',
      tierKey: null,
      decisionLayer: 'path',
      routingReason: 'tier path rule: one',
      matchedHeader: null,
    });
  });

  it('the pin alone is the ask when a tier header is also sent', () => {
    expect(pinned('code', 'auto', { 'x-polyrouter-tier': 'heavy' })).toMatchObject({
      tierKey: 'code',
      decisionLayer: 'path',
    });
  });

  it('an explicit model wins, and a stale pin raises nothing for it', () => {
    for (const pin of ['code', 'cod']) {
      expect(pinned(pin, 'big')).toMatchObject({ modelId: 'm_heavy', decisionLayer: 'explicit' });
      expect(pinned(pin, 'heavy')).toMatchObject({ tierKey: 'heavy', decisionLayer: 'explicit' });
    }
  });

  it.each(['cod', 'Code', 'co%64e', ''])(
    'a pin matching nothing (%j) is unknown_tier despite other-header and default rules',
    (pin) => {
      expect(pinned(pin, 'auto', { 'x-team': 'a', 'x-polyrouter-tier': 'code' })).toStrictEqual({
        error: 'unknown_tier',
      });
    },
  );

  it('a matched pin that cannot serve gets the error the header gets', () => {
    expect(pinned('empty')).toEqual({ error: 'empty_tier', detail: 'empty' });
    expect(pinned('night')).toEqual({ error: 'batch_reserved_tier', detail: 'night' });
    expect(pinned('gone')).toEqual({ error: 'unresolved_target', detail: 'model:nope' });
    for (const ask of ['empty', 'night', 'gone']) {
      expect(resolveRoute(s, parse('auto', { 'x-polyrouter-tier': ask }))).toEqual(pinned(ask));
    }
  });

  it('leaves pin-less decisions as they were', () => {
    expect(resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'code' }))).toMatchObject({
      decisionLayer: 'header',
      routingReason: 'x-polyrouter-tier: code',
      matchedHeader: { name: 'x-polyrouter-tier', value: 'code' },
    });
    expect(resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'shopping' }))).toMatchObject({
      decisionLayer: 'header',
      routingReason: 'header rule x-polyrouter-tier',
      matchedHeader: { name: 'x-polyrouter-tier', value: 'shopping' },
    });
    expect(resolveRoute(s, parse('auto', { 'x-team': 'a' }))).toMatchObject({
      decisionLayer: 'header',
      matchedHeader: { name: 'x-team', value: null },
    });
    expect(resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'cod' }))).toMatchObject({
      decisionLayer: 'default',
      routingReason: 'default rule',
      matchedHeader: null,
    });
  });

  it('tierAskResolves reports a match, not whether it can serve', () => {
    for (const ask of ['code', 'shopping', 'empty', 'night', 'gone']) {
      expect(tierAskResolves(s, ask)).toBe(true);
    }
    for (const ask of ['cod', 'Code', 'a']) expect(tierAskResolves(s, ask)).toBe(false);
  });
});

// add-tier-aliases: a tier-header remap value read from the `model` field.
describe('tier aliases in the model field (add-tier-aliases)', () => {
  const at = (day: number): Date => new Date(Date.UTC(2026, 0, day));
  const remap = (headerValue: string, target: string, over: Partial<RouteRule> = {}): RouteRule =>
    rule({ id: `r-${headerValue}-${target}`, headerValue, target, ...over });
  const models = [
    model('m_def', 'p1', 'gpt-4o-mini'),
    model('m_fast', 'p1', 'gpt-4o'),
    model('m_twin', 'p1', 'gpt-y:batch', 'batch'),
    model('m_dup1', 'p1', 'dup'),
    model('m_dup2', 'p2', 'dup'),
  ];
  const withRules = (rules: RouteRule[], over: Partial<RoutingSnapshot> = {}): RoutingSnapshot =>
    snap({ models, rules, ...over });

  it('selects a tier and serves it explicitly, with no matched header', () => {
    const s = withRules([remap('shopping', 'tier:fast')]);
    expect(explicitTierOf(s, 'shopping')).toMatchObject({
      kind: 'tier',
      tier: { key: 'fast' },
      alias: 'shopping',
    });
    expect(resolveRoute(s, parse('shopping'))).toMatchObject({
      modelId: 'm_fast',
      tierKey: 'fast',
      decisionLayer: 'explicit',
      routingReason: 'explicit alias shopping',
      matchedHeader: null,
    });
  });

  it('selects the exact model row of a model target, with no tier and no chain beyond it', () => {
    const s = withRules([remap('coding', 'model:m_dup2')]);
    expect(explicitTierOf(s, 'coding')).toMatchObject({
      kind: 'model',
      qualified: true,
      alias: 'coding',
    });
    const r = resolveRoute(s, parse('coding')) as RouteDecision;
    expect(r).toMatchObject({
      modelId: 'm_dup2',
      tierKey: null,
      decisionLayer: 'explicit',
      routingReason: 'explicit alias coding',
      matchedHeader: null,
    });
    expect(r.chain).toHaveLength(1);
  });

  it.each(['gpt-4o', 'p1:gpt-4o', 'gpt-y:batch', 'p1:gpt-y:batch', 'dup'])(
    'a model id (%s) beats an alias of the same value',
    (id) => {
      const plain = withRules([]);
      const aliased = withRules([remap(id, 'tier:default')]);
      expect(explicitTierOf(aliased, id)).toEqual(explicitTierOf(plain, id));
      expect(resolveRoute(aliased, parse(id))).toEqual(resolveRoute(plain, parse(id)));
    },
  );

  it('a tier key beats an alias in model, while the header still takes the remap', () => {
    const s = withRules([remap('fast', 'tier:default')]);
    expect(resolveRoute(s, parse('fast'))).toMatchObject({
      tierKey: 'fast',
      routingReason: 'explicit tier fast',
    });
    expect(resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'fast' }))).toMatchObject({
      tierKey: 'default',
      decisionLayer: 'header',
    });
  });

  it('auto and the empty field never reach an alias', () => {
    const s = withRules([remap('auto', 'tier:fast')]);
    expect(explicitTierOf(s, 'auto')).toBeNull();
    expect(explicitTierOf(s, '')).toBeNull();
    expect(resolveRoute(s, parse('auto'))).toMatchObject({ tierKey: 'default' });
  });

  it('only tier-header remaps are aliases, and the match is exact', () => {
    const s = withRules([
      remap('prod', 'tier:fast', { headerName: 'x-env' }),
      remap('by-default', 'tier:fast', { matchType: 'default' }),
      remap('high', 'tier:fast', { matchType: 'auto_high' }),
      remap('low', 'tier:fast', { matchType: 'auto_low' }),
      remap('work', 'tier:fast', { matchType: 'auto_workload' }),
      remap('shopping', 'tier:fast'),
    ]);
    for (const value of ['prod', 'by-default', 'high', 'low', 'work', 'Shopping']) {
      expect(explicitTierOf(s, value)).toBeNull();
      expect(resolveRoute(s, parse(value))).toEqual({ error: 'unknown_model', detail: value });
    }
    const upper = withRules([remap('shopping', 'tier:fast', { headerName: 'X-Polyrouter-Tier' })]);
    expect(explicitTierOf(upper, 'shopping')).toMatchObject({ alias: 'shopping' });
  });

  it.each([
    ['priority', { priority: 1, createdAt: at(2), id: 'z' }, { priority: 0, id: 'a' }],
    ['created_at', { createdAt: at(1), id: 'z' }, { createdAt: at(2), id: 'a' }],
    ['id', { id: 'a' }, { id: 'b' }],
  ])('duplicate values are settled by %s', (_name, winner, loser) => {
    const s = withRules([remap('dupe', 'tier:default', loser), remap('dupe', 'tier:fast', winner)]);
    expect(resolveRoute(s, parse('dupe'))).toMatchObject({ tierKey: 'fast' });
  });

  it('a path pin yields to an alias, whether or not the pin resolves', () => {
    const s = withRules([remap('shopping', 'tier:fast')]);
    for (const pinnedTier of ['default', 'no-such-tier']) {
      expect(resolveRoute(s, { ...parse('shopping'), pinnedTier })).toMatchObject({
        tierKey: 'fast',
        decisionLayer: 'explicit',
      });
    }
  });

  describe('a target that cannot serve', () => {
    it.each(['tier:gone', 'model:gone', 'nonsense'])('%s is unresolved_target', (target) => {
      const s = withRules([remap('a', target)]);
      expect(explicitTierOf(s, 'a')).toEqual({ kind: 'unresolved_alias', alias: 'a', target });
      expect(resolveRoute(s, parse('a'))).toEqual({ error: 'unresolved_target', detail: target });
    });

    it('an empty tier is empty_tier and a twin is batch_only_model', () => {
      const empty = withRules([remap('a', 'tier:fast')], { entriesByTierId: new Map() });
      expect(resolveRoute(empty, parse('a'))).toMatchObject({ error: 'empty_tier' });
      const twin = withRules([remap('a', 'model:m_twin')]);
      expect(resolveRoute(twin, parse('a'))).toMatchObject({ error: 'batch_only_model' });
    });

    it('a wholly reserved tier is refused synchronously and served to a batch', () => {
      const s = withRules([remap('bulk', 'tier:fast')], {
        entriesByTierId: new Map([
          ['t_fast', [entry('m_def', 0, 'batch'), entry('m_fast', 1, 'batch')]],
        ]),
      });
      expect(resolveRoute(s, parse('bulk'))).toEqual({
        error: 'batch_reserved_tier',
        detail: 'fast',
      });
      const batch = { ...parse('bulk'), mode: 'batch' as const };
      expect(resolveRoute(s, batch)).toMatchObject({
        modelId: 'm_def',
        tierKey: 'fast',
        routingReason: 'explicit alias bulk',
      });
      expect(resolveRoute(s, { ...batch, batchEntryPosition: 1 })).toMatchObject({
        modelId: 'm_fast',
      });
    });
  });

  it('auto with the header is unaffected by the value also being an alias', () => {
    const s = withRules([remap('shopping', 'tier:fast')]);
    expect(resolveRoute(s, parse('auto', { 'x-polyrouter-tier': 'shopping' }))).toMatchObject({
      tierKey: 'fast',
      decisionLayer: 'header',
      routingReason: 'header rule x-polyrouter-tier',
      matchedHeader: { name: 'x-polyrouter-tier', value: 'shopping' },
    });
  });

  it('without a tier-header remap the selection is what it was', () => {
    const s = withRules([remap('prod', 'tier:fast', { headerName: 'x-env' })]);
    const expected: Array<[string, unknown]> = [
      ['', null],
      ['auto', null],
      ['nope', null],
      ['prod', null],
      ['fast', { kind: 'tier', tier: s.tiers[1] }],
      ['gpt-4o', { kind: 'model', models: [models[1]], qualified: false }],
      ['p1:gpt-4o', { kind: 'model', models: [models[1]], qualified: true }],
      ['dup', { kind: 'model', models: [models[3], models[4]], qualified: false }],
    ];
    for (const [field, selection] of expected) {
      expect(explicitTierOf(s, field)).toEqual(selection);
    }
    expect(listTierAliases(s)).toEqual([]);
  });

  // The drift guard: listed if and only if phase 1 reads the value as an alias that can serve.
  it('lists exactly the values that resolve to a servable alias, once each, in rule order', () => {
    const values = [
      'auto',
      'default',
      'fast',
      'gpt-4o',
      'p1:gpt-4o',
      'gpt-y:batch',
      'p1:gpt-y:batch',
      'dup',
      'shopping',
      'coding',
      'Coding',
      'p9:other',
    ];
    const targets = [
      'tier:fast',
      'tier:default',
      'tier:gone',
      'model:m_fast',
      'model:m_twin',
      'model:gone',
    ];
    const rules: RouteRule[] = [];
    values.forEach((value, v) => {
      targets.forEach((target, t) => {
        // One rule per value and target, the priorities rotated so a different one wins each.
        rules.push(remap(value, target, { priority: (t + v) % targets.length }));
      });
      rules.push(remap(`only-${value}`, targets[v % targets.length]!));
      rules.push(remap(`other-${value}`, 'tier:fast', { headerName: 'x-env' }));
    });
    const s = withRules(rules);
    const servable = (value: string): boolean => {
      const selected = explicitTierOf(s, value);
      if (selected === null || selected.kind === 'unresolved_alias') return false;
      if (selected.alias === undefined) return false;
      return selected.kind === 'tier' || selected.models.every((m) => m.variant === null);
    };
    const everyValue = [...new Set(rules.map((r) => r.headerValue!))];
    const listed = listTierAliases(s);
    expect(new Set(listed)).toEqual(new Set(everyValue.filter(servable)));
    expect(listed).toHaveLength(new Set(listed).size);
    // Non-vacuous on both sides, and every listed id resolves.
    expect(listed.length).toBeGreaterThan(3);
    expect(everyValue.length - listed.length).toBeGreaterThan(3);
    for (const value of listed) {
      expect(isRouteError(resolveRoute(s, parse(value)))).toBe(false);
    }
  });

  it('orders aliases by their winning rule', () => {
    const s = withRules([
      remap('later', 'tier:fast', { createdAt: at(3) }),
      remap('first', 'tier:fast', { priority: 5 }),
      remap('middle', 'tier:fast', { createdAt: at(2) }),
    ]);
    expect(listTierAliases(s)).toEqual(['first', 'middle', 'later']);
  });
});

describe('resolveRoute — agent default tier (add-agent-default-tier)', () => {
  const rules: RouteRule[] = [
    rule({ id: 'shop', headerValue: 'shopping', target: 'tier:fast' }),
    rule({ id: 'other', headerName: 'x-team', headerValue: 'a', target: 'tier:fast' }),
    rule({ id: 'dflt', matchType: 'default', target: 'tier:fast' }),
  ];
  const s = snap({
    tiers: [
      routeTier('t_default', 'default'),
      routeTier('t_fast', 'fast'),
      routeTier('t_heavy', 'heavy'),
      routeTier('t_empty', 'empty'),
      routeTier('t_night', 'night', { interactiveMode: 'bridge' }),
    ],
    entriesByTierId: new Map<string, RouteEntry[]>([
      ['t_default', [entry('m_def', 0)]],
      ['t_fast', [entry('m_fast', 0)]],
      ['t_heavy', [entry('m_heavy', 0)]],
      ['t_night', [entry('m_def', 0, 'batch')]],
    ]),
    models: [
      model('m_def', 'p1', 'gpt-4o-mini'),
      model('m_fast', 'p1', 'gpt-4o'),
      model('m_heavy', 'p1', 'big'),
    ],
    rules,
  });
  const ask = (
    agentDefaultTier: string,
    modelField = 'auto',
    headers: Record<string, string> = {},
    pinnedTier?: string,
  ) =>
    resolveRoute(s, {
      modelField,
      headers,
      agentDefaultTier,
      ...(pinnedTier !== undefined ? { pinnedTier } : {}),
    });

  it.each(['auto', ''])('pins on model %j, over the default rule', (modelField) => {
    expect(ask('heavy', modelField)).toMatchObject({
      modelId: 'm_heavy',
      tierKey: 'heavy',
      decisionLayer: 'agent',
      routingReason: 'agent default tier heavy',
      matchedHeader: null,
    });
  });

  it('pins over the seeded default tier too', () => {
    const bare = { ...s, rules: [] };
    expect(
      resolveRoute(bare, { modelField: 'auto', headers: {}, agentDefaultTier: 'heavy' }),
    ).toMatchObject({ modelId: 'm_heavy', decisionLayer: 'agent' });
  });

  it('loses to an explicit model, tier key and alias', () => {
    expect(ask('heavy', 'gpt-4o')).toMatchObject({ modelId: 'm_fast', decisionLayer: 'explicit' });
    expect(ask('heavy', 'fast')).toMatchObject({ tierKey: 'fast', decisionLayer: 'explicit' });
    expect(ask('heavy', 'shopping')).toMatchObject({ tierKey: 'fast', decisionLayer: 'explicit' });
  });

  it('loses to a resolving header ask, a path pin and an other-header rule', () => {
    expect(ask('heavy', 'auto', { 'x-polyrouter-tier': 'fast' })).toMatchObject({
      decisionLayer: 'header',
    });
    expect(ask('heavy', 'auto', {}, 'fast')).toMatchObject({ decisionLayer: 'path' });
    expect(ask('heavy', 'auto', { 'x-team': 'a' })).toMatchObject({ decisionLayer: 'header' });
    // an advisory header value matches nothing, so the pin still applies
    expect(ask('heavy', 'auto', { 'x-polyrouter-tier': 'no-such' })).toMatchObject({
      decisionLayer: 'agent',
    });
  });

  it('never maps an unrecognized model to the pin', () => {
    expect(ask('heavy', 'typo')).toEqual({ error: 'unknown_model', detail: 'typo' });
  });

  it('a pinned tier that cannot serve is its own error', () => {
    expect(ask('empty')).toEqual({ error: 'empty_tier', detail: 'empty' });
    expect(ask('night')).toEqual({ error: 'batch_reserved_tier', detail: 'night' });
  });

  it('a missing pinned tier degrades and only the default decision names it', () => {
    expect(ask('gone')).toMatchObject({
      modelId: 'm_fast',
      decisionLayer: 'default',
      routingReason: 'default rule (agent default tier "gone" unavailable)',
    });
    const bare = { ...s, rules: [] };
    expect(
      resolveRoute(bare, { modelField: 'auto', headers: {}, agentDefaultTier: 'gone' }),
    ).toMatchObject({
      tierKey: 'default',
      routingReason: 'auto → default tier (agent default tier "gone" unavailable)',
    });
    // a more specific ask never mentions it
    expect(JSON.stringify(ask('gone', 'fast'))).not.toContain('gone');
    expect(JSON.stringify(ask('gone', 'auto', { 'x-team': 'a' }))).not.toContain('gone');
  });

  it('no pin is identical to today’s output', () => {
    for (const modelField of ['auto', '', 'fast']) {
      const plain = resolveRoute(s, { modelField, headers: {} });
      expect(plain).not.toHaveProperty('error');
      expect(JSON.stringify(plain)).not.toContain('agent');
    }
  });

  it('is a listed decision layer', () => {
    expect(DECISION_LAYERS).toContain('agent');
  });
});

describe("resolveTarget under the 'sticky' layer (add-sticky-auto-routing)", () => {
  it('yields the same chain a band would', () => {
    const band = resolveTarget(snap(), 'tier:fast', 'structural', 'r');
    const held = resolveTarget(snap(), 'tier:fast', 'sticky', 'r');
    expect(held).toEqual({ ...band, decisionLayer: 'sticky' });
  });

  it.each(['tier:gone', 'model:gone'])('returns a typed error for %s', (target) => {
    expect(resolveTarget(snap(), target, 'sticky', 'r')).toHaveProperty('error');
  });

  it('returns a typed error for an emptied chain', () => {
    const empty = snap({ entriesByTierId: new Map() });
    expect(resolveTarget(empty, 'tier:fast', 'sticky', 'r')).toHaveProperty('error');
  });
});
