// The boot conversion of `notional` budgets to `cash` (stop-pricing-subscriptions D8, task 5.2),
// against real Postgres + Redis. Each scenario BOOTS A FRESH APPLICATION over a database that
// already holds the legacy budgets, so what is proved is the `onApplicationBootstrap` path (the
// conversion completes inside `app.init()`, i.e. before the server could listen), not a call to
// the service from the test.
import { randomUUID } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { loadConfig } from '@polyrouter/shared';
import {
  PERSISTENCE_PORT,
  REDIS_CLIENT,
  userPrincipal,
  type PersistencePort,
} from '@polyrouter/shared/server';
import { Queue } from 'bullmq';
import { Pool } from 'pg';
import type { Redis } from 'ioredis';
import { DatabaseModule } from '../../src/database/database.module';
import { RedisModule } from '../../src/redis/redis.module';
import { BUDGET_READER, type BudgetReader } from '../../src/database/budget.reader';
import { BudgetsModule } from '../../src/budgets/budgets.module';
import { BudgetSchedulerModule } from '../../src/budgets/budget-scheduler.module';
import { BUDGETS_CONFIG, type BudgetsConfig } from '../../src/budgets/budgets.config';
import { BudgetCache } from '../../src/budgets/budget-cache';
import { BudgetService } from '../../src/budgets/budget-service';
import { runBudgetOccurrence } from '../../src/budgets/budget.scheduler';
import { NotionalBudgetConversion } from '../../src/budgets/notional-conversion';
import { periodInfo } from '../../src/budgets/period';
import { SpendCounter } from '../../src/budgets/spend-counter';
import { NotificationProducers } from '../../src/producers/notification-producers';
import { ProxyMetrics } from '../../src/observability/proxy-metrics';
import type { ProducersConfig } from '../../src/producers/producers.config';
import type { NotificationService } from '../../src/notifications/notification.service';
import type { NotificationEvent } from '../../src/notifications/notification.types';
import { waitFor } from '../notifications/stubs';
import '../../src/database/database.config';
import '../../src/redis/redis.config';

const HINT = 'Dev Postgres/Redis unreachable — docker compose -f docker-compose.dev.yml up -d';
const STALE_MS = 180_000;
const HEARTBEAT_KEY = 'budget:reconcile:heartbeat';

/** The reconcile scheduler is OFF (no worker, no cron job): the test drives occurrences itself, so
 * the only thing that can have written a counter before the first request is the conversion. */
const CFG: BudgetsConfig = {
  redisTimeoutMs: 1_000,
  reconcileTimeoutMs: 2_000,
  cacheTtlMs: 10_000,
  cacheMax: 5_000,
  failOpen: true,
  schedEnabled: false,
  schedCron: '* * * * *',
  staleMs: STALE_MS,
};

const PRODUCERS_CFG: ProducersConfig = {
  mode: 'selfhosted',
  allowedEndpoints: [],
  systemSmtp: undefined,
  failureThreshold: 3,
  failureWindowMs: 900_000,
  weeklyEnabled: false,
  weeklyCron: '0 8 * * 1',
  agentFailureThreshold: null,
  agentFailureWindowMs: 3_600_000,
  agentSilentSweepMs: 0,
};

const METRICS = new ProxyMetrics();
const period = (): string => periodInfo('month', new Date()).periodId;

