import { describe, expect, it } from 'vitest';
import * as root from '../src';
import {
  BRIDGE_HELD_ENTRY_CAP,
  BRIDGE_WAIT_ENTRY_CAP,
  BRIDGE_WAIT_MIN_SAMPLES,
  type BridgeHeldEntry,
  type BridgeHeldView,
  type BridgeRowFacts,
  type BridgeSummaryView,
  type BridgeWaitEntry,
} from '../src';

/** The bridge's operating-view contracts (add-bridge-dashboard, design D18). The `satisfies`
 * clauses are the guard: `npm run typecheck` fails when a shape drifts from the one the server
 * answers with and the dashboard reads. */
describe('bridge insights contracts', () => {
  const heldEntry = {
    tier: 'batch',
    providerId: 'p1',
    providerLabel: 'OpenAI',
    modelId: 'm1',
    modelLabel: null,
    running: 2,
    awaiting: 1,
    betweenEntries: 0,
    oldestRunningAt: '2026-12-02T14:02:00.000Z',
  } satisfies BridgeHeldEntry;

  const held = {
    generatedAt: '2026-12-02T16:00:00.000Z',
    running: 2,
    awaiting: 1,
    betweenEntries: 0,
    oldestRunningAt: '2026-12-02T14:02:00.000Z',
    reservedCeilingMicros: 12_000,
    unboundedRunning: 0,
    entries: [heldEntry],
    truncated: false,
  } satisfies BridgeHeldView;

  const waitEntry = {
    tier: null,
    providerId: 'p1',
    providerLabel: null,
    modelId: 'm1',
    modelLabel: 'claude-sonnet',
    completed: 9,
    p50S: null,
    p90S: null,
    maxS: 100,
    open: 1,
    oldestOpenS: 7200,
    failed: 0,
    expired: 0,
    deadlineCut: 0,
  } satisfies BridgeWaitEntry;

  const summary = {
    range: { from: '2026-11-25T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' },
    wait: { minSamples: BRIDGE_WAIT_MIN_SAMPLES, entries: [waitEntry], truncated: false },
    economics: {
      turns: 3,
      paidMicros: 13_250,
      syncEstimateMicros: 28_000,
      notCompared: { noSynchronousRate: 1, unknownOrEstimated: 2 },
      onEstimatedRates: 0,
    },
    undelivered: { resultJobs: 1, resultMicros: 62_000, noResultJobs: 1, noResultMicros: 3100 },
  } satisfies BridgeSummaryView;

  const facts = {
    submittedAt: '2026-12-02T14:02:00.000Z',
    terminalAt: '2026-12-02T14:41:00.000Z',
    deliveredAt: null,
    claimOpen: true,
    attempt: 2,
  } satisfies BridgeRowFacts;

  it('pins the minimum sample and the two entry caps', () => {
    expect(BRIDGE_WAIT_MIN_SAMPLES).toBe(10);
    expect(BRIDGE_WAIT_ENTRY_CAP).toBe(50);
    expect(BRIDGE_HELD_ENTRY_CAP).toBe(20);
  });

  it('exports the constants from the browser-safe root entry', () => {
    for (const name of [
      'BRIDGE_WAIT_MIN_SAMPLES',
      'BRIDGE_WAIT_ENTRY_CAP',
      'BRIDGE_HELD_ENTRY_CAP',
    ]) {
      expect(root).toHaveProperty(name);
    }
  });

  it('carries no difference, ratio, percentage or savings field', () => {
    const keys = [
      ...Object.keys(summary),
      ...Object.keys(summary.economics),
      ...Object.keys(summary.economics.notCompared),
    ];
    expect(keys).toContain('syncEstimateMicros');
    for (const key of keys) expect(key).not.toMatch(/diff|ratio|percent|saved|saving/i);
  });

  it('carries no digest, slot or claim timestamp', () => {
    const keys = [held, heldEntry, waitEntry, summary, facts].flatMap((v) => Object.keys(v));
    for (const key of keys) expect(key).not.toMatch(/digest|bridgekey|slot|closedat/i);
  });
});
