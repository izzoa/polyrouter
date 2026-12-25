import {
  CircuitBreaker,
  INITIAL_RECORD,
  InMemoryBreakerStore,
  decide,
  withBreaker,
  withBreakerStream,
  type BreakerConfig,
  type BreakerRecord,
  type BreakerStore,
} from './breaker';
import { ProviderCircuitOpenError, ProviderError, CallCancelledError } from './errors';
import type { NormalizedStreamEvent } from '../proxy/translate';

const cfg: BreakerConfig = {
  threshold: 3,
  cooldownMs: 1000,
  probeLeaseMs: 200,
  stateTtlMs: 10_000,
};
const PID = 'prov-1';

function clockedBreaker(store: BreakerStore, clock: { t: number }, onError?: (e: unknown) => void) {
  return new CircuitBreaker(store, {
    config: cfg,
    now: () => clock.t,
    ...(onError !== undefined ? { onError } : {}),
  });
}

const unavailable = (): Promise<never> => Promise.reject(new ProviderError('unavailable', 'boom'));

async function tripN(breaker: CircuitBreaker, n: number): Promise<void> {
  for (let i = 0; i < n; i++) {
    await withBreaker(breaker, PID, unavailable).catch(() => undefined);
  }
}

describe('CircuitBreaker — shared store across two instances (one simulated Redis)', () => {
  it('opens on one instance and is skipped by the other; half-open probe closes both', async () => {
    const store = new InMemoryBreakerStore();
    const clock = { t: 0 };
    const a = clockedBreaker(store, clock);
    const b = clockedBreaker(store, clock);

    await tripN(a, cfg.threshold); // a opens the shared breaker

    // b sees it open and skips WITHOUT invoking the provider
    let invoked = false;
    await expect(
      withBreaker(b, PID, () => {
        invoked = true;
        return Promise.resolve('ok');
      }),
    ).rejects.toBeInstanceOf(ProviderCircuitOpenError);
    expect(invoked).toBe(false);

    // after cooldown, exactly one probe is admitted; its success closes both
    clock.t = 1000;
    const result = await withBreaker(b, PID, () => Promise.resolve('recovered'));
    expect(result).toBe('recovered');
    // now closed for a too
    expect(await withBreaker(a, PID, () => Promise.resolve('ok'))).toBe('ok');
  });

  it('admits exactly one concurrent half-open probe', async () => {
    const store = new InMemoryBreakerStore();
    const clock = { t: 0 };
    const a = clockedBreaker(store, clock);
    await tripN(a, cfg.threshold);
    clock.t = 1000;
    const admissions = await Promise.all([a.before(PID), a.before(PID), a.before(PID)]);
    const allowed = admissions.filter((x) => x.decision === 'allow');
    expect(allowed).toHaveLength(1);
    expect(allowed[0]?.token.isProbe).toBe(true);
  });
});

