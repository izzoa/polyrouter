/**
 * Module-graph guard for the drain registry (prepare-bridge-seams, design D1), in the style of
 * `batch/batch.module.spec.ts`.
 *
 * Why metadata, and why a stand-in graph. Every e2e harness hand-wires its own flat providers
 * (the registry and `PROXY_RUNTIME` beside each other), so none of them can see a mistake in the
 * REAL module graph: a second registry would be a second drain state and a second deadline (a
 * results stream and a proxied stream drained one after the other, not together), and a second
 * `PROXY_RUNTIME` would make `auth/mount.ts`'s non-strict lookup pick one arbitrarily. This reads
 * Nest's module metadata (milliseconds, no database) and builds the registry through the REAL
 * `StreamDrainModule` for the behaviour; `test/prod-topology.e2e-spec.ts` boots the production
 * graph for real.
 */
import 'reflect-metadata';
import { Injectable, Module, type Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AppModule } from '../app.module';
import { BatchModule } from '../batch/batch.module';
import { PROXY_RUNTIME, type ProxyRuntime } from './proxy.config';
import { ProxyModule } from './proxy.module';
import { ProxyRuntimeModule } from './proxy-runtime.module';
import { StreamDrainModule } from './stream-drain.module';
import { StreamDrainRegistry } from './stream-drain.registry';

// ---------------------------------------------------------------------------------------
// Reading Nest module metadata
// ---------------------------------------------------------------------------------------

/** A module as it appears in an `imports` list: a class, a dynamic module, or a forward ref. */
type ImportEntry = unknown;

interface DynamicModuleLike {
  readonly module: Type<unknown>;
  readonly imports?: ImportEntry[];
  readonly providers?: unknown[];
  readonly exports?: unknown[];
}

const meta = (key: string, target: unknown): unknown[] =>
  (Reflect.getMetadata(key, target as object) as unknown[] | undefined) ?? [];

const isForwardRef = (e: unknown): e is { forwardRef: () => ImportEntry } =>
  typeof e === 'object' &&
  e !== null &&
  typeof (e as { forwardRef?: unknown }).forwardRef === 'function';

const isDynamic = (e: unknown): e is DynamicModuleLike =>
  typeof e === 'object' && e !== null && typeof (e as { module?: unknown }).module === 'function';

/** Unwrap a `forwardRef(() => X)` import to the module (class or dynamic) it names. */
const resolveEntry = (e: ImportEntry): ImportEntry => (isForwardRef(e) ? e.forwardRef() : e);

const moduleClassOf = (e: ImportEntry): Type<unknown> => {
  const r = resolveEntry(e);
  if (isDynamic(r)) return r.module;
  return r as Type<unknown>;
};

/** Every provider a module declares: its decorator's list plus a dynamic module's own. */
const providersOf = (e: ImportEntry): unknown[] => {
  const r = resolveEntry(e);
  return [...meta('providers', moduleClassOf(r)), ...(isDynamic(r) ? (r.providers ?? []) : [])];
};

const exportsOf = (e: ImportEntry): unknown[] => {
  const r = resolveEntry(e);
  return [...meta('exports', moduleClassOf(r)), ...(isDynamic(r) ? (r.exports ?? []) : [])];
};

const importsOf = (e: ImportEntry): ImportEntry[] => {
  const r = resolveEntry(e);
  return [...meta('imports', moduleClassOf(r)), ...(isDynamic(r) ? (r.imports ?? []) : [])];
};

/** The injection token a provider entry registers: a bare class, or `{ provide }`. */
const tokenOfProvider = (p: unknown): unknown =>
  typeof p === 'object' && p !== null && 'provide' in p ? (p as { provide: unknown }).provide : p;

const provides = (e: ImportEntry, token: unknown): boolean =>
  providersOf(e).some((p) => tokenOfProvider(p) === token);

const exportsToken = (e: ImportEntry, token: unknown): boolean =>
  exportsOf(e).some((x) => tokenOfProvider(x) === token);

/** Nest resolves a constructor's tokens from `design:paramtypes`, overridden by `@Inject`
 * (`self:paramtypes`) at the same index. */
