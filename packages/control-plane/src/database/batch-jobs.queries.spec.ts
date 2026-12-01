// add-batch-bridge task 4.2: the claim store validates every value against the column
// constraints BEFORE any statement runs, because a CHECK or NOT NULL violation would print the
// failing row, digest included, to the database's server log (design D5). Nothing here touches
// a database: a handle that throws on any use proves no statement was issued.
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { BATCH_JOB_CACHE_TTLS, CACHE_WRITE_1H_BASES } from '@polyrouter/shared';
import {
  userPrincipal,
  batchJobs,
  type BridgeClaimInput,
  type BridgeClaimLimits,
} from '@polyrouter/shared/server';
import { BridgeInputError, BridgePersistenceError } from '../bridge/bridge-persistence-error';
import {
  CLAIM_PRICE_MODES,
  CLAIM_PRICE_SOURCES,
  CLAIM_PROTOCOLS,
  CLAIM_PROVIDER_KINDS,
  createBridgeClaimAccessor,
  retryAfterFromRemaining,
} from './batch-jobs.queries';
import type { Db } from './database.internal';

const DIGEST = '9f2c4be71a5d08e36b7c1fa4d2e9608b3c5a7e1d4f6b8092a3c5e7f1b2d4a6c8';

/** A handle on which any use is a failure: validation must raise before a statement exists. */
const noDatabase = new Proxy(
  {},
  {
    get(_t, prop) {
      throw new Error(`the database was touched (${String(prop)}) before validation finished`);
    },
  },
) as unknown as Db;

const accessor = createBridgeClaimAccessor(noDatabase);
const principal = userPrincipal('owner-1');

const limits: BridgeClaimLimits = {
  maxOpenPerAgent: 16,
  maxResubmits: 3,
  resubmitWindowMs: 3_600_000,
  identicalSlots: 4,
  retryAfterS: 10,
  drainHorizonMs: 177_300_000,
};

const valid = (): BridgeClaimInput => ({
  job: {
    id: 'job-1',
    agentId: 'agent-1',
    providerId: 'prov-1',
    modelId: 'model-1',
    tierAssigned: 'overnight',
    endpoint: '/v1/messages',
    protocol: 'anthropic_compatible',
    providerKind: 'api_key',
    itemCount: 1,
    estimatedInputTokens: 120,
    priceMode: 'batch',
    inputPriceSnapshot: 1.5,
    outputPriceSnapshot: 7.5,
    cacheReadPriceSnapshot: 0.15,
    cacheWritePriceSnapshot: 1.875,
    cacheWrite1hPriceSnapshot: null,
    cacheWrite1hBasis: null,
    cacheWrite1hBasisUrl: null,
    priceVersionId: null,
    priceSource: 'bundled',
    reservedCeilingMicros: 5_000,
    completionWindowMs: 86_400_000,
  },
  bridgeKey: DIGEST,
  bridgeSlot: 0,
  requestedMaxTokens: 4_096,
  limits,
  entryPosition: 0,
  deadlineAt: new Date('2026-11-26T03:00:00Z'),
});

/** `valid()` with one change, as an input. */
const withJob = (over: Partial<BridgeClaimInput['job']>): BridgeClaimInput => ({
  ...valid(),
  job: { ...valid().job, ...over },
});
const withLimits = (over: Partial<BridgeClaimLimits>): BridgeClaimInput => ({
  ...valid(),
  limits: { ...limits, ...over },
});

const claimField = async (input: BridgeClaimInput): Promise<string> => {
  const err: unknown = await accessor
    .claim(principal, input, () => undefined)
    .then(
      () => null,
      (e: unknown) => e,
    );
  expect(err).toBeInstanceOf(BridgeInputError);
  const message = (err as BridgeInputError).message;
  // Whatever the offending value was, the message names the field and carries no value.
  expect(message).not.toContain(DIGEST);
  return (err as BridgeInputError).field;
};

