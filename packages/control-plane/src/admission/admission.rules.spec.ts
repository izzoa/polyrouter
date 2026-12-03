// add-batch-admission-limits task 8.1: the pure rules of the admission gate (design D3, D4). No
// Redis here: each rule is checked at its edges, and the key builder is checked for the two
// properties tenancy and privacy rest on (the owner is in every key; a key carries ids only).
import {
  ANTHROPIC_ADMISSION_PROFILE,
  OPENAI_ADMISSION_PROFILE,
  OPENROUTER_ADMISSION_PROFILE,
  type AdmissionDimension,
  type BatchAdmissionProfile,
} from '@polyrouter/data-plane';
import { batchAdmissionConfigSchema, resolveAdmissionRuntime } from './admission.config';
import {
  ADMISSION_KEY_PREFIX,
  ADMISSION_RETRY_AFTER_MAX_S,
  DIMENSION_LAYOUT,
  GAUGE_KEY_TTL_MS,
  GAUGE_TOTAL_FIELD,
  WINDOW_KEY_GRACE_MS,
  activeDimensions,
  amountOf,
  couldNeverFit,
  keyOf,
  keysOf,
  retryAfterOf,
  ttlOf,
  type AdmissionDimensionId,
} from './admission.rules';

const runtimeOf = (env: Record<string, string> = {}) =>
  resolveAdmissionRuntime(batchAdmissionConfigSchema.parse(env));

const PROFILES: readonly BatchAdmissionProfile[] = [
  OPENAI_ADMISSION_PROFILE,
  ANTHROPIC_ADMISSION_PROFILE,
  OPENROUTER_ADMISSION_PROFILE,
];

const dim = (id: AdmissionDimensionId): Pick<AdmissionDimension, 'id'> => ({ id });
const ids = (ds: readonly AdmissionDimension[]): string[] => ds.map((d) => d.id);

