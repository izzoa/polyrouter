// add-batch-admission-limits task 6.1: each batch family declares what it limits as a static
// profile (design D3), readable without an adapter, and a family with no profile is never gated.
import { deriveProviderFamily } from '@polyrouter/shared/server';
import { createProviderAdapter } from '../factory';
import type { ProviderConfig } from '../adapter';
import {
  ANTHROPIC_ADMISSION_PROFILE,
  OPENAI_ADMISSION_PROFILE,
  OPENROUTER_ADMISSION_PROFILE,
  admissionProfileOf,
  type AdmissionDimension,
  type BatchAdmissionProfile,
} from './admission-profiles';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

const PROFILES: ReadonlyArray<readonly [string, BatchAdmissionProfile]> = [
  ['openai', OPENAI_ADMISSION_PROFILE],
  ['anthropic', ANTHROPIC_ADMISSION_PROFILE],
  ['openrouter', OPENROUTER_ADMISSION_PROFILE],
];

/** A dimension as the specs state it: every field the profile carries, the window's length
 * included only when it is a window. */
const dims = (p: BatchAdmissionProfile): AdmissionDimension[] =>
  p.dimensions.map((d) => ({ ...d }));

describe('the three families’ admission profiles (design D3)', () => {
  it('OpenAI limits creates an hour per provider and queued input tokens per model', () => {
    // *Each family states its dimensions*
    expect(OPENAI_ADMISSION_PROFILE.family).toBe('openai');
    expect(dims(OPENAI_ADMISSION_PROFILE)).toEqual([
      {
        id: 'creates',
        kind: 'window',
        windowMs: HOUR_MS,
        scope: 'provider',
        knob: 'BATCH_ADMISSION_OPENAI_CREATES_PER_HOUR',
      },
      {
        id: 'queued_tokens',
        kind: 'gauge',
        scope: 'model',
        knob: 'BATCH_ADMISSION_OPENAI_QUEUED_INPUT_TOKENS',
      },
    ]);
  });

  it('Anthropic limits requests a minute and queued requests, per provider', () => {
    expect(ANTHROPIC_ADMISSION_PROFILE.family).toBe('anthropic');
    expect(dims(ANTHROPIC_ADMISSION_PROFILE)).toEqual([
      {
        id: 'requests',
        kind: 'window',
        windowMs: MINUTE_MS,
        scope: 'provider',
        knob: 'BATCH_ADMISSION_ANTHROPIC_REQUESTS_PER_MINUTE',
      },
      {
        id: 'queued_requests',
        kind: 'gauge',
        scope: 'provider',
        knob: 'BATCH_ADMISSION_ANTHROPIC_QUEUED_REQUESTS',
      },
    ]);
  });

  it('OpenRouter limits requests a minute, concurrent jobs and queued requests, per provider', () => {
    expect(OPENROUTER_ADMISSION_PROFILE.family).toBe('openrouter');
    expect(dims(OPENROUTER_ADMISSION_PROFILE)).toEqual([
      {
        id: 'requests',
        kind: 'window',
        windowMs: MINUTE_MS,
        scope: 'provider',
        knob: 'BATCH_ADMISSION_OPENROUTER_REQUESTS_PER_MINUTE',
      },
      {
        id: 'concurrent_jobs',
        kind: 'gauge',
        scope: 'provider',
        knob: 'BATCH_ADMISSION_OPENROUTER_CONCURRENT_BATCHES',
      },
      {
        id: 'queued_requests',
        kind: 'gauge',
        scope: 'provider',
        knob: 'BATCH_ADMISSION_OPENROUTER_QUEUED_REQUESTS',
      },
    ]);
  });

  it('only Anthropic counts every call against its request window', () => {
    // *Each batch seam states its profile*: the other family seams' limits are not changed.
    expect(ANTHROPIC_ADMISSION_PROFILE.countsEveryCall).toBe(true);
    expect(OPENAI_ADMISSION_PROFILE.countsEveryCall).toBe(false);
    expect(OPENROUTER_ADMISSION_PROFILE.countsEveryCall).toBe(false);
  });

  it('only the OpenAI queued-token gauge is scoped to a model', () => {
    // *A per-model gauge isolates models* (the declared scope; the counter enforces it).
    const modelScoped = PROFILES.flatMap(([family, p]) =>
      p.dimensions.filter((d) => d.scope === 'model').map((d) => `${family}:${d.id}`),
    );
    expect(modelScoped).toEqual(['openai:queued_tokens']);
  });

  it.each(PROFILES)(
    '%s: a window has a length, a gauge has none, and the knob is its own',
    (_f, p) => {
      for (const d of p.dimensions) {
        if (d.kind === 'window') {
          expect(d.windowMs).toBeGreaterThan(0);
          expect(Number.isInteger(d.windowMs)).toBe(true);
        } else {
          expect('windowMs' in d).toBe(false);
        }
        expect(d.knob).toMatch(/^BATCH_ADMISSION_[A-Z_]+$/);
      }
      // A dimension appears once per family, so a refusal names exactly one.
      expect(new Set(p.dimensions.map((d) => d.id)).size).toBe(p.dimensions.length);
    },
  );

  it('names seven distinct knobs across the three families, and no fail-mode knob', () => {
    const knobs = PROFILES.flatMap(([, p]) => p.dimensions.map((d) => d.knob));
    expect(knobs).toHaveLength(7);
    expect(new Set(knobs).size).toBe(7);
    expect(knobs.some((k) => /FAIL|CLOSED/.test(k))).toBe(false);
  });

  it.each(PROFILES)('%s: a profile carries no credential identity, only shape', (_f, p) => {
    // *A limit is per provider row, not per credential*: nothing in a profile can key a counter
    // by a key, an account or a tenant.
    expect(Object.keys(p).sort()).toEqual(['countsEveryCall', 'dimensions', 'family']);
    for (const d of p.dimensions) {
      expect(
        Object.keys(d).every((k) => ['id', 'kind', 'windowMs', 'scope', 'knob'].includes(k)),
      ).toBe(true);
      expect(['provider', 'model']).toContain(d.scope);
    }
  });

  it.each(PROFILES)('%s: the profile is a frozen constant', (_f, p) => {
    expect(Object.isFrozen(p)).toBe(true);
    expect(Object.isFrozen(p.dimensions)).toBe(true);
    for (const d of p.dimensions) expect(Object.isFrozen(d)).toBe(true);
  });
});

