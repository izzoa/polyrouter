// add-batch-bridge task 4.3: a failed query that carries the fingerprint digest reaches its
// caller as an error with nothing but a SQLSTATE. drizzle-orm's own error embeds every bound
// parameter in its message (`Failed query: <sql>\nparams: <params>`), which is the leak.
import { inspect } from 'node:util';
import { DrizzleQueryError } from 'drizzle-orm';
import { userPrincipal, type BridgeClaimInput } from '@polyrouter/shared/server';
import { createBridgeClaimAccessor } from '../database/batch-jobs.queries';
import type { Db } from '../database/database.internal';
import {
  BridgeInputError,
  BridgePersistenceError,
  UNKNOWN_SQLSTATE,
  sanitized,
  sqlstateOf,
} from './bridge-persistence-error';

const DIGEST = '9f2c4be71a5d08e36b7c1fa4d2e9608b3c5a7e1d4f6b8092a3c5e7f1b2d4a6c8';
const OWNER = 'owner-9d1c2b3a';

/** What drizzle throws for a failed `bridge_key` query, with the pg error as its cause: the
 * digest is in the message, in `params`, in the cause's message and in its `detail`. */
function drizzleFailure(code: string | undefined): DrizzleQueryError {
  const pg = Object.assign(new Error(`canceling statement; row (${DIGEST})`), {
    ...(code === undefined ? {} : { code }),
    detail: `Failing row contains (${DIGEST}, ${OWNER})`,
    where: `parameter $1 = '${DIGEST}'`,
  });
  return new DrizzleQueryError(
    'select * from "batch_job" where "bridge_key" = $1 and "owner_user_id" = $2',
    [DIGEST, OWNER],
    pg,
  );
}

/** Every string a failure could print: its text, its serialization and a full inspection of
 * every property, hidden ones included. */
const everythingAbout = (e: unknown): string => {
  const err = e as Error;
  return [
    String(err),
    err.message,
    err.stack ?? '',
    JSON.stringify(err),
    JSON.stringify(Object.getOwnPropertyNames(err)),
    inspect(err, { depth: 12, showHidden: true }),
  ].join('\n');
};

/** No eight-character window of the digest (so no part of it) appears in `text`. */
const containsNoPartOf = (text: string, secret: string): boolean => {
  for (let i = 0; i + 8 <= secret.length; i += 1) {
    if (text.includes(secret.slice(i, i + 8))) return false;
  }
  return true;
};

describe('the premise: drizzle puts the digest in the error it throws', () => {
  it('a DrizzleQueryError embeds the bound parameters in its message', () => {
    // If this ever stops being true the sanitizing wrapper is dead code, and this says so.
    const raw = drizzleFailure('55P03');
    expect(raw.message).toContain(DIGEST);
    expect(everythingAbout(raw)).toContain(DIGEST);
  });
});

describe('BridgePersistenceError', () => {
  it('a DrizzleQueryError whose message embeds a 64-hex parameter yields an error with no part of it anywhere', () => {
    const err = BridgePersistenceError.from(drizzleFailure('55P03'));
    expect(err).toBeInstanceOf(BridgePersistenceError);
    expect(err.code).toBe('55P03');

    const everything = everythingAbout(err);
    expect(containsNoPartOf(everything, DIGEST)).toBe(true);
    expect(everything).not.toContain(OWNER);
    expect(everything).not.toContain('Failed query');
    expect(everything).not.toContain('params:');
    expect(everything).not.toContain('batch_job');
    expect(err.message).toBe('bridge persistence failed (SQLSTATE 55P03)');
    expect(err.stack).not.toContain(DIGEST);
    expect(err.cause).toBeUndefined();
  });

  it('carries only its code: the code is its one enumerable property, and it serializes to just that', () => {
    const err = BridgePersistenceError.from(drizzleFailure('57P01'));
    expect(Object.keys(err)).toEqual(['code']);
    expect(JSON.stringify(err)).toBe('{"code":"57P01"}');
    expect(err.name).toBe('BridgePersistenceError');
    expect(Object.getOwnPropertyNames(err).sort()).toEqual(['code', 'message', 'name', 'stack']);
    // Not a DrizzleQueryError: none of the original's own properties survive.
    expect(err).not.toHaveProperty('query');
    expect(err).not.toHaveProperty('params');
  });

  it('falls back to XX000 when the failure has no SQLSTATE (a connection that died mid-statement)', () => {
    expect(BridgePersistenceError.from(drizzleFailure(undefined)).code).toBe(UNKNOWN_SQLSTATE);
    expect(UNKNOWN_SQLSTATE).toBe('XX000');
    expect(BridgePersistenceError.from(new Error('Connection terminated unexpectedly')).code).toBe(
      UNKNOWN_SQLSTATE,
    );
  });

  it('reads the code from the error itself or any cause, and ends on a cyclic chain', () => {
    expect(sqlstateOf(Object.assign(new Error('x'), { code: '23505' }))).toBe('23505');
    const wrapped = new Error('outer', {
      cause: new Error('middle', { cause: Object.assign(new Error('inner'), { code: '40001' }) }),
    });
    expect(sqlstateOf(wrapped)).toBe('40001');

    const a: { cause?: unknown } = {};
    const b: { cause?: unknown } = { cause: a };
    a.cause = b;
    expect(sqlstateOf(a)).toBe(UNKNOWN_SQLSTATE);
  });

  it('accepts only a value shaped like a SQLSTATE as the code, so free text cannot pass through it', () => {
    // A `code` that is not five of [0-9A-Z] is not a SQLSTATE: it may be anything, a parameter
    // included. A driver error such as `ECONNRESET` has a longer, non-SQLSTATE code.
    for (const bad of [DIGEST, 'ECONNRESET', 'abcde', '5543', '55P03x', '', 42, null, {}]) {
      expect(sqlstateOf(Object.assign(new Error('x'), { code: bad }))).toBe(UNKNOWN_SQLSTATE);
    }
    expect(new BridgePersistenceError(DIGEST).code).toBe(UNKNOWN_SQLSTATE);
    expect(containsNoPartOf(everythingAbout(new BridgePersistenceError(DIGEST)), DIGEST)).toBe(
      true,
    );
  });

  it('turns a thrown non-Error (a string, an object holding the digest) into the same bare error', () => {
    for (const thrown of [DIGEST, { message: DIGEST, code: DIGEST }, null, undefined, 7]) {
      const err = BridgePersistenceError.from(thrown);
      expect(err.code).toBe(UNKNOWN_SQLSTATE);
      expect(containsNoPartOf(everythingAbout(err), DIGEST)).toBe(true);
    }
  });

  it('is idempotent: an already-sanitized error is passed through unchanged', () => {
    const once = BridgePersistenceError.from(drizzleFailure('55P03'));
    expect(BridgePersistenceError.from(once)).toBe(once);
  });
});

