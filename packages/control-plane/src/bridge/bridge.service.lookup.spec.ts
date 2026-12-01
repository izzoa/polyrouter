// The bridge's claim lookup (add-batch-bridge task 5.3, design D4 and D6): the hook's `lookup`
// derives the fingerprint from the client's wire body, reads the owner's open claims of THIS agent
// through the owner-scoped port, and lets the fixed retry rule say what a hit means.
import { getAdapter } from '@polyrouter/data-plane';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { userPrincipal } from '@polyrouter/shared/server';
import { InProcessBridgeWakeBus } from '../batch/bridge-wake.bus';
import type { BatchService } from '../batch/batch.service';
import { BridgeRequired } from '../proxy/proxy-errors';
import { BridgeAttempt, type HeldRequest } from './bridge-attempt';
import { bridgeConfigSchema, resolveBridgeRuntime } from './bridge.config';
import { BridgeService } from './bridge.service';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';
import type { BridgeHandoff } from './bridge.types';
import { bridgeKeys } from './fingerprint';

const P: Principal = userPrincipal('owner-1');
const SECRET = 'd'.repeat(64);
const rt = resolveBridgeRuntime(bridgeConfigSchema.parse({}));
const NOW = Date.now();

const row = (over: Partial<BatchJobRow>): BatchJobRow =>
  ({
    id: 'job-1',
    status: 'in_progress',
    submittedAt: new Date(NOW - 60_000),
    terminalAt: null,
    resultsExpireAt: null,
    cancelRequested: false,
    bridgeSlot: 0,
    bridgeClosedAt: null,
    bridgeTurnId: null,
    bridgeHopDueAt: null,
    bridgeDeadlineAt: null,
    bridgeDeliveredAt: null,
    requestedMaxTokens: null,
    completedCount: 0,
    failedCount: 0,
    ...over,
  }) as BatchJobRow;

function rig(rows: BatchJobRow[], turnStartedAt: Date = new Date(NOW - 60_000)) {
  const lookupOpen = jest.fn(
    (_p: Principal, _agent: string, _keys: readonly string[], _limit: number) =>
      Promise.resolve(rows),
  );
  const turnStart = jest.fn((_p: Principal, _turnId: string) => Promise.resolve(turnStartedAt));
  const db = { bridge: { lookupOpen, turnStart } } as unknown as PersistencePort;
  const registry = new BridgeWaiterRegistry(rt);
  const svc = new BridgeService(
    db,
    rt,
    { enabled: true } as unknown as BatchService,
    registry,
    new InProcessBridgeWakeBus(),
  );
  return { svc, lookupOpen, registry, turnStart };
}

const WIRE = { model: 'night', messages: [{ role: 'user', content: 'hello' }], max_tokens: 100 };
const input = (over: Record<string, unknown> = {}) => ({
  principal: P,
  agentId: 'agent-1',
  tierKey: 'night',
  protocol: 'openai' as const,
  wireBody: WIRE,
  headers: {},
  ...over,
});