describe('admissionProfileOf: a profile is readable without an adapter', () => {
  it.each(PROFILES)('returns the %s constant itself', (family, profile) => {
    // *A profile is readable without an adapter*: the same object, so nothing is built or copied.
    expect(admissionProfileOf(family)).toBe(profile);
  });

  it.each([
    'gemini', // a mapped family with no batch seam
    'deepseek',
    'mistral',
    'groq',
    'xai',
    'cohere',
    'together_ai',
    'perplexity',
    'custom',
    'local',
    '',
    'OpenAI', // the family names are lower case, as `deriveProviderFamily` returns them
    ' openai',
    'openai ',
    'constructor', // never a prototype member
    '__proto__',
    'toString',
    'hasOwnProperty',
  ])('returns no profile for %j', (family) => {
    // *Each family states its dimensions*: any other family is never gated.
    expect(admissionProfileOf(family)).toBeNull();
  });
});

describe('each built batch seam states the same profile (design D3, task 6.1)', () => {
  const api = (baseUrl: string, protocol: ProviderConfig['protocol']): ProviderConfig => ({
    kind: 'api_key',
    protocol,
    baseUrl,
    credential: 'sk-test',
    mode: 'selfhosted',
  });

  const rows: ReadonlyArray<readonly [string, ProviderConfig, BatchAdmissionProfile]> = [
    ['OpenAI', api('https://api.openai.com/v1', 'openai_compatible'), OPENAI_ADMISSION_PROFILE],
    [
      'Anthropic',
      api('https://api.anthropic.com', 'anthropic_compatible'),
      ANTHROPIC_ADMISSION_PROFILE,
    ],
    [
      'OpenRouter',
      api('https://openrouter.ai/api/v1', 'openai_compatible'),
      OPENROUTER_ADMISSION_PROFILE,
    ],
  ];

  it.each(rows)(
    '%s: the seam declares the constant, and the row’s family reads it',
    (_n, row, profile) => {
      const seam = createProviderAdapter(row).batch;
      expect(seam).toBeDefined();
      // The seam states the very constant `admissionProfileOf` returns ...
      expect(seam?.limits.admission).toBe(profile);
      // ... which a caller reads from the provider ROW's family, with no adapter built.
      expect(admissionProfileOf(deriveProviderFamily(row.baseUrl) ?? '')).toBe(profile);
    },
  );

  it('a provider of any other family, including one with no batch seam, has no profile', () => {
    for (const baseUrl of [
      'https://api.deepseek.com',
      'https://generativelanguage.googleapis.com',
      'https://llm.internal.example',
    ]) {
      const family = deriveProviderFamily(baseUrl);
      expect(admissionProfileOf(family ?? '')).toBeNull();
    }
  });
});
