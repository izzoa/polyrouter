import { describe, expect, it } from 'vitest';
import type { RuleDto, TierDto, TierEntryDto } from './api';
import { isEffectiveHeaderRule, tierReservation, type ImplicitPath } from './tierReservation';

const T0 = '2026-07-01T00:00:00.000Z';
const T1 = '2026-07-02T00:00:00.000Z';

function tier(key: string): TierDto {
  return {
    id: `t-${key}`,
    key,
    displayName: null,
    description: null,
    createdAt: T0,
    interactiveMode: 'refuse',
    bridgeAttemptDeadlineMs: 10_800_000,
    bridgeTurnTotalMs: 86_400_000,
    bridgeCacheTtl: 'keep',
  };
}

function rule(over: Partial<RuleDto>): RuleDto {
  return {
    id: 'r1',
    matchType: 'header',
    workloadClass: null,
    headerName: 'x-polyrouter-tier',
    headerValue: 'shopping',
    target: 'tier:batchy',
    priority: 0,
    createdAt: T0,
    ...over,
  };
}

/** A chain from a mode string: `B` = reserved for batch, `a` = any. Model id `m<i>`. */
function chain(tierId: string, modes: string): TierEntryDto[] {
  return [...modes].map((c, i) => ({
    id: `${tierId}-e${String(i)}`,
    tierId,
    modelId: `m${String(i)}`,
    position: i,
    mode: c === 'B' ? ('batch' as const) : ('any' as const),
    model: null,
  }));
}

const BATCHY = tier('batchy');
const DEFAULT = tier('default');
const kinds = (paths: ImplicitPath[]): string[] => paths.map((p) => p.kind);
const ruleIds = (paths: ImplicitPath[]): string[] =>
  paths.map((p) => (p.kind === 'default_tier' ? 'default_tier' : p.rule.id));

describe('tierReservation — batchOnly (the shared predicate)', () => {
  it('is true only for a non-empty chain whose every entry is reserved', () => {
    expect(tierReservation(BATCHY, chain('b', 'B'), []).batchOnly).toBe(true);
    expect(tierReservation(BATCHY, chain('b', 'BB'), []).batchOnly).toBe(true);
    expect(tierReservation(BATCHY, chain('b', 'Ba'), []).batchOnly).toBe(false);
    expect(tierReservation(BATCHY, chain('b', 'aB'), []).batchOnly).toBe(false);
    expect(tierReservation(BATCHY, [], []).batchOnly).toBe(false);
  });

  it('an empty tier has no first reserved entry, no later ones and no paths', () => {
    const empty = tierReservation(DEFAULT, [], []);
    expect(empty).toEqual({
      batchOnly: false,
      firstReserved: null,
      laterReserved: [],
      implicitPaths: [],
    });
  });

  it('a mixed tier is not batch only and lists no refusal path, even for the default tier', () => {
    const mixed = tierReservation(DEFAULT, chain('d', 'Ba'), [
      rule({ id: 'h', target: 'tier:default' }),
    ]);
    expect(mixed.batchOnly).toBe(false);
    expect(mixed.implicitPaths).toEqual([]);
    // ...but it still has a first reserved entry: a batch uses it, interactive requests do not.
    expect(mixed.firstReserved?.modelId).toBe('m0');
  });
});

describe('tierReservation — firstReserved / laterReserved', () => {
  it('names the LOWEST-position reserved entry when reservations are not contiguous', () => {
    const r = tierReservation(BATCHY, chain('b', 'aBaB'), []); // [any, B, any, B]
    expect(r.firstReserved?.position).toBe(1);
    expect(r.firstReserved?.modelId).toBe('m1');
    expect(r.laterReserved).toEqual(['m3']);
  });

  it('is order-independent: it sorts by position, not by array order', () => {
    const shuffled = [...chain('b', 'BBB')].reverse();
    const r = tierReservation(BATCHY, shuffled, []);
    expect(r.firstReserved?.modelId).toBe('m0');
    expect(r.laterReserved).toEqual(['m1', 'm2']);
  });

  it('one reserved entry has no later ones; [B, any, B] has only the third', () => {
    expect(tierReservation(BATCHY, chain('b', 'B'), []).laterReserved).toEqual([]);
    expect(tierReservation(BATCHY, chain('b', 'aaa'), []).firstReserved).toBeNull();
    const r = tierReservation(BATCHY, chain('b', 'BaB'), []);
    expect(r.firstReserved?.modelId).toBe('m0');
    expect(r.laterReserved).toEqual(['m2']);
  });

  it('unreserving the first reserved row moves the referent', () => {
    const before = tierReservation(BATCHY, chain('b', 'BB'), []);
    expect(before.firstReserved?.modelId).toBe('m0');
    expect(before.laterReserved).toEqual(['m1']);
    const after = tierReservation(BATCHY, chain('b', 'aB'), []);
    expect(after.firstReserved?.modelId).toBe('m1');
    expect(after.laterReserved).toEqual([]);
  });
});

