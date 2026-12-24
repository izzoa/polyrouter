// add-subscription-quota-display task 5.4: the production PROXY_BREAKER factory receives the ONE
// plan-usage recorder, so the breaker, the recorder and an injected consumer of the store all
// share one instance (and with it one per-instance fallback).
import { Inject, Injectable, type Type } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  CircuitBreaker,
  FailoverPlanUsageStore,
  type PlanUsageObservation,
  type PlanUsageStore,
} from '@polyrouter/data-plane';
import { REDIS_CLIENT } from '@polyrouter/shared/server';
import { AppModule } from '../app.module';
import { BatchModule } from '../batch/batch.module';
import { BRIDGE_RUNTIME } from '../bridge/bridge.config';
import { BridgeModule } from '../bridge/bridge.module';
import { BridgeService } from '../bridge/bridge.service';
import { BridgeWaiterRegistry } from '../bridge/bridge-waiter.registry';
import { ObservabilityModule } from '../observability/observability.module';
import { RedisModule } from '../redis/redis.module';
import { PlanCooldownModule } from '../plan-cooldown/plan-cooldown.module';
import {
  PLAN_USAGE_RECORDER,
  PLAN_USAGE_STORE,
  PlanUsageModule,
} from '../plan-usage/plan-usage.module';
import { BreakerThresholdService } from './breaker-threshold.service';
import { PROXY_BREAKER } from './proxy.config';
import { PROXY_BREAKER_PROVIDER, ProxyModule } from './proxy.module';
import { ResponsesController } from './responses.controller';
import { StreamDrainModule } from './stream-drain.module';

@Injectable()
class StoreConsumer {
  constructor(@Inject(PLAN_USAGE_STORE) readonly store: PlanUsageStore) {}
}

const OBSERVATION: PlanUsageObservation = {
  windows: [
    {
      key: 'account:5h',
      group: 'account',
      span: '5h',
      minutes: 300,
      scope: null,
      usedPercent: 42,
      reset: { atMs: Date.now() + 3_600_000 },
    },
  ],
  billing: null,
};

