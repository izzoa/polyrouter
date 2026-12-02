// add-bridge-cache-policy task 9.2: the submission's cache step, every branch of the design's
// state table by value. The request is the IR the Anthropic intake builds from a client's wire
// body, deep-frozen, so any write to the caller's object throws.
import {
  applyCachePolicy,
  getAdapter,
  minCacheableTokens,
  type CacheLevers,
  type NormalizedRequest,
} from '@polyrouter/data-plane';
import { runCacheStep, type CacheStepInput, type CacheStepResult } from './bridge-cache-step';

const ANTHROPIC: CacheLevers = { ttl: true, cacheKey: false };
const OPENAI: CacheLevers = { ttl: false, cacheKey: true };
const OPENROUTER: CacheLevers = { ttl: false, cacheKey: false };

const PLAIN = { type: 'ephemeral' } as const;
const FIVE = { type: 'ephemeral', ttl: '5m' } as const;
const HOUR = { type: 'ephemeral', ttl: '1h' } as const;

const text = (t: string, cache_control?: object) => ({
  type: 'text',
  text: t,
  ...(cache_control !== undefined ? { cache_control } : {}),
});

function freeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

/** A Messages request whose one user turn is `content`. */
const ir = (content: readonly object[], over: Record<string, unknown> = {}): NormalizedRequest =>
  freeze(
    getAdapter('anthropic').requestIn({
      model: 'night',
      max_tokens: 64,
      messages: [{ role: 'user', content }],
      ...over,
    }),
  );

const MARKED = ir([text('a', PLAIN), text('b', PLAIN)], { system: [text('s', PLAIN)] });
const BARE = ir([text('a')]);
/** Five breakpoints: a layout the provider rejects. */
const TOO_MANY = ir([0, 1, 2, 3, 4].map((i) => text(String(i), PLAIN)));

const input = (over: Partial<CacheStepInput> = {}): CacheStepInput => ({
  request: MARKED,
  levers: ANTHROPIC,
  tierTtl: '1h',
  rate1h: 2,
  promptCacheKey: null,
  chars: 100_000,
  externalModelId: 'claude-unlisted',
  requestKeep: false,
  ...over,
});

const submitted = (result: CacheStepResult) => {
  if ('kind' in result) throw new Error('the step refused');
  return result;
};
const step = (over: Partial<CacheStepInput> = {}) => submitted(runCacheStep(input(over)));

/** Every `ttl` the serialized wire states, in wire order, null for a marker with none. */
function wireTtls(request: NormalizedRequest): Array<string | null> {
  const found: Array<string | null> = [];
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'cache_control') found.push((child as { ttl?: string }).ttl ?? null);
      else visit(child);
    }
  };
  visit(getAdapter('anthropic').requestOut(request));
  return found;
}

