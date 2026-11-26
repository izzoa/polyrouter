// add-batch-bridge task 6.2: the release sweep hands the accessor the window and the in-flight
// creates, and marks `cancel_requested` only where the listing echoes the job id. Over fakes: the
// accessor's own predicate (the unadopted, uncancelled rows) is proven against the database in
// `test/bridge/bridge-reconcile.e2e-spec.ts`.
// Task 8.1 adds the other two sweeps: each passes the configured knobs and the caller's clock to
// its accessor, whose predicates `test/bridge/bridge-windows.e2e-spec.ts` proves.
import type { PersistenceMaintenance, PersistencePort } from '@polyrouter/shared/server';
import { BridgeSweeps } from './bridge-sweeps';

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
    db,
    maintenance,
    batch: {
      inFlightCreateIds: () => new Set(opts.inFlight ?? []),
      batchFor: (_p, provider) => {
        if (provider.id === opts.throwFor) return Promise.reject(new Error('adapter build failed'));
        return Promise.resolve({
          limits: { echoesJobId: opts.echoes?.[provider.id] === true },
        } as never);
      },
    },
    rt: {
      submissionUnknownMs: WINDOW_MS,
      redeliveryGraceMs: GRACE_MS,
      claimTtlMs: TTL_MS,
      resubmitWindowMs: RESUBMIT_WINDOW_MS,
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
