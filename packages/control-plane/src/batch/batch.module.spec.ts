/**
 * Module-graph guards for the batch modules (add-batch-inference).
 *
 * These exist because a Nest wiring mistake is invisible to every test that builds its
 * own module: the batch e2e harness declares `BATCH_CONFIG`/`BATCH_RUNTIME`/
 * `BATCH_ADAPTER_FACTORY` itself, so 46 e2e tests passed against a graph the production
 * server could not construct — `BatchModule` provided `BATCH_CONFIG` without exporting
 * it, and `BatchPoller` injects it from `BatchPollerModule`. `prod-topology.e2e-spec.ts`
 * caught it, three minutes into the run. This catches it in milliseconds.
 */
import 'reflect-metadata';
import { BATCH_ADMISSION_RUNTIME } from '../admission/admission.config';
import { AdmissionModule } from '../admission/admission.module';
import { BatchAdmission } from '../admission/batch-admission.service';
import { AppModule } from '../app.module';
import { AuthModule } from '../auth/auth.module';
import { BridgeCacheRuntimeModule } from '../bridge/bridge-cache-runtime.module';
import { BridgeCacheModule } from '../bridge/bridge-cache.module';
import { BridgeCacheMeter } from '../bridge/bridge-cache.meter';
import { BRIDGE_RUNTIME } from '../bridge/bridge.config';
import { BridgeModule } from '../bridge/bridge.module';
import { BridgeService } from '../bridge/bridge.service';
import { DatabaseModule } from '../database/database.module';
import { DatabaseMaintenanceModule } from '../database/maintenance.module';
import { ObservabilityModule } from '../observability/observability.module';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { ProducersModule } from '../producers/producers.module';
import { RedisModule } from '../redis/redis.module';
import { BridgeRuntimeModule } from '../bridge/bridge-runtime.module';
import { ProxyModule } from '../proxy/proxy.module';
import { BATCH_CONFIG } from './batch.config';
import { BatchModule } from './batch.module';
import { BatchPollerModule } from './batch-poller.module';
import { BatchPoller } from './batch.poller';
import { BatchSettlement } from './batch-settlement';
import { BatchService } from './batch.service';
import { BRIDGE_WAKE_BUS, InProcessBridgeWakeBus } from './bridge-wake.bus';
import { BATCH_UPSTREAM_RUNTIME, resolveBatchUpstreamRuntime } from './upstream.config';

const exportsOf = (m: unknown): unknown[] =>
  (Reflect.getMetadata('exports', m as object) as unknown[] | undefined) ?? [];
const importsOf = (m: unknown): unknown[] =>
  (Reflect.getMetadata('imports', m as object) as unknown[] | undefined) ?? [];

describe('batch module wiring', () => {
  it('exports every token another module injects', () => {
    // `BatchPoller`'s constructor is the authority on what has to cross the boundary.
    const params =
      (Reflect.getMetadata('self:paramtypes', BatchPoller) as
        { index: number; param: unknown }[] | undefined) ?? [];
    const injected = params.map((p) => p.param);
    expect(injected).toContain(BATCH_CONFIG);
    expect(importsOf(BatchPollerModule)).toContain(BatchModule);
    expect(exportsOf(BatchModule)).toContain(BATCH_CONFIG);
  });

  it('keeps the poller controller-free, so it may hold the maintenance half', () => {
    // D19's module boundary: a request-handling module reads persistence through the
    // scoped port only. The poller is allowed the maintenance accessor precisely because
    // it serves no request.
    expect(Reflect.getMetadata('controllers', BatchPollerModule) ?? []).toEqual([]);
  });
});

