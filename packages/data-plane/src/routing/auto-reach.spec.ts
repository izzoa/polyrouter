/** `autoReachTargets` (add-tier-limits-to-models-listing): the set the `auto` listing floor
 * is computed over, pinned against what the resolvers can actually produce. */
import {
  TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  WORKLOAD_CLASSES,
} from '@polyrouter/shared/server';
import {
  autoReachTargets,
  isRouteError,
  resolveBandTarget,
  resolveRoute,
  resolveTarget,
  resolveWorkloadTarget,
  type RouteRule,
  type RouteTier,
  type RoutingSnapshot,
} from './resolve';

const tier = (key: string): RouteTier => ({
  id: `t_${key}`,
  key,
  interactiveMode: 'refuse',
  bridgeDrainUntil: null,
  bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  bridgeCacheTtl: 'keep',
});

let seq = 0;
const rule = (matchType: string, target: string, over: Partial<RouteRule> = {}): RouteRule => ({
  id: `r${String(++seq).padStart(3, '0')}`,
  matchType,
  headerName: 'x-polyrouter-tier',
  headerValue: null,
  workloadClass: null,
  target,
  priority: 0,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

/** One single-member tier per key, its model `m_<key>`. */
function snap(keys: string[], rules: RouteRule[]): RoutingSnapshot {
  return {
    tiers: keys.map(tier),
    entriesByTierId: new Map(
      keys.map((k) => [`t_${k}`, [{ modelId: `m_${k}`, position: 0, mode: 'any' as const }]]),
    ),
    rules,
    models: keys.map((k) => ({
      id: `m_${k}`,
      providerId: 'p1',
      externalModelId: k,
      variant: null,
    })),
  };
}

const sorted = (s: RoutingSnapshot): { baseline: string | null; others: string[] } => {
  const reach = autoReachTargets(s);
  return { baseline: reach.baseline, others: [...reach.others].sort() };
};

describe('autoReachTargets', () => {
  it('is the default tier alone with no rules, and has no baseline without one', () => {
    expect(sorted(snap(['default'], []))).toEqual({ baseline: 'tier:default', others: [] });
    expect(autoReachTargets(snap(['other'], [])).baseline).toBeNull();
  });

  it('takes the highest-ordered default rule over the default tier', () => {
    const s = snap(
      ['default', 'a', 'b'],
      [rule('default', 'tier:b'), rule('default', 'tier:a', { priority: 5 })],
    );
    expect(sorted(s)).toEqual({ baseline: 'tier:a', others: [] });
  });

  it('adds nothing for a lower-ordered rule of the same band and scope', () => {
    const s = snap(
      ['default', 'a', 'b'],
      [
        rule('auto_high', 'tier:a', { priority: 2 }),
        rule('auto_high', 'tier:b'),
        rule('auto_workload', 'tier:a', { workloadClass: 'code', priority: 2 }),
        rule('auto_workload', 'tier:b', { workloadClass: 'code' }),
      ],
    );
    expect(sorted(s).others).toEqual(['tier:a', 'tier:a']);
  });

  it('counts a class-scoped band rule beside the generic one', () => {
    const s = snap(
      ['default', 'a', 'b'],
      [rule('auto_low', 'tier:a'), rule('auto_low', 'tier:b', { workloadClass: 'code' })],
    );
    expect(sorted(s).others).toEqual(['tier:a', 'tier:b']);
  });

  it('counts no header rule and no tier-header remap', () => {
    const s = snap(
      ['default', 'tiny'],
      [
        rule('header', 'tier:tiny', { headerValue: 'shopping' }),
        rule('header', 'tier:tiny', { headerName: 'x-env', headerValue: 'prod' }),
      ],
    );
    expect(sorted(s)).toEqual({ baseline: 'tier:default', others: [] });
  });

  it('is unchanged by the storage order of rules of different kinds', () => {
    const rules = [
      rule('default', 'tier:a'),
      rule('auto_high', 'tier:b'),
      rule('auto_workload', 'tier:c', { workloadClass: 'vision' }),
    ];
    const keys = ['default', 'a', 'b', 'c'];
    expect(sorted(snap(keys, [...rules].reverse()))).toEqual(sorted(snap(keys, rules)));
  });

  describe('the calling agent pin', () => {
    const s = snap(['default', 'a', 'b'], [rule('default', 'tier:a'), rule('auto_high', 'tier:b')]);

    it('replaces the whole set when it names a snapshot tier', () => {
      expect(autoReachTargets(s, 'b')).toEqual({ baseline: 'tier:b', others: [] });
      expect(autoReachTargets(s, 'default')).toEqual({ baseline: 'tier:default', others: [] });
    });

    it('is ignored when it names no tier, or is absent', () => {
      const unpinned = autoReachTargets(s);
      for (const pin of ['gone', undefined, null, '']) {
        expect(autoReachTargets(s, pin)).toEqual(unpinned);
      }
    });
  });

  // The drift guard: whatever `auto` can resolve to with no header is in the counted set.
  it('covers every chain the header-less resolvers can produce', () => {
    const scopes = [...WORKLOAD_CLASSES];
    const keys = [
      'default',
      'base',
      'high',
      'low',
      ...scopes.flatMap((c) => [`w-${c}`, `high-${c}`, `low-${c}`]),
    ];
    const s = snap(keys, [
      rule('default', 'tier:base'),
      rule('auto_high', 'tier:high'),
      rule('auto_low', 'tier:low'),
      ...scopes.flatMap((c) => [
        rule('auto_workload', `tier:w-${c}`, { workloadClass: c }),
        rule('auto_high', `tier:high-${c}`, { workloadClass: c }),
        rule('auto_low', `tier:low-${c}`, { workloadClass: c }),
      ]),
    ]);
    const reach = autoReachTargets(s);
    const counted = new Set(
      [reach.baseline!, ...reach.others].flatMap((t) => {
        const d = resolveTarget(s, t, 'default', 'counted');
        return isRouteError(d) ? [] : d.chain.map((c) => c.modelId);
      }),
    );
    const layer0 = resolveRoute(s, { modelField: 'auto', headers: {} });
    const produced = [
      isRouteError(layer0) ? null : layer0,
      ...['auto_high', 'auto_low'].flatMap((band) =>
        [undefined, ...scopes].map((c) => resolveBandTarget(s, band, 'structural', 'x', c)),
      ),
      ...scopes.map((c) => resolveWorkloadTarget(s, c, 'x')),
    ];
    const reached = produced.flatMap((d) => (d === null ? [] : d.chain.map((c) => c.modelId)));
    // Every resolver call produced a chain, so the check is not vacuous.
    expect(new Set(reached).size).toBe(keys.length - 1);
    expect(reached.filter((id) => !counted.has(id))).toEqual([]);
    expect(counted.has('m_default')).toBe(false); // shadowed by the default rule
  });
});
