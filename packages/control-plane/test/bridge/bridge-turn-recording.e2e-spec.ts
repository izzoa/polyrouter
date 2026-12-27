// add-bridge-fallback task 8.3 (and the end-to-end half of 9.1): what a bridged TURN records, read
// straight from Postgres after walks over the real batch surface with the bridge and the real
// poller. A turn writes ONE parent row (its final attempt's), one ledger row per BILLED earlier
// attempt, and nothing while the walk continues; a turn that ends without a result is announced
// once, after its rows.
import { computeCost } from '@polyrouter/data-plane';
import type { BatchJobRow } from '@polyrouter/shared/server';
import request from 'supertest';
import type { App } from 'supertest/types';
import { itemRowId, snapshotOf } from '../../src/batch/batch-settlement';
import { bridgedCustomId } from '../../src/batch/bridged-outcome';
import { recordBridgedTurn } from '../../src/batch/bridged-turn';
import { completeStubBatch } from '../proxy/stub-upstream';
import { HEARTBEAT, createBatchHarness, type BatchHarness, type Tenant } from '../batch/harness';
import { untilTerminal } from './delivery-support';
import {
  SUBMISSION_HOLD,
  backdate,
  bridgeTenant,
  eventually,
  jobOf,
  jobsOf,
  post,
  runtime,
  stubOf,
  sweepAll,
  wire,
  type RawCall,
} from './support';
import {
  addWalkTier,
  attemptNo,
  endUpstream,
  failItem,
  heldCall,
  quickWaiters,
  succeed,
} from './walk-support';

const HOUR = 3_600_000;

interface LogRow {
  id: string;
  status: string;
  error_kind: string | null;
  billed: boolean | null;
  cost: number | null;
  usage_estimated: boolean;
  price_mode: string | null;
  batch_id: string | null;
  provider_id: string | null;
  model_id: string | null;
  input_price_snapshot: number | null;
  output_price_snapshot: number | null;
  input_tokens: number;
  output_tokens: number;
  routing_reason: string;
  attempt_failures: unknown;
  route_legs: unknown;
  committed_ms: number | null;
  duration_ms: number;
}

interface LedgerRow {
  request_log_id: string;
  attempt_index: number;
  tier_key: string | null;
  provider_id: string | null;
  model_id: string | null;
  input_tokens: number;
  output_tokens: number;
  input_price_snapshot: number | null;
  output_price_snapshot: number | null;
  provider_kind: string | null;
  usage_estimated: boolean;
  cost: number | null;
  status: string;
  created_at: Date;
}

const parentIdOf = (jobId: string): string => itemRowId(jobId, bridgedCustomId(jobId));

const estimateOf = (job: BatchJobRow): number | null =>
  computeCost(
    { inputTokens: job.estimatedInputTokens, outputTokens: 0, estimated: true },
    snapshotOf(job),
    job.protocol,
  );