describe('BridgeService.hook.lookup', () => {
  const saved = { secret: process.env['API_KEY_HMAC_SECRET'], mode: process.env['MODE'] };
  beforeAll(() => {
    process.env['API_KEY_HMAC_SECRET'] = SECRET;
    process.env['MODE'] = 'selfhosted';
  });
  afterAll(() => {
    if (saved.secret === undefined) delete process.env['API_KEY_HMAC_SECRET'];
    else process.env['API_KEY_HMAC_SECRET'] = saved.secret;
    if (saved.mode === undefined) delete process.env['MODE'];
    else process.env['MODE'] = saved.mode;
  });

  it('reads the owner’s open claims of this agent under the request’s fingerprint, at most one per slot', async () => {
    const { svc, lookupOpen } = rig([]);
    await svc.hook.lookup(input());
    expect(lookupOpen).toHaveBeenCalledTimes(1);
    const [principal, agent, keys, limit] = lookupOpen.mock.calls[0]!;
    expect(principal).toBe(P);
    expect(agent).toBe('agent-1');
    expect(limit).toBe(rt.identicalSlots);
    // Exactly the keys the fingerprint module derives for this owner, agent, tier and body.
    expect(keys).toEqual(
      bridgeKeys({
        secret: SECRET,
        owner: 'owner-1',
        agent: 'agent-1',
        tierKey: 'night',
        protocol: 'openai',
        wireBody: WIRE,
        headers: {},
        now: new Date(),
      }),
    );
    expect(keys.every((k) => /^[0-9a-f]{64}$/.test(k))).toBe(true);
  });

  it('a different agent, tier or protocol reads a different fingerprint', async () => {
    const { svc, lookupOpen } = rig([]);
    await svc.hook.lookup(input());
    await svc.hook.lookup(input({ agentId: 'agent-2' }));
    await svc.hook.lookup(input({ tierKey: 'other' }));
    await svc.hook.lookup(input({ protocol: 'anthropic' }));
    const firstKeys = lookupOpen.mock.calls.map((c) => c[2][0]);
    expect(new Set(firstKeys).size).toBe(4);
  });

  it('a stream and a non-stream re-send read the same fingerprint (transport fields are not the request)', async () => {
    const { svc, lookupOpen } = rig([]);
    await svc.hook.lookup(input());
    await svc.hook.lookup(input({ wireBody: { ...WIRE, stream: true, max_tokens: 5 } }));
    expect(lookupOpen.mock.calls[0]![2]).toEqual(lookupOpen.mock.calls[1]![2]);
  });

  it('no open claim is a miss in slot 0', async () => {
    const { svc } = rig([]);
    await expect(svc.hook.lookup(input())).resolves.toEqual({ kind: 'miss', slot: 0 });
  });

  it('a running job is an attach, whatever max_tokens the retry carries', async () => {
    const { svc } = rig([row({ id: 'job-7' })]);
    const out = await svc.hook.lookup(input({ wireBody: { ...WIRE, max_tokens: 9 } }));
    expect(out.kind).toBe('attach');
    if (out.kind !== 'attach') return;
    expect(out.decision.action).toBe('attach');
    expect(out.decision.row.id).toBe('job-7');
  });

  it('a completed result nobody received is delivered, not attached', async () => {
    const done = row({
      status: 'completed',
      terminalAt: new Date(NOW - 1_000),
      completedCount: 1,
    });
    const { svc } = rig([done]);
    const out = await svc.hook.lookup(input());
    expect(out.kind === 'attach' && out.decision.action).toBe('deliver');
  });

  it('a hit that is new work is a miss, carrying the slot the claim would take', async () => {
    // A delivered result and a deliberate repeat (the fresh header): new work in the next slot.
    const delivered = row({
      status: 'completed',
      terminalAt: new Date(NOW - 5_000),
      completedCount: 1,
      bridgeDeliveredAt: new Date(NOW - 1_000),
    });
    const { svc } = rig([delivered]);
    const out = await svc.hook.lookup(input({ headers: { 'x-polyrouter-bridge-fresh': '1' } }));
    expect(out).toEqual({ kind: 'miss', slot: 0 });
  });

  it('prefers a running job nobody waits on: a live waiter on one job steers the attach to the other', async () => {
    const a = row({ id: 'job-a', bridgeSlot: 0, submittedAt: new Date(NOW - 120_000) });
    const b = row({ id: 'job-b', bridgeSlot: 1, submittedAt: new Date(NOW - 60_000) });
    const { svc, registry } = rig([b, a]);
    const w = registry.register()!;
    registry.bind(w, 'job-a');
    const out = await svc.hook.lookup(input());
    expect(out.kind === 'attach' && out.decision.row.id).toBe('job-b');
  });

  // add-bridge-fallback (D4): a hop-due claim answers until its TURN's deadline, so the lookup
  // reads attempt 1's submission for a later attempt instead of counting from the attempt itself.
  it("counts a later attempt's hop-due deadline from the turn's start, read by turn id", async () => {
    const hopDue = row({
      id: 'job-2',
      status: 'expired',
      bridgeTurnId: 'job-1',
      bridgeAttempt: 2,
      terminalAt: new Date(NOW - 1_000),
      bridgeHopDueAt: new Date(NOW - 1_000),
    });
    const running = rig([hopDue]);
    const out = await running.svc.hook.lookup(input());
    expect(out.kind === 'attach' && out.decision.row.id).toBe('job-2');
    expect(running.turnStart).toHaveBeenCalledWith(P, 'job-1');
    // The turn's start is past its total, though this attempt was submitted a minute ago.
    const dead = rig([hopDue], new Date(NOW - rt.turnTotalMs - 1_000));
    await expect(dead.svc.hook.lookup(input())).resolves.toEqual({ kind: 'miss', slot: 0 });
  });

  it('reads no turn start for a first attempt or a row that is not hop-due', async () => {
    const r = rig([
      row({ id: 'a', bridgeAttempt: 1, status: 'expired', bridgeHopDueAt: new Date(NOW) }),
      row({ id: 'b', bridgeAttempt: 2, bridgeTurnId: 'x' }),
    ]);
    await r.svc.hook.lookup(input());
    expect(r.turnStart).not.toHaveBeenCalled();
  });

  it('a failure of the read propagates as it is: the port already carries only a SQLSTATE', async () => {
    const { svc, lookupOpen } = rig([]);
    const failure = new Error('bridge persistence failed (SQLSTATE 57P01)');
    lookupOpen.mockRejectedValueOnce(failure);
    await expect(svc.hook.lookup(input())).rejects.toBe(failure);
  });
});

