/* eslint-disable @typescript-eslint/require-await, require-yield -- fake async generators in tests */
// The high-effort output raise in the walkers (raise-output-limit-for-high-effort, design D3):
// which refusals are retried, and that the retry shares the attempt's one admission.
import {
  openStreamChain,
  retriesRefusedRaise,
  runBufferedChain,
  type ChainAttempt,
  type OutputRaise,
} from './core';
import {
  getAdapter,
  type EffortOutcome,
  type NormalizedRequest,
  type NormalizedResponse,
  type NormalizedStreamEvent,
} from './translate';
import {
  CallCancelledError,
  CircuitBreaker,
  InMemoryBreakerStore,
  InMemoryPlanCooldownStore,
  PROVIDER_ERROR_KINDS,
  ProviderError,
  type ProviderAdapter,
  type ProviderErrorKind,
} from '../providers';

const client = getAdapter('openai');
const REQ: NormalizedRequest = {
  model: 'x',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  params: { maxOutputTokens: 1024 },
  reasoning: { protocol: 'openai', effort: 'max' },
};

const OK: NormalizedResponse = {
  id: 'r',
  model: 'm',
  content: [{ type: 'text', text: 'ok' }],
  stopReason: 'stop',
};
const START: NormalizedStreamEvent = {
  type: 'message_start',
  id: 'm1',
  model: 'm',
  role: 'assistant',
};
const TEXT: NormalizedStreamEvent = { type: 'text_delta', index: 0, text: 'hi' };
const DONE: readonly NormalizedStreamEvent[] = [
  { type: 'message_delta', stopReason: 'stop' },
  { type: 'message_stop' },
];

const refuse = (kind: ProviderErrorKind, status?: number): ProviderError =>
  new ProviderError(kind, 'refused', status !== undefined ? { status } : {});

interface Seen {
  /** The limit each upstream call carried. */
  readonly limits: (number | undefined)[];
  dispatched: number;
  readonly refused: ProviderErrorKind[];
}
const seen = (): Seen => ({ limits: [], dispatched: 0, refused: [] });
const raiseOf = (s: Seen): OutputRaise => ({
  maxOutputTokens: 100_000,
  onDispatch: () => {
    s.dispatched += 1;
  },
  onRefused: (kind) => s.refused.push(kind),
});

type Ctx = { signal?: AbortSignal };
type Script = (call: number, ctx: Ctx) => Promise<NormalizedResponse>;
type StreamScript = (call: number, ctx: Ctx) => AsyncGenerator<NormalizedStreamEvent>;

function member(
  s: Seen,
  scripts: { chat?: Script; stream?: StreamScript },
  over: Partial<ChainAttempt> = {},
): ChainAttempt {
  const limit = (r: NormalizedRequest): void => {
    s.limits.push(r.params.maxOutputTokens);
  };
  return {
    providerId: 'p1',
    externalModelId: 'm',
    raise: raiseOf(s),
    buildAdapter: () =>
      Promise.resolve({
        protocol: 'openai_compatible',
        chat: (r: NormalizedRequest, ctx: Ctx) => {
          limit(r);
          return scripts.chat!(s.limits.length, ctx);
        },
        chatStream: (r: NormalizedRequest, ctx: Ctx) => {
          limit(r);
          return scripts.stream!(s.limits.length, ctx);
        },
      } as unknown as ProviderAdapter),
    ...over,
  };
}

const newBreaker = (): CircuitBreaker => new CircuitBreaker(new InMemoryBreakerStore());
const tripsAtOne = (): { breaker: CircuitBreaker; plans: InMemoryPlanCooldownStore } => {
  const plans = new InMemoryPlanCooldownStore();
  return {
    plans,
    breaker: new CircuitBreaker(new InMemoryBreakerStore(), {
      config: { threshold: 1, cooldownMs: 60_000, probeLeaseMs: 10_000, stateTtlMs: 600_000 },
      planCooldowns: plans,
    }),
  };
};

const buffered = (
  attempts: readonly ChainAttempt[],
  breaker = newBreaker(),
  ctx: { isCallerAbort?: () => boolean } = {},
  signal = new AbortController().signal,
) => runBufferedChain(breaker, attempts, client, REQ, { created: 1, ...ctx }, signal);

const streamed = (
  attempts: readonly ChainAttempt[],
  breaker = newBreaker(),
  firstEventTimeoutMs = 1000,
) => openStreamChain(breaker, attempts, client, REQ, { created: 1, firstEventTimeoutMs });

async function drain(frames: AsyncGenerator<string>): Promise<string> {
  let out = '';
  for await (const f of frames) out += f;
  return out;
}