const injectionTokens = (cls: Type<unknown>): unknown[] => {
  const typed = [
    ...((Reflect.getMetadata('design:paramtypes', cls) as unknown[] | undefined) ?? []),
  ];
  const injected =
    (Reflect.getMetadata('self:paramtypes', cls) as
      { index: number; param: unknown }[] | undefined) ?? [];
  for (const { index, param } of injected) typed[index] = param;
  return typed;
};

/** Walk the static import graph from `root`, each module visited once (dynamic-module objects
 * and `forwardRef`s handled), and return every module that declares `token` as a provider. */
function providersOfTokenInGraph(root: ImportEntry, token: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const walk = (entry: ImportEntry): void => {
    const resolved = resolveEntry(entry);
    const key = isDynamic(resolved) ? resolved : moduleClassOf(resolved);
    if (seen.has(key)) return;
    seen.add(key);
    if (provides(resolved, token)) found.push(moduleClassOf(resolved).name);
    for (const child of importsOf(resolved)) walk(child);
  };
  walk(root);
  return found;
}

// ---------------------------------------------------------------------------------------
// Metadata guards
// ---------------------------------------------------------------------------------------

describe('StreamDrainModule wiring (metadata)', () => {
  it('provides and exports the registry', () => {
    expect(provides(StreamDrainModule, StreamDrainRegistry)).toBe(true);
    expect(exportsToken(StreamDrainModule, StreamDrainRegistry)).toBe(true);
  });

  it('can resolve every token the registry injects, from itself or an import it takes', () => {
    const tokens = injectionTokens(StreamDrainRegistry);
    expect(tokens).toContain(PROXY_RUNTIME); // the constructor really does read the runtime
    const imports = importsOf(StreamDrainModule);
    for (const token of tokens) {
      const reachable =
        provides(StreamDrainModule, token) || imports.some((i) => exportsToken(i, token));
      expect({ token: String(token), reachable }).toEqual({
        token: String(token),
        reachable: true,
      });
    }
  });

  it('keeps the runtime in a module of its own, provided and exported', () => {
    expect(provides(ProxyRuntimeModule, PROXY_RUNTIME)).toBe(true);
    expect(exportsToken(ProxyRuntimeModule, PROXY_RUNTIME)).toBe(true);
    expect(importsOf(StreamDrainModule)).toContain(ProxyRuntimeModule);
    // The drain module does not own the proxy's configuration.
    expect(exportsToken(StreamDrainModule, PROXY_RUNTIME)).toBe(false);
    expect(provides(StreamDrainModule, PROXY_RUNTIME)).toBe(false);
  });

  it('is reached by the batch surface WITHOUT the inference proxy', () => {
    expect(importsOf(BatchModule)).toContain(StreamDrainModule);
    expect(importsOf(BatchModule)).not.toContain(ProxyModule);
  });

  it('is imported by the inference proxy, which no longer provides either token itself', () => {
    expect(importsOf(ProxyModule)).toContain(StreamDrainModule);
    expect(importsOf(ProxyModule)).toContain(ProxyRuntimeModule);
    expect(provides(ProxyModule, StreamDrainRegistry)).toBe(false);
    expect(provides(ProxyModule, PROXY_RUNTIME)).toBe(false);
    // And it re-exports nothing the other modules could reach it for.
    expect(exportsToken(ProxyModule, StreamDrainRegistry)).toBe(false);
  });

  it('finds exactly one provider of the registry and one of PROXY_RUNTIME from AppModule', () => {
    expect(providersOfTokenInGraph(AppModule, StreamDrainRegistry)).toEqual(['StreamDrainModule']);
    expect(providersOfTokenInGraph(AppModule, PROXY_RUNTIME)).toEqual(['ProxyRuntimeModule']);
  });
});