describe('the batch module and the batch bridge (add-batch-bridge, design D3)', () => {
  const providerTokens = (m: unknown): unknown[] =>
    ((Reflect.getMetadata('providers', m as object) as unknown[] | undefined) ?? []).map((p) =>
      typeof p === 'object' && p !== null && 'provide' in p
        ? (p as { provide: unknown }).provide
        : p,
    );

  it('imports neither the inference proxy nor the bridge, so the graph keeps one direction', () => {
    // The bridge imports this module (the submission service, the config and the wake bus), and
    // the proxy imports the bridge: an edge back up would be a cycle.
    expect(importsOf(BatchModule)).not.toContain(ProxyModule);
    expect(importsOf(BatchModule)).not.toContain(BridgeModule);
    expect(importsOf(BatchPollerModule)).not.toContain(BridgeModule);
    expect(importsOf(BatchPollerModule)).not.toContain(ProxyModule);
    expect(importsOf(BridgeModule)).toContain(BatchModule);
  });

  it('gives the poller the bridge runtime and the wake bus it injects, without importing the bridge', () => {
    // The poller runs the bridged lane (design D12): it reads the bridge's intervals and windows
    // through a module of their own, which the bridge imports too, so both read ONE runtime.
    const params =
      (Reflect.getMetadata('self:paramtypes', BatchPoller) as
        { index: number; param: unknown }[] | undefined) ?? [];
    const injected = params.map((p) => p.param);
    expect(injected).toContain(BRIDGE_RUNTIME);
    expect(injected).toContain(BRIDGE_WAKE_BUS);
    expect(importsOf(BatchPollerModule)).toContain(BridgeRuntimeModule);
    expect(importsOf(BridgeModule)).toContain(BridgeRuntimeModule);
    expect(exportsOf(BridgeRuntimeModule)).toContain(BRIDGE_RUNTIME);
    expect(importsOf(BridgeRuntimeModule)).toEqual([]);
  });

  it('provides and exports the wake bus the poller publishes on and the bridge subscribes to', () => {
    expect(providerTokens(BatchModule)).toContain(BRIDGE_WAKE_BUS);
    expect(exportsOf(BatchModule)).toContain(BRIDGE_WAKE_BUS);
    const entry = (Reflect.getMetadata('providers', BatchModule) as unknown[]).find(
      (p) =>
        typeof p === 'object' &&
        p !== null &&
        (p as { provide?: unknown }).provide === BRIDGE_WAKE_BUS,
    ) as { useClass?: unknown };
    expect(entry.useClass).toBe(InProcessBridgeWakeBus);
  });
});

describe('the batch module and the provider admission gate (add-batch-admission-limits D16)', () => {
  it('imports the controller-free admission module, which exports the gate the service injects', () => {
    expect(importsOf(BatchModule)).toContain(AdmissionModule);
    expect(exportsOf(AdmissionModule)).toContain(BatchAdmission);
    expect(Reflect.getMetadata('controllers', AdmissionModule) ?? []).toEqual([]);
  });

  it('gives BatchService the gate as a TRAILING OPTIONAL argument, so a hand-wired surface never needs it', () => {
    // The hand-wired callers (the batch e2e harness, the poller specs, the bridge hop spec) list
    // `BatchService`'s dependencies explicitly: an argument that was not trailing and optional
    // would break every one of them, and one that is required would hang the proxy harness.
    const types = Reflect.getMetadata('design:paramtypes', BatchService) as unknown[];
    const optional = (Reflect.getMetadata('optional:paramtypes', BatchService) ?? []) as number[];
    const at = types.indexOf(BatchAdmission);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBe(types.length - 1);
    expect(optional).toContain(at);
  });
});