describe('retriesRefusedRaise', () => {
  const RETRIED: ReadonlyMap<ProviderErrorKind, readonly number[]> = new Map([
    ['bad_request', [400, 413, 422]],
    ['insufficient_funds', [402]],
    ['rate_limit', [429]],
    ['permission', [403]],
    ['unknown_model', [404, 410]],
    ['unavailable', [404, 410]],
    ['upstream_rejected', [406, 418]],
  ]);
  const STATUSES = [
    undefined,
    200,
    302,
    400,
    401,
    402,
    403,
    404,
    405,
    406,
    408,
    409,
    410,
    413,
    415,
    418,
    422,
    429,
    451,
    500,
    502,
    503,
    529,
  ];
  const NEVER = [401, 405, 408, 409, 415];

  it.each(PROVIDER_ERROR_KINDS)('%s: only a 4xx refusal the raise can cause', (kind) => {
    for (const status of STATUSES) {
      const eligible =
        RETRIED.has(kind) &&
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        !NEVER.includes(status) &&
        (kind !== 'unavailable' || status === 404 || status === 410);
      expect([status, retriesRefusedRaise(refuse(kind, status))]).toEqual([status, eligible]);
    }
    for (const status of RETRIED.get(kind) ?? []) {
      expect(retriesRefusedRaise(refuse(kind, status))).toBe(true);
    }
  });

  it('nothing that is not a provider refusal', () => {
    expect(retriesRefusedRaise(new CallCancelledError())).toBe(false);
    expect(retriesRefusedRaise(new Error('boom'))).toBe(false);
  });
});

describe('buffered walker: a refused raise', () => {
  it('is retried once at the request value, inside one admission, mapping the effort once', async () => {
    const s = seen();
    const outcomes: EffortOutcome[] = [];
    let settled = 0;
    const { breaker } = tripsAtOne();
    const before = jest.spyOn(breaker, 'before');
    const r = await buffered(
      [
        member(
          s,
          {
            chat: (n) =>
              n === 1 ? Promise.reject(refuse('insufficient_funds', 402)) : Promise.resolve(OK),
          },
          {
            onSettle: () => {
              settled += 1;
            },
            effort: { family: 'openai', levels: null, onOutcome: (o) => outcomes.push(o) },
          },
        ),
      ],
      breaker,
    );
    expect(r.ok).toBe(true);
    expect(r.failures).toEqual([]);
    expect(s.limits).toEqual([100_000, 1024]);
    expect([s.dispatched, s.refused]).toEqual([1, ['insufficient_funds']]);
    expect(outcomes).toEqual(['passed']);
    expect(before).toHaveBeenCalledTimes(1);
    expect(settled).toBe(1);
    expect((await breaker.before('p1')).decision).not.toBe('skip');
  });

  it('a raise-caused plan refusal records no cooldown and opens no breaker', async () => {
    const s = seen();
    const { breaker, plans } = tripsAtOne();
    const record = jest.spyOn(plans, 'record');
    const r = await buffered(
      [
        member(
          s,
          {
            chat: (n) =>
              n === 1 ? Promise.reject(refuse('rate_limit', 429)) : Promise.resolve(OK),
          },
          { planCooldown: true },
        ),
      ],
      breaker,
    );
    expect(r.ok).toBe(true);
    expect(record).not.toHaveBeenCalled();
    expect((await breaker.before('p1')).decision).not.toBe('skip');
  });

  it('that also fails leaves one trail entry, unbilled, and the next member has its own raise', async () => {
    const first = seen();
    const second = seen();
    const r = await buffered([
      member(first, { chat: () => Promise.reject(refuse('bad_request', 400)) }),
      member(second, { chat: () => Promise.resolve(OK) }, { providerId: 'p2' }),
    ]);
    expect(r.ok).toBe(true);
    expect(first.limits).toEqual([100_000, 1024]);
    expect(second.limits).toEqual([100_000]);
    expect(r.failures.map((f) => [f.error.kind, f.billing])).toEqual([['bad_request', 'rejected']]);
  });

  it('is not retried for a fault the raise cannot cause', async () => {
    for (const err of [refuse('unavailable', 500), refuse('auth', 401), refuse('unavailable')]) {
      const s = seen();
      await buffered([member(s, { chat: () => Promise.reject(err) })]);
      expect(s.limits).toEqual([100_000]);
      expect(s.refused).toEqual([]);
    }
  });

  it.each(['caller', 'walk deadline'] as const)(
    'is not retried when the %s aborts between the calls',
    async (who) => {
      const s = seen();
      const walk = new AbortController();
      await buffered(
        [
          member(s, {
            chat: () => {
              walk.abort();
              return Promise.reject(refuse('bad_request', 400));
            },
          }),
        ],
        newBreaker(),
        { isCallerAbort: () => who === 'caller' && walk.signal.aborted },
        walk.signal,
      );
      expect(s.limits).toEqual([100_000]);
      expect(s.refused).toEqual([]);
    },
  );

  it('a deadline during the retry is recorded as the deadline cut', async () => {
    const s = seen();
    const walk = new AbortController();
    const r = await buffered(
      [
        member(s, {
          chat: (n) => {
            if (n === 1) return Promise.reject(refuse('bad_request', 400));
            walk.abort();
            return Promise.reject(new CallCancelledError());
          },
        }),
      ],
      newBreaker(),
      { isCallerAbort: () => false },
      walk.signal,
    );
    expect(r.ok).toBe(false);
    expect(r.failures.map((f) => f.stop)).toEqual(['deadline']);
  });
});

