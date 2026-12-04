// add-batch-bridge task 6.2: the release sweep hands the accessor the window and the in-flight
// creates, and marks `cancel_requested` only where the listing echoes the job id. Over fakes: the
// accessor's own predicate (the unadopted, uncancelled rows) is proven against the database in
// `test/bridge/bridge-reconcile.e2e-spec.ts`.
// Task 8.1 adds the other two sweeps: each passes the configured knobs and the caller's clock to
// its accessor, whose predicates `test/bridge/bridge-windows.e2e-spec.ts` proves.
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { PersistenceMaintenance, PersistencePort } from '@polyrouter/shared/server';
import { buildPersistenceMaintenance } from '../database/maintenance';
import type { Db } from '../database/database.internal';
import { BridgeSweeps } from './bridge-sweeps';
import { turnEndEffects, type EndedTurn, type TurnEndEffects } from './turn-end';

const WINDOW_MS = 600_000;
const GRACE_MS = 900_000;
const TTL_MS = 86_400_000;
const RESUBMIT_WINDOW_MS = 3_600_000;

interface Released {
  id: string;
  ownerUserId: string;
  providerId: string;
}

function rig(opts: {
  released: Released[];
  echoes?: Record<string, boolean>;
  missingProviders?: string[];
  throwFor?: string;
  inFlight?: string[];
}) {
  const accessor = jest.fn((_now: Date, _windowMs: number, _inFlight: ReadonlySet<string>) =>
    Promise.resolve(opts.released),
  );
  const updates: Array<{ id: string; patch: unknown }> = [];
  const db = {
    providers: {
      findById: (_p: unknown, id: string) =>
        Promise.resolve(opts.missingProviders?.includes(id) === true ? null : { id }),
    },
    batchJobs: {
      update: (_p: unknown, id: string, patch: unknown) => {
        updates.push({ id, patch });
        return Promise.resolve(null);
      },
    },
  } as unknown as PersistencePort;
  const closeAccessor = jest.fn((_now: Date, _graceMs: number, _ttlMs: number) =>
    Promise.resolve([
      { id: 'closed-1', ownerUserId: 'o', providerId: 'p', undeliveredSuccess: true },
    ]),
  );
  const eraseAccessor = jest.fn((_now: Date, _windowMs: number) => Promise.resolve(2));
  const maintenance = {
    batchJobs: {
      bridgeReleaseUnadopted: accessor,
      bridgeCloseExpiredClaims: closeAccessor,
      bridgeEraseDigests: eraseAccessor,
    },
  } as unknown as PersistenceMaintenance;
  const sweeps = new BridgeSweeps({
    leases: { acquire: () => Promise.resolve(null) },
    turnEnd: turnEndEffects({ db, producers: undefined, metrics: undefined }),
    db,
    maintenance,
    batch: {
      inFlightCreateIds: () => new Set(opts.inFlight ?? []),
      batchFor: (_p, provider) => {
        if (provider.id === opts.throwFor) return Promise.reject(new Error('adapter build failed'));
        return Promise.resolve({
          limits: { echoesJobId: opts.echoes?.[provider.id] === true, idVisibilityLagMs: 0 },
        } as never);
      },
    },
    rt: {
      submissionUnknownMs: WINDOW_MS,
      redeliveryGraceMs: GRACE_MS,
      claimTtlMs: TTL_MS,
      resubmitWindowMs: RESUBMIT_WINDOW_MS,
      turnTotalMs: TTL_MS,
    },
  });
  return { sweeps, accessor, closeAccessor, eraseAccessor, updates };
}

const claim = (id: string, providerId: string): Released => ({
  id,
  ownerUserId: `owner-${id}`,
  providerId,
});