describe('bridge.claim input validation (before any statement)', () => {
  it.each([
    ['a digest that is not hex', { bridgeKey: DIGEST.replace('9f2c', 'zzzz') }, 'bridgeKey'],
    ['an uppercase digest', { bridgeKey: DIGEST.toUpperCase() }, 'bridgeKey'],
    ['a short digest', { bridgeKey: DIGEST.slice(1) }, 'bridgeKey'],
    ['a long digest', { bridgeKey: `${DIGEST}0` }, 'bridgeKey'],
    ['an empty digest', { bridgeKey: '' }, 'bridgeKey'],
    ['a negative slot', { bridgeSlot: -1 }, 'bridgeSlot'],
    ['a fractional slot', { bridgeSlot: 1.5 }, 'bridgeSlot'],
    ['a slot past smallint', { bridgeSlot: 32_768 }, 'bridgeSlot'],
    ['a NaN slot', { bridgeSlot: Number.NaN }, 'bridgeSlot'],
    ['zero max tokens', { requestedMaxTokens: 0 }, 'requestedMaxTokens'],
    ['negative max tokens', { requestedMaxTokens: -4 }, 'requestedMaxTokens'],
    ['fractional max tokens', { requestedMaxTokens: 10.5 }, 'requestedMaxTokens'],
    ['max tokens past int32', { requestedMaxTokens: 2 ** 31 }, 'requestedMaxTokens'],
  ] as Array<[string, Partial<BridgeClaimInput>, string]>)(
    '%s is a defect naming %s',
    async (_label, over, field) => {
      expect(await claimField({ ...valid(), ...over })).toBe(field);
    },
  );

  it('a digest that is not 64 hex characters never reaches the message, even when it is the offending value', async () => {
    expect(await claimField({ ...valid(), bridgeKey: `${DIGEST}-bad` })).toBe('bridgeKey');
  });

  it.each([
    ['maxOpenPerAgent 0', { maxOpenPerAgent: 0 }, 'limits.maxOpenPerAgent'],
    ['maxResubmits 0', { maxResubmits: 0 }, 'limits.maxResubmits'],
    ['a fractional resubmit window', { resubmitWindowMs: 1.5 }, 'limits.resubmitWindowMs'],
    ['identicalSlots 0', { identicalSlots: 0 }, 'limits.identicalSlots'],
    ['retryAfterS 61', { retryAfterS: 61 }, 'limits.retryAfterS'],
    ['retryAfterS 0', { retryAfterS: 0 }, 'limits.retryAfterS'],
    ['a negative horizon', { drainHorizonMs: -1 }, 'limits.drainHorizonMs'],
    ['an infinite horizon', { drainHorizonMs: Number.POSITIVE_INFINITY }, 'limits.drainHorizonMs'],
  ] as Array<[string, Partial<BridgeClaimLimits>, string]>)(
    '%s is a defect',
    async (_l, over, field) => {
      expect(await claimField(withLimits(over))).toBe(field);
    },
  );

  it.each([
    ['an empty id', { id: '' }, 'job.id'],
    ['an empty agent', { agentId: '' }, 'job.agentId'],
    ['an empty provider', { providerId: '' }, 'job.providerId'],
    ['an empty model', { modelId: '' }, 'job.modelId'],
    ["no tier (the claim raises its tier's hint)", { tierAssigned: null }, 'job.tierAssigned'],
    ['an empty tier key', { tierAssigned: '' }, 'job.tierAssigned'],
    ['an unknown endpoint', { endpoint: '/v1/other' as never }, 'job.endpoint'],
    ['an unknown protocol', { protocol: 'grpc' }, 'job.protocol'],
    ['an unknown provider kind', { providerKind: 'mystery' }, 'job.providerKind'],
    ['zero items', { itemCount: 0 }, 'job.itemCount'],
    ['negative estimated tokens', { estimatedInputTokens: -1 }, 'job.estimatedInputTokens'],
    ['an unknown price mode', { priceMode: 'spot' as never }, 'job.priceMode'],
    ['a NaN rate', { inputPriceSnapshot: Number.NaN }, 'job.priceSnapshot'],
    ['an input rate without an output rate', { outputPriceSnapshot: null }, 'job.pricePair'],
    ['a rate pair without its source', { priceSource: null }, 'job.pricePair'],
    ['an unknown price source', { priceSource: 'guess' }, 'job.priceSource'],
    ['a negative ceiling', { reservedCeilingMicros: -1 }, 'job.reservedCeilingMicros'],
    ['a fractional ceiling', { reservedCeilingMicros: 1.5 }, 'job.reservedCeilingMicros'],
    ['a zero completion window', { completionWindowMs: 0 }, 'job.completionWindowMs'],
    // `batch_job_cache_ttl_valid` (add-bridge-cache-policy).
    ['a cache TTL outside the vocabulary', { cacheTtl: '2h' as never }, 'job.cacheTtl'],
    // `batch_job_cache_write_1h_basis_valid` (add-bridge-cache-policy).
    [
      'a 1-hour basis without a URL',
      { cacheWrite1hPriceSnapshot: 2, cacheWrite1hBasis: 'documented_rule' },
      'job.priceSnapshot',
    ],
    [
      'a 1-hour basis with an empty URL',
      {
        cacheWrite1hPriceSnapshot: 2,
        cacheWrite1hBasis: 'documented_rule',
        cacheWrite1hBasisUrl: '',
      },
      'job.priceSnapshot',
    ],
    [
      'a 1-hour basis URL without a basis',
      { cacheWrite1hPriceSnapshot: 2, cacheWrite1hBasisUrl: 'https://example.test/rule' },
      'job.priceSnapshot',
    ],
    [
      'a 1-hour basis URL with neither a basis nor a rate',
      { cacheWrite1hBasisUrl: 'https://example.test/rule' },
      'job.priceSnapshot',
    ],
    [
      'a 1-hour basis outside the vocabulary',
      {
        cacheWrite1hPriceSnapshot: 2,
        cacheWrite1hBasis: 'derived' as never,
        cacheWrite1hBasisUrl: 'https://example.test/rule',
      },
      'job.priceSnapshot',
    ],
    [
      'a 1-hour basis with no 1-hour rate',
      {
        cacheWrite1hBasis: 'documented_rule',
        cacheWrite1hBasisUrl: 'https://example.test/rule',
      },
      'job.priceSnapshot',
    ],
  ] as Array<[string, Partial<BridgeClaimInput['job']>, string]>)(
    '%s is a defect naming %s',
    async (_label, over, field) => {
      expect(await claimField(withJob(over))).toBe(field);
    },
  );

  it.each([
    ['a negative entry position', { entryPosition: -1 }, 'entryPosition'],
    ['an entry position past the chain', { entryPosition: 5 }, 'entryPosition'],
    ['a fractional entry position', { entryPosition: 1.5 }, 'entryPosition'],
    ['an unusable deadline', { deadlineAt: new Date(Number.NaN) }, 'deadlineAt'],
    ['a deadline that is not a date', { deadlineAt: 12 as never }, 'deadlineAt'],
  ] as Array<[string, Partial<BridgeClaimInput>, string]>)(
    '%s is a defect naming %s (add-bridge-fallback D1)',
    async (_label, over, field) => {
      expect(await claimField({ ...valid(), ...over })).toBe(field);
    },
  );

  it('accepts every position a chain can hold', async () => {
    for (const entryPosition of [0, 4]) {
      await expect(
        accessor.claim(principal, { ...valid(), entryPosition }, () => undefined),
      ).rejects.toBeInstanceOf(BridgePersistenceError);
    }
  });

  it('accepts a request with no output budget, no rates (a job admitted under no block budget) and no ceiling', async () => {
    // These are the legal nulls, so validation lets them reach the database: the Proxy then
    // fails the first statement (sanitized like any failure of a digest-carrying query), which
    // proves validation passed.
    const unrated = withJob({
      inputPriceSnapshot: null,
      outputPriceSnapshot: null,
      cacheReadPriceSnapshot: null,
      cacheWritePriceSnapshot: null,
      priceSource: null,
      reservedCeilingMicros: null,
    });
    const nullBudget: BridgeClaimInput = { ...unrated, requestedMaxTokens: null };
    await expect(accessor.claim(principal, nullBudget, () => undefined)).rejects.toBeInstanceOf(
      BridgePersistenceError,
    );
  });

  it('accepts a labelled 1-hour rate and a sourced one with no label (add-bridge-cache-policy)', async () => {
    const labelled = withJob({
      cacheWrite1hPriceSnapshot: 2,
      cacheWrite1hBasis: 'documented_rule',
      cacheWrite1hBasisUrl: 'https://example.test/rule',
    });
    for (const input of [labelled, withJob({ cacheWrite1hPriceSnapshot: 3 })]) {
      await expect(accessor.claim(principal, input, () => undefined)).rejects.toBeInstanceOf(
        BridgePersistenceError,
      );
    }
  });

  it('the first slot and the last smallint slot are valid values', async () => {
    for (const slot of [0, 32_767]) {
      await expect(
        accessor.claim(principal, { ...valid(), bridgeSlot: slot }, () => undefined),
      ).rejects.toBeInstanceOf(BridgePersistenceError);
    }
  });
});