describe('stream walker: a refused raise', () => {
  const served: StreamScript = async function* () {
    yield START;
    yield TEXT;
    yield* DONE;
  };
  const refusedThen =
    (next: StreamScript, kind: ProviderErrorKind = 'bad_request'): StreamScript =>
    (n, ctx) =>
      n === 1
        ? (async function* (): AsyncGenerator<NormalizedStreamEvent> {
            throw refuse(kind, 400);
          })()
        : next(n, ctx);

  it('before any event is retried on the same member and commits', async () => {
    const s = seen();
    const r = await streamed([member(s, { stream: refusedThen(served) })]);
    expect(r.kind).toBe('stream');
    if (r.kind !== 'stream') throw new Error('unreachable');
    expect(await drain(r.frames)).toContain('hi');
    expect(r.failures).toEqual([]);
    expect(s.limits).toEqual([100_000, 1024]);
    expect([s.dispatched, s.refused]).toEqual([1, ['bad_request']]);
  });

  it('nothing is retried after an event, or for a status-less error event', async () => {
    const after = seen();
    const r = await streamed([
      member(after, {
        stream: async function* () {
          yield START;
          throw refuse('bad_request', 400);
        },
      }),
    ]);
    if (r.kind !== 'stream') throw new Error('unreachable');
    await drain(r.frames);
    expect(after.limits).toEqual([100_000]);

    const inStream = seen();
    await streamed([
      member(inStream, {
        stream: async function* () {
          yield { type: 'error', error: { type: 'invalid_request_error', message: 'no' } };
        },
      }),
    ]);
    expect(inStream.limits).toEqual([100_000]);
    expect(inStream.refused).toEqual([]);
  });

  it.each(['caller', 'walk deadline'] as const)(
    'is not retried when the %s aborts between the calls',
    async (who) => {
      const s = seen();
      const walk = new AbortController();
      await openStreamChain(
        newBreaker(),
        [
          member(s, {
            stream: async function* () {
              walk.abort();
              throw refuse('bad_request', 400);
            },
          }),
        ],
        client,
        REQ,
        {
          created: 1,
          firstEventTimeoutMs: 1000,
          signal: walk.signal,
          isCallerAbort: () => who === 'caller' && walk.signal.aborted,
        },
      );
      expect(s.limits).toEqual([100_000]);
      expect(s.refused).toEqual([]);
    },
  );

  it('gets the refused call time back for the first event only', async () => {
    jest.useFakeTimers();
    try {
      const s = seen();
      const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
      const pending = streamed(
        [
          member(s, {
            stream: async function* (n) {
              if (n === 1) {
                await sleep(800);
                throw refuse('bad_request', 400);
              }
              // Past the member's 1000 ms bound counted from the first call, within it
              // once the refused 800 ms are given back.
              await sleep(900);
              yield START;
              // A later gap over 1000 ms must still stall: the added time was taken off.
              await sleep(1500);
              yield TEXT;
            },
          }),
        ],
        newBreaker(),
        1000,
      );
      await jest.advanceTimersByTimeAsync(1700);
      const r = await pending;
      expect(r.kind).toBe('stream');
      if (r.kind !== 'stream') throw new Error('unreachable');
      const out = drain(r.frames);
      await jest.advanceTimersByTimeAsync(2000);
      await out;
      expect((await r.outcome).status).toBe('error');
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps a half-open probe at one admission and renews its lease', async () => {
    let now = 1_000;
    const breaker = new CircuitBreaker(new InMemoryBreakerStore(), {
      config: { threshold: 1, cooldownMs: 1_000, probeLeaseMs: 3_000, stateTtlMs: 600_000 },
      now: () => now,
    });
    await breaker.complete((await breaker.before('p1')).token, 'trip');
    now += 2_000;
    const before = jest.spyOn(breaker, 'before');
    const renew = jest.spyOn(breaker, 'renewProbe');
    const s = seen();
    const r = await streamed(
      [
        member(s, {
          stream: (n, ctx) =>
            n === 1
              ? (async function* (): AsyncGenerator<NormalizedStreamEvent> {
                  now += 1_500;
                  throw refuse('rate_limit', 429);
                })()
              : served(n, ctx),
        }),
      ],
      breaker,
    );
    if (r.kind !== 'stream') throw new Error('unreachable');
    expect(renew).toHaveBeenCalled();
    await drain(r.frames);
    expect(before).toHaveBeenCalledTimes(1);
    expect((await breaker.before('p1')).decision).not.toBe('skip');
  });
});