describe('the graph walk itself', () => {
  // The guard above is only as good as its walker, so prove the walker on graphs whose answer is
  // known: it must count a duplicate, see through a dynamic module and a forwardRef, and stop on a
  // cycle (Nest allows one through forwardRef).
  const TOKEN = Symbol('token');

  it('counts a second provider, in a dynamic module and behind a forwardRef, and terminates on a cycle', () => {
    @Module({ providers: [{ provide: TOKEN, useValue: 1 }] })
    class Owner {}
    @Module({})
    class Hidden {}
    @Module({ imports: [] })
    class Cyclic {}
    Reflect.defineMetadata('imports', [{ forwardRef: () => Cyclic }, Owner], Cyclic);
    const dynamic: DynamicModuleLike = {
      module: Hidden,
      providers: [{ provide: TOKEN, useValue: 2 }],
    };
    @Module({})
    class Root {}
    Reflect.defineMetadata('imports', [{ forwardRef: () => Cyclic }, dynamic, Owner], Root);

    expect(providersOfTokenInGraph(Root, TOKEN).sort()).toEqual(['Hidden', 'Owner']);
  });

  it('finds none when no module provides the token', () => {
    @Module({})
    class Empty {}
    expect(providersOfTokenInGraph(Empty, TOKEN)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Behaviour: two consumers of the REAL StreamDrainModule share one registry and one deadline
// ---------------------------------------------------------------------------------------

describe('two consumers of StreamDrainModule share one registry and one deadline', () => {
  const DEADLINE_MS = 300;
  // The real module graph is built, but its runtime is overridden, so no config is loaded.
  const runtime = (): ProxyRuntime =>
    ({
      streamDrainDeadlineMs: DEADLINE_MS,
      drainRetryAfterS: 60,
      throttleRetryAfterS: 5,
    }) as ProxyRuntime;

  @Injectable()
  class ConsumerA {
    constructor(readonly registry: StreamDrainRegistry) {}
  }
  @Injectable()
  class ConsumerB {
    constructor(readonly registry: StreamDrainRegistry) {}
  }
  @Module({ imports: [StreamDrainModule], providers: [ConsumerA], exports: [ConsumerA] })
  class StandInA {}
  @Module({ imports: [StreamDrainModule], providers: [ConsumerB], exports: [ConsumerB] })
  class StandInB {}

  it('hands both the same instance, aborts both registered streams together at the one deadline, and resolves once', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [StandInA, StandInB] })
      .overrideProvider(PROXY_RUNTIME)
      .useValue(runtime())
      .compile();
    try {
      const a = moduleRef.get(ConsumerA, { strict: false });
      const b = moduleRef.get(ConsumerB, { strict: false });
      expect(a.registry).toBe(b.registry);
      expect(a.registry).toBeInstanceOf(StreamDrainRegistry);

      const inference = new AbortController(); // as a proxied SSE stream registers
      const results = new AbortController(); // as a batch results stream registers
      a.registry.register(inference);
      b.registry.register(results);

      const started = Date.now();
      const drain = a.registry.beforeApplicationShutdown();
      expect(b.registry.isDraining()).toBe(true); // one draining state, seen by both
      await drain;
      const took = Date.now() - started;

      expect(inference.signal.aborted).toBe(true);
      expect(results.signal.aborted).toBe(true);
      // One deadline, not two in sequence (which would be 2 x 300 ms): the drain's allowance is a
      // poll tick or two, and the margin leaves room for a loaded box without reaching 600 ms.
      expect(took).toBeGreaterThanOrEqual(DEADLINE_MS - 5);
      expect(took).toBeLessThan(DEADLINE_MS + 250);

      // The aborted streams' handlers deregister, as the real ones do in their `finally`; a second
      // call on the OTHER consumer's handle is the same registry, so there is nothing left to wait for.
      a.registry.deregister(inference);
      b.registry.deregister(results);
      const again = Date.now();
      await b.registry.beforeApplicationShutdown();
      expect(Date.now() - again).toBeLessThan(100);
    } finally {
      await moduleRef.close();
    }
  });

  it('finishes early, aborting nobody, when both streams complete inside the deadline', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [StandInA, StandInB] })
      .overrideProvider(PROXY_RUNTIME)
      .useValue(runtime())
      .compile();
    try {
      const a = moduleRef.get(ConsumerA, { strict: false });
      const b = moduleRef.get(ConsumerB, { strict: false });
      const inference = new AbortController();
      const results = new AbortController();
      a.registry.register(inference);
      b.registry.register(results);
      setTimeout(() => a.registry.deregister(inference), 60);
      setTimeout(() => b.registry.deregister(results), 90);

      const started = Date.now();
      await a.registry.beforeApplicationShutdown();
      expect(Date.now() - started).toBeLessThan(DEADLINE_MS);
      expect(inference.signal.aborted).toBe(false);
      expect(results.signal.aborted).toBe(false);
    } finally {
      await moduleRef.close();
    }
  });
});