describe('BridgeSweeps.releaseUnadopted (add-batch-bridge task 6.2)', () => {
  it('passes the window and the in-flight creates to the accessor, at the caller’s clock', async () => {
    const { sweeps, accessor } = rig({ released: [], inFlight: ['job-running'] });
    const now = new Date('2026-11-26T00:00:00Z');
    expect(await sweeps.releaseUnadopted(now)).toEqual([]);
    const [at, windowMs, inFlight] = accessor.mock.calls[0]!;
    expect(at).toBe(now);
    expect(windowMs).toBe(WINDOW_MS);
    expect([...inFlight]).toEqual(['job-running']);
  });

  it('marks cancel_requested on an adapter that echoes the job id, and only there', async () => {
    const { sweeps, updates } = rig({
      released: [claim('echo', 'oai'), claim('match', 'ant')],
      echoes: { oai: true, ant: false },
    });
    expect(await sweeps.releaseUnadopted()).toEqual(['echo', 'match']);
    expect(updates).toEqual([{ id: 'echo', patch: { cancelRequested: true } }]);
  });

  it('skips a deleted provider, and one unreadable provider does not leave the rest unmarked', async () => {
    const { sweeps, updates } = rig({
      released: [claim('gone', 'p-gone'), claim('broken', 'p-broken'), claim('fine', 'p-fine')],
      echoes: { 'p-fine': true, 'p-broken': true },
      missingProviders: ['p-gone'],
      throwFor: 'p-broken',
    });
    // The claims are released either way; the sweep reports all three.
    expect(await sweeps.releaseUnadopted()).toEqual(['gone', 'broken', 'fine']);
    expect(updates).toEqual([{ id: 'fine', patch: { cancelRequested: true } }]);
  });
});

describe('BridgeSweeps.closeExpiredClaims and eraseDigests (add-batch-bridge task 8.1)', () => {
  it('closes terminal claims on the redelivery grace and the claim TTL, at the caller’s clock', async () => {
    const { sweeps, closeAccessor } = rig({ released: [] });
    const now = new Date('2026-11-26T00:00:00Z');
    expect(await sweeps.closeExpiredClaims(now)).toEqual([
      { id: 'closed-1', ownerUserId: 'o', providerId: 'p', undeliveredSuccess: true },
    ]);
    expect(closeAccessor).toHaveBeenCalledTimes(1);
    expect(closeAccessor.mock.calls[0]).toEqual([now, GRACE_MS, TTL_MS]);
  });

  it('erases the digest one resubmission window after the claim closed, at the caller’s clock', async () => {
    const { sweeps, eraseAccessor } = rig({ released: [] });
    const now = new Date('2026-11-26T00:00:00Z');
    expect(await sweeps.eraseDigests(now)).toBe(2);
    expect(eraseAccessor).toHaveBeenCalledTimes(1);
    expect(eraseAccessor.mock.calls[0]).toEqual([now, RESUBMIT_WINDOW_MS]);
  });
});

// add-bridge-fallback D4: a hop-due head is a live turn, so the fixed-window closer must leave it
// however long past `terminal_at + BRIDGE_CLAIM_TTL_MS` it is. The sweep passes only the windows;
// the exemption is the accessor's own predicate, read here from the statement it builds (its
// behaviour against rows is proven in `test/bridge/bridge-hop-store.e2e-spec.ts`).
describe('the fixed-window closer exempts a hop-due claim (add-bridge-fallback)', () => {
  it('closes only claims whose head is not hop-due', async () => {
    let where: SQL | undefined;
    const db = {
      update: () => ({
        set: () => ({
          where: (condition: SQL) => {
            where = condition;
            return { returning: () => Promise.resolve([]) };
          },
        }),
      }),
    } as unknown as Db;
    await buildPersistenceMaintenance(db).batchJobs.bridgeCloseExpiredClaims(
      new Date('2026-11-26T00:00:00Z'),
      GRACE_MS,
      TTL_MS,
    );
    const { sql } = new PgDialect().sqlToQuery(where!);
    expect(sql).toContain('"batch_job"."bridge_hop_due_at" is null');
    expect(sql).toContain('"batch_job"."bridge_closed_at" is null');
  });
});