describe('CircuitBreaker — degrade when the shared store errors', () => {
  const failingStore: BreakerStore = {
    decide: () => Promise.reject(new Error('redis down')),
    complete: () => Promise.reject(new Error('redis down')),
    renew: () => Promise.reject(new Error('redis down')),
    reset: () => Promise.reject(new Error('redis down')),
  };

  it('falls back to a per-instance decision and never fails open', async () => {
    const errors: unknown[] = [];
    const breaker = clockedBreaker(failingStore, { t: 0 }, (e) => errors.push(e));
    // still enforces locally: trip the fallback to open, then it skips
    await tripN(breaker, cfg.threshold);
    await expect(withBreaker(breaker, PID, () => Promise.resolve('ok'))).rejects.toBeInstanceOf(
      ProviderCircuitOpenError,
    );
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('withBreaker — health follows whether the provider responded', () => {
  it('trips on tripping errors but not on bad_request', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    // bad_request many times → never opens (client fault, provider healthy)
    for (let i = 0; i < 10; i++) {
      await withBreaker(breaker, PID, () =>
        Promise.reject(new ProviderError('bad_request', 'nope')),
      ).catch(() => undefined);
    }
    expect((await breaker.before(PID)).decision).toBe('allow');
  });

  it('a caller cancellation is neutral', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    for (let i = 0; i < 10; i++) {
      await withBreaker(breaker, PID, () => Promise.reject(new CallCancelledError())).catch(
        () => undefined,
      );
    }
    expect((await breaker.before(PID)).decision).toBe('allow');
  });

  // fix-4xx-error-taxonomy: the reported bug, at the breaker. Repeated 403s — the
  // marker-free `permission` shape AND the moderation-marked one — must never disable
  // a provider that is answering, while 401s still must.
  it.each(['permission', 'content_policy', 'policy_block'] as const)(
    'never opens the breaker on repeated %s failures',
    async (kind) => {
      const store = new InMemoryBreakerStore();
      const breaker = clockedBreaker(store, { t: 0 });
      for (let i = 0; i < cfg.threshold * 2; i++) {
        await withBreaker(breaker, PID, () =>
          Promise.reject(new ProviderError(kind, 'refused')),
        ).catch(() => undefined);
      }
      expect((await breaker.before(PID)).decision).toBe('allow');
    },
  );

  it('still opens on repeated 401 auth failures', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    for (let i = 0; i < cfg.threshold; i++) {
      await withBreaker(breaker, PID, () =>
        Promise.reject(new ProviderError('auth', 'invalid key')),
      ).catch(() => undefined);
    }
    expect((await breaker.before(PID)).decision).toBe('skip');
  });

  // An unclassifiable 4xx is evidence of NOTHING: it must not trip, and — the part a
  // plain non-tripping kind would get wrong — it must not settle as a health success
  // either, because that would erase a provider's accumulated real failures.
  it('upstream_rejected neither trips nor erases accumulated failures', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    // one short of opening
    await tripN(breaker, cfg.threshold - 1);
    // an unclassifiable rejection lands in the middle — it must not reset the count
    await withBreaker(breaker, PID, () =>
      Promise.reject(new ProviderError('upstream_rejected', '418')),
    ).catch(() => undefined);
    expect((await breaker.before(PID)).decision).toBe('allow');
    // the very next genuine failure must still be the one that opens it
    await tripN(breaker, 1);
    expect((await breaker.before(PID)).decision).toBe('skip');
  });

  it('upstream_rejected does NOT close a half-open probe', async () => {
    const store = new InMemoryBreakerStore();
    const clock = { t: 0 };
    const breaker = clockedBreaker(store, clock);
    await tripN(breaker, cfg.threshold); // open
    clock.t = 1000;
    await withBreaker(breaker, PID, () =>
      Promise.reject(new ProviderError('upstream_rejected', '418')),
    ).catch(() => undefined);
    // Neutral: the probe neither closed the breaker nor re-opened it. The lease stays
    // authoritative, so the breaker is still NOT allowing traffic through — contrast
    // the success-settling kinds below, which do close it.
    expect((await breaker.before(PID)).decision).toBe('skip');
  });

  // classify-plan-quota-errors: an account state (an exhausted window, a risk-control
  // throttle, an inactive plan) is not upstream health. It must settle NEUTRAL: tripping
  // would re-probe the exhausted window every cooldown, and a success would erase real
  // failures or close a half-open probe for a provider that refuses every request.
  // Specs "A recognized plan-quota 429 falls back without counting toward the breaker" and
  // "A risk-control throttle and an inactive plan settle neutral".
  describe.each(['quota_exhausted', 'risk_control', 'plan_inactive'] as const)(
    'plan kind %s is breaker-neutral',
    (kind) => {
      const planFail = (breaker: CircuitBreaker): Promise<void> =>
        withBreaker(breaker, PID, () => Promise.reject(new ProviderError(kind, 'plan'))).then(
          () => undefined,
          () => undefined,
        );

      it('never opens the breaker, however many settle, on a clean record', async () => {
        const breaker = clockedBreaker(new InMemoryBreakerStore(), { t: 0 });
        for (let i = 0; i < cfg.threshold * 3; i++) await planFail(breaker);
        expect((await breaker.before(PID)).decision).toBe('allow');
      });

      it('keeps the accumulated failure count: neither increments nor resets it', async () => {
        const breaker = clockedBreaker(new InMemoryBreakerStore(), { t: 0 });
        await tripN(breaker, cfg.threshold - 1); // one short of opening
        for (let i = 0; i < cfg.threshold * 2; i++) await planFail(breaker); // > threshold
        expect((await breaker.before(PID)).decision).toBe('allow'); // not opened by them
        // ...nor was the count erased: the very next genuine failure still opens it
        await tripN(breaker, 1);
        expect((await breaker.before(PID)).decision).toBe('skip');
      });

      it('leaves a half-open probe record unchanged: neither closed nor re-opened', async () => {
        const clock = { t: 0 };
        const breaker = clockedBreaker(new InMemoryBreakerStore(), clock);
        await tripN(breaker, cfg.threshold); // open
        clock.t = 1000; // cooldown elapsed: the next call is the probe
        await planFail(breaker);
        // not closed: traffic is still held back by the probe lease
        expect((await breaker.before(PID)).decision).toBe('skip');
        // not re-opened: a re-open would restart the cooldown at t=1000 and still skip at
        // 1000+probeLeaseMs; the untouched half-open record admits a fresh probe instead.
        clock.t = 1000 + cfg.probeLeaseMs;
        const next = await breaker.before(PID);
        expect(next.decision).toBe('allow');
        expect(next.token.isProbe).toBe(true);
      });
    },
  );

  it('plan_entitlement settles a health success: it closes a half-open probe', async () => {
    const clock = { t: 0 };
    const breaker = clockedBreaker(new InMemoryBreakerStore(), clock);
    await tripN(breaker, cfg.threshold);
    clock.t = 1000;
    await withBreaker(breaker, PID, () =>
      Promise.reject(new ProviderError('plan_entitlement', 'model not in plan')),
    ).catch(() => undefined);
    expect((await breaker.before(PID)).decision).toBe('allow');
    expect((await breaker.before(PID)).token.isProbe).toBe(false);
  });

  it.each(['permission', 'policy_block', 'content_policy'] as const)(
    'a %s during a half-open probe closes the breaker (the provider answered)',
    async (kind) => {
      const store = new InMemoryBreakerStore();
      const clock = { t: 0 };
      const breaker = clockedBreaker(store, clock);
      await tripN(breaker, cfg.threshold);
      clock.t = 1000;
      await withBreaker(breaker, PID, () =>
        Promise.reject(new ProviderError(kind, 'refused')),
      ).catch(() => undefined);
      expect((await breaker.before(PID)).decision).toBe('allow');
      expect((await breaker.before(PID)).token.isProbe).toBe(false);
    },
  );

  it('a bad_request during a half-open probe still closes the breaker', async () => {
    const store = new InMemoryBreakerStore();
    const clock = { t: 0 };
    const breaker = clockedBreaker(store, clock);
    await tripN(breaker, cfg.threshold); // open
    clock.t = 1000;
    // the probe hits a client fault — the provider responded, so it closes
    await withBreaker(breaker, PID, () =>
      Promise.reject(new ProviderError('bad_request', 'nope')),
    ).catch(() => undefined);
    expect((await breaker.before(PID)).decision).toBe('allow');
    // and it is closed, not a fresh probe
    expect((await breaker.before(PID)).token.isProbe).toBe(false);
  });
});