describe('bridged turn recording (add-bridge-fallback task 8.3)', () => {
  let h: BatchHarness;
  let server: App;
  const userIds: string[] = [];
  const open: RawCall[] = [];

  beforeAll(async () => {
    h = await createBatchHarness({ withBridge: true, withPoller: true });
    await h.app.listen(0, '127.0.0.1');
    server = h.app.getHttpServer();
    quickWaiters(h);
  }, 90_000);

  afterAll(async () => {
    await h.close(userIds);
  });

  beforeEach(async () => {
    await h.redis.set(HEARTBEAT, String(Date.now()));
    for (const b of h.stub.batches.values()) b.gone = true;
    await h.pool.query(
      `UPDATE batch_job SET status = 'failed', error_kind = 'submit_lost', settled_cost_micros = 0,
         terminal_at = now(), bridge_hop_due_at = NULL, bridge_closed_at = COALESCE(bridge_closed_at, now())
       WHERE origin = 'bridge' AND owner_user_id = ANY($1)
         AND (status IN ('submitting','submission_unknown','validating','in_progress','finalizing','cancelling')
              OR bridge_hop_due_at IS NOT NULL)`,
      [userIds],
    );
    h.bridgeFailures.length = 0;
  });

  afterEach(() => {
    for (const c of open.splice(0)) c.abort();
    jest.restoreAllMocks();
  });

  const tenant = (label: string): Promise<Tenant> => bridgeTenant(h, userIds, label);

  const hold = (t: Tenant, tier: string, content?: string): RawCall => {
    const call = heldCall(server, t, tier, content === undefined ? {} : { content });
    open.push(call);
    return call;
  };

  const logsOf = async (t: Tenant): Promise<LogRow[]> =>
    (await h.pool.query<LogRow>('SELECT * FROM request_log WHERE owner_user_id = $1', [t.userId]))
      .rows;
  const ledgerOf = async (t: Tenant): Promise<LedgerRow[]> =>
    (
      await h.pool.query<LedgerRow>(
        'SELECT * FROM request_attempt WHERE owner_user_id = $1 ORDER BY attempt_index',
        [t.userId],
      )
    ).rows;
  const theRow = async (t: Tenant): Promise<LogRow> => {
    const rows = await logsOf(t);
    expect(rows).toHaveLength(1);
    return rows[0]!;
  };

  it('a turn served by its third entry records ONE fallback row with the trail, and no ledger row for unbilled attempts', async () => {
    const t = await tenant('turn-three');
    await h.pool.query("UPDATE agent SET auto_thinking_effort = 'high' WHERE owner_user_id = $1", [
      t.userId,
    ]);
    const walk = await addWalkTier(h, t, 'turn-three', [
      { shape: 'or' },
      { shape: 'oai' },
      { shape: 'or' },
    ]);
    const call = hold(t, walk.tier);
    const first = await attemptNo(h, t, 1);
    await failItem(h, t, first.id, 429);
    const second = await attemptNo(h, t, 2);
    // The turn's wall time is counted from attempt 1's submission, an hour ago.
    await backdate(h, first.id, HOUR);
    await endUpstream(h, t, second.id, 'expired');
    const third = await attemptNo(h, t, 3);
    const done = await succeed(h, t, third.id);
    expect((await call.done).status).toBe(200);

    const row = await theRow(t);
    expect(row).toMatchObject({
      id: parentIdOf(third.id),
      status: 'fallback',
      batch_id: third.id,
      price_mode: 'batch',
      provider_id: third.providerId,
      model_id: third.modelId,
      input_price_snapshot: third.inputPriceSnapshot,
      output_price_snapshot: third.outputPriceSnapshot,
      input_tokens: 5,
      output_tokens: 3,
      thinking_trace: null,
      route_legs: null,
      committed_ms: null,
      routing_reason: `explicit tier ${walk.tier} batch bridge; fell back after: rate_limit@${walk.entries[0]!.model}, expired@${walk.entries[1]!.model}`,
    });
    expect(row.attempt_failures).toEqual([
      {
        index: 0,
        providerId: walk.entries[0]!.providerId,
        model: walk.entries[0]!.model,
        kind: 'rate_limit',
        dispatched: true,
      },
      {
        index: 1,
        providerId: walk.entries[1]!.providerId,
        model: walk.entries[1]!.model,
        kind: 'expired',
        dispatched: true,
      },
    ]);
    const start = (await jobOf(h, t, first.id)).submittedAt.getTime();
    expect(Math.abs(row.duration_ms - (done.terminalAt!.getTime() - start))).toBeLessThan(5_000);
    expect(row.duration_ms).toBeGreaterThanOrEqual(HOUR);
    // Both earlier attempts were not billed: trail entries only.
    expect(await ledgerOf(t)).toEqual([]);
    expect(h.bridgeFailures).toEqual([]);
  }, 120_000);

  it('a billed provider_missing attempt is one ledger row at its own snapshot, dated when it ended', async () => {
    const t = await tenant('turn-missing');
    const walk = await addWalkTier(h, t, 'turn-missing', [{ shape: 'or' }, { shape: 'oai' }]);
    const call = hold(t, walk.tier);
    const first = await attemptNo(h, t, 1);
    await h.pool.query('DELETE FROM provider WHERE id = $1', [walk.entries[0]!.providerId]);
    const lost = await untilTerminal(h, t, first.id);
    expect(lost).toMatchObject({ status: 'failed', errorKind: 'provider_missing' });
    const second = await attemptNo(h, t, 2);
    await succeed(h, t, second.id);
    expect((await call.done).status).toBe(200);

    const row = await theRow(t);
    expect(row).toMatchObject({ id: parentIdOf(second.id), status: 'fallback' });
    // The model went with its provider.
    expect(row.attempt_failures).toEqual([
      {
        index: 0,
        providerId: first.providerId,
        model: 'unknown',
        kind: 'provider_missing',
        dispatched: true,
      },
    ]);
    const ledger = await ledgerOf(t);
    expect(ledger).toEqual([
      expect.objectContaining({
        request_log_id: row.id,
        attempt_index: 0,
        tier_key: walk.tier,
        provider_id: first.providerId,
        model_id: first.modelId,
        input_tokens: lost.estimatedInputTokens,
        output_tokens: 0,
        input_price_snapshot: lost.inputPriceSnapshot,
        output_price_snapshot: lost.outputPriceSnapshot,
        provider_kind: lost.providerKind,
        usage_estimated: true,
        status: 'error',
      }),
    ]);
    expect(ledger[0]!.cost).toBeCloseTo(estimateOf(lost)!, 12);
    expect(ledger[0]!.cost).toBeGreaterThan(0);
    expect(ledger[0]!.created_at.getTime()).toBe(lost.terminalAt!.getTime());
    // The turn's spend is the parent's cost plus the ledger rows'.
    const spend = await h.pool.query<{ total: number }>(
      `SELECT (SELECT COALESCE(sum(cost), 0) FROM request_log WHERE owner_user_id = $1)
            + (SELECT COALESCE(sum(cost), 0) FROM request_attempt WHERE owner_user_id = $1) AS total`,
      [t.userId],
    );
    expect(Number(spend.rows[0]!.total)).toBeCloseTo(row.cost! + ledger[0]!.cost!, 12);

    // A replay of the turn's write inserts nothing twice.
    await recordBridgedTurn(h.port, await jobOf(h, t, second.id), { source: 'settlement' });
    await recordBridgedTurn(h.port, await jobOf(h, t, second.id), { source: 'row' });
    expect(await logsOf(t)).toHaveLength(1);
    expect(await ledgerOf(t)).toHaveLength(1);
  }, 120_000);

  it("a price change between an attempt and the turn's end changes no recorded cost", async () => {
    const t = await tenant('turn-price');
    const walk = await addWalkTier(h, t, 'turn-price', [{ shape: 'or' }, { shape: 'or' }]);
    const call = hold(t, walk.tier);
    const first = await attemptNo(h, t, 1);
    // The upstream completes the job with no readable item: billed at the estimate, and walked.
    completeStubBatch(await stubOf(h, t, first.id), { results: [] });
    const empty = await untilTerminal(h, t, first.id);
    const second = await attemptNo(h, t, 2);
    await h.pool.query(
      `UPDATE model SET listed_input_price_per_1m = 999, listed_output_price_per_1m = 999
        WHERE external_model_id = $1`,
      [`${walk.entries[0]!.model}:batch`],
    );
    await succeed(h, t, second.id);
    expect((await call.done).status).toBe(200);
    const ledger = await ledgerOf(t);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]!.input_price_snapshot).toBe(empty.inputPriceSnapshot);
    expect(ledger[0]!.cost).toBeCloseTo(estimateOf(empty)!, 12);
    expect((await theRow(t)).attempt_failures).toEqual([
      expect.objectContaining({ kind: 'upstream_rejected' }),
    ]);
  }, 120_000);

  it('a first-attempt success records success with a null trail, as a single job did', async () => {
    const t = await tenant('turn-first');
    const walk = await addWalkTier(h, t, 'turn-first', [{ shape: 'or' }, { shape: 'or' }]);
    const call = hold(t, walk.tier);
    const first = await attemptNo(h, t, 1);
    await succeed(h, t, first.id);
    expect((await call.done).status).toBe(200);
    expect(await theRow(t)).toMatchObject({
      id: parentIdOf(first.id),
      status: 'success',
      attempt_failures: null,
      routing_reason: `explicit tier ${walk.tier} batch bridge`,
    });
    expect(await ledgerOf(t)).toEqual([]);
    expect(h.bridgeFailures).toEqual([]);
  }, 120_000);

  it('every entry failing records one error row for the final attempt, then announces it once', async () => {
    const t = await tenant('turn-exhausted');
    const walk = await addWalkTier(h, t, 'turn-exhausted', [{ shape: 'or' }, { shape: 'oai' }]);
    const call = hold(t, walk.tier);
    const first = await attemptNo(h, t, 1);
    await failItem(h, t, first.id, 429);
    const second = await attemptNo(h, t, 2);
    // A failing channel never blocks the walk: the producer throws, the turn still ends.
    const announced: unknown[] = [];
    jest.spyOn(h.producers, 'bridgeFailed').mockImplementation((event) => {
      announced.push(event);
      throw new Error('channel down');
    });
    await failItem(h, t, second.id, 429);
    expect((await call.done).status).toBe(429);
    const row = await theRow(t);
    expect(row).toMatchObject({
      id: parentIdOf(second.id),
      status: 'error',
      error_kind: 'rate_limit',
    });
    expect(row.attempt_failures).toEqual([
      expect.objectContaining({ index: 0, kind: 'rate_limit' }),
    ]);
    await eventually(() => announced.length > 0, 'the announcement');
    expect(announced).toEqual([
      {
        ownerUserId: t.userId,
        agentId: t.agentId,
        tier: walk.tier,
        attempts: 2,
        entries: 2,
        reason: 'exhausted',
        lastKind: 'rate_limit',
        turnId: first.id,
      },
    ]);
    await sweepAll(h);
    expect(announced).toHaveLength(1);
  }, 120_000);

  it("the owner's cancel of the current attempt records cancelled, with the earlier trail, and announces nothing", async () => {
    const t = await tenant('turn-cancel');
    const walk = await addWalkTier(h, t, 'turn-cancel', [{ shape: 'or' }, { shape: 'oai' }]);
    const call = hold(t, walk.tier);
    const first = await attemptNo(h, t, 1);
    await failItem(h, t, first.id, 429);
    const second = await attemptNo(h, t, 2);
    const cancelled = await request(server)
      .post(`/v1/batches/${second.id}/cancel`)
      .set('Authorization', `Bearer ${t.key}`);
    expect(cancelled.status).toBe(202);
    await endUpstream(h, t, second.id, 'cancelled');
    expect((await call.done).status).toBe(502);
    const row = await theRow(t);
    expect(row).toMatchObject({
      id: parentIdOf(second.id),
      status: 'cancelled',
      error_kind: null,
      billed: false,
      cost: 0,
    });
    expect(row.attempt_failures).toEqual([
      expect.objectContaining({ index: 0, kind: 'rate_limit' }),
    ]);
    expect(h.bridgeFailures).toEqual([]);
  }, 120_000);

  it('writes no row while a hop is due, and the gated end writes the turn once', async () => {
    const t = await tenant('turn-gated');
    const walk = await addWalkTier(h, t, 'turn-gated', [{ shape: 'or' }, { shape: 'oai' }]);
    const body = wire('openai', walk.tier, { messages: [{ role: 'user', content: 'gated' }] });
    // The client leaves before the attempt ends: nobody holds the request.
    await post(server, t, 'openai', body, SUBMISSION_HOLD);
    const first = await attemptNo(h, t, 1);
    await failItem(h, t, first.id, 429);
    expect((await jobOf(h, t, first.id)).bridgeHopDueAt).not.toBeNull();
    expect(await logsOf(t)).toEqual([]);
    expect(await ledgerOf(t)).toEqual([]);
    expect(h.bridgeFailures).toEqual([]);

    await h.port.tiers.update(t.principal, walk.tierId, { interactiveMode: 'refuse' });
    const retry = await post(server, t, 'openai', body, SUBMISSION_HOLD);
    expect(retry.status).toBe(429);
    const row = await theRow(t);
    expect(row).toMatchObject({
      id: parentIdOf(first.id),
      status: 'error',
      error_kind: 'rate_limit',
      attempt_failures: null,
      billed: false,
      cost: 0,
    });
    await eventually(() => h.bridgeFailures.length > 0, 'the announcement');
    expect(h.bridgeFailures).toEqual([
      expect.objectContaining({ reason: 'gated', attempts: 1, entries: 2, turnId: first.id }),
    ]);
    expect(await jobsOf(h, t)).toHaveLength(1);
  }, 120_000);

  it('the lane closes an abandoned hop at the turn deadline, writing the turn once', async () => {
    const t = await tenant('turn-abandoned');
    const walk = await addWalkTier(h, t, 'turn-abandoned', [{ shape: 'or' }, { shape: 'oai' }]);
    await post(server, t, 'openai', wire('openai', walk.tier), SUBMISSION_HOLD);
    const first = await attemptNo(h, t, 1);
    await endUpstream(h, t, first.id, 'expired');
    expect(await logsOf(t)).toEqual([]);
    await backdate(h, first.id, runtime.turnTotalMs);
    await sweepAll(h);
    await sweepAll(h);
    const row = await theRow(t);
    expect(row).toMatchObject({
      id: parentIdOf(first.id),
      status: 'error',
      error_kind: 'expired',
      attempt_failures: null,
    });
    await eventually(() => h.bridgeFailures.length > 0, 'the announcement');
    expect(h.bridgeFailures).toEqual([
      expect.objectContaining({ reason: 'unattended', lastKind: 'expired', turnId: first.id }),
    ]);
  }, 120_000);
});
