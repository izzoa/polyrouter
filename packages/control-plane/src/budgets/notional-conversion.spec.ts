/** The boot conversion of `notional` budgets to `cash` (stop-pricing-subscriptions D8,
 * task 5.1). Fakes only: the real-Postgres/Redis boot is `test/budgets/notional-conversion.e2e-spec.ts`. */
import { Logger } from '@nestjs/common';
import { Redis } from 'ioredis';
import type { BudgetRow } from '@polyrouter/shared/server';
import type { BudgetConversionPort } from '../database/budget-conversion.port';
import type { BudgetReader, MeteringBasis } from '../database/budget.reader';
import { NotionalBudgetConversion } from './notional-conversion';
import { periodInfo } from './period';
import { SpendCounter } from './spend-counter';
import type { BudgetsConfig } from './budgets.config';

const CFG: BudgetsConfig = {
  redisTimeoutMs: 50,
  reconcileTimeoutMs: 2_000,
  cacheTtlMs: 10_000,
  cacheMax: 5_000,
  failOpen: true,
  schedEnabled: true,
  schedCron: '* * * * *',
  staleMs: 180_000,
};

/** The dedicated connection, implementing exactly the commands the seed uses, with the
 * reconcile-max Lua semantics (the monotonic write, a key materialised at zero). */
class FakeConn {
  status = 'ready';
  store = new Map<string, string>();
  failWrites = false;
  /** Every key written, in order (the seed lands here before the UPDATE is called). */
  writes: string[] = [];
  on(): this {
    return this;
  }
  once(): this {
    return this;
  }
  removeListener(): this {
    return this;
  }
  connect(): Promise<void> {
    return Promise.resolve();
  }
  disconnect(): void {}
  eval(_script: string, _n: number, ...args: string[]): Promise<unknown> {
    if (this.failWrites) return Promise.reject(new Error('Stream isn’t writeable'));
    const [key, micros] = args as [string, string];
    const exists = this.store.has(key);
    const cur = Number(this.store.get(key) ?? '0');
    const v = Number(micros);
    if (v > cur || !exists) this.store.set(key, String(v));
    this.writes.push(key);
    return Promise.resolve(Math.max(cur, v));
  }
}

const budget = (over: Partial<BudgetRow> = {}): BudgetRow => ({
  id: 'b1',
  ownerUserId: 'owner-secret-1',
  orgId: null,
  name: 'Secret budget name',
  scope: 'global',
  agentId: null,
  window: 'month',
  action: 'block',
  meteringBasis: 'notional',
  amount: 3,
  notifyChannelIds: '',
  enabled: true,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  ...over,
});

interface Harness {
  conversion: NotionalBudgetConversion;
  conn: FakeConn;
  /** Everything, in call order: `list`, `spend:<basis>:<budget owner>`, `write:<key>`, `convert:<id>`. */
  log: string[];
  /** The rows still `notional` (what the port would list next). */
  rows: BudgetRow[];
  readerFails: Set<string>;
  convertFails: Set<string>;
  /** Ids `convertToCash` answers `false` for (another boot or the owner got there first). */
  convertedElsewhere: Set<string>;
  warn: jest.SpyInstance;
  counter: SpendCounter;
  waitWriteReady: jest.SpyInstance;
}

/** `cashMicros` is the reader's `cash`-basis total for any budget. */
function harness(rows: BudgetRow[], cashMicros = 1_000_000): Harness {
  const conn = new FakeConn();
  const redis = { duplicate: () => conn } as unknown as Redis;
  const counter = new SpendCounter(redis, CFG);
  const log: string[] = [];
  const h = {
    rows: [...rows],
    readerFails: new Set<string>(),
    convertFails: new Set<string>(),
    convertedElsewhere: new Set<string>(),
  };
  const origEval = conn.eval.bind(conn);
  conn.eval = (script, n, ...args) => {
    log.push(`write:${args[0]}`);
    return origEval(script, n, ...args);
  };
  const reader = {
    spendMicrosFor: (
      owner: string,
      _agentId: string | null,
      _start: Date,
      _end: Date,
      basis: MeteringBasis,
    ) => {
      log.push(`spend:${basis}:${owner}`);
      const b = h.rows.find((r) => r.ownerUserId === owner);
      if (b !== undefined && h.readerFails.has(b.id)) return Promise.reject(new Error('db down'));
      return Promise.resolve({ micros: cashMicros, estimatedMicros: 0, subscriptionMicros: 0 });
    },
  } as unknown as BudgetReader;
  const port: BudgetConversionPort = {
    listNotionalBudgets: () => {
      log.push('list');
      return Promise.resolve([...h.rows]);
    },
    convertToCash: (id) => {
      log.push(`convert:${id}`);
      if (h.convertFails.has(id)) return Promise.reject(new Error('update failed'));
      if (h.convertedElsewhere.has(id)) return Promise.resolve(false);
      h.rows = h.rows.filter((r) => r.id !== id);
      return Promise.resolve(true);
    },
  };
  const waitWriteReady = jest.spyOn(counter, 'waitWriteReady');
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  return {
    conversion: new NotionalBudgetConversion(port, reader, counter),
    conn,
    log,
    get rows() {
      return h.rows;
    },
    set rows(next: BudgetRow[]) {
      h.rows = next;
    },
    readerFails: h.readerFails,
    convertFails: h.convertFails,
    convertedElsewhere: h.convertedElsewhere,
    warn,
    counter,
    waitWriteReady,
  };
}