describe('bridge.lookupOpen input validation', () => {
  it('refuses an agent id that is empty, a key that is not 64 hex characters, or a bad limit, before any statement', async () => {
    const field = async (
      agent: string,
      keys: readonly string[],
      limit: number,
    ): Promise<string> => {
      const err: unknown = await accessor.lookupOpen(principal, agent, keys, limit).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(BridgeInputError);
      expect((err as BridgeInputError).message).not.toContain(DIGEST);
      return (err as BridgeInputError).field;
    };
    expect(await field('', [DIGEST], 5)).toBe('agentId');
    expect(await field('a', [DIGEST, 'not-a-digest'], 5)).toBe('keys');
    expect(await field('a', [`${DIGEST}-bad`], 5)).toBe('keys');
    expect(await field('a', [DIGEST], 0)).toBe('limit');
    expect(await field('a', [DIGEST], 1.5)).toBe('limit');
  });

  it('answers no keys with no rows without a statement', async () => {
    await expect(accessor.lookupOpen(principal, 'a', [], 5)).resolves.toEqual([]);
  });
});

describe('the other accessors validate their numbers before a statement', () => {
  it('keepDrainHintAhead and raiseDrainHint refuse a non-finite duration or an invalid date', async () => {
    await expect(accessor.keepDrainHintAhead(principal, 't', Number.NaN, 1)).rejects.toBeInstanceOf(
      BridgeInputError,
    );
    await expect(accessor.keepDrainHintAhead(principal, 't', 1, -1)).rejects.toBeInstanceOf(
      BridgeInputError,
    );
    await expect(accessor.raiseDrainHint(principal, 't', new Date('nope'))).rejects.toBeInstanceOf(
      BridgeInputError,
    );
  });
});