// eslint-disable-next-line @typescript-eslint/require-await -- sync events presented as an async generator
async function* fromEvents(
  events: readonly NormalizedStreamEvent[],
): AsyncGenerator<NormalizedStreamEvent> {
  for (const e of events) yield e;
}
async function drain(it: AsyncGenerator<NormalizedStreamEvent>): Promise<void> {
  for await (const _ of it) void _;
}

const TERMINATED: NormalizedStreamEvent[] = [
  { type: 'message_start', id: 'm', model: 'x', role: 'assistant' },
  { type: 'text_delta', index: 0, text: 'hi' },
  { type: 'message_delta', stopReason: 'stop' },
  { type: 'message_stop' },
];
const TRUNCATED: NormalizedStreamEvent[] = [
  { type: 'message_start', id: 'm', model: 'x', role: 'assistant' },
  { type: 'text_delta', index: 0, text: 'hi' },
  { type: 'message_stop' }, // #5 synthesizes this at EOF — no terminal stop reason
];

describe('withBreakerStream — truncation and stream-error classification', () => {
  it('a terminated stream is success; a truncated stream trips', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    // terminated streams never open the breaker
    for (let i = 0; i < 5; i++) {
      await drain(withBreakerStream(breaker, PID, () => fromEvents(TERMINATED)));
    }
    expect((await breaker.before(PID)).decision).toBe('allow');
    // truncated streams trip after threshold
    for (let i = 0; i < cfg.threshold; i++) {
      await drain(withBreakerStream(breaker, PID, () => fromEvents(TRUNCATED)));
    }
    expect((await breaker.before(PID)).decision).toBe('skip');
  });

  it('a streamed model error does not trip; an overloaded error does', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    const modelErr: NormalizedStreamEvent[] = [
      { type: 'message_start', id: 'm', model: 'x', role: 'assistant' },
      { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } },
    ];
    for (let i = 0; i < 10; i++) {
      await drain(withBreakerStream(breaker, PID, () => fromEvents(modelErr)));
    }
    expect((await breaker.before(PID)).decision).toBe('allow');

    const overloaded: NormalizedStreamEvent[] = [
      { type: 'message_start', id: 'm', model: 'x', role: 'assistant' },
      { type: 'error', error: { type: 'overloaded_error', message: 'busy' } },
    ];
    for (let i = 0; i < cfg.threshold; i++) {
      await drain(withBreakerStream(breaker, PID, () => fromEvents(overloaded)));
    }
    expect((await breaker.before(PID)).decision).toBe('skip');
  });

  it('consumer cancellation is neutral (does not trip)', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    for (let i = 0; i < 10; i++) {
      const it = withBreakerStream(breaker, PID, () => fromEvents(TERMINATED));
      await it.next(); // consume one event
      await it.return(undefined); // cancel early
    }
    expect((await breaker.before(PID)).decision).toBe('allow');
  });

  it('an overload error trips even when the consumer abandons right after it (#12 commit gate)', async () => {
    const store = new InMemoryBreakerStore();
    const breaker = clockedBreaker(store, { t: 0 });
    const overloaded: NormalizedStreamEvent[] = [
      { type: 'message_start', id: 'm', model: 'x', role: 'assistant' },
      { type: 'error', error: { type: 'overloaded_error', message: 'busy' } },
    ];
    for (let i = 0; i < cfg.threshold; i++) {
      const it = withBreakerStream(breaker, PID, () => fromEvents(overloaded));
      await it.next(); // message_start
      await it.next(); // error event — the outcome must settle BEFORE we abandon
      await it.return(undefined); // abandon (as the commit gate does on an error event)
    }
    expect((await breaker.before(PID)).decision).toBe('skip'); // tripped, not neutral
  });
});