describe('tierReservation — implicitPaths', () => {
  it('the default tier lists itself while no default-match rule exists', () => {
    const r = tierReservation(DEFAULT, chain('d', 'BB'), []);
    expect(r.implicitPaths).toEqual([{ kind: 'default_tier' }]);
  });

  it('a non-default tier reached only by name lists nothing', () => {
    expect(tierReservation(BATCHY, chain('b', 'BB'), []).implicitPaths).toEqual([]);
    // Rules that do not target it (another tier, a model, a band) add nothing either.
    const unrelated = [
      rule({ id: 'other', target: 'tier:cheap' }),
      rule({ id: 'model', headerValue: 'x', target: 'model:abc' }),
      rule({ id: 'band', matchType: 'auto_high', target: 'tier:batchy' }),
      rule({
        id: 'work',
        matchType: 'auto_workload',
        workloadClass: 'code',
        target: 'tier:batchy',
      }),
    ];
    expect(tierReservation(BATCHY, chain('b', 'BB'), unrelated).implicitPaths).toEqual([]);
  });

  it('a default-match rule suppresses the default path, whatever it targets', () => {
    for (const target of ['tier:cheap', 'model:abc', 'tier:gone', 'garbage']) {
      const r = tierReservation(DEFAULT, chain('d', 'BB'), [
        rule({ id: 'd', matchType: 'default', headerValue: null, target }),
      ]);
      expect(r.batchOnly).toBe(true);
      expect(r.implicitPaths).toEqual([]);
    }
  });

  it('the effective default-match rule targeting the tier is listed', () => {
    const d = rule({ id: 'd', matchType: 'default', headerValue: null, target: 'tier:batchy' });
    const r = tierReservation(BATCHY, chain('b', 'BB'), [d]);
    expect(r.implicitPaths).toEqual([{ kind: 'default_rule', rule: d }]);
  });

  it('a default-match rule targeting the default tier lists the rule, not the seeded path', () => {
    const d = rule({ id: 'd', matchType: 'default', headerValue: null, target: 'tier:default' });
    const r = tierReservation(DEFAULT, chain('d', 'BB'), [d]);
    expect(r.implicitPaths).toEqual([{ kind: 'default_rule', rule: d }]);
  });

  it('two default-match rules: only the effective one lists its tier; the shadowed one lists nothing', () => {
    const winner = rule({
      id: 'win',
      matchType: 'default',
      headerValue: null,
      target: 'tier:batchy',
      priority: 5,
    });
    const shadowed = rule({
      id: 'shadow',
      matchType: 'default',
      headerValue: null,
      target: 'tier:other',
      priority: 0,
    });
    const rules = [shadowed, winner]; // input order must not matter
    expect(ruleIds(tierReservation(BATCHY, chain('b', 'BB'), rules).implicitPaths)).toEqual([
      'win',
    ]);
    expect(tierReservation(tier('other'), chain('o', 'BB'), rules).implicitPaths).toEqual([]);
    // A shadowed rule targeting the wholly reserved tier adds no line either.
    const flipped = [
      { ...winner, target: 'tier:other' },
      { ...shadowed, target: 'tier:batchy' },
    ];
    expect(tierReservation(BATCHY, chain('b', 'BB'), flipped).implicitPaths).toEqual([]);
  });

  it('a header rule (tier-header remap or other header) targeting the tier is listed with its name and value', () => {
    const remap = rule({ id: 'remap', headerName: 'x-polyrouter-tier', headerValue: 'shopping' });
    const other = rule({ id: 'zother', headerName: 'x-team', headerValue: 'finance' });
    const r = tierReservation(BATCHY, chain('b', 'BB'), [other, remap]);
    // equal priority and createdAt: the id breaks the tie, as the proxy does
    expect(r.implicitPaths).toEqual([
      { kind: 'header_rule', rule: remap, name: 'x-polyrouter-tier', value: 'shopping' },
      { kind: 'header_rule', rule: other, name: 'x-team', value: 'finance' },
    ]);
  });

  it('two header rules with the same name and value: only the effective one is listed', () => {
    const winner = rule({ id: 'win', target: 'tier:batchy', priority: 3 });
    const shadowed = rule({ id: 'shadow', target: 'tier:other', priority: 0 });
    const rules = [shadowed, winner];
    expect(ruleIds(tierReservation(BATCHY, chain('b', 'BB'), rules).implicitPaths)).toEqual([
      'win',
    ]);
    // The shadowed rule's own tier lists nothing for it.
    expect(tierReservation(tier('other'), chain('o', 'BB'), rules).implicitPaths).toEqual([]);
    // Flip the targets: the effective rule now points elsewhere, so the wholly reserved
    // tier is not reached by this header at all.
    const flipped = [
      { ...winner, target: 'tier:other' },
      { ...shadowed, target: 'tier:batchy' },
    ];
    expect(tierReservation(BATCHY, chain('b', 'BB'), flipped).implicitPaths).toEqual([]);
  });

  it('a header NAME differing only in case is the same name', () => {
    const winner = rule({ id: 'win', headerName: 'X-Team', headerValue: 'finance', priority: 2 });
    const lower = rule({
      id: 'low',
      headerName: 'x-team',
      headerValue: 'finance',
      priority: 0,
      target: 'tier:other',
    });
    expect(
      ruleIds(tierReservation(BATCHY, chain('b', 'BB'), [lower, winner]).implicitPaths),
    ).toEqual(['win']);
    // The shadowed lower-case twin targeting the reserved tier is not listed.
    const shadowedTwin = [
      { ...winner, target: 'tier:other' },
      { ...lower, target: 'tier:batchy' },
    ];
    expect(tierReservation(BATCHY, chain('b', 'BB'), shadowedTwin).implicitPaths).toEqual([]);
  });

  it('header rules with different values targeting the same tier are both listed', () => {
    const a = rule({ id: 'a', headerValue: 'shopping' });
    const b = rule({ id: 'b', headerValue: 'research' });
    expect(ruleIds(tierReservation(BATCHY, chain('b', 'BB'), [a, b]).implicitPaths)).toEqual([
      'a',
      'b',
    ]);
  });

  it('a different header NAME with the same value is a different rule, not a duplicate', () => {
    const a = rule({ id: 'a', headerName: 'x-team', headerValue: 'ops', priority: 9 });
    const b = rule({ id: 'b', headerName: 'x-env', headerValue: 'ops', priority: 0 });
    expect(ruleIds(tierReservation(BATCHY, chain('b', 'BB'), [a, b]).implicitPaths)).toEqual([
      'a',
      'b',
    ]);
  });

  it('a header rule with no value is never matched, so it is never listed', () => {
    const r = tierReservation(BATCHY, chain('b', 'BB'), [rule({ id: 'nv', headerValue: null })]);
    expect(r.implicitPaths).toEqual([]);
  });

  it('orders paths stably — default rule, then header rules by effective order — whatever the input order', () => {
    const d = rule({ id: 'd', matchType: 'default', headerValue: null, target: 'tier:batchy' });
    const h1 = rule({ id: 'h1', headerValue: 'one', priority: 1 });
    const h2 = rule({ id: 'h2', headerValue: 'two', priority: 9 });
    const h3 = rule({ id: 'h3', headerValue: 'three', priority: 1, createdAt: T1 });
    const expected = ['default_rule', 'header_rule', 'header_rule', 'header_rule'];
    for (const rules of [
      [d, h1, h2, h3],
      [h3, h2, h1, d],
      [h2, d, h3, h1],
    ]) {
      const r = tierReservation(BATCHY, chain('b', 'BB'), rules);
      expect(kinds(r.implicitPaths)).toEqual(expected);
      // priority DESC (h2), then createdAt (h1 before h3)
      expect(ruleIds(r.implicitPaths)).toEqual(['d', 'h2', 'h1', 'h3']);
    }
  });

  it('is empty for a tier that is not wholly reserved, however many rules reach it', () => {
    const r = tierReservation(BATCHY, chain('b', 'Ba'), [
      rule({ id: 'd', matchType: 'default', headerValue: null, target: 'tier:batchy' }),
      rule({ id: 'h' }),
    ]);
    expect(r.implicitPaths).toEqual([]);
  });
});