// add-bridge-fallback (D5): an attach keeps the request the proxy parsed for the attempt's life, so
// its waiter can hop; the budget-refusal probe's attach has none, so its waiter cannot.
describe('what an attached waiter holds (add-bridge-fallback)', () => {
  const saved = { secret: process.env['API_KEY_HMAC_SECRET'], mode: process.env['MODE'] };
  beforeAll(() => {
    process.env['API_KEY_HMAC_SECRET'] = SECRET;
    process.env['MODE'] = 'selfhosted';
  });
  afterAll(() => {
    if (saved.secret === undefined) delete process.env['API_KEY_HMAC_SECRET'];
    else process.env['API_KEY_HMAC_SECRET'] = saved.secret;
    if (saved.mode === undefined) delete process.env['MODE'];
    else process.env['MODE'] = saved.mode;
  });

  const IR = getAdapter('openai').requestIn(WIRE);
  const job = row({ id: 'job-1' });

  /** Attaches and answers what the waiter held while it waited. */
  async function heldBy(handoff: BridgeHandoff): Promise<HeldRequest | undefined> {
    const attempts: BridgeAttempt[] = [];
    const adopt = jest.spyOn(BridgeAttempt.prototype, 'adopt').mockImplementation(function (
      this: BridgeAttempt,
      waiter,
    ) {
      attempts.push(this);
      this.waiter = waiter;
    });
    const held: Array<HeldRequest | undefined> = [];
    const db = {
      bridge: {
        turnHead: () => {
          held.push(attempts[0]!.held);
          return Promise.resolve(job);
        },
      },
    } as unknown as PersistencePort;
    const quick = { ...rt, nonstreamHoldMs: 20, wakePollMs: 5 };
    const svc = new BridgeService(
      db,
      quick,
      { enabled: true } as unknown as BatchService,
      new BridgeWaiterRegistry(quick),
      new InProcessBridgeWakeBus(),
    );
    try {
      await svc.serve(
        new BridgeRequired<BridgeHandoff>(handoff),
        {
          principal: P,
          agentId: 'agent-1',
          bridgeReady: true,
          protocol: 'openai',
          headers: {},
          wireBody: WIRE,
          signal: new AbortController().signal,
          arrivedAt: new Date(),
        },
        {
          headersSent: () => false,
          cancelEarlyCommit: () => false,
          setBatchIdHeader: () => true,
          onFinish: () => undefined,
        },
      );
    } catch {
      // The job never finishes here: the short hold ends in `batch_pending`.
    } finally {
      adopt.mockRestore();
    }
    return held[0];
  }

  const attach = {
    kind: 'attach' as const,
    tier: {
      id: 't',
      key: 'night',
      interactiveMode: 'bridge' as const,
      bridgeDrainUntil: null,
      bridgeAttemptDeadlineMs: 10_800_000,
      bridgeCacheTtl: 'keep' as const,
    },
    job,
    decision: { action: 'attach' as const, row: job },
  };

  it('an attach through the normal path holds the parsed request, its length and the tier key', async () => {
    const held = await heldBy({ ...attach, request: IR, chars: 77 });
    expect(held).toEqual({ tierKey: 'night', request: IR, chars: 77 });
    expect(held!.request).toBe(IR);
  });

  it("the budget-refusal probe's attach holds no request", async () => {
    await expect(heldBy(attach)).resolves.toBeUndefined();
  });
});