describe('sanitized', () => {
  it('resolves what its body resolves', async () => {
    await expect(sanitized(() => Promise.resolve([1, 2, 3]))).resolves.toEqual([1, 2, 3]);
  });

  it('rejects with the sanitized error for a rejection, whatever it was', async () => {
    const failure = await sanitized<never>(() => Promise.reject(drizzleFailure('55P03'))).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(BridgePersistenceError);
    expect((failure as BridgePersistenceError).code).toBe('55P03');
    expect(containsNoPartOf(everythingAbout(failure), DIGEST)).toBe(true);
  });

  it('also covers a body that throws before it returns a promise (a handle that fails on first use)', async () => {
    const failure = await sanitized<never>(() => {
      throw drizzleFailure('57P01');
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(BridgePersistenceError);
    expect((failure as BridgePersistenceError).code).toBe('57P01');
  });
});

describe('BridgeInputError', () => {
  it('names the field and never a value', () => {
    const err = new BridgeInputError('bridgeKey');
    expect(err.field).toBe('bridgeKey');
    expect(err.message).toBe('invalid bridge input: bridgeKey');
    expect(err.name).toBe('BridgeInputError');
    expect(err).toBeInstanceOf(Error);
  });
});

// The wrapper list: every accessor that takes or moves the digest is wrapped, so a driver failure
// whose message embeds it reaches the caller with nothing but its SQLSTATE.
describe('every digest-carrying accessor rethrows only the SQLSTATE', () => {
  const failing = new Proxy(
    {},
    {
      get: (_t, prop) => {
        // `select(...)` and `transaction(...)` are the first thing each of them does.
        if (prop === 'transaction') return () => Promise.reject(drizzleFailure('57P01'));
        if (prop === 'select') {
          return () => {
            throw drizzleFailure('57P01');
          };
        }
        throw new Error(`unexpected ${String(prop)}`);
      },
    },
  ) as unknown as Db;
  const accessor = createBridgeClaimAccessor(failing);
  const principal = userPrincipal(OWNER);
  const job: BridgeClaimInput['job'] = {
    id: 'job-2',
    agentId: 'agent-1',
    providerId: 'prov-1',
    modelId: 'model-1',
    tierAssigned: 'overnight',
    endpoint: '/v1/messages',
    protocol: 'anthropic_compatible',
    providerKind: 'api_key',
    itemCount: 1,
    estimatedInputTokens: 1,
    priceMode: 'batch',
    inputPriceSnapshot: null,
    outputPriceSnapshot: null,
    cacheReadPriceSnapshot: null,
    cacheWritePriceSnapshot: null,
    cacheWrite1hPriceSnapshot: null,
    cacheWrite1hBasis: null,
    cacheWrite1hBasisUrl: null,
    priceVersionId: null,
    priceSource: null,
    syncInputPriceSnapshot: null,
    syncOutputPriceSnapshot: null,
    syncCacheReadPriceSnapshot: null,
    syncCacheWritePriceSnapshot: null,
    syncCacheWrite1hPriceSnapshot: null,
    syncPriceSource: null,
    reservedCeilingMicros: null,
    completionWindowMs: 1,
  };
  const place = { entryPosition: 0, deadlineAt: new Date() };
  const limits: BridgeClaimInput['limits'] = {
    maxOpenPerAgent: 1,
    maxResubmits: 1,
    resubmitWindowMs: 1,
    identicalSlots: 1,
    retryAfterS: 1,
    drainHorizonMs: 1,
  };
  const calls: Array<[string, () => Promise<unknown>]> = [
    ['lookupOpen', () => accessor.lookupOpen(principal, 'agent-1', [DIGEST], 1)],
    [
      'claim',
      () =>
        accessor.claim(
          principal,
          { job, bridgeKey: DIGEST, bridgeSlot: 0, requestedMaxTokens: null, limits, ...place },
          () => undefined,
        ),
    ],
    [
      'hop',
      () =>
        accessor.hop(
          principal,
          {
            previousJobId: 'job-1',
            turnId: 'job-1',
            job,
            identicalSlots: 1,
            drainHorizonMs: 1,
            ...place,
          },
          () => undefined,
        ),
    ],
  ];

  it.each(calls)('%s', async (_name, call) => {
    const failure = await call().then(
      () => null,
      (e: unknown) => e,
    );
    expect(failure).toBeInstanceOf(BridgePersistenceError);
    expect((failure as BridgePersistenceError).code).toBe('57P01');
    expect(containsNoPartOf(everythingAbout(failure), DIGEST)).toBe(true);
    expect(everythingAbout(failure)).not.toContain(OWNER);
  });
});
