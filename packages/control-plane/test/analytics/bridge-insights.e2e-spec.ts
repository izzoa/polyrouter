// add-bridge-dashboard: the bridge's operating-view reads on the real engine, behind the real
// `/api/analytics` controller. Each case works on tenants of its own, so no case sees another's
// jobs. The batch harness leaves the pollers unscheduled, so a seeded state stays as seeded.
import {
  BRIDGE_HELD_ENTRY_CAP,
  BRIDGE_WAIT_MIN_SAMPLES,
  type BridgeHeldEntry,
  type BridgeHeldView,
  type BridgeRowFacts,
  type BridgeSummaryView,
} from '@polyrouter/shared';
import request from 'supertest';
import type { App } from 'supertest/types';
import { foldWait } from '../../src/analytics/bridge-insights.fold';
import { BridgePersistenceError } from '../../src/bridge/bridge-persistence-error';
import { createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { bridgeTenant } from '../bridge/support';
import {
  DIGEST_SHAPE,
  holdsDigest,
  everyString,
  newDigest,
  secondsAgo,
  seedJob,
  seedLedger,
  spyOnStatements,
} from './bridge-insights-support';

describe('the bridge’s operating-view reads (add-bridge-dashboard)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  let seq = 0;

  const tenant = (label: string): Promise<Tenant> =>
    bridgeTenant(h, userIds, `insights-${label}-${seq++}`);

  const asOwner = (t: Tenant, path: string): request.Test =>
    request(server).get(path).set('x-test-user', t.userId);

  /** A provider and a model of the tenant's, with the names its entries are labelled by. */
  async function labelled(
    t: Tenant,
    provider: string,
    model: string,
  ): Promise<{ providerId: string; modelId: string }> {
    const p = await h.port.providers.insert(t.principal, {
      name: provider,
      kind: 'local',
      protocol: 'openai_compatible',
      baseUrl: `${h.stub.url}/or`,
    });
    const m = await h.port.models.createForProvider(t.principal, p.id, { externalModelId: model });
    return { providerId: p.id, modelId: m!.id };
  }

  beforeAll(async () => {
    h = await createBatchHarness({ withPoller: true, withBridge: true, withAnalytics: true });
    server = h.app.getHttpServer();
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  describe('GET /api/analytics/bridge/held', () => {
    async function held(t: Tenant): Promise<BridgeHeldView> {
      const res = await asOwner(t, '/api/analytics/bridge/held');
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return res.body as BridgeHeldView;
    }
    const tiers = (view: BridgeHeldView): (string | null)[] => view.entries.map((e) => e.tier);

    it('counts an open claim that is running or waiting to be collected, and only that', async () => {
      const t = await tenant('def');
      const running = await seedJob(h, t, {
        tier: 'run',
        reservedMicros: 500,
        submittedAt: secondsAgo(100),
      });
      await seedJob(h, t, { tier: 'waiting', status: 'completed', reservedMicros: 7_000_000 });
      // None of these four is held for an agent, whatever its age or reservation.
      await seedJob(h, t, {
        tier: 'released',
        claim: 'closed',
        reservedMicros: 9_000_000,
        submittedAt: secondsAgo(90_000),
      });
      await seedJob(h, t, { tier: 'delivered', status: 'completed', delivered: true });
      await seedJob(h, t, { tier: 'closed', status: 'completed', claim: 'closed' });
      await seedJob(h, t, {
        tier: 'api',
        origin: 'api',
        reservedMicros: 8_000_000,
        submittedAt: secondsAgo(80_000),
      });

      const view = await held(t);

      expect(view).toMatchObject({
        running: 1,
        awaiting: 1,
        betweenEntries: 0,
        oldestRunningAt: running.submittedAt.toISOString(),
        reservedCeilingMicros: 500,
        unboundedRunning: 0,
        truncated: false,
      });
      expect(tiers(view)).toEqual(['run', 'waiting']);
      expect(view.entries[0]).toMatchObject({ running: 1, awaiting: 0 });
      expect(view.entries[1]).toMatchObject({ running: 0, awaiting: 1, oldestRunningAt: null });
      expect(new Date(view.generatedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    });

    it('carries each entry’s counts, age and reservation, oldest running first', async () => {
      const t = await tenant('entry');
      const at = await labelled(t, 'Provider P', 'model-m');
      const on = { tier: 'batch', ...at };
      const oldest = await seedJob(h, t, {
        ...on,
        reservedMicros: 1_000,
        submittedAt: secondsAgo(7_200),
      });
      await seedJob(h, t, { ...on, reservedMicros: 2_000, submittedAt: secondsAgo(3_600) });
      await seedJob(h, t, {
        ...on,
        status: 'completed',
        reservedMicros: 5_000_000,
        submittedAt: secondsAgo(9_000),
      });
      const unbounded = await seedJob(h, t, {
        tier: 'other',
        ...at,
        reservedMicros: null,
        submittedAt: secondsAgo(1_800),
      });

      const view = await held(t);

      expect(view.entries).toEqual([
        {
          tier: 'batch',
          providerId: at.providerId,
          providerLabel: 'Provider P',
          modelId: at.modelId,
          modelLabel: 'model-m',
          running: 2,
          awaiting: 1,
          betweenEntries: 0,
          oldestRunningAt: oldest.submittedAt.toISOString(),
        },
        expect.objectContaining({
          tier: 'other',
          running: 1,
          awaiting: 0,
          oldestRunningAt: unbounded.submittedAt.toISOString(),
        }),
      ]);
      // The finished job's ceiling is no part of what is reserved.
      expect(view).toMatchObject({
        running: 3,
        awaiting: 1,
        oldestRunningAt: oldest.submittedAt.toISOString(),
        reservedCeilingMicros: 3_000,
        unboundedRunning: 1,
      });
    });

    it('totals every entry and lists twenty', async () => {
      const t = await tenant('cap');
      // Twenty entries with a running job, oldest first, then two that sort past the cap: a
      // newest one with no finite ceiling, and one with nothing running (no age, last of all).
      for (let i = 0; i < BRIDGE_HELD_ENTRY_CAP; i += 1) {
        await seedJob(h, t, {
          tier: `cap-${String(i).padStart(2, '0')}`,
          reservedMicros: 100,
          submittedAt: secondsAgo(10_000 - i * 100),
        });
      }
      const exactly = await held(t);
      expect(exactly.entries).toHaveLength(20);
      expect(exactly.truncated).toBe(false);

      await seedJob(h, t, { tier: 'past-a', reservedMicros: null, submittedAt: secondsAgo(5) });
      await seedJob(h, t, { tier: 'past-b', status: 'completed' });

      const view = await held(t);

      expect(view.entries).toHaveLength(20);
      expect(view.truncated).toBe(true);
      expect(tiers(view)).not.toContain('past-a');
      expect(tiers(view)).not.toContain('past-b');
      expect(view).toMatchObject({
        running: 21,
        awaiting: 1,
        oldestRunningAt: exactly.oldestRunningAt,
        reservedCeilingMicros: 2_000,
        unboundedRunning: 1,
      });
    });

    it('labels from the owner’s rows, keeping the id of a provider that is gone', async () => {
      const t = await tenant('labels');
      const kept = await labelled(t, 'Kept provider', 'kept-model');
      const gone = await labelled(t, 'Deleted provider', 'deleted-model');
      await seedJob(h, t, { tier: 'kept', ...kept, submittedAt: secondsAgo(200) });
      await seedJob(h, t, { tier: 'gone', ...gone, submittedAt: secondsAgo(100) });
      expect(await h.port.providers.remove(t.principal, gone.providerId)).toBe(true);

      const view = await held(t);

      const [first, second] = view.entries as [BridgeHeldEntry, BridgeHeldEntry];
      expect(first).toMatchObject({ providerLabel: 'Kept provider', modelLabel: 'kept-model' });
      expect(second).toMatchObject({
        tier: 'gone',
        providerId: gone.providerId,
        providerLabel: null,
        modelId: gone.modelId,
        modelLabel: null,
        running: 1,
      });
    });

    it('never sees another tenant, and is closed to an agent key', async () => {
      const a = await tenant('mine');
      const b = await tenant('theirs');
      const mine = await labelled(a, 'Same name', 'same-model');
      const theirs = await labelled(b, 'Same name', 'same-model');
      await seedJob(h, a, { tier: 'same', ...mine, reservedMicros: 11 });
      await seedJob(h, b, { tier: 'same', ...theirs, reservedMicros: 22_000 });
      await seedJob(h, b, { tier: 'same', ...theirs, status: 'completed' });

      const view = await held(a);

      expect(view).toMatchObject({ running: 1, awaiting: 0, reservedCeilingMicros: 11 });
      expect(view.entries).toHaveLength(1);
      expect(view.entries[0]).toMatchObject({ providerId: mine.providerId, running: 1 });
      expect(JSON.stringify(view)).not.toContain(theirs.providerId);
      expect(JSON.stringify(view)).not.toContain(theirs.modelId);

      // Session plane only: an agent key is refused exactly as on the in-flight read.
      const bearer = { Authorization: `Bearer ${a.key}` };
      const inflight = await request(server).get('/api/analytics/inflight').set(bearer);
      const refused = await request(server).get('/api/analytics/bridge/held').set(bearer);
      expect(refused.status).toBe(401);
      expect(refused.status).toBe(inflight.status);
      expect(refused.body).toEqual(inflight.body);
    });

    it('carries no digest and no claim column, in the answer or in what it binds', async () => {
      const t = await tenant('digest');
      const jobs = [
        await seedJob(h, t, { tier: 'a' }),
        await seedJob(h, t, { tier: 'b', status: 'completed' }),
      ];
      const spy = spyOnStatements(h);
      try {
        const view = await held(t);

        expect(view.running + view.awaiting).toBe(2);
        expect(holdsDigest(view)).toBe(false);
        for (const job of jobs) expect(JSON.stringify(view)).not.toContain(job.digest!);
        expect(everyString(view).join(' ')).not.toMatch(
          /bridgeKey|bridge_key|slot|closedAt|deliveredAt|claim/i,
        );
        const read = spy.statements.filter((s) => s.text.includes('from "batch_job"'));
        expect(read).toHaveLength(1);
        expect(holdsDigest(spy.statements.map((s) => s.values))).toBe(false);
        expect(read[0]!.text.match(/bridge_key/g)).toHaveLength(1);

        // Positive control: the same spy and detector do catch a statement that binds one.
        const bound = newDigest();
        await spy.pool.query('SELECT 1 WHERE $1::text IS NOT NULL', [bound]);
        expect(bound).toMatch(DIGEST_SHAPE);
        expect(holdsDigest(spy.statements.map((s) => s.values))).toBe(true);
      } finally {
        spy.restore();
      }
    });

    it('answers a failed read with a server error, never with zeros', async () => {
      const t = await tenant('failed');
      await seedJob(h, t);
      const spy = jest
        .spyOn(h.port.bridgeInsights, 'held')
        .mockRejectedValueOnce(new BridgePersistenceError('57014'));
      try {
        const res = await asOwner(t, '/api/analytics/bridge/held');
        expect(res.status).toBe(500);
        expect(res.body).not.toHaveProperty('running');
        expect(JSON.stringify(res.body)).not.toContain(t.userId);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }

      // A real failure of the statement rejects with the SQLSTATE alone, no query parameter.
      const pool = spyOnStatements(h);
      const broken = jest.spyOn(pool.pool, 'query').mockImplementation((() =>
        Promise.reject(
          Object.assign(new Error(`canceling statement, params: ${t.userId}`), {
            code: '57014',
          }),
        )) as never);
      try {
        const error = await h.port.bridgeInsights.held(t.principal).then(
          () => null,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(BridgePersistenceError);
        expect((error as Error).message).not.toContain(t.userId);
      } finally {
        broken.mockRestore();
        pool.restore();
      }
    });
  });

  describe('wait by entry (the accessor half)', () => {
    const DAY_MS = 86_400_000;
    const lastWeek = () => ({
      from: new Date(Date.now() - 7 * DAY_MS),
      to: new Date(Date.now() + 60_000),
    });
    const waitOf = async (t: Tenant, range = lastWeek()) =>
      foldWait(
        await h.port.bridgeInsights.waitByEntry(t.principal, range),
        BRIDGE_WAIT_MIN_SAMPLES,
      );

    /** `count` completed jobs on `tier`, with turnarounds 10, 20, 30 … seconds. */
    async function completedTurns(t: Tenant, tier: string, count: number): Promise<void> {
      for (let k = 1; k <= count; k += 1) {
        await seedJob(h, t, {
          tier,
          status: 'completed',
          submittedAt: secondsAgo(3_600 + k),
          turnaroundS: 10 * k,
        });
      }
    }

    it('computes the percentiles over completed turns on the real engine', async () => {
      const t = await tenant('pct');
      await completedTurns(t, 'ten', 10);
      // A job that did not complete, on the same entry, with a duration that would move both.
      await seedJob(h, t, {
        tier: 'ten',
        status: 'failed',
        submittedAt: secondsAgo(9_000),
        turnaroundS: 5_000,
      });

      const { entries, truncated } = await waitOf(t);

      expect(truncated).toBe(false);
      expect(entries).toEqual([
        {
          tierAssigned: 'ten',
          providerId: 'seed-provider',
          modelId: 'seed-model',
          completed: 10,
          p50S: 55,
          p90S: 91,
          maxS: 100,
          open: 0,
          oldestOpenS: null,
          failed: 1,
          expired: 0,
          deadlineCut: 0,
        },
      ]);
    });

    it('reports no percentile below ten completed jobs, and no longest with none', async () => {
      const t = await tenant('min');
      await completedTurns(t, 'nine', 9);
      await seedJob(h, t, { tier: 'none', status: 'failed' });

      const { entries } = await waitOf(t);

      expect(entries.map((e) => [e.tierAssigned, e.completed, e.p50S, e.p90S, e.maxS])).toEqual([
        ['nine', 9, null, null, 90],
        ['none', 0, null, null, null],
      ]);
    });

    it('counts only completed jobs as a wait', async () => {
      const t = await tenant('only');
      await completedTurns(t, 'mix', 10);
      const on = { tier: 'mix', submittedAt: secondsAgo(90_000) };
      await seedJob(h, t, { ...on, status: 'failed', turnaroundS: 5_000 });
      await seedJob(h, t, { ...on, status: 'expired', turnaroundS: 86_400 });
      await seedJob(h, t, { ...on, status: 'cancelled', turnaroundS: 7_000 });
      await seedJob(h, t, { ...on, status: 'in_progress' });

      const { entries } = await waitOf(t);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        completed: 10,
        p50S: 55,
        p90S: 91,
        maxS: 100,
        open: 1,
        failed: 1,
        expired: 1,
        // An owner's cancel is a wait figure of no kind.
        deadlineCut: 0,
      });
    });

    it('keeps a slow open job in view beside the percentiles', async () => {
      const t = await tenant('slow');
      await completedTurns(t, 'slow', 10);
      await seedJob(h, t, { tier: 'slow', submittedAt: secondsAgo(68_400) });

      const [entry] = (await waitOf(t)).entries;

      expect(entry).toMatchObject({ completed: 10, p50S: 55, p90S: 91, open: 1 });
      expect(entry!.oldestOpenS).toBeGreaterThanOrEqual(68_399);
      expect(entry!.oldestOpenS).toBeLessThan(68_400 + 30);
    });

    it('ranges by submission, and groups by the persisted triple whatever the tier is now', async () => {
      const t = await tenant('range');
      const range = lastWeek();
      const at = await labelled(t, 'Range provider', 'range-model');
      const tier = await h.port.tiers.insert(t.principal, { key: 'gone-tier' });
      await h.port.routingEntries.replaceForTier(t.principal, tier.id, [at.modelId]);
      // Submitted just before the range and finished inside it.
      await seedJob(h, t, {
        tier: 'before',
        status: 'completed',
        submittedAt: new Date(range.from.getTime() - 1_000),
        turnaroundS: 3_600,
      });
      await seedJob(h, t, {
        tier: 'gone-tier',
        ...at,
        submittedAt: new Date(range.from.getTime() + 1_000),
      });
      // The tier is removed after submission: no read of the configuration decides the key.
      expect(await h.port.tiers.remove(t.principal, tier.id)).toBe(true);

      const { entries } = await waitOf(t, range);

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        tierAssigned: 'gone-tier',
        providerId: at.providerId,
        modelId: at.modelId,
        completed: 0,
        open: 1,
      });
    });

    it('orders by jobs, then tier, provider and model, and lists fifty', async () => {
      const t = await tenant('order');
      const one = (tier: string, providerId = 'p1', modelId = 'm1') =>
        seedJob(h, t, { tier, providerId, modelId });
      for (let i = 0; i < 3; i += 1) await one('z-busiest');
      await one('a', 'p1', 'm2');
      await one('a', 'p1', 'm1');
      await one('a', 'p0', 'm9');
      for (let i = 0; i < 48; i += 1) await one(`t-${String(i).padStart(2, '0')}`);

      const { entries, truncated } = await waitOf(t);

      expect(truncated).toBe(true);
      expect(entries).toHaveLength(50);
      expect(
        entries.slice(0, 5).map((e) => [e.tierAssigned, e.providerId, e.modelId, e.open]),
      ).toEqual([
        ['z-busiest', 'p1', 'm1', 3],
        ['a', 'p0', 'm9', 1],
        ['a', 'p1', 'm1', 1],
        ['a', 'p1', 'm2', 1],
        ['t-00', 'p1', 'm1', 1],
      ]);
      expect(entries.at(-1)!.tierAssigned).toBe('t-45');
    });

    it('enters no figure of another tenant, a /v1/batches job or a digest', async () => {
      const a = await tenant('wait-mine');
      const b = await tenant('wait-theirs');
      await completedTurns(a, 'shared', 2);
      await completedTurns(b, 'shared', 10);
      await seedJob(h, a, { tier: 'shared', origin: 'api', status: 'completed' });
      const mine = await seedJob(h, a, { tier: 'shared' });
      const spy = spyOnStatements(h);
      try {
        const view = await waitOf(a);

        expect(view.entries).toHaveLength(1);
        expect(view.entries[0]).toMatchObject({ completed: 2, maxS: 20, open: 1, p50S: null });
        expect(holdsDigest(view)).toBe(false);
        expect(JSON.stringify(view)).not.toContain(mine.digest!);
        expect(spy.statements).toHaveLength(1);
        expect(holdsDigest(spy.statements.map((s) => s.values))).toBe(false);
        expect(spy.statements[0]!.text).not.toMatch(/bridge_key|bridge_slot|bridge_closed_at/);
      } finally {
        spy.restore();
      }
    });
  });

  describe('recorded cost beside the stored estimate (the accessor half)', () => {
    const range = () => ({
      from: new Date(Date.now() - 7 * 86_400_000),
      to: new Date(Date.now() + 60_000),
    });
    const economicsOf = (t: Tenant) => h.port.bridgeInsights.economics(t.principal, range());
    const NOTHING = {
      turns: 0,
      paidMicros: 0,
      syncEstimateMicros: 0,
      notCompared: { noSynchronousRate: 0, unknownOrEstimated: 0 },
      onEstimatedRates: 0,
    };

    /** A completed bridged job with one settled item; by default compared, on bundled rates. */
    const turn = (t: Tenant, over: Parameters<typeof seedJob>[2] = {}) =>
      seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        priceSource: 'bundled',
        syncPriceSource: 'bundled',
        settledMicros: 1_000,
        estimateMicros: 2_000,
        ...over,
      });

    it('sums the compared turns from the stored columns, and states no difference', async () => {
      const t = await tenant('eco-sums');
      await turn(t, { settledMicros: 8_250, estimateMicros: 16_500 });
      await turn(t, { settledMicros: 4_000, estimateMicros: 9_000 });
      await turn(t, { settledMicros: 1_000, estimateMicros: 2_500 });

      const view = await economicsOf(t);

      expect(view).toEqual({
        ...NOTHING,
        turns: 3,
        paidMicros: 13_250,
        syncEstimateMicros: 28_000,
      });
      expect(everyString(view).filter((s) => /diff|ratio|percent|sav/i.test(s))).toEqual([]);
    });

    it('compares every completed turn or counts why not, so none is left out', async () => {
      const t = await tenant('eco-four');
      // From before the columns: no synchronous snapshot, no estimate.
      await turn(t, { syncPriceSource: null, estimateMicros: null });
      // A snapshot whose estimate is unknown for a null rate, and one for estimated usage.
      await turn(t, { estimateMicros: null });
      await turn(t, { estimateMicros: null });
      await turn(t, { settledMicros: 8_250, estimateMicros: 16_500 });

      const view = await economicsOf(t);

      expect(view).toEqual({
        ...NOTHING,
        turns: 1,
        paidMicros: 8_250,
        syncEstimateMicros: 16_500,
        notCompared: { noSynchronousRate: 1, unknownOrEstimated: 2 },
      });
      expect(
        view.turns + view.notCompared.noSynchronousRate + view.notCompared.unknownOrEstimated,
      ).toBe(4);
    });

    it('takes only recorded money and stored estimates of completed bridged turns', async () => {
      const t = await tenant('eco-only');
      // Running, with a reservation: never spend.
      await turn(t, {
        status: 'in_progress',
        claim: 'open',
        reservedMicros: 9_000_000,
        settledMicros: null,
        estimateMicros: null,
      });
      // A `/v1/batches` job with an estimate.
      await turn(t, { origin: 'api' });
      // Not completed, whatever their columns hold.
      await turn(t, { status: 'failed', completed: 1, failed: 0 });
      await turn(t, { status: 'expired', completed: 1 });
      await turn(t, { status: 'cancelled', completed: 1 });
      // Completed, but with no completed item.
      await turn(t, { completed: 0, failed: 1, estimateMicros: null });
      await turn(t, { completed: 0, syncPriceSource: null, estimateMicros: null });

      expect(await economicsOf(t)).toEqual(NOTHING);
    });

    it('counts the compared turns priced from an estimate-grade source on either side', async () => {
      const t = await tenant('eco-grade');
      await turn(t, { priceSource: 'native_family' });
      await turn(t, { syncPriceSource: 'listed' });
      await turn(t);
      // Not compared, so not counted whatever it was priced from.
      await turn(t, { priceSource: 'listed', estimateMicros: null });

      expect(await economicsOf(t)).toMatchObject({ turns: 3, onEstimatedRates: 2 });
    });

    it('ranges by submission, reads no current price, and never sees another tenant', async () => {
      const mine = await tenant('eco-mine');
      const theirs = await tenant('eco-theirs');
      const { providerId, modelId } = await labelled(mine, 'eco-provider', 'eco-model');
      await turn(mine, { providerId, modelId });
      await turn(mine, { submittedAt: secondsAgo(8 * 86_400), settledMicros: 5 });
      await turn(theirs, { settledMicros: 7_000, estimateMicros: 8_000 });
      const before = await economicsOf(mine);
      expect(before).toEqual({
        ...NOTHING,
        turns: 1,
        paidMicros: 1_000,
        syncEstimateMicros: 2_000,
      });

      await h.pool.query(
        `UPDATE model SET input_price_per_1m = 99, output_price_per_1m = 99 WHERE id = $1`,
        [modelId],
      );

      expect(await economicsOf(mine)).toEqual(before);
      expect(await economicsOf(theirs)).toMatchObject({ turns: 1, paidMicros: 7_000 });
    });

    it('reads an empty range as a measured zero', async () => {
      const t = await tenant('eco-empty');
      expect(await economicsOf(t)).toEqual(NOTHING);
    });
  });

  describe('GET /api/analytics/bridge/summary', () => {
    const DAY_MS = 86_400_000;
    const isoAgo = (ms: number): string => new Date(Date.now() - ms).toISOString();
    const lastWeek = () => ({ from: isoAgo(7 * DAY_MS), to: isoAgo(-60_000) });
    const summaryPath = (q: { from: string; to: string }): string =>
      `/api/analytics/bridge/summary?from=${encodeURIComponent(q.from)}&to=${encodeURIComponent(q.to)}`;
    async function summary(t: Tenant, q = lastWeek()): Promise<BridgeSummaryView> {
      const res = await asOwner(t, summaryPath(q));
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return res.body as BridgeSummaryView;
    }
    /** The three reads the summary composes, spied but passed through. */
    const spies = () =>
      (['waitByEntry', 'economics', 'undeliveredSpend'] as const).map((method) =>
        jest.spyOn(h.port.bridgeInsights, method),
      );
    afterEach(() => {
      jest.restoreAllMocks();
    });

    /** `count` completed jobs on `entry`, with turnarounds 10, 20, 30 … seconds. */
    async function completedTurns(
      t: Tenant,
      entry: Parameters<typeof seedJob>[2],
      count: number,
    ): Promise<void> {
      for (let k = 1; k <= count; k += 1) {
        await seedJob(h, t, {
          ...entry,
          status: 'completed',
          claim: 'closed',
          delivered: true,
          submittedAt: secondsAgo(3_600 + k),
          turnaroundS: 10 * k,
        });
      }
    }

    it('composes the wait, the comparison and the undelivered spend over the range', async () => {
      const t = await tenant('sum-view');
      const entry = { tier: 'night', ...(await labelled(t, 'Night provider', 'night-model')) };
      await completedTurns(t, entry, 10);
      const compared = await seedJob(h, t, {
        ...entry,
        status: 'completed',
        claim: 'closed',
        syncPriceSource: 'bundled',
        settledMicros: 8_250,
        estimateMicros: 16_500,
        submittedAt: secondsAgo(50_000),
        turnaroundS: 200,
      });
      await seedLedger(h, t.userId, { batchId: compared.id, cost: 0.00825 });
      const range = lastWeek();

      const view = await summary(t, range);

      expect(view.range).toEqual(range);
      expect(view.wait).toEqual({
        minSamples: BRIDGE_WAIT_MIN_SAMPLES,
        truncated: false,
        entries: [
          {
            tier: 'night',
            providerId: entry.providerId,
            providerLabel: 'Night provider',
            modelId: entry.modelId,
            modelLabel: 'night-model',
            completed: 11,
            p50S: 60,
            p90S: 100,
            maxS: 200,
            open: 0,
            oldestOpenS: null,
            failed: 0,
            expired: 0,
            deadlineCut: 0,
          },
        ],
      });
      expect(view.economics).toEqual({
        turns: 1,
        paidMicros: 8_250,
        syncEstimateMicros: 16_500,
        notCompared: { noSynchronousRate: 10, unknownOrEstimated: 0 },
        onEstimatedRates: 0,
      });
      expect(view.undelivered).toEqual({
        resultJobs: 1,
        resultMicros: 8_250,
        noResultJobs: 0,
        noResultMicros: 0,
      });
    });

    it('computes the percentiles, and orders, caps and flags the entries, through the endpoint', async () => {
      const t = await tenant('sum-order');
      await completedTurns(t, { tier: 'ten', providerId: 'p1', modelId: 'm1' }, 10);
      for (let i = 0; i < 51; i += 1) {
        await seedJob(h, t, {
          tier: `t-${String(i).padStart(2, '0')}`,
          providerId: 'p1',
          modelId: 'm1',
        });
      }

      const { wait } = await summary(t);

      expect(wait.entries[0]).toMatchObject({
        tier: 'ten',
        completed: 10,
        p50S: 55,
        p90S: 91,
        maxS: 100,
      });
      expect(wait.entries).toHaveLength(50);
      expect(wait.truncated).toBe(true);
      expect(wait.entries.at(-1)!.tier).toBe('t-48');
    });

    // Fixed instants: two reads of the clock could differ and turn an empty window into a good one.
    const AT = '2026-12-01T00:00:00.000Z';
    const BEFORE = '2026-11-30T00:00:00.000Z';
    it.each([
      ['a from that is not ISO', { from: 'yesterday', to: AT }, 400],
      ['a to that is not ISO', { from: BEFORE, to: 'now' }, 400],
      ['an empty window', { from: AT, to: AT }, 422],
      ['a reversed window', { from: AT, to: BEFORE }, 422],
      ['a window over 400 days', { from: '2025-10-01T00:00:00.000Z', to: AT }, 422],
    ])('rejects %s before any query', async (_label, query, status) => {
      const t = await tenant('sum-range');
      const read = spies();
      const res = await asOwner(t, summaryPath(query));
      expect(res.status).toBe(status);
      for (const spy of read) expect(spy).not.toHaveBeenCalled();
    });

    it('refuses a missing bound and an unknown parameter', async () => {
      const t = await tenant('sum-params');
      const read = spies();
      for (const path of [
        '/api/analytics/bridge/summary',
        `/api/analytics/bridge/summary?from=${BEFORE}`,
        `${summaryPath(lastWeek())}&bucket=day`,
      ]) {
        expect((await asOwner(t, path)).status).toBe(400);
      }
      for (const spy of read) expect(spy).not.toHaveBeenCalled();
    });

    it('shows each tenant its own figures and labels, with the id of a provider that is gone', async () => {
      const a = await tenant('sum-mine');
      const b = await tenant('sum-theirs');
      const mine = { tier: 'same', ...(await labelled(a, 'Same name', 'same-model')) };
      const theirs = { tier: 'same', ...(await labelled(b, 'Same name', 'same-model')) };
      await completedTurns(a, mine, 1);
      await completedTurns(b, theirs, 3);
      await completedTurns(a, { tier: 'gone', providerId: 'no-such-provider', modelId: 'm9' }, 1);

      const view = await summary(a);

      expect(view.wait.entries.map((e) => [e.tier, e.completed, e.providerLabel])).toEqual([
        ['gone', 1, null],
        ['same', 1, 'Same name'],
      ]);
      expect(view.wait.entries[0]).toMatchObject({
        providerId: 'no-such-provider',
        modelId: 'm9',
        modelLabel: null,
      });
      expect(JSON.stringify(view)).not.toContain(theirs.providerId);
      expect(JSON.stringify(view)).not.toContain(theirs.modelId);
      expect(holdsDigest(view)).toBe(false);
      expect((await summary(b)).wait.entries.map((e) => e.completed)).toEqual([3]);

      // Session plane only: an agent key is refused as on every `/api` analytics read.
      const refused = await request(server)
        .get(summaryPath(lastWeek()))
        .set({ Authorization: `Bearer ${a.key}` });
      expect(refused.status).toBe(401);
    });

    it.each(['waitByEntry', 'economics', 'undeliveredSpend'] as const)(
      'answers a failed %s read with a server error, never with zeros',
      async (method) => {
        const t = await tenant('sum-failed');
        const spy = jest
          .spyOn(h.port.bridgeInsights, method)
          .mockRejectedValueOnce(new BridgePersistenceError('57014'));
        const res = await asOwner(t, summaryPath(lastWeek()));
        expect(res.status).toBe(500);
        expect(res.body).not.toHaveProperty('economics');
        expect(res.body).not.toHaveProperty('wait');
        expect(spy).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe('undelivered spend (the accessor half)', () => {
    const range = () => ({
      from: new Date(Date.now() - 7 * 86_400_000),
      to: new Date(Date.now() + 60_000),
    });
    const spendOf = (t: Tenant) => h.port.bridgeInsights.undeliveredSpend(t.principal, range());
    const NOTHING = { resultJobs: 0, resultMicros: 0, noResultJobs: 0, noResultMicros: 0 };

    /** A terminal bridged job whose claim closed with no answer delivered. */
    const lost = (t: Tenant, over: Parameters<typeof seedJob>[2] = {}) =>
      seedJob(h, t, { status: 'completed', claim: 'closed', ...over });

    it('splits the ledger’s spend into a result nobody got and a charge with no result', async () => {
      const t = await tenant('lines');
      const done = await lost(t);
      await seedLedger(h, t.userId, { batchId: done.id, cost: 0.062 });
      const estimate = await lost(t, { status: 'failed', failed: 0, errorKind: 'submit_lost' });
      await seedLedger(h, t.userId, {
        batchId: estimate.id,
        cost: 0.0031,
        estimated: true,
        billed: true,
        status: 'error',
      });
      // Submitted before the range: in neither line.
      const old = await lost(t, { submittedAt: secondsAgo(8 * 86_400) });
      await seedLedger(h, t.userId, { batchId: old.id, cost: 1 });

      expect(await spendOf(t)).toEqual({
        resultJobs: 1,
        resultMicros: 62_000,
        noResultJobs: 1,
        noResultMicros: 3_100,
      });
    });

    it('counts no delivered answer, an error delivery included', async () => {
      const t = await tenant('delivered');
      const done = await lost(t, { delivered: true });
      await seedLedger(h, t.userId, { batchId: done.id, cost: 0.5 });
      const failed = await lost(t, { status: 'failed', delivered: true });
      await seedLedger(h, t.userId, { batchId: failed.id, cost: 0.25, status: 'error' });

      expect(await spendOf(t)).toEqual(NOTHING);
    });

    it('waits for the claim to close, and then counts an owner’s cancel that had a result', async () => {
      const t = await tenant('open');
      const waiting = await seedJob(h, t, { status: 'completed' });
      await seedLedger(h, t.userId, { batchId: waiting.id, cost: 0.04 });
      expect(await spendOf(t)).toEqual(NOTHING);

      const cancelled = await lost(t, { status: 'cancelled', completed: 1 });
      await seedLedger(h, t.userId, { batchId: cancelled.id, cost: 0.002 });
      expect(await spendOf(t)).toEqual({ ...NOTHING, resultJobs: 1, resultMicros: 2_000 });

      // The same finished job, once its claim closes.
      await h.pool.query(`UPDATE batch_job SET bridge_closed_at = now() WHERE id = $1`, [
        waiting.id,
      ]);
      expect(await spendOf(t)).toEqual({ ...NOTHING, resultJobs: 2, resultMicros: 42_000 });
    });

    it('counts a job charged nothing as no spend', async () => {
      const t = await tenant('free');
      const unbilled = await lost(t, { status: 'expired' });
      await seedLedger(h, t.userId, {
        batchId: unbilled.id,
        cost: 0,
        estimated: true,
        billed: false,
        status: 'error',
      });
      await lost(t, { status: 'failed', failed: 0 }); // no ledger row at all

      expect(await spendOf(t)).toEqual(NOTHING);
    });

    it('is owner-scoped on both tables, and never counts a /v1/batches job', async () => {
      const mine = await tenant('join-mine');
      const theirs = await tenant('join-theirs');
      const job = await lost(mine);
      await seedLedger(h, mine.userId, { batchId: job.id, cost: 0.01 });
      // Another tenant's ledger row naming my job id.
      await seedLedger(h, theirs.userId, { batchId: job.id, cost: 9 });
      const theirJob = await lost(theirs);
      await seedLedger(h, theirs.userId, { batchId: theirJob.id, cost: 0.02 });
      const api = await seedJob(h, mine, { origin: 'api', status: 'completed' });
      await seedLedger(h, mine.userId, { batchId: api.id, cost: 5 });

      expect(await spendOf(mine)).toEqual({ ...NOTHING, resultJobs: 1, resultMicros: 10_000 });
      expect(await spendOf(theirs)).toEqual({ ...NOTHING, resultJobs: 1, resultMicros: 20_000 });
    });
  });

  describe('the request listing’s bridge marker', () => {
    interface ListedRow {
      id: string;
      batchId: string | null;
      priceMode: string | null;
      routingReason: string;
      bridge: BridgeRowFacts | null;
    }
    interface Page {
      rows: ListedRow[];
      nextCursor: string | null;
    }
    const list = async (t: Tenant, query: Record<string, string | number> = {}): Promise<Page> => {
      const res = await asOwner(t, '/api/analytics/requests').query({
        from: new Date(Date.now() - 86_400_000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
        ...query,
      });
      expect(res.status).toBe(200);
      return res.body as Page;
    };
    const rowOf = (page: Page, id: string): ListedRow => {
      const row = page.rows.find((r) => r.id === id);
      expect(row).toBeDefined();
      return row!;
    };

    it('carries a bridged row’s job facts, and null for the others', async () => {
      const t = await tenant('mark');
      const job = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        delivered: true,
        submittedAt: secondsAgo(2_400),
        turnaroundS: 2_340,
      });
      const api = await seedJob(h, t, { origin: 'api', status: 'completed' });
      const bridged = await seedLedger(h, t.userId, { batchId: job.id, cost: 0.1 });
      const batch = await seedLedger(h, t.userId, { batchId: api.id, cost: 0.2 });
      const sync = await seedLedger(h, t.userId, { batchId: null, cost: 0.3 });

      const page = await list(t);

      const delivered = (
        await h.pool.query<{ at: Date }>(
          `SELECT bridge_delivered_at AS at FROM batch_job WHERE id = $1`,
          [job.id],
        )
      ).rows[0]!.at;
      expect(rowOf(page, bridged)).toMatchObject({
        batchId: job.id,
        priceMode: 'batch',
        bridge: {
          submittedAt: job.submittedAt.toISOString(),
          terminalAt: job.terminalAt!.toISOString(),
          deliveredAt: delivered.toISOString(),
          claimOpen: false,
          attempt: 1,
        },
      });
      expect(rowOf(page, batch).bridge).toBeNull();
      expect(rowOf(page, sync).bridge).toBeNull();
    });

    it('states delivery and the claim as facts', async () => {
      const t = await tenant('mark-state');
      const waiting = await seedJob(h, t, { status: 'completed' });
      const never = await seedJob(h, t, { status: 'completed', claim: 'closed' });
      const running = await seedJob(h, t);
      const rows = [
        await seedLedger(h, t.userId, { batchId: waiting.id, cost: 0 }),
        await seedLedger(h, t.userId, { batchId: never.id, cost: 0 }),
        await seedLedger(h, t.userId, { batchId: running.id, cost: 0 }),
      ];

      const page = await list(t);

      expect(
        rows.map((id) => {
          const facts = rowOf(page, id).bridge!;
          return [facts.deliveredAt, facts.claimOpen, facts.terminalAt === null];
        }),
      ).toEqual([
        [null, true, false],
        [null, false, false],
        [null, true, true],
      ]);
    });

    it('never reads the marker from the reason text', async () => {
      const t = await tenant('mark-reason');
      const job = await seedJob(h, t, { status: 'completed' });
      const api = await seedJob(h, t, { origin: 'api', status: 'completed' });
      const bridged = await seedLedger(h, t.userId, {
        batchId: job.id,
        cost: 0,
        routingReason: 'rewritten beyond recognition',
      });
      const batch = await seedLedger(h, t.userId, {
        batchId: api.id,
        cost: 0,
        routingReason: 'tier night batch bridge',
      });

      const page = await list(t);

      expect(rowOf(page, batch).routingReason.endsWith(' batch bridge')).toBe(true);
      expect(rowOf(page, batch).bridge).toBeNull();
      expect(rowOf(page, bridged).bridge).toMatchObject({ claimOpen: true });
    });

    it('issues one read for a page’s distinct jobs, and none for a page without batch rows', async () => {
      const t = await tenant('mark-page');
      const jobs = [
        await seedJob(h, t, { status: 'completed' }),
        await seedJob(h, t, { status: 'completed' }),
        await seedJob(h, t, { status: 'completed' }),
      ];
      const base = Date.now() - 3_600_000;
      const at = (i: number): Date => new Date(base + i * 1_000);
      // Three older synchronous rows, then fifty newer ones naming the three jobs in turn.
      const older: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        older.push(await seedLedger(h, t.userId, { batchId: null, cost: 0, createdAt: at(i) }));
      }
      const newer: string[] = [];
      for (let i = 0; i < 50; i += 1) {
        newer.push(
          await seedLedger(h, t.userId, {
            batchId: jobs[i % 3]!.id,
            cost: 0,
            createdAt: at(100 + i),
          }),
        );
      }
      const spy = jest.spyOn(h.port.bridgeInsights, 'factsForJobs');
      try {
        const first = await list(t, { limit: 50 });
        expect(spy).toHaveBeenCalledTimes(1);
        expect([...spy.mock.calls[0]![1]].sort()).toEqual(jobs.map((j) => j.id).sort());
        // The keyset page is what it was: newest first, then the rest through its cursor.
        expect(first.rows.map((r) => r.id)).toEqual([...newer].reverse());
        expect(first.rows.every((r) => r.bridge !== null)).toBe(true);
        expect(first.nextCursor).not.toBeNull();

        spy.mockClear();
        const next = await list(t, { limit: 50, cursor: first.nextCursor! });
        expect(next.rows.map((r) => r.id)).toEqual([...older].reverse());
        expect(next.nextCursor).toBeNull();
        expect(next.rows.map((r) => r.bridge)).toEqual([null, null, null]);
        expect(spy).not.toHaveBeenCalled();

        // The existing filters narrow as before.
        const one = await list(t, { batchId: jobs[0]!.id, limit: 100 });
        expect(one.rows).toHaveLength(17);
        expect(one.rows.every((r) => r.batchId === jobs[0]!.id && r.bridge !== null)).toBe(true);
        expect((await list(t, { mode: 'sync' })).rows).toHaveLength(3);
      } finally {
        spy.mockRestore();
      }
    });

    it('reads null for another tenant’s job and for a job that no longer exists', async () => {
      const mine = await tenant('mark-mine');
      const theirs = await tenant('mark-theirs');
      const theirJob = await seedJob(h, theirs, { status: 'completed' });
      const goneJob = await seedJob(h, mine, { status: 'completed' });
      const foreign = await seedLedger(h, mine.userId, { batchId: theirJob.id, cost: 0 });
      const vanished = await seedLedger(h, mine.userId, { batchId: goneJob.id, cost: 0 });
      await h.pool.query(`DELETE FROM batch_job WHERE id = $1`, [goneJob.id]);

      const page = await list(mine);

      expect(rowOf(page, foreign).bridge).toBeNull();
      expect(rowOf(page, vanished).bridge).toBeNull();
      expect(JSON.stringify(page)).not.toContain(theirJob.submittedAt.toISOString());
    });

    it('carries no digest, slot or claim timestamp', async () => {
      const t = await tenant('mark-digest');
      const job = await seedJob(h, t, { status: 'completed', claim: 'closed' });
      const id = await seedLedger(h, t.userId, { batchId: job.id, cost: 0 });
      const spy = spyOnStatements(h);
      try {
        const page = await list(t);

        // Exactly the facts, from an explicit column list.
        expect(Object.keys(rowOf(page, id).bridge!).sort()).toEqual([
          'attempt',
          'claimOpen',
          'deliveredAt',
          'submittedAt',
          'terminalAt',
        ]);
        expect(holdsDigest(page)).toBe(false);
        expect(JSON.stringify(page)).not.toContain(job.digest!);
        expect(everyString(page).join(' ')).not.toMatch(
          /bridgeKey|bridge_key|bridgeSlot|bridgeClosedAt|bridgeDeliveredAt/,
        );
        const read = spy.statements.filter((s) => s.text.includes('from "batch_job"'));
        expect(read).toHaveLength(1);
        expect(read[0]!.text).not.toMatch(/bridge_key|bridge_slot/);
        expect(holdsDigest(spy.statements.map((s) => s.values))).toBe(false);
      } finally {
        spy.restore();
      }
    });
  });

  // add-bridge-dashboard task 3.8 (design D20): a walked turn is up to five jobs, one per
  // attempt, linked by `bridge_turn_id` and numbered by `bridge_attempt`, with one parent ledger
  // row (the final attempt's) and its earlier billed attempts as rows under it.
  describe('walked turns', () => {
    const range = () => ({
      from: new Date(Date.now() - 7 * 86_400_000),
      to: new Date(Date.now() + 60_000),
    });
    const spendOf = (t: Tenant) => h.port.bridgeInsights.undeliveredSpend(t.principal, range());
    const NOTHING = { resultJobs: 0, resultMicros: 0, noResultJobs: 0, noResultMicros: 0 };

    /** Makes a seeded job attempt `attempt` of `turnId`; null writes no turn, as a row from
     * before the walk holds none. */
    const attemptOf = (jobId: string, turnId: string | null, attempt: number | null) =>
      h.pool.query(`UPDATE batch_job SET bridge_turn_id = $2, bridge_attempt = $3 WHERE id = $1`, [
        jobId,
        turnId,
        attempt,
      ]);

    /** An attempt the walk left: terminal with no completed item, its claim closed by the hop,
     * which also takes the digest, and what it cost recorded on its own row. */
    async function supersededAttempt(
      t: Tenant,
      over: Parameters<typeof seedJob>[2] = {},
    ): ReturnType<typeof seedJob> {
      const job = await seedJob(h, t, {
        status: 'completed',
        completed: 0,
        failed: 1,
        claim: 'closed',
        settledMicros: 0,
        ...over,
      });
      await h.pool.query(`UPDATE batch_job SET bridge_key = NULL WHERE id = $1`, [job.id]);
      return job;
    }

    /** A terminal bridged job whose claim closed with no answer delivered and no item. */
    const endedNoItem = (t: Tenant, over: Parameters<typeof seedJob>[2] = {}) =>
      seedJob(h, t, {
        status: 'failed',
        failed: 0,
        claim: 'closed',
        settledMicros: 0,
        ...over,
      });

    /** A `request_attempt` ledger row of `ownerUserId` under a parent row. */
    const earlierRow = (ownerUserId: string, parentId: string, cost: number, index: number) =>
      h.pool.query(
        `INSERT INTO request_attempt
           (id, request_log_id, owner_user_id, attempt_index, input_tokens, output_tokens,
            usage_estimated, cost, status)
         VALUES (gen_random_uuid(), $1, $2, $3, 10, 0, true, $4, 'error')`,
        [parentId, ownerUserId, index, cost],
      );

    const estimateRow = (t: Tenant, batchId: string, cost: number) =>
      seedLedger(h, t.userId, {
        batchId,
        cost,
        estimated: true,
        billed: cost > 0,
        status: 'error',
      });

    it('counts a hop-due head as between entries, never waiting to be collected', async () => {
      const t = await tenant('walk-held');
      // A turn that walked once and is between entries again, and a finished turn that is not.
      const first = await supersededAttempt(t, { tier: 'walked', reservedMicros: 4_000_000 });
      const head = await seedJob(h, t, {
        tier: 'walked',
        status: 'completed',
        completed: 0,
        failed: 1,
        hopDue: true,
        reservedMicros: 5_000_000,
      });
      await attemptOf(first.id, first.id, 1);
      await attemptOf(head.id, first.id, 2);
      await seedJob(h, t, { tier: 'waiting', status: 'completed', reservedMicros: 6_000_000 });

      const res = await asOwner(t, '/api/analytics/bridge/held');
      expect(res.status).toBe(200);
      const view = res.body as BridgeHeldView;

      expect(view).toMatchObject({
        running: 0,
        awaiting: 1,
        betweenEntries: 1,
        oldestRunningAt: null,
        reservedCeilingMicros: 0,
        unboundedRunning: 0,
      });
      // Nothing is running, so the tier key orders them. The superseded attempt is in neither.
      expect(view.entries.map((e) => [e.tier, e.running, e.awaiting, e.betweenEntries])).toEqual([
        ['waiting', 0, 1, 0],
        ['walked', 0, 0, 1],
      ]);
    });

    it('counts a deadline cut apart from failed and expired, and none of them as a wait', async () => {
      const t = await tenant('walk-cut');
      for (let k = 1; k <= 10; k += 1) {
        await seedJob(h, t, {
          tier: 'cut',
          status: 'completed',
          submittedAt: secondsAgo(3_600 + k),
          turnaroundS: 10 * k,
        });
      }
      const on = { tier: 'cut', submittedAt: secondsAgo(90_000), failed: 0 };
      await seedJob(h, t, {
        ...on,
        status: 'cancelled',
        errorKind: 'bridge_deadline',
        turnaroundS: 7_000,
      });
      await seedJob(h, t, { ...on, status: 'cancelled', turnaroundS: 8_000 });
      await seedJob(h, t, { ...on, status: 'failed', turnaroundS: 5_000 });
      await seedJob(h, t, { ...on, status: 'expired', turnaroundS: 86_400 });

      const { entries } = foldWait(
        await h.port.bridgeInsights.waitByEntry(t.principal, range()),
        BRIDGE_WAIT_MIN_SAMPLES,
      );

      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        completed: 10,
        p50S: 55,
        p90S: 91,
        maxS: 100,
        open: 0,
        deadlineCut: 1,
        failed: 1,
        expired: 1,
      });
    });

    it('never counts a superseded attempt as undelivered spend', async () => {
      const t = await tenant('walk-superseded');
      // A turn whose first attempt a hop closed and whose second was delivered: the first
      // attempt's billed estimate is a ledger row under the delivered parent.
      const first = await supersededAttempt(t, { settledMicros: 1_200 });
      const second = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        delivered: true,
      });
      await attemptOf(first.id, first.id, 1);
      await attemptOf(second.id, first.id, 2);
      const parent = await seedLedger(h, t.userId, { batchId: second.id, cost: 0.05 });
      await earlierRow(t.userId, parent, 0.0012, 0);

      expect(await spendOf(t)).toEqual(NOTHING);

      // The exclusion is the later attempt, not the lack of a row: a row naming a superseded
      // attempt (the walk writes none) stays out too, for a turn from before the walk as well.
      const old = await supersededAttempt(t);
      const successor = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        delivered: true,
      });
      await attemptOf(old.id, null, null);
      await attemptOf(successor.id, old.id, 2);
      await estimateRow(t, old.id, 0.009);
      const walked = await supersededAttempt(t);
      const served = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        delivered: true,
      });
      await attemptOf(walked.id, walked.id, 1);
      await attemptOf(served.id, walked.id, 2);
      await estimateRow(t, walked.id, 0.007);

      expect(await spendOf(t)).toEqual(NOTHING);
    });

    it('counts an undelivered turn once, with the billed attempts under its parent', async () => {
      const t = await tenant('walk-undelivered');
      const first = await supersededAttempt(t, { settledMicros: 1_200 });
      const final = await endedNoItem(t, { errorKind: 'submit_lost' });
      await attemptOf(first.id, first.id, 1);
      await attemptOf(final.id, first.id, 2);
      const parent = await estimateRow(t, final.id, 0.0031);
      await earlierRow(t.userId, parent, 0.0012, 0);

      expect(await spendOf(t)).toEqual({ ...NOTHING, noResultJobs: 1, noResultMicros: 4_300 });

      // Three attempts: the parent's cost is counted once, whatever hangs under it.
      const one = await supersededAttempt(t);
      const two = await supersededAttempt(t);
      const three = await endedNoItem(t);
      await attemptOf(one.id, one.id, 1);
      await attemptOf(two.id, one.id, 2);
      await attemptOf(three.id, one.id, 3);
      const long = await estimateRow(t, three.id, 0.01);
      await earlierRow(t.userId, long, 0.002, 0);
      await earlierRow(t.userId, long, 0.003, 1);

      expect(await spendOf(t)).toEqual({ ...NOTHING, noResultJobs: 2, noResultMicros: 19_300 });

      // A final attempt that charged nothing: the turn's spend is its earlier one alone.
      const billed = await supersededAttempt(t, { settledMicros: 500 });
      const free = await endedNoItem(t, { status: 'expired' });
      await attemptOf(billed.id, billed.id, 1);
      await attemptOf(free.id, billed.id, 2);
      await earlierRow(t.userId, await estimateRow(t, free.id, 0), 0.0005, 0);
      // A final attempt with a result nobody received carries its earlier spend on that line.
      const tried = await supersededAttempt(t, { settledMicros: 100 });
      const answered = await seedJob(h, t, { status: 'completed', claim: 'closed' });
      await attemptOf(tried.id, tried.id, 1);
      await attemptOf(answered.id, tried.id, 2);
      const result = await seedLedger(h, t.userId, { batchId: answered.id, cost: 0.02 });
      await earlierRow(t.userId, result, 0.0001, 0);

      expect(await spendOf(t)).toEqual({
        resultJobs: 1,
        resultMicros: 20_100,
        noResultJobs: 3,
        noResultMicros: 19_800,
      });
    });

    it('takes nothing from another tenant’s attempts, ledger rows or turns', async () => {
      const mine = await tenant('walk-mine');
      const theirs = await tenant('walk-theirs');
      const job = await endedNoItem(mine);
      await attemptOf(job.id, job.id, 1);
      const parent = await estimateRow(mine, job.id, 0.001);
      // Another tenant's ledger rows under my parent, and naming my job.
      await earlierRow(theirs.userId, parent, 9, 0);
      await estimateRow(theirs, job.id, 9);
      // Another tenant's job claiming to be the next attempt of my turn supersedes nothing.
      const foreign = await seedJob(h, theirs, { status: 'completed', claim: 'closed' });
      await attemptOf(foreign.id, job.id, 2);

      expect(await spendOf(mine)).toEqual({ ...NOTHING, noResultJobs: 1, noResultMicros: 1_000 });
      expect(await h.port.bridgeInsights.supersededAmong(mine.principal, [job.id])).toEqual(
        new Set(),
      );
      expect(await h.port.bridgeInsights.supersededAmong(theirs.principal, [job.id])).toEqual(
        new Set(),
      );
    });

    it('reads a superseded no-item attempt from its job row, asking the ledger nothing', async () => {
      const t = await tenant('walk-view');
      const billed = await supersededAttempt(t, { failed: 0, settledMicros: 1_200 });
      const unbilled = await supersededAttempt(t, { failed: 0, settledMicros: 0 });
      const final = await endedNoItem(t);
      const other = await endedNoItem(t);
      await attemptOf(billed.id, billed.id, 1);
      await attemptOf(unbilled.id, billed.id, 2);
      await attemptOf(final.id, billed.id, 3);
      await attemptOf(other.id, other.id, 1);
      await estimateRow(t, final.id, 0.003);
      const view = async (id: string) =>
        (await asOwner(t, `/api/batches/${id}`)).body as {
          settledCostMicros: number | null;
          costEstimated: boolean;
        };
      const ledger = jest.spyOn(h.port.bridgeInsights, 'chargeForJobs');
      try {
        expect(await view(billed.id)).toMatchObject({
          settledCostMicros: 1_200,
          costEstimated: true,
        });
        expect(await view(unbilled.id)).toMatchObject({
          settledCostMicros: 0,
          costEstimated: false,
        });
        expect(ledger).not.toHaveBeenCalled();

        // The turn's final attempt, and a single-attempt turn, read the ledger as before.
        const res = await asOwner(t, '/api/batches?limit=50');
        expect(ledger).toHaveBeenCalledTimes(1);
        expect([...ledger.mock.calls[0]![1]].sort()).toEqual([final.id, other.id].sort());
        const rows = new Map(
          (res.body.rows as { id: string; settledCostMicros: number | null }[]).map((r) => [
            r.id,
            r.settledCostMicros,
          ]),
        );
        expect([billed.id, unbilled.id, final.id, other.id].map((id) => rows.get(id))).toEqual([
          1_200,
          0,
          3_000,
          null,
        ]);
      } finally {
        ledger.mockRestore();
        await h.pool.query(`DELETE FROM batch_job WHERE owner_user_id = $1`, [t.userId]);
      }
    });

    it('names the attempt that served a walked turn’s row', async () => {
      const t = await tenant('walk-row');
      const cut = await supersededAttempt(t, {
        status: 'cancelled',
        failed: 0,
        errorKind: 'bridge_deadline',
        submittedAt: secondsAgo(5_000),
      });
      const serving = await seedJob(h, t, {
        status: 'completed',
        claim: 'closed',
        delivered: true,
        submittedAt: secondsAgo(1_200),
      });
      const old = await seedJob(h, t, { status: 'completed' });
      await attemptOf(cut.id, cut.id, 1);
      await attemptOf(serving.id, cut.id, 2);
      await attemptOf(old.id, null, null);
      const walked = await seedLedger(h, t.userId, { batchId: serving.id, cost: 0.1 });
      const single = await seedLedger(h, t.userId, { batchId: old.id, cost: 0.1 });
      // The parent's duration is the turn's whole wall time.
      await h.pool.query(`UPDATE request_log SET duration_ms = 3830000 WHERE id = $1`, [walked]);

      const res = await asOwner(t, '/api/analytics/requests').query({
        from: new Date(Date.now() - 86_400_000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
      });
      const rows = new Map(
        (res.body.rows as { id: string; durationMs: number; bridge: BridgeRowFacts }[]).map((r) => [
          r.id,
          r,
        ]),
      );

      expect(rows.get(walked)).toMatchObject({
        durationMs: 3_830_000,
        bridge: { attempt: 2, submittedAt: serving.submittedAt.toISOString() },
      });
      expect(rows.get(single)!.bridge.attempt).toBe(1);
    });
  });
});