describe('notional budgets are converted to cash on boot (stop-pricing-subscriptions D8)', () => {
  let pool: Pool;
  let redis: Redis;
  let port: PersistencePort;
  let reader: BudgetReader;
  let counter: SpendCounter;
  let helperApp: INestApplication;
  const apps: INestApplication[] = [];
  const userIds: string[] = [];
  const budgetIds: string[] = [];

  async function makeUser(label: string): Promise<string> {
    const id = randomUUID();
    await pool.query(
      'INSERT INTO "user" (id, name, email, email_verified) VALUES ($1,$2,$3,false)',
      [id, label, `${label}-${id}@convert.test`],
    );
    userIds.push(id);
    return id;
  }

  /** A budget as it stood before the upgrade: written with the legacy basis explicitly. */
  async function legacyBudget(
    owner: string,
    over: { action?: 'block' | 'alert'; amount?: number; enabled?: boolean; basis?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO budget (id, owner_user_id, name, scope, "window", action, amount, enabled, metering_basis)
       VALUES ($1,$2,$3,'global','month',$4,$5,$6,$7)`,
      [
        id,
        owner,
        `Name of ${id}`,
        over.action ?? 'block',
        over.amount ?? 3,
        over.enabled ?? true,
        over.basis ?? 'notional',
      ],
    );
    budgetIds.push(id);
    return id;
  }

  /** $1 of cash and $5 of subscription value recorded at API rates, both in the current month. */
  async function seedMixedPeriod(owner: string): Promise<void> {
    for (const [cost, kind] of [
      [1, 'api_key'],
      [5, 'subscription'],
    ] as const) {
      await pool.query(
        `INSERT INTO request_log
          (id, owner_user_id, decision_layer, routing_reason, input_tokens, output_tokens, duration_ms, status, cost, price_source, provider_kind, billed, created_at)
         VALUES ($1,$2,'default','test',0,0,1,'success',$3,'bundled',$4,true,now())`,
        [randomUUID(), owner, cost, kind],
      );
    }
  }

  const basisOf = async (id: string): Promise<string> =>
    (
      await pool.query<{ metering_basis: string }>(
        'SELECT metering_basis FROM budget WHERE id = $1',
        [id],
      )
    ).rows[0]!.metering_basis;
  const key = (owner: string, basis: 'cash' | 'notional'): string =>
    counter.key(owner, 'global', 'global', 'month', period(), basis);
  const readKey = async (owner: string, basis: 'cash' | 'notional'): Promise<number> =>
    (await counter.read([key(owner, basis)]))[0]!;

  function capture(): { producers: NotificationProducers; events: NotificationEvent[] } {
    const events: NotificationEvent[] = [];
    const svc = {
      emit: (e: NotificationEvent) => {
        events.push(e);
        return Promise.resolve();
      },
    } as unknown as NotificationService;
    return { producers: new NotificationProducers(svc, redis, PRODUCERS_CFG), events };
  }
  const service = (producers: NotificationProducers): BudgetService =>
    new BudgetService(new BudgetCache(port, CFG), counter, producers, METRICS, reader, CFG);

  /** Boot the budgets + scheduler modules. The conversion has COMPLETED when this resolves:
   * `app.init()` awaits every `onApplicationBootstrap`, and `listen` comes after it. */
  async function boot(
    override?: (
      b: ReturnType<typeof Test.createTestingModule>,
    ) => ReturnType<typeof Test.createTestingModule>,
  ): Promise<INestApplication> {
    const builder = Test.createTestingModule({
      imports: [DatabaseModule, RedisModule, BudgetsModule, BudgetSchedulerModule],
    })
      .overrideProvider(BUDGETS_CONFIG)
      .useValue(CFG);
    const moduleRef = await (override ? override(builder) : builder).compile();
    const app = moduleRef.createNestApplication();
    await app.init();
    apps.push(app);
    return app;
  }

  async function closeApps(): Promise<void> {
    for (const a of apps.splice(0)) await a.close();
  }

  beforeAll(async () => {
    const databaseUrl = loadConfig<{ DATABASE_URL: string }>().DATABASE_URL;
    pool = new Pool({ connectionString: databaseUrl, max: 3 });
    try {
      await pool.query('SELECT 1');
    } catch (e) {
      await pool.end();
      throw new Error(`${HINT}\n(${(e as Error).message})`);
    }
    // A long-lived app only to reach the real persistence port, reader and Redis client the
    // scenarios assert through. It does not mount the budgets module, so it converts nothing:
    // each scenario writes its own legacy rows and boots the application that converts them.
    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, RedisModule],
    }).compile();
    helperApp = moduleRef.createNestApplication();
    await helperApp.init();
    reader = helperApp.get<BudgetReader>(BUDGET_READER);
    redis = helperApp.get<Redis>(REDIS_CLIENT);
    port = helperApp.get<PersistencePort>(PERSISTENCE_PORT);
    counter = new SpendCounter(redis, CFG);
    await counter.waitReady();
    await counter.waitWriteReady();
  }, 60_000);

  afterEach(async () => {
    jest.restoreAllMocks();
    await closeApps();
  });

  afterAll(async () => {
    const stale = [
      ...userIds.flatMap((u) => [key(u, 'cash'), key(u, 'notional')]),
      ...budgetIds.flatMap((b) => [
        `budget-alerted:${b}:${period()}`,
        `budget-blocked:${b}:${period()}`,
      ]),
      HEARTBEAT_KEY,
    ];
    if (stale.length > 0) await redis?.del(...stale);
    if (userIds.length > 0) await pool.query('DELETE FROM "user" WHERE id = ANY($1)', [userIds]);
    counter?.onApplicationShutdown();
    await helperApp?.close();
    await pool?.end();
  });

  it('converts a block budget held by subscription value, seeding its cash counter at $1 (not zero) before the first request', async () => {
    const owner = await makeUser('held');
    const principal = userPrincipal(owner);
    await seedMixedPeriod(owner); // $1 cash + $5 subscription value
    const held = await legacyBudget(owner, { action: 'block', amount: 3 }); // $6 notional >= $3
    const tight = await legacyBudget(owner, { action: 'block', amount: 0.5 }); // $1 cash >= $0.5
    const off = await legacyBudget(owner, { action: 'alert', amount: 3, enabled: false });
    const { producers } = capture();

    // The premise: BEFORE the upgrade the notional budget is held by the $5 of subscription value.
    await runBudgetOccurrence(reader, counter, producers, Date.now(), STALE_MS);
    expect(await readKey(owner, 'notional')).toBe(6_000_000);
    const before = await service(producers).checkBlocked(principal, null);
    expect(before).not.toBeNull();
    expect(before!.spentMicros).toBe(6_000_000);
    expect(await redis.exists(key(owner, 'cash'))).toBe(0); // the cash key is cold

    await boot();

    // every budget, the DISABLED one included, now meters cash
    expect(await Promise.all([held, tight, off].map(basisOf))).toEqual(['cash', 'cash', 'cash']);
    // the cash counter was seeded with the complete cash total ($1), not left to read as zero...
    expect(await readKey(owner, 'cash')).toBe(1_000_000);
    // ...and the legacy counter is exactly where the old run left it
    expect(await readKey(owner, 'notional')).toBe(6_000_000);

    // From the FIRST request: heartbeat fresh (other budgets keep it so), no reconcile has run.
    await counter.heartbeatSet(Date.now(), STALE_MS * 2);
    const hit = await service(producers).checkBlocked(principal, null);
    // the $3 budget no longer blocks, but the $0.5 one STILL does on its seeded $1 of cash:
    // an unseeded key would have read as zero and admitted everything
    expect(hit).not.toBeNull();
    expect(hit!.budget.id).toBe(tight);
    expect(hit!.spentMicros).toBe(1_000_000);
    await port.budgets.remove(principal, tight);
    expect(await service(producers).checkBlocked(principal, null)).toBeNull();
  });

  it('seeds BEFORE it switches: while the cash key is being written the budget is still notional', async () => {
    const owner = await makeUser('order');
    await seedMixedPeriod(owner);
    const id = await legacyBudget(owner);
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-invoked below with `.call(this, …)`
    const original = SpendCounter.prototype.reconcileMax;
    const seenAtSeed: string[] = [];
    jest.spyOn(SpendCounter.prototype, 'reconcileMax').mockImplementation(async function (
      this: SpendCounter,
      k: string,
      micros: number,
      ttlMs: number,
    ) {
      if (k === key(owner, 'cash')) seenAtSeed.push(await basisOf(id));
      return original.call(this, k, micros, ttlMs);
    });

    await boot();

    expect(seenAtSeed).toEqual(['notional']); // the write of the cash counter came first
    expect(await basisOf(id)).toBe('cash'); // and the switch followed it
    expect(await readKey(owner, 'cash')).toBe(1_000_000);
  });

  it('a second boot changes nothing, and neither does two at once', async () => {
    const owner = await makeUser('twice');
    await seedMixedPeriod(owner);
    const a = await legacyBudget(owner, { action: 'block', amount: 3 });
    const b = await legacyBudget(owner, { action: 'alert', amount: 9, enabled: false });
    await boot();
    expect(await Promise.all([a, b].map(basisOf))).toEqual(['cash', 'cash']);
    expect(await readKey(owner, 'cash')).toBe(1_000_000);
    await closeApps();

    // a second boot: nothing is left to convert, so no counter is written at all
    const writes = jest.spyOn(SpendCounter.prototype, 'reconcileMax');
    await boot();
    expect(writes).not.toHaveBeenCalled();
    expect(await Promise.all([a, b].map(basisOf))).toEqual(['cash', 'cash']);
    expect(await readKey(owner, 'cash')).toBe(1_000_000);
    await closeApps();
    writes.mockRestore();

    // two instances booting at once over a fresh legacy budget (the seed is monotonic and the
    // UPDATE is conditional): both come up, it is converted once, the counter holds the total
    const c = await legacyBudget(owner, { action: 'block', amount: 3 });
    await Promise.all([boot(), boot()]);
    expect(await basisOf(c)).toBe('cash');
    expect(await readKey(owner, 'cash')).toBe(1_000_000);
  });

  it('a budget whose seed fails stays notional and still enforces; boot is not failed, the warning names its id only; the next boot converts it', async () => {
    const owner = await makeUser('failing');
    const principal = userPrincipal(owner);
    await seedMixedPeriod(owner);
    const id = await legacyBudget(owner, { action: 'block', amount: 3 });
    const warn = jest.spyOn(Logger.prototype, 'warn');
    const seed = jest
      .spyOn(SpendCounter.prototype, 'reconcileMax')
      .mockRejectedValue(new Error('redis down: secret-connection-detail'));

    await expect(boot()).resolves.toBeDefined(); // boot is not failed
    expect(seed).toHaveBeenCalled();
    expect(await basisOf(id)).toBe('notional'); // not switched
    expect(await redis.exists(key(owner, 'cash'))).toBe(0); // no cash counter claims otherwise
    const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(id));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(owner);
    expect(lines[0]).not.toContain('secret-connection-detail');
    expect(lines[0]).not.toContain(`Name of ${id}`);
    await closeApps();
    seed.mockRestore();

    // It STILL enforces what it meters: reconciled on the notional key, the $6 holds the block.
    const { producers } = capture();
    await runBudgetOccurrence(reader, counter, producers, Date.now(), STALE_MS);
    const hit = await service(producers).checkBlocked(principal, null);
    expect(hit).not.toBeNull();
    expect(hit!.budget.id).toBe(id);
    expect(hit!.spentMicros).toBe(6_000_000);

    // The next boot retries it.
    await boot();
    expect(await basisOf(id)).toBe('cash');
    expect(await readKey(owner, 'cash')).toBe(1_000_000);
    await counter.heartbeatSet(Date.now(), STALE_MS * 2);
    expect(await service(producers).checkBlocked(principal, null)).toBeNull();
  });

  it('emits no duplicate notification for a budget already alerted or blocked in the period', async () => {
    const owner = await makeUser('dedupe');
    const principal = userPrincipal(owner);
    await seedMixedPeriod(owner); // $1 cash, $6 notional
    // thresholds BOTH bases cross, so the budgets would alert/block again on cash if the markers
    // were not keyed by budget and period only
    const alerting = await legacyBudget(owner, { action: 'alert', amount: 0.5 });
    const blocking = await legacyBudget(owner, { action: 'block', amount: 0.5 });
    const { producers, events } = capture();

    // before the upgrade: the alert fires once, the block engages once
    await runBudgetOccurrence(reader, counter, producers, Date.now(), STALE_MS);
    const hit = await service(producers).checkBlocked(principal, null);
    expect(hit?.budget.id).toBe(blocking);
    service(producers).notifyBlocked(principal, hit!);
    expect(await waitFor(() => events.filter((e) => e.type === 'budget_block').length === 1)).toBe(
      true,
    );
    expect(events.filter((e) => e.type === 'budget_alert')).toHaveLength(1);

    await boot();
    expect(await Promise.all([alerting, blocking].map(basisOf))).toEqual(['cash', 'cash']);

    // after the conversion both budgets are still over their threshold (on cash, $1 >= $0.5),
    // and neither notifies again this period
    await runBudgetOccurrence(reader, counter, producers, Date.now(), STALE_MS);
    await counter.heartbeatSet(Date.now(), STALE_MS * 2);
    const again = await service(producers).checkBlocked(principal, null);
    expect(again?.budget.id).toBe(blocking);
    expect(again!.spentMicros).toBe(1_000_000);
    service(producers).notifyBlocked(principal, again!);
    await new Promise((r) => setTimeout(r, 300)); // give an (unwanted) async emit time to land
    expect(events.filter((e) => e.type === 'budget_alert')).toHaveLength(1);
    expect(events.filter((e) => e.type === 'budget_block')).toHaveLength(1);
  });

  it('the scheduler’s first reconcile waits for the conversion (it registers its schedule after it)', async () => {
    const order: string[] = [];
    // eslint-disable-next-line @typescript-eslint/unbound-method -- re-applied below with `.apply(this, …)`
    const original = Queue.prototype.removeJobScheduler;
    jest.spyOn(Queue.prototype, 'removeJobScheduler').mockImplementation(function (
      this: Queue,
      ...args: Parameters<Queue['removeJobScheduler']>
    ) {
      // only the budget scheduler's own queue (other producers clear stale schedules too)
      if (this.name === 'budget-eval') order.push('schedule');
      return original.apply(this, args);
    });
    // A conversion that takes a while, and that ONLY the scheduler asks for (the module's own
    // bootstrap hook is a no-op here), so the scheduler can only register its schedule after
    // it if it waits: the order cannot come out right by the hooks happening to run in sequence.
    let running: Promise<{ converted: number; deferred: number }> | undefined;
    const slow = {
      run: () =>
        (running ??= (async () => {
          order.push('conversion:start');
          await new Promise((r) => setTimeout(r, 400));
          order.push('conversion:done');
          return { converted: 0, deferred: 0 };
        })()),
      onApplicationBootstrap: () => undefined,
    };

    await boot((b) => b.overrideProvider(NotionalBudgetConversion).useValue(slow));
    expect(await waitFor(() => order.includes('schedule'), { timeoutMs: 5_000 })).toBe(true);

    expect(order).toEqual(['conversion:start', 'conversion:done', 'schedule']);
  });
});