describe('the batch poller and the provider admission gate (add-batch-admission-limits D5, D16)', () => {
  it('imports the controller-free admission module itself: BatchModule does not re-export it', () => {
    // The poller releases a terminal job's holds and runs the heal, so it needs the gate. A module
    // that imports another does not pass that module's exports on unless it lists them, and
    // `BatchModule` exports only what the poller injects from it.
    expect(importsOf(BatchPollerModule)).toContain(AdmissionModule);
    expect(exportsOf(BatchModule)).not.toContain(BatchAdmission);
    expect(exportsOf(BatchModule)).not.toContain(AdmissionModule);
    // One singleton: both modules import the same controller-free module, which provides it once.
    expect(importsOf(BatchModule)).toContain(AdmissionModule);
    expect(Reflect.getMetadata('controllers', AdmissionModule) ?? []).toEqual([]);
  });

  it('gives BatchPoller the gate as a TRAILING OPTIONAL argument, so a hand-wired surface never needs it', () => {
    const types = Reflect.getMetadata('design:paramtypes', BatchPoller) as unknown[];
    const optional = (Reflect.getMetadata('optional:paramtypes', BatchPoller) ?? []) as number[];
    const at = types.indexOf(BatchAdmission);
    expect(at).toBeGreaterThan(-1);
    expect(at).toBe(types.length - 1);
    expect(optional).toContain(at);
  });
});

describe('the real admission wiring (add-batch-admission-limits task 10.4)', () => {
  // Every e2e harness hand-wires its providers, so none of them would notice a module that stopped
  // importing the gate, a second provider of it, or an argument that lost its `@Optional()`. These
  // read the real decorators; `prod-topology.e2e-spec.ts` boots the real compiled graph.
  const providerTokens = (m: unknown): unknown[] =>
    ((Reflect.getMetadata('providers', m as object) as unknown[] | undefined) ?? []).map((p) =>
      typeof p === 'object' && p !== null && 'provide' in p
        ? (p as { provide: unknown }).provide
        : p,
    );
  const injectedTokens = (cls: unknown): Map<unknown, number> =>
    new Map(
      (
        (Reflect.getMetadata('self:paramtypes', cls as object) as
          { index: number; param: unknown }[] | undefined) ?? []
      ).map((p) => [p.param, p.index]),
    );
  /** The indexes of the constructor's trailing run of `@Optional()` arguments. */
  const trailingOptional = (cls: unknown): number[] => {
    const types = (Reflect.getMetadata('design:paramtypes', cls as object) as unknown[]) ?? [];
    const optional = (Reflect.getMetadata('optional:paramtypes', cls as object) ?? []) as number[];
    const run: number[] = [];
    for (let i = types.length - 1; i >= 0 && optional.includes(i); i -= 1) run.push(i);
    return run;
  };

  it('has BatchModule and BatchPollerModule both import AdmissionModule, which alone provides the gate once', () => {
    expect(importsOf(BatchModule)).toContain(AdmissionModule);
    expect(importsOf(BatchPollerModule)).toContain(AdmissionModule);
    const provided = providerTokens(AdmissionModule);
    expect(provided.filter((p) => p === BatchAdmission)).toHaveLength(1);
    expect(provided).toContain(BATCH_ADMISSION_RUNTIME);
    expect(exportsOf(AdmissionModule)).toEqual(
      expect.arrayContaining([BatchAdmission, BATCH_ADMISSION_RUNTIME]),
    );
    // Neither importer provides a second copy of the gate or of its runtime.
    for (const importer of [BatchModule, BatchPollerModule]) {
      expect(providerTokens(importer)).not.toContain(BatchAdmission);
      expect(providerTokens(importer)).not.toContain(BATCH_ADMISSION_RUNTIME);
    }
  });

  it.each([
    ['BatchService', BatchService],
    ['BatchPoller', BatchPoller],
  ])(
    'gives %s BatchAdmission and BATCH_UPSTREAM_RUNTIME as OPTIONAL arguments in the trailing run',
    (_name, cls) => {
      const types = (Reflect.getMetadata('design:paramtypes', cls) as unknown[]) ?? [];
      const trailing = trailingOptional(cls);
      const gate = types.indexOf(BatchAdmission);
      const runtime = injectedTokens(cls).get(BATCH_UPSTREAM_RUNTIME);
      expect(gate).toBeGreaterThan(-1);
      expect(runtime).toBeDefined();
      expect(trailing).toContain(gate);
      expect(trailing).toContain(runtime);
      // The gate is the last argument of both, so a hand-wired caller that stops before it
      // compiles and behaves as before.
      expect(gate).toBe(types.length - 1);
    },
  );

  it('keeps AdmissionModule controller-free and importing no maintenance module', () => {
    expect(Reflect.getMetadata('controllers', AdmissionModule) ?? []).toEqual([]);
    // Redis (the client its connection is duplicated from) and the registry its series are
    // published on: nothing that reads other owners' rows, and nothing that could import back.
    expect(importsOf(AdmissionModule)).toEqual([RedisModule, ObservabilityModule]);
    expect(importsOf(AdmissionModule)).not.toContain(DatabaseMaintenanceModule);
    expect(importsOf(AdmissionModule)).not.toContain(DatabaseModule);
    // The request-handling module holds the gate without holding the maintenance half either.
    expect(importsOf(BatchModule)).not.toContain(DatabaseMaintenanceModule);
    expect(importsOf(BatchPollerModule)).toContain(DatabaseMaintenanceModule);
  });

  it('still imports neither the proxy nor the bridge from the batch modules, with the gate in the graph', () => {
    for (const module of [BatchModule, BatchPollerModule, AdmissionModule]) {
      expect(importsOf(module)).not.toContain(ProxyModule);
      expect(importsOf(module)).not.toContain(BridgeModule);
    }
    expect(importsOf(BridgeModule)).toContain(BatchModule);
  });
});

