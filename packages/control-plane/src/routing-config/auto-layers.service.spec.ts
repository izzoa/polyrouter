import type { PersistencePort, Principal, RoutingSettingsValue } from '@polyrouter/shared/server';
import {
  autoLayerCapability,
  buildRoutingConfig,
  type RoutingConfig,
  type RoutingEnv,
} from '../proxy/routing.config';
import { AutoLayersService } from './auto-layers.service';
import { buildCalibrationConfig } from '../calibration/calibration.config';
import { SemanticClassifierService } from '../semantic/semantic-classifier.service';
import type { SemanticRuntimeService } from '../semantic/semantic-runtime.service';
import { Logger } from '@nestjs/common';
import { stubEmbedder } from '@polyrouter/data-plane';
import { EmbedError } from '../semantic/embed-core';

/** add-semantic-routing: the classifier is not ready in these tests. */
/** A runtime whose embedder readiness is stated independently of the
 * classifier's — the whole point of the new half. `classifier ⇒ embedder`
 * always holds, so `embedderReady` defaults to the classifier's own state. */
const runtimeWith = (embedderReady: boolean): SemanticRuntimeService =>
  ({ available: embedderReady }) as unknown as SemanticRuntimeService;

const SEMANTIC_OFF = { available: false } as SemanticClassifierService;

/** Fixture: a settings value with the calibration fields at their defaults
 * (add-auto-threshold-calibration) — these tests exercise the layer flags. */
function pref(v: {
  structuralEnabled: boolean;
  cascadeEnabled: boolean;
  semanticEnabled?: boolean;
  stickyEnabled?: boolean;
}): RoutingSettingsValue {
  return {
    structuralEnabled: v.structuralEnabled,
    cascadeEnabled: v.cascadeEnabled,
    semanticEnabled: v.semanticEnabled ?? v.structuralEnabled,
    semanticLearningEnabled: false,
    semanticLearningEpoch: 0,
    semanticLearningGeneration: 0,
    calibrationEnabled: false,
    calibratedHigh: null,
    calibratedLow: null,
    calibratedAnchorHigh: null,
    calibratedAnchorLow: null,
    calibrationEpoch: 0,
    membershipGeneration: 0,
    stickyEnabled: v.stickyEnabled ?? false,
  };
}

const BASE_ENV: RoutingEnv = {
  ROUTING_AUTO_LAYERS: '',
  ROUTING_STRUCTURAL_HIGH_THRESHOLD: 0.6,
  ROUTING_STRUCTURAL_LOW_THRESHOLD: 0.25,
  ROUTING_STRUCTURAL_BASELINE_ALPHA: 0.2,
  ROUTING_CASCADE_QUALITY_THRESHOLD: 0.5,
  ROUTING_CASCADE_CHEAP_TIMEOUT_MS: 30_000,
};

function cfg(autoLayers: string): RoutingConfig {
  return buildRoutingConfig({ ...BASE_ENV, ROUTING_AUTO_LAYERS: autoLayers });
}

const principal: Principal = { kind: 'user', userId: 'u1' };
const CAL_CFG = buildCalibrationConfig({
  CALIBRATION_SCHED_ENABLED: 'true',
  CALIBRATION_SCHED_CRON: '0 4 * * *',
  CALIBRATION_WINDOW_DAYS: 14,
  CALIBRATION_MIN_EDGE_SAMPLES: 50,
  CALIBRATION_STEP: 0.02,
  CALIBRATION_MAX_DRIFT: 0.1,
});
const RAILS = { maxDrift: 0.1, minGap: 0.1 };
/** The calibration view block for an uncalibrated tenant (the layer tests). */
const UNCAL_VIEW = {
  enabled: false,
  calibratedHigh: null,
  calibratedLow: null,
  instanceHigh: 0.6,
  instanceLow: 0.25,
  effectiveHigh: 0.6,
  effectiveLow: 0.25,
  // add-per-agent-calibration: this fake port has no agent accessor, so the
  // per-agent read degrades to empty rather than failing the endpoint — which
  // is the behaviour these cases should see and is worth pinning here.
  agents: [],
  tenantPairStarved: null,
};

/** A fake port whose routing-settings accessor is scripted per test. */
function fakePort(opts: {
  get?: RoutingSettingsValue | null;
  onUpsert?: (v: RoutingSettingsValue) => void;
}): PersistencePort {
  return {
    routingSettings: {
      get: () => Promise.resolve(opts.get ?? null),
      upsert: (
        _p: Principal,
        v: { structuralEnabled: boolean; cascadeEnabled: boolean; calibrationEnabled?: boolean },
      ) => {
        opts.onUpsert?.(v as unknown as RoutingSettingsValue);
        // The DB echoes the stored row (calibration fields at defaults).
        return Promise.resolve(
          pref({ structuralEnabled: v.structuralEnabled, cascadeEnabled: v.cascadeEnabled }),
        );
      },
    },
  } as unknown as PersistencePort;
}