describe("retryAfterFromRemaining (the resubmission cap's Retry-After)", () => {
  it('rounds up, floors at 1 and caps at 60', () => {
    expect(retryAfterFromRemaining(29.2)).toBe(30);
    expect(retryAfterFromRemaining(30)).toBe(30);
    expect(retryAfterFromRemaining(0.2)).toBe(1);
    expect(retryAfterFromRemaining(0)).toBe(1);
    expect(retryAfterFromRemaining(-5)).toBe(1);
    expect(retryAfterFromRemaining(59.01)).toBe(60);
    expect(retryAfterFromRemaining(3_600)).toBe(60);
  });

  it('answers the cap when there is nothing to measure', () => {
    expect(retryAfterFromRemaining(null)).toBe(60);
    expect(retryAfterFromRemaining(Number.NaN)).toBe(60);
  });
});

describe("the validator's vocabularies match batch_job's CHECK constraints", () => {
  // The schema writes each CHECK's list inline, so the validator keeps one copy; this renders
  // the real CHECK and fails if either side drifts, so a protocol or source added to the schema
  // cannot make every bridged claim a defect.
  const dialect = new PgDialect();
  const valuesOf = (checkName: string): string[] => {
    const check = getTableConfig(batchJobs).checks.find((c) => c.name === checkName);
    if (check === undefined) throw new Error(`no CHECK named ${checkName}`);
    const text = dialect.sqlToQuery(check.value).sql;
    return [...text.matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1] as string).sort();
  };

  it.each([
    ['batch_job_protocol_valid', CLAIM_PROTOCOLS],
    ['batch_job_provider_kind_known', CLAIM_PROVIDER_KINDS],
    ['batch_job_price_mode_valid', CLAIM_PRICE_MODES],
    ['batch_job_price_source_valid', CLAIM_PRICE_SOURCES],
    ['batch_job_cache_write_1h_basis_valid', [...CACHE_WRITE_1H_BASES]],
    ['batch_job_cache_ttl_valid', [...BATCH_JOB_CACHE_TTLS]],
  ] as Array<[string, string[]]>)('%s', (name, mine) => {
    expect([...mine].sort()).toEqual(valuesOf(name));
  });
});
