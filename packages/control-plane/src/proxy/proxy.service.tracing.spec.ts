// The `routing` span around route resolution (#21) and the batch bridge's hand-off
// (add-batch-bridge task 5.3, design D3 and D19): a `BridgeRequired` thrown from `resolvePlan` is a
// DECISION, not a failure, so the span ends with its status UNSET and carries where the request
// went; every other throw still marks it ERROR. Uses a real in-memory tracer (this file is its own
// module registry, so the global provider does not leak into other specs).
import { SpanStatusCode } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { BatchJobRow, PersistencePort, Principal } from '@polyrouter/shared/server';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS, userPrincipal } from '@polyrouter/shared/server';
import type { BridgeHook } from '../bridge/bridge.types';
import { isBridgeActive } from '../bridge/bridge.service';
import { BridgeRequired, ProxyError } from './proxy-errors';
import { ProxyService } from './proxy.service';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
provider.register();
afterAll(() => provider.shutdown());
beforeEach(() => exporter.reset());

const P: Principal = userPrincipal('owner-1');

/** One wholly reserved bridge tier `night`; models are never routed (the hand-off or the
 * refusal comes first). */
function makeService(mode: 'bridge' | 'refuse'): ProxyService {
  const db = {
    tiers: {
      list: () =>
        Promise.resolve([
          {
            id: 't1',
            key: 'night',
            interactiveMode: mode,
            bridgeDrainUntil: null,
            bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
            bridgeCacheTtl: 'keep',
          },
        ]),
    },
    routingRules: { list: () => Promise.resolve([]) },
    models: {
      listForPrincipal: () =>
        Promise.resolve([{ id: 'm1', providerId: 'p1', externalModelId: 'gpt-x', variant: null }]),
    },
    routingEntries: {
      listForTier: () => Promise.resolve([{ modelId: 'm1', mode: 'batch', position: 0 }]),
    },
  };
  const svc = Object.create(ProxyService.prototype) as ProxyService;
  Object.assign(svc, {
    db: db as unknown as PersistencePort,
    budgets: { checkBlocked: () => Promise.resolve(null), notifyBlocked: () => undefined },
  });
  return svc;
}

const hook = (kind: 'attach' | 'miss'): BridgeHook => ({
  isActive: (tier, entries, now) => isBridgeActive(tier, entries, now),
  lookup: () =>
    Promise.resolve(
      kind === 'attach'
        ? {
            kind: 'attach' as const,
            decision: {
              action: 'attach' as const,
              row: { id: 'job-1' } as unknown as BatchJobRow,
            },
          }
        : { kind: 'miss' as const, slot: 0 },
    ),
});

const routingSpan = () => {
  const spans = exporter.getFinishedSpans().filter((s) => s.name === 'routing');
  expect(spans).toHaveLength(1);
  return spans[0]!;
};

const body = { model: 'night', messages: [{ role: 'user', content: 'hi' }] };
const run = (svc: ProxyService, h?: BridgeHook): Promise<unknown> =>
  svc.completion(P, 'openai', body, {}, 'agent-1', new AbortController().signal, null, h);

describe('the routing span and the bridge hand-off', () => {
  it('an attach hand-off ends the span with its status UNSET and names the tier and the handoff', async () => {
    await expect(run(makeService('bridge'), hook('attach'))).rejects.toBeInstanceOf(BridgeRequired);
    const span = routingSpan();
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    expect(span.attributes['polyrouter.tier']).toBe('night');
    expect(span.attributes['polyrouter.bridge.handoff']).toBe('attach');
  });

  it('a claim hand-off is the same: unset, with handoff=claim', async () => {
    await expect(run(makeService('bridge'), hook('miss'))).rejects.toBeInstanceOf(BridgeRequired);
    const span = routingSpan();
    expect(span.status.code).toBe(SpanStatusCode.UNSET);
    expect(span.attributes['polyrouter.tier']).toBe('night');
    expect(span.attributes['polyrouter.bridge.handoff']).toBe('claim');
  });

  it('any other throw still marks the span ERROR and carries no hand-off attribute', async () => {
    // The tier stays `refuse`: the same wholly reserved chain is refused, not handed off.
    const err = await run(makeService('refuse'), hook('miss')).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ProxyError);
    expect(err).not.toBeInstanceOf(BridgeRequired);
    const span = routingSpan();
    expect(span.status.code).toBe(SpanStatusCode.ERROR);
    expect(span.attributes['polyrouter.bridge.handoff']).toBeUndefined();
  });
});