describe('autoLayerCapability', () => {
  it('reports both layers when cascade is enabled (cascade implies structural)', () => {
    expect(autoLayerCapability(cfg('cascade'))).toEqual({
      structural: true,
      cascade: true,
      semantic: false,
      semanticWorkload: false,
      sticky: true,
    });
  });
  it('reports structural-only when only structural is enabled', () => {
    expect(autoLayerCapability(cfg('structural'))).toEqual({
      structural: true,
      cascade: false,
      semantic: false,
      semanticWorkload: false,
      sticky: true,
    });
  });
  it('reports neither when no smart layers are enabled', () => {
    expect(autoLayerCapability(cfg(''))).toEqual({
      structural: false,
      cascade: false,
      semantic: false,
      semanticWorkload: false,
      sticky: true,
    });
  });
});

describe('AutoLayersService.get — effective = capability × preference', () => {
  const cases: Array<{
    name: string;
    layers: string;
    pref: RoutingSettingsValue | null;
    expected: { structural: boolean; cascade: boolean };
  }> = [
    // No stored row → inherit-on: effective equals the capability.
    {
      name: 'no pref, both capable',
      layers: 'cascade',
      pref: null,
      expected: { structural: true, cascade: true },
    },
    {
      name: 'no pref, structural-only capable',
      layers: 'structural',
      pref: null,
      expected: { structural: true, cascade: false },
    },
    {
      name: 'no pref, none capable',
      layers: '',
      pref: null,
      expected: { structural: false, cascade: false },
    },
    // A preference only ever masks OFF a capable layer, never enables an incapable one.
    {
      name: 'pref off, both capable',
      layers: 'cascade',
      pref: pref({ structuralEnabled: false, cascadeEnabled: false }),
      expected: { structural: false, cascade: false },
    },
    {
      name: 'structural on / cascade off, both capable',
      layers: 'cascade',
      pref: pref({ structuralEnabled: true, cascadeEnabled: false }),
      expected: { structural: true, cascade: false },
    },
    {
      name: 'pref cascade-on but instance cannot cascade → masked off',
      layers: 'structural',
      pref: pref({ structuralEnabled: true, cascadeEnabled: true }),
      expected: { structural: true, cascade: false },
    },
    {
      name: 'pref on but instance disabled entirely → off',
      layers: '',
      pref: pref({ structuralEnabled: true, cascadeEnabled: true }),
      expected: { structural: false, cascade: false },
    },
  ];

  for (const c of cases) {
    it(c.name, async () => {
      const svc = new AutoLayersService(
        fakePort({ get: c.pref }),
        cfg(c.layers),
        RAILS,
        CAL_CFG,
        SEMANTIC_OFF,
        runtimeWith(false),
      );
      const view = await svc.get(principal);
      expect(view).toEqual({
        ...c.expected,
        structuralAvailable: autoLayerCapability(cfg(c.layers)).structural,
        cascadeAvailable: autoLayerCapability(cfg(c.layers)).cascade,
        semantic: false,
        semanticWorkload: false,
        semanticAvailable: false,
        semanticWorkloadAvailable: false,
        semanticFlagEnabled: false,
        semanticEmbedderReady: false,
        semanticClassifierReady: false,
        semanticLearning: false,
        semanticLearningAvailable: false,
        sticky: false,
        stickyAvailable: autoLayerCapability(cfg(c.layers)).structural,
        stickyFlagEnabled: true,
        calibration: UNCAL_VIEW,
      });
    });
  }
});