describe('activeDimensions', () => {
  it('keeps the dimensions whose cap is set, in profile order', () => {
    // OpenAI's defaults: creates 1 800, queued tokens off.
    expect(ids(activeDimensions(OPENAI_ADMISSION_PROFILE, runtimeOf()))).toEqual(['creates']);
    // Anthropic's defaults: both set.
    expect(ids(activeDimensions(ANTHROPIC_ADMISSION_PROFILE, runtimeOf()))).toEqual([
      'requests',
      'queued_requests',
    ]);
    // Every OpenRouter cap is unverified, so off.
    expect(activeDimensions(OPENROUTER_ADMISSION_PROFILE, runtimeOf())).toEqual([]);
  });

  it('is a zero cap neither read nor written: turning one off leaves the others', () => {
    const rt = runtimeOf({ BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0' });
    expect(ids(activeDimensions(ANTHROPIC_ADMISSION_PROFILE, rt))).toEqual(['queued_requests']);
    const only = runtimeOf({ BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '0' });
    expect(ids(activeDimensions(ANTHROPIC_ADMISSION_PROFILE, only))).toEqual(['requests']);
  });

  it('keeps profile order whatever the caps', () => {
    const rt = runtimeOf({
      BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS: '5',
      BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE: '9',
      BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES: '2',
    });
    expect(ids(activeDimensions(OPENROUTER_ADMISSION_PROFILE, rt))).toEqual([
      'requests',
      'concurrent_jobs',
      'queued_requests',
    ]);
  });

  it('is inert for a profile whose every cap is zero, and for a name that is no knob', () => {
    const allOff = runtimeOf({
      BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR: '0',
      BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE: '0',
      BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS: '0',
    });
    for (const p of PROFILES) expect(activeDimensions(p, allOff)).toEqual([]);
    const stray: BatchAdmissionProfile = {
      family: 'openai',
      countsEveryCall: false,
      dimensions: [
        { id: 'creates', kind: 'window', windowMs: 1, scope: 'provider', knob: 'constructor' },
        { id: 'requests', kind: 'window', windowMs: 1, scope: 'provider', knob: 'not_a_knob' },
      ],
    };
    expect(activeDimensions(stray, runtimeOf())).toEqual([]);
  });
});

describe('amountOf', () => {
  const job = { itemCount: 37, estimatedInputTokens: 4_200 };

  it('counts one event per create and per request, and holds one for a concurrent job', () => {
    expect(amountOf(dim('creates'), job)).toBe(1);
    expect(amountOf(dim('requests'), job)).toBe(1);
    expect(amountOf(dim('concurrent_jobs'), job)).toBe(1);
  });

  it("holds the job's item count for queued requests and its chars/4 estimate for queued tokens", () => {
    expect(amountOf(dim('queued_requests'), job)).toBe(37);
    expect(amountOf(dim('queued_tokens'), job)).toBe(4_200);
    expect(amountOf(dim('queued_requests'), { itemCount: 100_000, estimatedInputTokens: 1 })).toBe(
      100_000,
    );
  });

  it('reads only the two integers on the row, so no tokenizer and no prompt can enter', () => {
    // A job carrying anything else is not read beyond its two counts.
    const rich = { ...job, body: 'SENTINEL', digest: 'SENTINEL' } as typeof job;
    for (const id of Object.keys(DIMENSION_LAYOUT) as AdmissionDimensionId[]) {
      expect(typeof amountOf(dim(id), rich)).toBe('number');
    }
  });

  it('is always a whole, non-negative number', () => {
    expect(amountOf(dim('queued_requests'), { itemCount: 12.9, estimatedInputTokens: 0 })).toBe(12);
    expect(amountOf(dim('queued_requests'), { itemCount: -3, estimatedInputTokens: 0 })).toBe(0);
    expect(amountOf(dim('queued_tokens'), { itemCount: 1, estimatedInputTokens: NaN })).toBe(0);
    expect(amountOf(dim('queued_tokens'), { itemCount: 1, estimatedInputTokens: Infinity })).toBe(
      0,
    );
  });
});

describe('couldNeverFit', () => {
  it('is true only when the amount alone is above the whole cap', () => {
    expect(couldNeverFit(60_000, 50_000)).toBe(true);
    expect(couldNeverFit(50_001, 50_000)).toBe(true);
    // An amount equal to the cap fits an empty counter.
    expect(couldNeverFit(50_000, 50_000)).toBe(false);
    expect(couldNeverFit(40_000, 50_000)).toBe(false);
    expect(couldNeverFit(0, 50_000)).toBe(false);
  });
});

describe('retryAfterOf', () => {
  const rt = runtimeOf();

  it('rounds a window refusal UP to whole seconds', () => {
    // *The retry delay follows the dimension that refused*: 37.2 s is 38.
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 37_200 }, rt)).toBe(38);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 37_000 }, rt)).toBe(37);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 37_001 }, rt)).toBe(38);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 1_001 }, rt)).toBe(2);
  });

  it('clamps a window refusal to 1 to 60', () => {
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 340_000 }, rt)).toBe(60);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 60_000 }, rt)).toBe(60);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 60_001 }, rt)).toBe(60);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 1 }, rt)).toBe(1);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: 0 }, rt)).toBe(1);
    expect(retryAfterOf({ kind: 'window', retryAfterMs: -500 }, rt)).toBe(1);
  });

  it('answers the ceiling for a delay that is not a number', () => {
    expect(retryAfterOf({ kind: 'window', retryAfterMs: Number.NaN }, rt)).toBe(
      ADMISSION_RETRY_AFTER_MAX_S,
    );
    expect(retryAfterOf({ kind: 'window', retryAfterMs: Number.POSITIVE_INFINITY }, rt)).toBe(
      ADMISSION_RETRY_AFTER_MAX_S,
    );
  });

  it('gives a gauge refusal the configured delay, whatever the window numbers', () => {
    expect(retryAfterOf({ kind: 'gauge' }, rt)).toBe(10);
    expect(retryAfterOf({ kind: 'gauge' }, runtimeOf({ BATCH_ADMISSION_RETRY_AFTER_S: '7' }))).toBe(
      7,
    );
    expect(
      retryAfterOf({ kind: 'gauge' }, runtimeOf({ BATCH_ADMISSION_RETRY_AFTER_S: '60' })),
    ).toBe(60);
  });
});