// add-retry-after-on-throttle: a skip reports the time left, and changes nothing.
describe('a breaker skip reports the time it has left', () => {
  const long: BreakerConfig = { ...cfg, cooldownMs: 30_000, probeLeaseMs: 10_000 };
  const openAt0: BreakerRecord = { ...INITIAL_RECORD, state: 'open', openedAt: 0, generation: 3 };

  it('open: the cooldown less the age, the record unchanged', () => {
    const r = decide(openAt0, 12_000, long);
    expect(r.decision).toBe('skip');
    expect(r.retryAfterMs).toBe(18_000);
    expect(r.next).toBe(openAt0);
  });

  it('half-open with a live lease: the lease remainder, the record unchanged', () => {
    const rec: BreakerRecord = { ...openAt0, state: 'half_open', probeExpiresAt: 20_000 };
    const r = decide(rec, 13_000, long);
    expect(r.decision).toBe('skip');
    expect(r.retryAfterMs).toBe(7_000);
    expect(r.next).toBe(rec);
  });

  it('an admission reports none: closed, and open past its cooldown', () => {
    expect(decide(INITIAL_RECORD, 0, long).retryAfterMs).toBeUndefined();
    const probe = decide(openAt0, 30_000, long);
    expect(probe.decision).toBe('allow');
    expect(probe.retryAfterMs).toBeUndefined();
  });

  const skipError = async (breaker: CircuitBreaker, stream: boolean): Promise<unknown> => {
    if (!stream) {
      return withBreaker(breaker, PID, () => Promise.resolve('ok')).catch((e: unknown) => e);
    }
    const it = withBreakerStream(breaker, PID, () => {
      throw new Error('never built');
    });
    return it.next().catch((e: unknown) => e);
  };

  it.each([false, true])(
    'ProviderCircuitOpenError carries it from the primary store (stream=%s)',
    async (stream) => {
      const clock = { t: 0 };
      const breaker = clockedBreaker(new InMemoryBreakerStore(), clock);
      await tripN(breaker, cfg.threshold);
      clock.t = 400;
      expect(await skipError(breaker, stream)).toMatchObject({
        name: 'ProviderCircuitOpenError',
        retryAfterMs: 600,
      });
    },
  );

  it('and from the per-instance fallback after a primary fault', async () => {
    const boom = (): Promise<never> => Promise.reject(new Error('redis down'));
    const clock = { t: 0 };
    const breaker = clockedBreaker(
      { decide: boom, complete: boom, renew: boom, reset: boom },
      clock,
    );
    await tripN(breaker, cfg.threshold);
    clock.t = 250;
    expect(await skipError(breaker, false)).toMatchObject({ retryAfterMs: 750 });
  });
});