describe('AutoLayersService.set — normalizes cascade → structural', () => {
  it('forces structural on when cascade is requested with structural off', async () => {
    let stored: RoutingSettingsValue | undefined;
    const svc = new AutoLayersService(
      fakePort({ onUpsert: (v) => (stored = v) }),
      cfg('cascade'),
      RAILS,
      CAL_CFG,
      SEMANTIC_OFF,
      runtimeWith(false),
    );
    const view = await svc.set(principal, { structural: false, cascade: true });
    expect(stored).toEqual({ structuralEnabled: true, cascadeEnabled: true });
    expect(view).toEqual({
      structural: true,
      cascade: true,
      structuralAvailable: true,
      cascadeAvailable: true,
      semantic: false,
      semanticWorkload: false,
      semanticAvailable: false,
      semanticWorkloadAvailable: false,
      semanticFlagEnabled: false,
      semanticEmbedderReady: false,
      semanticClassifierReady: false,
      semanticLearning: false,
      semanticLearningAvailable: false,
      sticky: false,
      stickyAvailable: true,
      stickyFlagEnabled: true,
      calibration: UNCAL_VIEW,
    });
  });

  it('stores a full opt-out verbatim', async () => {
    let stored: RoutingSettingsValue | undefined;
    const svc = new AutoLayersService(
      fakePort({ onUpsert: (v) => (stored = v) }),
      cfg('cascade'),
      RAILS,
      CAL_CFG,
      SEMANTIC_OFF,
      runtimeWith(false),
    );
    await svc.set(principal, { structural: false, cascade: false });
    expect(stored).toEqual({ structuralEnabled: false, cascadeEnabled: false });
  });

  it('masks the returned cascade flag when the instance cannot cascade, though the row is stored', async () => {
    let stored: RoutingSettingsValue | undefined;
    const svc = new AutoLayersService(
      fakePort({ onUpsert: (v) => (stored = v) }),
      cfg('structural'), // cascade not available instance-wide
      RAILS,
      CAL_CFG,
      SEMANTIC_OFF,
      runtimeWith(false),
    );
    const view = await svc.set(principal, { structural: true, cascade: true });
    expect(stored).toEqual({ structuralEnabled: true, cascadeEnabled: true });
    expect(view).toEqual({
      structural: true,
      cascade: false, // masked by capability
      structuralAvailable: true,
      cascadeAvailable: false,
      semantic: false,
      semanticWorkload: false,
      semanticAvailable: false,
      semanticWorkloadAvailable: false,
      semanticFlagEnabled: false,
      semanticEmbedderReady: false,
      semanticClassifierReady: false,
      semanticLearning: false,
      semanticLearningAvailable: false,
      sticky: false,
      stickyAvailable: true,
      stickyFlagEnabled: true,
      calibration: UNCAL_VIEW,
    });
  });
});

describe('AutoLayersService.get — the semantic capability surfaces its two halves', () => {
  const SEMANTIC_READY = { available: true } as SemanticClassifierService;
  const combos = [
    {
      name: 'flag + classifier ready → available',
      layers: 'semantic',
      classifier: SEMANTIC_READY,
      flag: true,
      ready: true,
    },
    {
      name: 'flag without classifier (no/broken model bundle)',
      layers: 'semantic',
      classifier: SEMANTIC_OFF,
      flag: true,
      ready: false,
    },
    {
      name: 'classifier without flag (the -semantic image on default env)',
      layers: 'structural',
      classifier: SEMANTIC_READY,
      flag: false,
      ready: true,
    },
    {
      name: 'neither half',
      layers: 'structural',
      classifier: SEMANTIC_OFF,
      flag: false,
      ready: false,
    },
    // fix-semantic-boot-embed-budget: the MODEL half is itself a conjunction,
    // so these two are distinct states the old shape could not tell apart —
    // the second is exactly the reported field defect.
    {
      name: 'embedder loaded, centroids failed, flag ON (the reported defect)',
      layers: 'semantic',
      classifier: SEMANTIC_OFF,
      embedder: true,
      flag: true,
      ready: false,
    },
    {
      name: 'embedder loaded, centroids failed, flag OFF (both halves unmet)',
      layers: 'structural',
      classifier: SEMANTIC_OFF,
      embedder: true,
      flag: false,
      ready: false,
    },
    // add-semantic-workloads: the workload source is its own capability — band ready
    // with the workload centroids failed must NOT advertise it; both ready does.
    {
      name: 'band ready, workload centroids failed → semantic yes, workload no',
      layers: 'semantic',
      classifier: { available: true, workloadReady: false } as SemanticClassifierService,
      flag: true,
      ready: true,
    },
    {
      name: 'band + workload centroids ready → both capabilities',
      layers: 'semantic',
      classifier: { available: true, workloadReady: true } as SemanticClassifierService,
      flag: true,
      ready: true,
    },
  ] as const;

  for (const c of combos) {
    it(c.name, async () => {
      const svc = new AutoLayersService(
        fakePort({ get: null }),
        cfg(c.layers),
        RAILS,
        CAL_CFG,
        c.classifier,
        runtimeWith((c as { embedder?: boolean }).embedder ?? c.ready),
      );
      const view = await svc.get(principal);
      expect(view.semanticFlagEnabled).toBe(c.flag);
      expect(view.semanticClassifierReady).toBe(c.ready);
      const embedderReady = (c as { embedder?: boolean }).embedder ?? c.ready;
      expect(view.semanticEmbedderReady).toBe(embedderReady);
      // Centroids cannot exist without the embedder that built them: only SIX
      // of the eight triples are reachable, and this is why.
      if (view.semanticClassifierReady) expect(view.semanticEmbedderReady).toBe(true);
      // The preserved conjunction — the halves can never disagree with it.
      expect(view.semanticAvailable).toBe(c.flag && c.ready);
      expect(view.semanticLearningAvailable).toBe(view.semanticAvailable);
      // the workload source: semantic capability ∧ the workload centroids ready (add-semantic-workloads)

      const workloadReady = (c.classifier as { workloadReady?: boolean }).workloadReady === true;

      expect(view.semanticWorkloadAvailable).toBe(view.semanticAvailable && workloadReady);

      expect(view.semanticWorkload).toBe(view.semanticWorkloadAvailable); // no preference → inherits on
      // No stored pref → inherit-on within capability.
      expect(view.semantic).toBe(c.flag && c.ready);
    });
  }
});