describe('ProxyModule plan-usage wiring', () => {
  let moduleRef: TestingModule;
  const quietRedis = {
    status: 'end',
    eval: () => new Promise<never>(() => undefined),
  };

  /** Mutable: the breaker must read the holder on every completion, not once. */
  let threshold = 5;

  beforeEach(async () => {
    threshold = 5;
    moduleRef = await Test.createTestingModule({
      imports: [RedisModule, ObservabilityModule, PlanCooldownModule, PlanUsageModule],
      providers: [
        PROXY_BREAKER_PROVIDER,
        StoreConsumer,
        // The real one reads the database, which this wiring spec does not boot.
        { provide: BreakerThresholdService, useValue: { current: () => threshold } },
      ],
    })
      .overrideProvider(REDIS_CLIENT)
      .useValue(quietRedis)
      .compile();
  });
  afterEach(async () => {
    await moduleRef.close();
  });

  it('builds the breaker with the shared recorder, and provides one store to every consumer', () => {
    const breaker = moduleRef.get<CircuitBreaker>(PROXY_BREAKER);
    expect(breaker).toBeInstanceOf(CircuitBreaker);
    const consumer = moduleRef.get(StoreConsumer);
    const store = moduleRef.get<PlanUsageStore>(PLAN_USAGE_STORE);
    expect(store).toBeInstanceOf(FailoverPlanUsageStore);
    expect(consumer.store).toBe(store);
  });

  it('the breaker trips at the holder’s threshold (add-breaker-threshold-setting)', async () => {
    const breaker = moduleRef.get<CircuitBreaker>(PROXY_BREAKER);
    const fail = async (): Promise<boolean> => {
      const { token } = await breaker.before('prov-trip');
      return (await breaker.complete(token, 'trip')).applied;
    };
    // Changed after the factory ran, as a load or a save does.
    threshold = 2;
    await fail();
    await fail();
    expect((await breaker.before('prov-trip')).decision).toBe('skip');
  });

  it('an observation made on the breaker reaches the shared store exactly once (coalesced)', () => {
    const breaker = moduleRef.get<CircuitBreaker>(PROXY_BREAKER);
    const store = moduleRef.get<PlanUsageStore>(PLAN_USAGE_STORE);
    const merge = jest
      .spyOn(store, 'merge')
      .mockResolvedValue({ applied: true, gen: 3 } as Awaited<ReturnType<PlanUsageStore['merge']>>);

    breaker.observePlanUsage('prov-1', OBSERVATION, 0);
    breaker.observePlanUsage('prov-1', OBSERVATION, 0); // unchanged: the recorder coalesces it
    expect(merge).toHaveBeenCalledTimes(1);
    expect(merge).toHaveBeenCalledWith('prov-1', OBSERVATION, 0, 'traffic');
  });

  it('the breaker and the module hold the same recorder: a generation learned there is read here', async () => {
    const breaker = moduleRef.get<CircuitBreaker>(PROXY_BREAKER);
    const store = moduleRef.get<PlanUsageStore>(PLAN_USAGE_STORE);
    jest
      .spyOn(store, 'merge')
      .mockResolvedValue({ applied: false, gen: 7 } as Awaited<
        ReturnType<PlanUsageStore['merge']>
      >);
    const recorder = moduleRef.get(PLAN_USAGE_RECORDER) as {
      generationOf(id: string): number;
    };

    expect(breaker.planUsageGeneration('prov-9')).toBe(0);
    breaker.observePlanUsage('prov-9', OBSERVATION, 0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(recorder.generationOf('prov-9')).toBe(7);
    expect(breaker.planUsageGeneration('prov-9')).toBe(7);
  });
});

// add-batch-bridge task 5.3: the module graph keeps one direction and the bridge has ONE provider.
// Read from Nest's module metadata (no database, no Redis), like `stream-drain.module.spec.ts`.
describe('ProxyModule and the batch bridge (module graph)', () => {
  const meta = (key: string, target: unknown): unknown[] =>
    (Reflect.getMetadata(key, target as object) as unknown[] | undefined) ?? [];
  const classOf = (e: unknown): Type<unknown> =>
    (typeof e === 'object' && e !== null && 'module' in e
      ? (e as { module: Type<unknown> }).module
      : e) as Type<unknown>;
  const tokenOf = (p: unknown): unknown =>
    typeof p === 'object' && p !== null && 'provide' in p ? (p as { provide: unknown }).provide : p;

  /** Every module in the static import graph that declares `token` as a provider. */
  function providersInGraph(root: unknown, token: unknown): string[] {
    const found: string[] = [];
    const seen = new Set<unknown>();
    const walk = (entry: unknown): void => {
      const resolved =
        typeof entry === 'object' && entry !== null && 'forwardRef' in entry
          ? (entry as { forwardRef: () => unknown }).forwardRef()
          : entry;
      const cls = classOf(resolved);
      if (seen.has(cls)) return;
      seen.add(cls);
      if (meta('providers', cls).some((p) => tokenOf(p) === token)) found.push(cls.name);
      for (const child of meta('imports', cls)) walk(child);
    };
    walk(root);
    return found;
  }

  it('the proxy imports the bridge, the bridge imports the batch module and the drain module, never the reverse', () => {
    expect(meta('imports', ProxyModule)).toContain(BridgeModule);
    expect(meta('imports', BridgeModule)).toContain(BatchModule);
    expect(meta('imports', BridgeModule)).toContain(StreamDrainModule);
    expect(meta('imports', BridgeModule)).not.toContain(ProxyModule);
    expect(meta('imports', BatchModule)).not.toContain(BridgeModule);
    expect(meta('imports', BatchModule)).not.toContain(ProxyModule);
  });

  it('exactly one module provides the bridge service, and it is exported to the proxy', () => {
    expect(providersInGraph(AppModule, BridgeService)).toEqual(['BridgeModule']);
    expect(providersInGraph(AppModule, BridgeWaiterRegistry)).toEqual(['BridgeModule']);
    // The runtime has a module of its own, which the bridge AND the batch poller import: the
    // poller runs the bridged lane and must not import `BridgeModule` (task 8.2).
    expect(providersInGraph(AppModule, BRIDGE_RUNTIME)).toEqual(['BridgeRuntimeModule']);
    expect(meta('exports', BridgeModule)).toContain(BridgeService);
    // The proxy module itself provides none of it.
    expect(meta('providers', ProxyModule).map(tokenOf)).not.toContain(BridgeService);
  });

  it('serves POST /v1/responses, on a controller that is not given the bridge', () => {
    expect(meta('controllers', ProxyModule)).toContain(ResponsesController);
    const handler = Object.getOwnPropertyDescriptor(ResponsesController.prototype, 'responses')!
      .value as object;
    expect(Reflect.getMetadata('path', ResponsesController)).toBe('v1');
    expect(Reflect.getMetadata('path', handler)).toBe('responses');
    expect(meta('design:paramtypes', ResponsesController)).not.toContain(BridgeService);
  });

  it('declares no controller of its own: the proxy’s controllers hand the bridge its attempts', () => {
    expect(meta('controllers', BridgeModule)).toEqual([]);
  });
});