describe('the servicing seam is selected by purpose (add-batch-mode-routing task 1.2)', () => {
  /**
   * `batchFor` serves an ALREADY-ACCEPTED job — the poller, cancel, and results.
   * It must ask the factory for the SERVICING predicate, because
   * `createProviderAdapter` otherwise applies the submission one and a narrowing
   * there would strip the seam from a live job: the poller releases nothing on a
   * failure, so the job would never terminate, its reservation would stand for the
   * rest of its budget window, and its paid-for results would be unreadable.
   *
   * Asserted here rather than end-to-end: the e2e fixture cannot exist. A
   * subscription provider at the loopback stub is refused by the SSRF guard before
   * any seam is consulted, because loopback is legal only for `kind: 'local'`
   * (invariant 6). The predicate split itself is covered in
   * `data-plane/src/providers/factory.spec.ts`.
   */
  it('asks for the servicing predicate, and never rewrites the provider kind', async () => {
    const calls: { kind: string; purpose: string | undefined }[] = [];
    const svc = Object.create(BatchService.prototype) as BatchService;
    const config = {
      kind: 'local',
      baseUrl: 'http://127.0.0.1:1/or',
      protocol: 'openai_compatible',
    };
    Object.assign(svc, {
      builder: { buildConfig: () => Promise.resolve(config) },
      rt: { firstByteTimeoutMs: 1, idleTimeoutMs: 1, streamEventTimeoutMs: 1 },
      factory: (cfg: { kind: string }, deps: { batchPurpose?: string } = {}) => {
        calls.push({ kind: cfg.kind, purpose: deps.batchPurpose });
        return { batch: {} };
      },
    });
    await svc.batchFor({ userId: 'u', orgId: null } as never, { id: 'p' } as never);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.purpose).toBe('servicing');
    // The live row stays the truth for HOW to reach the provider: `kind` also drives
    // connect-time SSRF and credential resolution, so rewriting it to a job's
    // recorded value would change semantics far beyond the batch seam.
    expect(calls[0]!.kind).toBe('local');
  });

  it('hands the bridge the metrics registry its series are emitted on (add-batch-bridge task 13.1)', () => {
    // `ProxyMetrics` is an OPTIONAL constructor argument of `BridgeService`, so a wiring slip
    // (a type-only import erased from the decorator metadata, or a module that does not import
    // the registry) would not fail boot: it would silently emit nothing, which no test that builds
    // its own module can see.
    const types = (Reflect.getMetadata('design:paramtypes', BridgeService) as unknown[]) ?? [];
    expect(types).toContain(ProxyMetrics);
    expect(importsOf(BridgeModule)).toContain(ObservabilityModule);
  });
});