describe('isEffectiveHeaderRule — the one effectiveness test', () => {
  const a = rule({ id: 'a', target: 'tier:x', priority: 5 });
  const b = rule({ id: 'b', target: 'tier:y', priority: 1 });

  it('is true only for the first rule under the proxy order for its (name, value)', () => {
    expect(isEffectiveHeaderRule(a, [a, b])).toBe(true);
    expect(isEffectiveHeaderRule(b, [a, b])).toBe(false);
    expect(isEffectiveHeaderRule(b, [b])).toBe(true);
  });

  it('breaks priority ties by createdAt, then by id', () => {
    const early = rule({ id: 'z', createdAt: T0 });
    const late = rule({ id: 'a', createdAt: T1 });
    expect(isEffectiveHeaderRule(early, [early, late])).toBe(true);
    expect(isEffectiveHeaderRule(late, [early, late])).toBe(false);
    const idA = rule({ id: 'a' });
    const idB = rule({ id: 'b' });
    expect(isEffectiveHeaderRule(idA, [idB, idA])).toBe(true);
    expect(isEffectiveHeaderRule(idB, [idB, idA])).toBe(false);
  });

  it('compares the name case-insensitively and the value exactly', () => {
    const upper = rule({ id: 'u', headerName: 'X-Team', headerValue: 'Ops', priority: 9 });
    const lower = rule({ id: 'l', headerName: 'x-team', headerValue: 'Ops', priority: 0 });
    const otherValue = rule({ id: 'v', headerName: 'x-team', headerValue: 'ops', priority: 0 });
    expect(isEffectiveHeaderRule(lower, [upper, lower])).toBe(false);
    expect(isEffectiveHeaderRule(otherValue, [upper, otherValue])).toBe(true);
  });

  it('is false for a non-header rule and for a header rule with no value', () => {
    expect(isEffectiveHeaderRule(rule({ matchType: 'default', headerValue: null }), [])).toBe(
      false,
    );
    expect(isEffectiveHeaderRule(rule({ headerValue: null }), [])).toBe(false);
    expect(isEffectiveHeaderRule(rule({ matchType: 'auto_high' }), [])).toBe(false);
  });
});