describe('the key builder', () => {
  const OWNER = '0b6a3b9e-0000-4000-8000-00000000000a';
  const PROVIDER = '5e1f2c3d-0000-4000-8000-0000000000b1';
  const MODEL = 'gpt-4o-2024-08-06';

  it('has the shape of design D4, with the model after the dimension for a per-model gauge', () => {
    const k = keysOf(OWNER, PROVIDER, MODEL);
    const tag = `{${OWNER}:${PROVIDER}}`;
    expect(k.creates).toBe(`batch:adm:${tag}:creates`);
    expect(k.requests).toBe(`batch:adm:${tag}:requests`);
    expect(k.concurrent_jobs).toBe(`batch:adm:${tag}:concurrent_jobs`);
    expect(k.queued_requests).toBe(`batch:adm:${tag}:queued_requests`);
    expect(k.queued_tokens).toBe(`batch:adm:${tag}:queued_tokens:${MODEL}`);
  });

  it('omits the per-model key when no model is given, and refuses to build one', () => {
    expect(keysOf(OWNER, PROVIDER).queued_tokens).toBeUndefined();
    expect(() => keyOf(OWNER, PROVIDER, { id: 'queued_tokens', scope: 'model' })).toThrow(
      /per model/,
    );
  });

  it('keeps a per-provider dimension out of the model: two models share one counter', () => {
    const a = keyOf(OWNER, PROVIDER, { id: 'queued_requests', scope: 'provider' }, 'model-a');
    const b = keyOf(OWNER, PROVIDER, { id: 'queued_requests', scope: 'provider' }, 'model-b');
    expect(a).toBe(b);
    // ...and a per-model one splits them.
    expect(keyOf(OWNER, PROVIDER, { id: 'queued_tokens', scope: 'model' }, 'model-a')).not.toBe(
      keyOf(OWNER, PROVIDER, { id: 'queued_tokens', scope: 'model' }, 'model-b'),
    );
  });

  it('carries the owner id in every key, so two owners never share a counter', () => {
    const other = '9c4d1e22-0000-4000-8000-00000000000b';
    const mine = Object.values(keysOf(OWNER, PROVIDER, MODEL));
    const theirs = Object.values(keysOf(other, PROVIDER, MODEL));
    expect(mine.length).toBe(5);
    for (const key of mine) expect(key).toContain(OWNER);
    for (const key of theirs) expect(key).toContain(other);
    // The same provider id, so only the owner tells them apart.
    for (const key of mine) expect(theirs).not.toContain(key);
    expect(new Set([...mine, ...theirs]).size).toBe(10);
  });

  it('puts both ids in one hash tag, so one multi-key script is cluster-safe', () => {
    const tagOf = (key: string): string | null => /\{[^}]*\}/.exec(key)?.[0] ?? null;
    const tags = new Set(Object.values(keysOf(OWNER, PROVIDER, MODEL)).map(tagOf));
    expect([...tags]).toEqual([`{${OWNER}:${PROVIDER}}`]);
    expect(tagOf(keysOf(OWNER, '5e1f2c3d-0000-4000-8000-0000000000b2').creates)).not.toBe(
      [...tags][0],
    );
  });

  it('is all under one prefix and holds ids and a dimension name only', () => {
    for (const key of Object.values(keysOf(OWNER, PROVIDER, MODEL))) {
      expect(key.startsWith(ADMISSION_KEY_PREFIX)).toBe(true);
      expect(key).toMatch(/^batch:adm:\{[\w-]+:[\w-]+\}:[a-z_]+(:[\w.-]+)?$/);
    }
  });

  it('refuses an id that is empty or carries a brace, which would move the hash tag', () => {
    expect(() => keysOf('', PROVIDER)).toThrow(TypeError);
    expect(() => keysOf(OWNER, '')).toThrow(TypeError);
    expect(() => keysOf('a}b', PROVIDER)).toThrow(TypeError);
    expect(() => keysOf(OWNER, 'a{b')).toThrow(TypeError);
  });

  it('never uses the total field as a job id', () => {
    expect(GAUGE_TOTAL_FIELD).toBe('__t');
  });
});

describe('the lifetime of a key', () => {
  it('is a window plus a minute for a window and 72 hours for a gauge', () => {
    expect(WINDOW_KEY_GRACE_MS).toBe(60_000);
    expect(GAUGE_KEY_TTL_MS).toBe(72 * 3_600_000);
    expect(ttlOf(OPENAI_ADMISSION_PROFILE.dimensions[0] as AdmissionDimension)).toBe(
      3_600_000 + 60_000,
    );
    expect(ttlOf(ANTHROPIC_ADMISSION_PROFILE.dimensions[0] as AdmissionDimension)).toBe(
      60_000 + 60_000,
    );
    expect(ttlOf(ANTHROPIC_ADMISSION_PROFILE.dimensions[1] as AdmissionDimension)).toBe(
      GAUGE_KEY_TTL_MS,
    );
  });

  it('is longer than the longest a job can hold: a 24 hour window, its margin and six hours', () => {
    expect(GAUGE_KEY_TTL_MS).toBeGreaterThan((24 + 6) * 3_600_000);
  });
});

describe('the dimension layout', () => {
  it('agrees with every dimension of the three profiles, and with nothing else', () => {
    const seen = new Set<string>();
    for (const profile of PROFILES) {
      for (const d of profile.dimensions) {
        seen.add(d.id);
        expect({ kind: d.kind, scope: d.scope }).toEqual(DIMENSION_LAYOUT[d.id]);
      }
    }
    expect([...seen].sort()).toEqual(Object.keys(DIMENSION_LAYOUT).sort());
  });
});