// add-bridge-fallback D4: a turn left hop-due past its deadline, with no client holding the
// request, is closed by the lane and nothing is submitted for it. The scan's predicate is proven
// against rows in `test/bridge/bridge-hop-store.e2e-spec.ts`.
describe('BridgeSweeps.closeAbandonedHops (add-bridge-fallback)', () => {
  const NOW = new Date('2026-11-27T12:00:00Z');
  const TOTAL_MS = 86_400_000;

  function abandoned(opts: {
    heads: string[];
    leased?: string[];
    ended?: string[];
    failing?: string;
  }) {
    const log: string[] = [];
    const turns: EndedTurn[] = [];
    const scan = jest.fn((_now: Date, _totalMs: number, _limit: number) =>
      Promise.resolve(opts.heads.map((id) => ({ id, ownerUserId: `owner-of-${id}` }))),
    );
    const endHopDue = jest.fn((_p: unknown, id: string, o: { closeClaim: boolean }) => {
      if (id === opts.failing) return Promise.reject(new Error('db down'));
      log.push(`end:${id}:${String(o.closeClaim)}`);
      return Promise.resolve(opts.ended?.includes(id) === true ? null : { id });
    });
    const effects = {
      record: jest.fn((turn: EndedTurn) => {
        turns.push(turn);
        return Promise.resolve();
      }),
      announce: jest.fn(),
      count: jest.fn(),
    } satisfies TurnEndEffects;
    const sweeps = new BridgeSweeps({
      db: { bridge: { endHopDue } } as unknown as PersistencePort,
      maintenance: {
        batchJobs: { bridgeAbandonedHops: scan },
      } as unknown as PersistenceMaintenance,
      batch: { inFlightCreateIds: () => new Set(), batchFor: () => Promise.reject(new Error()) },
      rt: {
        submissionUnknownMs: WINDOW_MS,
        redeliveryGraceMs: GRACE_MS,
        claimTtlMs: TTL_MS,
        resubmitWindowMs: RESUBMIT_WINDOW_MS,
        turnTotalMs: TOTAL_MS,
      },
      leases: {
        acquire: (id: string) => {
          if (opts.leased?.includes(id) === true) return Promise.resolve(null);
          log.push(`lease:${id}`);
          return Promise.resolve({
            release: () => {
              log.push(`release:${id}`);
              return Promise.resolve();
            },
          });
        },
      },
      turnEnd: effects,
    });
    return { sweeps, scan, endHopDue, effects, turns, log };
  }

  it("ends each abandoned turn once under its lease, claim closed, as unattended, under the head's own owner", async () => {
    const r = abandoned({ heads: ['a', 'b'] });
    await expect(r.sweeps.closeAbandonedHops(NOW)).resolves.toEqual(['a', 'b']);
    expect(r.scan.mock.calls[0]!.slice(0, 2)).toEqual([NOW, TOTAL_MS]);
    expect(r.log).toEqual([
      'lease:a',
      'end:a:true',
      'release:a',
      'lease:b',
      'end:b:true',
      'release:b',
    ]);
    expect(r.endHopDue.mock.calls[0]![0]).toMatchObject({ userId: 'owner-of-a' });
    expect(r.turns.map((t) => [t.final.id, t.reason])).toEqual([
      ['a', 'unattended'],
      ['b', 'unattended'],
    ]);
    expect(r.effects.announce).toHaveBeenCalledTimes(2);
    expect(r.effects.count).toHaveBeenCalledTimes(2);
  });

  it('leaves a turn another holder has leased, and does nothing for one another ender won', async () => {
    const r = abandoned({ heads: ['held', 'lost'], leased: ['held'], ended: ['lost'] });
    await expect(r.sweeps.closeAbandonedHops(NOW)).resolves.toEqual([]);
    expect(r.log).toEqual(['lease:lost', 'end:lost:true', 'release:lost']);
    expect(r.turns).toEqual([]);
    expect(r.effects.count).not.toHaveBeenCalled();
  });

  it("contains one turn's failure, releasing its lease and going on to the next", async () => {
    const r = abandoned({ heads: ['bad', 'good'], failing: 'bad' });
    await expect(r.sweeps.closeAbandonedHops(NOW)).resolves.toEqual(['good']);
    expect(r.log).toEqual([
      'lease:bad',
      'release:bad',
      'lease:good',
      'end:good:true',
      'release:good',
    ]);
  });
});