describe('runCacheStep (add-bridge-cache-policy task 9.2)', () => {
  it('a keep tier rewrites nothing, counts nothing, and records what the client sent', () => {
    const plain = step({ tierTtl: 'keep' });
    expect(plain.request).toBe(MARKED);
    expect(plain).toMatchObject({ outcome: null, cacheTtl: '5m' });
    const hour = ir([text('a', HOUR)]);
    expect(step({ tierTtl: 'keep', request: hour })).toMatchObject({
      outcome: null,
      cacheTtl: '1h',
    });
    expect(step({ tierTtl: 'keep', request: BARE })).toMatchObject({
      outcome: null,
      cacheTtl: null,
    });
    // Whatever the rate: a keep tier has no policy to gate.
    expect(step({ tierTtl: 'keep', rate1h: null }).outcome).toBeNull();
  });

  it('upgrades every plain marker where the seam offers the lever and the rate is known', () => {
    const out = step();
    expect(out.outcome).toBe('applied');
    expect(wireTtls(out.request)).toEqual(['1h', '1h', '1h']);
    // The recorded value is the submitted item's, which the policy made 1-hour.
    expect(out.cacheTtl).toBe('1h');
    expect(out.request).toEqual(
      applyCachePolicy(MARKED, { ttl: '1h', promptCacheKey: null }).request,
    );
    expect(step()).toEqual(out);
  });

  it('is unchanged when every marker already says one hour', () => {
    const request = ir([text('a', HOUR), text('b', HOUR)]);
    const out = step({ request });
    expect(out).toMatchObject({ outcome: 'unchanged', cacheTtl: '1h' });
    expect(out.request).toEqual(request);
  });

  it('leaves an explicit five-minute marker, and the whole request with it, as sent', () => {
    // One hour first, so the client's own layout is one the provider takes.
    const request = ir([text('a', FIVE)], { system: [text('s', PLAIN)] });
    const out = step({ request });
    expect(out).toMatchObject({ outcome: 'unchanged', cacheTtl: '5m' });
    expect(out.request).toEqual(request);
  });

  it('never adds a marker to a request that has none', () => {
    const out = step({ request: BARE });
    expect(out).toMatchObject({ outcome: 'no_markers', cacheTtl: null });
    expect(out.request).toEqual(BARE);
    // However short: nothing is cached because nothing was asked, not because it is short.
    expect(step({ request: BARE, externalModelId: 'claude-sonnet-5-5', chars: 40 }).outcome).toBe(
      'no_markers',
    );
  });

  it('offers nothing to a seam with no TTL lever, and does not judge its layout', () => {
    for (const levers of [OPENAI, OPENROUTER]) {
      const out = step({ levers });
      expect(out.request).toBe(MARKED);
      expect(out).toMatchObject({ outcome: 'not_offered', cacheTtl: null });
      const violating = step({ levers, request: TOO_MANY });
      expect(violating.request).toBe(TOO_MANY);
      expect(violating.outcome).toBe('not_offered');
      expect(step({ levers, tierTtl: 'keep' })).toMatchObject({ outcome: null, cacheTtl: null });
    }
  });

  it.each([
    ['null', null],
    ['zero', 0],
    ['not a number', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['negative', -1],
  ])('degrades to the client’s own lifetimes when the 1-hour rate is %s', (_label, rate1h) => {
    const out = step({ rate1h });
    expect(out.request).toBe(MARKED);
    expect(out).toMatchObject({ outcome: 'degraded_no_rate', cacheTtl: '5m' });
  });

  it('does not strip a client’s own 1-hour marker when it degrades', () => {
    const request = ir([text('a', HOUR), text('b', PLAIN)]);
    const out = step({ request, rate1h: null });
    expect(out.request).toBe(request);
    expect(out).toMatchObject({ outcome: 'degraded_no_rate', cacheTtl: '1h' });
  });

  it('reports below_minimum instead of applied or unchanged, building the same item', () => {
    // `claude-sonnet-5-5` caches nothing under 512 tokens: 2,044 chars are 511.
    const model = 'claude-sonnet-5-5';
    expect(minCacheableTokens(model)).toBe(512);
    const short = step({ externalModelId: model, chars: 2_044 });
    expect(short).toMatchObject({ outcome: 'below_minimum', cacheTtl: '1h' });
    expect(short.request).toEqual(step().request);
    expect(step({ externalModelId: model, chars: 2_048 }).outcome).toBe('applied');
    const already = ir([text('a', HOUR)]);
    expect(step({ externalModelId: model, chars: 40, request: already }).outcome).toBe(
      'below_minimum',
    );
    expect(
      step({ externalModelId: model, chars: 40, request: already, tierTtl: 'keep' }),
    ).toMatchObject({ outcome: null });
    // A model the table does not know is never classified.
    expect(step({ chars: 4 }).outcome).toBe('applied');
    expect(step({ externalModelId: model, chars: 4, rate1h: null }).outcome).toBe(
      'degraded_no_rate',
    );
  });

  it('discards a policy output that breaks a layout rule and submits the client’s request', () => {
    // A transform that adds breakpoints: the output is one the provider would reject.
    const broken: typeof applyCachePolicy = (request) => ({
      request: { ...request, messages: TOO_MANY.messages },
      report: { outcome: 'applied', upgraded: 1, carries1h: true, keyApplied: false },
    });
    const result = submitted(runCacheStep(input(), { applyCachePolicy: broken }));
    expect(result.request).toBe(MARKED);
    expect(result).toMatchObject({ outcome: 'policy_invalid_fallback', cacheTtl: '5m' });
  });

  it('refuses a client layout the provider would reject, as sent, on either setting', () => {
    expect(runCacheStep(input({ request: TOO_MANY }))).toEqual({ kind: 'refuse' });
    expect(runCacheStep(input({ request: TOO_MANY, tierTtl: 'keep' }))).toEqual({
      kind: 'refuse',
    });
    // A layout the rewrite would repair is still the client's: judged before the transform.
    const repairable = ir([text('a', PLAIN), text('b', HOUR)]);
    expect(runCacheStep(input({ request: repairable }))).toEqual({ kind: 'refuse' });
    expect(runCacheStep(input({ request: repairable, rate1h: null }))).toEqual({
      kind: 'refuse',
    });
  });

  it('sets the cache key only with the key lever and a key, whatever the lifetime setting', () => {
    const key = `pck_${'a'.repeat(32)}`;
    for (const tierTtl of ['keep', '1h'] as const) {
      const on = step({ levers: OPENAI, promptCacheKey: key, tierTtl });
      expect(on.request.promptCacheKey).toBe(key);
      expect(on.request).toEqual({ ...MARKED, promptCacheKey: key });
      expect(on.cacheTtl).toBeNull();
      expect(step({ levers: OPENAI, promptCacheKey: null, tierTtl }).request).toBe(MARKED);
      expect(step({ levers: ANTHROPIC, promptCacheKey: key, tierTtl }).request).not.toHaveProperty(
        'promptCacheKey',
      );
      expect(step({ levers: OPENROUTER, promptCacheKey: key, tierTtl }).request).toBe(MARKED);
    }
  });

  it('never writes to the caller’s request', () => {
    const before = JSON.stringify(MARKED);
    step();
    step({ levers: OPENAI, promptCacheKey: 'pck_x' });
    step({ tierTtl: 'keep' });
    expect(JSON.stringify(MARKED)).toBe(before);
  });
});

// add-batch-admission-limits task 13.4 (design D17 "The step", H-F2): a request that carries
// `x-polyrouter-cache-ttl: keep` reaches the step as `requestKeep: true`. On a `1h` tier it is
// left exactly as sent and judged on nothing else, so the policy and its rate and minimum
// checks never run for it.
describe('runCacheStep with requestKeep (add-batch-admission-limits task 13.4)', () => {
  const keep = (over: Partial<CacheStepInput> = {}) => step({ requestKeep: true, ...over });
  const wire = (request: NormalizedRequest) => getAdapter('anthropic').requestOut(request);

  it('leaves plain markers exactly as sent and counts kept_by_request', () => {
    const out = keep();
    // The very request, not a copy: nothing added, moved or lengthened.
    expect(out.request).toBe(MARKED);
    expect(out).toMatchObject({ outcome: 'kept_by_request', cacheTtl: '5m' });
    expect(wireTtls(out.request)).toEqual([null, null, null]);
    expect(wire(out.request)).toEqual(wire(MARKED));
    // The same request without the declaration is upgraded and counted applied.
    expect(step({ requestKeep: false })).toMatchObject({ outcome: 'applied', cacheTtl: '1h' });
  });

  it('never calls the lifetime rewrite for a request that declined it', () => {
    const spy = jest.fn(applyCachePolicy);
    const result = submitted(runCacheStep(input({ requestKeep: true }), { applyCachePolicy: spy }));
    expect(spy).not.toHaveBeenCalled();
    expect(result).toMatchObject({ outcome: 'kept_by_request' });
    // The control: the same input without the declaration does call it.
    runCacheStep(input({ requestKeep: false }), { applyCachePolicy: spy });
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('never shortens a client’s own hour: markers that already say 1h stay 1h', () => {
    const request = ir([text('a', HOUR), text('b', HOUR)]);
    const out = keep({ request });
    expect(out.request).toBe(request);
    expect(out).toMatchObject({ outcome: 'kept_by_request', cacheTtl: '1h' });
    expect(wireTtls(out.request)).toEqual(['1h', '1h']);
    // A mix keeps each marker's own lifetime: the plain one is not upgraded to match.
    const mixed = ir([text('a', HOUR), text('b', PLAIN)], { system: [text('s', HOUR)] });
    const kept = keep({ request: mixed });
    expect(kept.request).toBe(mixed);
    expect(kept).toMatchObject({ outcome: 'kept_by_request', cacheTtl: '1h' });
    expect(wireTtls(kept.request)).toEqual(['1h', '1h', null]);
  });

  it('leaves an explicit five-minute marker and a markerless request as sent', () => {
    const five = ir([text('a', FIVE)], { system: [text('s', PLAIN)] });
    expect(keep({ request: five })).toMatchObject({
      request: five,
      outcome: 'kept_by_request',
      cacheTtl: '5m',
    });
    // No marker is added to a request that has none, and none is recorded.
    expect(keep({ request: BARE })).toMatchObject({
      request: BARE,
      outcome: 'kept_by_request',
      cacheTtl: null,
    });
  });

  it.each([
    ['null', null],
    ['zero', 0],
    ['not a number', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['negative', -1],
  ])('is judged before the rate gate: a 1-hour rate that is %s', (_label, rate1h) => {
    const kept = keep({ rate1h });
    expect(kept.request).toBe(MARKED);
    expect(kept).toMatchObject({ outcome: 'kept_by_request', cacheTtl: '5m' });
    // The same inputs without the declaration still degrade.
    expect(step({ rate1h, requestKeep: false })).toMatchObject({
      outcome: 'degraded_no_rate',
      cacheTtl: '5m',
    });
  });

  it('is judged before the minimum: a prompt below the model’s minimum', () => {
    const model = 'claude-sonnet-5-5';
    expect(minCacheableTokens(model)).toBe(512);
    // 2,044 chars are 511 tokens, one under the minimum: below_minimum without the declaration.
    const kept = keep({ externalModelId: model, chars: 2_044 });
    expect(kept.request).toBe(MARKED);
    expect(kept).toMatchObject({ outcome: 'kept_by_request', cacheTtl: '5m' });
    expect(step({ externalModelId: model, chars: 2_044, requestKeep: false })).toMatchObject({
      outcome: 'below_minimum',
      cacheTtl: '1h',
    });
    // A client's own hour below the minimum was below_minimum, and is kept_by_request now.
    const already = ir([text('a', HOUR)]);
    expect(keep({ externalModelId: model, chars: 40, request: already })).toMatchObject({
      outcome: 'kept_by_request',
      cacheTtl: '1h',
    });
    expect(
      step({ externalModelId: model, chars: 40, request: already, requestKeep: false }).outcome,
    ).toBe('below_minimum');
  });

  it('is still not_offered on a seam with no TTL lever, as without the declaration', () => {
    for (const levers of [OPENAI, OPENROUTER]) {
      const out = keep({ levers });
      expect(out.request).toBe(MARKED);
      expect(out).toMatchObject({ outcome: 'not_offered', cacheTtl: null });
      // That check is judged first, so a layout the seam never judges stays unjudged too.
      expect(keep({ levers, request: TOO_MANY })).toMatchObject({
        request: TOO_MANY,
        outcome: 'not_offered',
      });
      // And with a rate that would otherwise degrade: still not_offered, never kept_by_request.
      expect(keep({ levers, rate1h: null }).outcome).toBe('not_offered');
    }
    // The owner's cache key is a different lever and is unaffected by the declaration.
    const key = `pck_${'b'.repeat(32)}`;
    const keyed = keep({ levers: OPENAI, promptCacheKey: key });
    expect(keyed).toMatchObject({ outcome: 'not_offered', cacheTtl: null });
    expect(keyed.request).toEqual({ ...MARKED, promptCacheKey: key });
  });

  it('still refuses a client layout the provider would reject, as sent', () => {
    expect(runCacheStep(input({ request: TOO_MANY, requestKeep: true }))).toEqual({
      kind: 'refuse',
    });
    // The layout check runs first on every tier, before the declaration is read.
    const repairable = ir([text('a', PLAIN), text('b', HOUR)]);
    expect(runCacheStep(input({ request: repairable, requestKeep: true }))).toEqual({
      kind: 'refuse',
    });
    expect(runCacheStep(input({ request: repairable, requestKeep: true, rate1h: null }))).toEqual({
      kind: 'refuse',
    });
    expect(runCacheStep(input({ request: TOO_MANY, requestKeep: true, tierTtl: 'keep' }))).toEqual({
      kind: 'refuse',
    });
  });

  it('is ignored by a keep tier, whatever the flag says', () => {
    for (const request of [MARKED, ir([text('a', HOUR)]), BARE]) {
      const without = step({ tierTtl: 'keep', request, requestKeep: false });
      const withFlag = step({ tierTtl: 'keep', request, requestKeep: true });
      expect(withFlag).toEqual(without);
      expect(withFlag.outcome).toBeNull();
      expect(withFlag.request).toBe(request);
    }
    // A keep tier has no rate to gate either.
    expect(step({ tierTtl: 'keep', requestKeep: true, rate1h: null }).outcome).toBeNull();
    // On a lever-less seam too: nothing counted.
    expect(step({ tierTtl: 'keep', requestKeep: true, levers: OPENAI })).toMatchObject({
      outcome: null,
      cacheTtl: null,
    });
  });

  it('never writes to the caller’s request', () => {
    const before = [MARKED, BARE, TOO_MANY].map((r) => JSON.stringify(r));
    keep();
    keep({ rate1h: null });
    keep({ request: BARE });
    keep({ levers: OPENAI, promptCacheKey: 'pck_x' });
    runCacheStep(input({ request: TOO_MANY, requestKeep: true }));
    expect([MARKED, BARE, TOO_MANY].map((r) => JSON.stringify(r))).toEqual(before);
  });
});