/**
 * recover-semantic-centroid-build. The capability the dashboard reads is
 * derived from the classifier's live state, so a source that recovers must
 * flip the view without a restart. This composes the REAL AutoLayersService
 * over a REAL classifier; the view→HTTP leg is covered by the auto-layers e2e.
 */
describe('AutoLayersService reflects a recovered classifier', () => {
  it('reports semanticAvailable false after a failed build and true after recovery', async () => {
    let failing = true;
    const base = stubEmbedder(384);
    const flaky = {
      id: base.id,
      dims: base.dims,
      embed: (text: string, o?: { signal?: AbortSignal }) =>
        failing ? Promise.reject(new EmbedError('timeout', 'slow host')) : base.embed(text, o),
    };
    const runtime = {
      embedder: flaky,
      bootEmbedder: flaky,
      boundEmbedder: () => flaky,
      activity: { inferenceInFlight: false, lastRequestAttemptAt: null, isQuiet: () => true },
      whenReady: () => Promise.resolve(flaky),
      config: {
        modelPath: '/x',
        timeoutMs: 50,
        maxInputChars: 2000,
        concurrency: 2,
        highThreshold: 0.15,
        lowThreshold: 0.15,
        workload: { margin: 0.05, minSim: 0.2 },
      },
    } as unknown as SemanticRuntimeService;

    const classifier = new SemanticClassifierService(runtime);
    const view = () =>
      new AutoLayersService(
        fakePort({ get: null }),
        cfg('semantic'),
        RAILS,
        CAL_CFG,
        classifier,
        runtimeWith(true),
      ).get(principal);

    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.useFakeTimers();
    try {
      await classifier.onApplicationBootstrap();
      expect((await view()).semanticAvailable).toBe(false); // the reported defect

      failing = false; // the host stops being contended
      await jest.advanceTimersByTimeAsync(60_000 + 100); // slot 1

      const after = await view();
      expect(after.semanticAvailable).toBe(true); // recovered, no restart
      expect(after.semanticEmbedderReady).toBe(true);
      expect(after.semanticClassifierReady).toBe(true);
      classifier.onModuleDestroy();
    } finally {
      jest.useRealTimers();
      jest.restoreAllMocks();
    }
  });
});

describe('the sticky switch (add-sticky-auto-routing)', () => {
  const service = (
    layers: string,
    opts: Parameters<typeof fakePort>[0],
    env: Record<string, string> = {},
  ): AutoLayersService =>
    new AutoLayersService(
      fakePort(opts),
      {
        ...cfg(layers),
        ...(env['kill'] ? { sticky: { ...cfg(layers).sticky, available: false } } : {}),
      },
      RAILS,
      CAL_CFG,
      SEMANTIC_OFF,
      runtimeWith(false),
    );

  it('writes the preference and forces structural on; omission writes neither', async () => {
    let stored: RoutingSettingsValue | undefined;
    const svc = service('structural', { onUpsert: (v) => (stored = v) });
    await svc.set(principal, { structural: false, cascade: false, sticky: true });
    expect(stored).toEqual({ structuralEnabled: true, cascadeEnabled: false, stickyEnabled: true });
    await svc.set(principal, { structural: false, cascade: false });
    expect(stored).toEqual({ structuralEnabled: false, cascadeEnabled: false });
  });

  it('is effective only with the switch on, structural on and no kill switch', async () => {
    const on = pref({ structuralEnabled: true, cascadeEnabled: true, stickyEnabled: true });
    await expect(service('structural', { get: on }).get(principal)).resolves.toMatchObject({
      sticky: true,
      stickyAvailable: true,
    });
    await expect(service('structural', { get: null }).get(principal)).resolves.toMatchObject({
      sticky: false,
      stickyAvailable: true,
    });
    await expect(
      service('structural', { get: on }, { kill: '1' }).get(principal),
    ).resolves.toMatchObject({ sticky: false, stickyAvailable: false, stickyFlagEnabled: false });
    await expect(service('', { get: on }).get(principal)).resolves.toMatchObject({
      sticky: false,
      stickyAvailable: false,
      stickyFlagEnabled: true,
    });
    await expect(
      service('structural', {
        get: pref({ structuralEnabled: false, cascadeEnabled: false, stickyEnabled: true }),
      }).get(principal),
    ).resolves.toMatchObject({ sticky: false, stickyAvailable: true });
  });
});
