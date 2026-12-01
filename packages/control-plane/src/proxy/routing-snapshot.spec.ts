/** The routing snapshot's load shape (add-batch-mode-routing task 2.2/2.3). */

import { loadRoutingSnapshot } from './routing-snapshot';
import type { PersistencePort, Principal } from '@polyrouter/shared/server';

describe('loadRoutingSnapshot', () => {
  const principal = { userId: 'u1', orgId: null } as unknown as Principal;
  const build = (
    entryMode?: string,
    tierRows: Record<string, unknown>[] = [{ id: 't1', key: 'default' }],
  ) => {
    const touched: string[] = [];
    const port = {
      tiers: {
        list: () => {
          touched.push('tiers');
          return Promise.resolve(tierRows);
        },
      },
      routingRules: {
        list: () => {
          touched.push('rules');
          return Promise.resolve([]);
        },
      },
      models: {
        listForPrincipal: () => {
          touched.push('models');
          return Promise.resolve([
            { id: 'm1', providerId: 'p1', externalModelId: 'gpt-4o', variant: null },
          ]);
        },
      },
      routingEntries: {
        listForTier: () => {
          touched.push('entries');
          return Promise.resolve([
            entryMode === undefined
              ? { modelId: 'm1', position: 0 }
              : { modelId: 'm1', position: 0, mode: entryMode },
          ]);
        },
      },
      providers: {
        list: () => {
          touched.push('providers');
          return Promise.resolve([]);
        },
        findById: () => {
          touched.push('providers');
          return Promise.resolve(null);
        },
      },
    } as unknown as PersistencePort;
    return { port, touched };
  };

  it("carries each entry's mode through to the resolver", async () => {
    const { port } = build('batch');
    const { snapshot } = await loadRoutingSnapshot(port, principal);
    expect(snapshot.entriesByTierId.get('t1')).toEqual([
      { modelId: 'm1', position: 0, mode: 'batch' },
    ]);
  });

  it('reads a pre-migration row as unreserved rather than undefined', async () => {
    // The column is NOT NULL with a default, so this is only reachable from a stale
    // read — but `mode` is REQUIRED on RouteEntry, and an undefined there would make
    // the resolver's reservation check silently false.
    const { port } = build(undefined);
    const { snapshot } = await loadRoutingSnapshot(port, principal);
    expect(snapshot.entriesByTierId.get('t1')?.[0]?.mode).toBe('any');
  });

  it('issues NO provider query — the synchronous hot path must not pay for one', async () => {
    // Invariant 9. `batchCapable` is a provider-derived field and lives on the
    // dashboard's model DTO for exactly this reason: putting it on the snapshot
    // would add a providers read to every proxied request, for a value synchronous
    // resolution never consults (it needs only `entry.mode` and `model.variant`).
    const { port, touched } = build('any');
    await loadRoutingSnapshot(port, principal);
    expect(touched).not.toContain('providers');
    expect(new Set(touched)).toEqual(new Set(['tiers', 'rules', 'models', 'entries']));
  });

  describe('the batch bridge fields (add-batch-bridge)', () => {
    const until = new Date('2026-12-01T00:00:00Z');

    it("maps each tier's interactive mode and drain hint from the one tiers read", async () => {
      const { port } = build('any', [
        { id: 't1', key: 'default', interactiveMode: 'refuse', bridgeDrainUntil: null },
        { id: 't2', key: 'overnight', interactiveMode: 'bridge', bridgeDrainUntil: until },
        // switched back to `refuse` while a claim is still open: the hint survives the mode.
        { id: 't3', key: 'drained', interactiveMode: 'refuse', bridgeDrainUntil: until },
      ]);
      const { snapshot } = await loadRoutingSnapshot(port, principal);
      expect(snapshot.tiers).toEqual([
        { id: 't1', key: 'default', interactiveMode: 'refuse', bridgeDrainUntil: null },
        { id: 't2', key: 'overnight', interactiveMode: 'bridge', bridgeDrainUntil: until },
        { id: 't3', key: 'drained', interactiveMode: 'refuse', bridgeDrainUntil: until },
      ]);
    });

    it("carries each tier's own per-attempt deadline from the same row (add-bridge-fallback)", async () => {
      const { port } = build('any', [
        { id: 't1', key: 'default', bridgeAttemptDeadlineMs: 10_800_000 },
        { id: 't2', key: 'overnight', bridgeAttemptDeadlineMs: 600_000 },
      ]);
      const { snapshot } = await loadRoutingSnapshot(port, principal);
      expect(snapshot.tiers.map((t) => t.bridgeAttemptDeadlineMs)).toEqual([10_800_000, 600_000]);
    });

    it('reads a row without the columns, or with an unknown mode, as refusing with no hint', async () => {
      // The columns are NOT NULL / nullable with defaults, so this is only reachable from a
      // stale read; both fields are REQUIRED on RouteTier, and an undefined mode must never
      // read as an opt-in.
      const { port } = build('any', [
        { id: 't1', key: 'default' },
        { id: 't2', key: 'odd', interactiveMode: 'both', bridgeDrainUntil: undefined },
      ]);
      const { snapshot } = await loadRoutingSnapshot(port, principal);
      expect(snapshot.tiers).toEqual([
        { id: 't1', key: 'default', interactiveMode: 'refuse', bridgeDrainUntil: null },
        { id: 't2', key: 'odd', interactiveMode: 'refuse', bridgeDrainUntil: null },
      ]);
    });

    it('adds no call to the port: one tiers read, one rules read, one models read, one entries read per tier', async () => {
      const { port, touched } = build('any', [
        { id: 't1', key: 'default', interactiveMode: 'refuse', bridgeDrainUntil: null },
        { id: 't2', key: 'overnight', interactiveMode: 'bridge', bridgeDrainUntil: until },
      ]);
      await loadRoutingSnapshot(port, principal);
      expect(touched.filter((t) => t === 'tiers')).toHaveLength(1);
      expect(touched.filter((t) => t === 'rules')).toHaveLength(1);
      expect(touched.filter((t) => t === 'models')).toHaveLength(1);
      expect(touched.filter((t) => t === 'entries')).toHaveLength(2);
      expect(touched).toHaveLength(5);
    });
  });
});