describe('the cache meter (add-bridge-cache-policy, design D12)', () => {
  it('is provided beside settlement, with what it reads, and never through the bridge', () => {
    // `BridgeCacheMeter` is an OPTIONAL constructor argument of `BatchSettlement`, so a wiring
    // slip would not fail boot: settlement would silently meter nothing.
    const types = (Reflect.getMetadata('design:paramtypes', BatchSettlement) as unknown[]) ?? [];
    expect(types).toContain(BridgeCacheMeter);
    expect(Reflect.getMetadata('providers', BatchPollerModule)).toContain(BridgeCacheMeter);
    for (const needed of [BridgeCacheRuntimeModule, RedisModule, DatabaseModule, ProducersModule]) {
      expect(importsOf(BatchPollerModule)).toContain(needed);
    }
    expect(importsOf(BridgeCacheRuntimeModule)).toEqual([]);
    expect(Reflect.getMetadata('providers', BatchModule)).not.toContain(BridgeCacheMeter);
    expect(importsOf(BatchModule)).not.toContain(BridgeModule);
    expect(importsOf(BatchPollerModule)).not.toContain(BridgeModule);
  });
});

describe('the cache statistics module (add-bridge-cache-policy, design D14)', () => {
  it('is imported by the app and by no batch module', () => {
    expect(importsOf(AppModule)).toContain(BridgeCacheModule);
    for (const module of [BatchModule, BatchPollerModule, BridgeModule]) {
      expect(importsOf(module)).not.toContain(BridgeCacheModule);
    }
    expect(importsOf(BridgeCacheModule)).toEqual([AuthModule, RedisModule]);
  });
});

describe('the upstream retention runtime (add-batch-admission-limits, design D14, D16)', () => {
  const providerOf = (token: string): { useFactory?: unknown } | undefined =>
    (Reflect.getMetadata('providers', BatchModule) as unknown[]).find(
      (p) => typeof p === 'object' && p !== null && (p as { provide?: unknown }).provide === token,
    ) as { useFactory?: unknown } | undefined;

  it('provides it from the resolver that asserts the cross-field minimums, and exports it', () => {
    // The factory is what runs at module init, before any port binds: a provider built from a
    // plain value would let a violated minimum surface on the first request instead.
    expect(providerOf(BATCH_UPSTREAM_RUNTIME)?.useFactory).toBe(resolveBatchUpstreamRuntime);
    expect(exportsOf(BatchModule)).toContain(BATCH_UPSTREAM_RUNTIME);
  });

  it('imports the observability module the refusal counter lives in, and adds no cycle', () => {
    // `BatchService` takes `ProxyMetrics` as an OPTIONAL argument, so a missing import would not
    // fail boot: it would silently count no refusal.
    expect(importsOf(BatchModule)).toContain(ObservabilityModule);
    expect(importsOf(ObservabilityModule)).toEqual([]);
    const types = (Reflect.getMetadata('design:paramtypes', BatchService) as unknown[]) ?? [];
    expect(types).toContain(ProxyMetrics);
  });

  it('hands the service and the poller the runtime they read, optionally', () => {
    const injected = (cls: unknown): unknown[] =>
      (
        (Reflect.getMetadata('self:paramtypes', cls as object) as
          { index: number; param: unknown }[] | undefined) ?? []
      ).map((p) => p.param);
    expect(injected(BatchService)).toContain(BATCH_UPSTREAM_RUNTIME);
    expect(injected(BatchPoller)).toContain(BATCH_UPSTREAM_RUNTIME);
    // Both are trailing OPTIONAL arguments: a hand-wired harness that lists its dependencies
    // keeps compiling and behaves exactly as before.
    const optional = (cls: unknown): number[] =>
      (Reflect.getMetadata('optional:paramtypes', cls as object) as number[] | undefined) ?? [];
    expect(optional(BatchService).length).toBeGreaterThanOrEqual(3);
    expect(optional(BatchPoller).length).toBeGreaterThanOrEqual(1);
  });
});