afterEach(() => jest.restoreAllMocks());

const cashKey = (b: BudgetRow): string =>
  new SpendCounter({ duplicate: () => new FakeConn() } as unknown as Redis, CFG).key(
    b.ownerUserId,
    b.scope,
    b.scope === 'agent' ? (b.agentId ?? 'global') : 'global',
    b.window as 'day' | 'week' | 'month',
    periodInfo(b.window as 'day' | 'week' | 'month', new Date()).periodId,
    'cash',
  );

describe('NotionalBudgetConversion', () => {
  it('seeds the budget’s current period onto the cash key with the cash total, THEN converts it', async () => {
    const b = budget();
    const h = harness([b], 2_000_000);

    const result = await h.conversion.run();

    expect(result).toEqual({ converted: 1, deferred: 0 });
    // the cash-namespaced key now holds the complete cash total ($2), not zero
    expect(h.conn.store.get(cashKey(b))).toBe('2000000');
    expect(cashKey(b)).toContain(':cash:');
    // the order is the contract: the cash total is read, the key written, and only then the UPDATE
    expect(h.log).toEqual([
      'list',
      `spend:cash:${b.ownerUserId}`,
      `write:${cashKey(b)}`,
      `convert:${b.id}`,
    ]);
    // and the legacy (notional) key is never touched by the conversion
    expect([...h.conn.store.keys()]).toEqual([cashKey(b)]);
  });

  it('seeds the agent-scoped key of an agent budget', async () => {
    const b = budget({ scope: 'agent', agentId: 'ag-7', window: 'day' });
    const h = harness([b]);
    await h.conversion.run();
    expect(cashKey(b)).toContain(':agent:ag-7:day:cash:');
    expect(h.conn.store.has(cashKey(b))).toBe(true);
    expect(h.log.at(-1)).toBe(`convert:${b.id}`);
  });

  it('converts a DISABLED budget like an enabled one', async () => {
    const off = budget({ id: 'off', enabled: false, ownerUserId: 'o-off' });
    const on = budget({ id: 'on', enabled: true, ownerUserId: 'o-on' });
    const h = harness([off, on]);
    const result = await h.conversion.run();
    expect(result).toEqual({ converted: 2, deferred: 0 });
    expect(h.log.filter((l) => l.startsWith('convert:'))).toEqual(['convert:off', 'convert:on']);
    expect(h.conn.store.has(cashKey(off))).toBe(true);
  });

  it('is a no-op when no budget is notional: no seed, no write, no wait for Redis', async () => {
    const h = harness([]);
    const result = await h.conversion.run();
    expect(result).toEqual({ converted: 0, deferred: 0 });
    expect(h.log).toEqual(['list']);
    expect(h.waitWriteReady).not.toHaveBeenCalled();
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('is idempotent: a second boot lists nothing and changes nothing', async () => {
    const b = budget();
    const h = harness([b]);
    await h.conversion.run();
    // a fresh process (a new instance of the service) over the same database
    const second = await new NotionalBudgetConversion(
      {
        listNotionalBudgets: () => {
          h.log.push('list');
          return Promise.resolve([...h.rows]);
        },
        convertToCash: () => Promise.reject(new Error('must not be called')),
      },
      { spendMicrosFor: () => Promise.reject(new Error('must not be called')) } as never,
      h.counter,
    ).run();
    expect(second).toEqual({ converted: 0, deferred: 0 });
    expect(h.conn.writes).toHaveLength(1);
  });

  it('runs once per process whoever asks first (the scheduler and the bootstrap hook share it)', async () => {
    const h = harness([budget()]);
    const [a, b] = await Promise.all([h.conversion.run(), h.conversion.run()]);
    await h.conversion.onApplicationBootstrap();
    expect(a).toBe(b);
    expect(h.log.filter((l) => l === 'list')).toHaveLength(1);
    expect(h.conn.writes).toHaveLength(1);
  });

  it('a budget another boot (or its owner) already converted is left as it is and is not a failure', async () => {
    const b = budget();
    const h = harness([b]);
    h.convertedElsewhere.add(b.id);
    const result = await h.conversion.run();
    expect(result).toEqual({ converted: 0, deferred: 0 });
    expect(h.warn).not.toHaveBeenCalled();
    // the seed is monotonic, so a concurrent run's seed can only agree
    expect(h.conn.store.get(cashKey(b))).toBe('1000000');
  });

  describe('a failed seed leaves that budget notional and never fails boot', () => {
    it('a reader error: no counter write, no UPDATE, a warning naming the budget id only', async () => {
      const bad = budget({ id: 'bad', ownerUserId: 'owner-bad' });
      const good = budget({ id: 'good', ownerUserId: 'owner-good' });
      const h = harness([bad, good]);
      h.readerFails.add('bad');

      const result = await h.conversion.run();

      expect(result).toEqual({ converted: 1, deferred: 1 });
      expect(h.log).not.toContain('convert:bad');
      expect(h.log).toContain('convert:good'); // the other budget still converts
      expect(h.rows.map((r) => r.id)).toEqual(['bad']); // ...and the failed one stays notional
      expect(h.conn.store.has(cashKey(bad))).toBe(false);

      const lines = h.warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('bad');
      // the id is the ONLY thing it names: no owner, no budget name, no error text
      expect(lines[0]).not.toContain('owner-bad');
      expect(lines[0]).not.toContain('Secret budget name');
      expect(lines[0]).not.toContain('db down');
    });

    it('Redis unavailable (every write rejected): every budget stays notional, boot is not failed', async () => {
      const a = budget({ id: 'a', ownerUserId: 'o-a' });
      const b = budget({ id: 'b', ownerUserId: 'o-b', action: 'alert' });
      const h = harness([a, b]);
      h.conn.failWrites = true;

      await expect(h.conversion.run()).resolves.toEqual({ converted: 0, deferred: 2 });

      expect(h.log.some((l) => l.startsWith('convert:'))).toBe(false);
      expect(h.rows.map((r) => r.id)).toEqual(['a', 'b']);
      expect(h.warn).toHaveBeenCalledTimes(2);
      expect(h.conn.store.size).toBe(0);
    });

    it('is retried at the next boot, and converts then', async () => {
      const b = budget();
      const h = harness([b]);
      h.conn.failWrites = true;
      await h.conversion.run();
      expect(h.rows).toHaveLength(1);

      h.conn.failWrites = false;
      const next = await new NotionalBudgetConversion(
        {
          listNotionalBudgets: () => Promise.resolve([...h.rows]),
          convertToCash: (id) => {
            h.log.push(`convert:${id}`);
            h.rows = h.rows.filter((r) => r.id !== id);
            return Promise.resolve(true);
          },
        },
        {
          spendMicrosFor: () =>
            Promise.resolve({ micros: 4_000_000, estimatedMicros: 0, subscriptionMicros: 0 }),
        } as never,
        h.counter,
      ).run();
      expect(next).toEqual({ converted: 1, deferred: 0 });
      expect(h.conn.store.get(cashKey(b))).toBe('4000000');
      expect(h.rows).toHaveLength(0);
    });

    it('a failed UPDATE after a good seed also leaves the budget notional (and names only its id)', async () => {
      const b = budget();
      const h = harness([b]);
      h.convertFails.add(b.id);
      await expect(h.conversion.run()).resolves.toEqual({ converted: 0, deferred: 1 });
      const lines = h.warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(b.id);
      expect(lines[0]).not.toContain('update failed');
    });
  });

  it('an unreadable budget list defers everything to the next boot without throwing', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const conversion = new NotionalBudgetConversion(
      {
        listNotionalBudgets: () => Promise.reject(new Error('relation missing')),
        convertToCash: () => Promise.resolve(false),
      },
      {} as never,
      new SpendCounter({ duplicate: () => new FakeConn() } as unknown as Redis, CFG),
    );
    await expect(conversion.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).not.toContain('relation missing');
  });

  it('waits for the counter’s WRITE connection before the first seed', async () => {
    const h = harness([budget()]);
    await h.conversion.run();
    expect(h.waitWriteReady).toHaveBeenCalledTimes(1);
    expect(h.log.indexOf('list')).toBeLessThan(h.log.findIndex((l) => l.startsWith('write:')));
  });
});
