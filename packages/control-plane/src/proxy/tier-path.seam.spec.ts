// The pin's seam through ProxyService (add-tier-path-prefix tasks 2.2 and 3.3): it reaches the
// resolver on the buffered and the streamed path, and a `path` decision runs no automatic layer.
import type { PersistencePort, Principal } from '@polyrouter/shared/server';
import { TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS, userPrincipal } from '@polyrouter/shared/server';
import { ProxyError } from './proxy-errors';
import { ProxyService, type RouteAsks } from './proxy.service';

const P: Principal = userPrincipal('owner-1');
const body = { model: 'auto', messages: [{ role: 'user', content: 'hi' }] };

const tierRow = (id: string, key: string) => ({
  id,
  key,
  interactiveMode: 'refuse',
  bridgeDrainUntil: null,
  bridgeAttemptDeadlineMs: TIER_BRIDGE_ATTEMPT_DEADLINE_DEFAULT_MS,
  bridgeCacheTtl: 'keep',
});

/** A tenant whose tier `night` is wholly reserved, so a pin on it is refused right at the
 * resolver: the error kind is the proof of what reached it. `default` resolves, and the walk
 * then stops at provider loading, which these tests do not stub. */
function makeService(layers = jest.fn()): ProxyService {
  const db = {
    tiers: {
      list: () => Promise.resolve([tierRow('t1', 'night'), tierRow('t2', 'default')]),
    },
    routingRules: { list: () => Promise.resolve([]) },
    models: {
      listForPrincipal: () =>
        Promise.resolve([{ id: 'm1', providerId: 'p1', externalModelId: 'gpt-x', variant: null }]),
    },
    routingEntries: {
      listForTier: (_principal: Principal, tierId: string) =>
        Promise.resolve([{ modelId: 'm1', mode: tierId === 't1' ? 'batch' : 'any', position: 0 }]),
    },
  };
  const svc = Object.create(ProxyService.prototype) as ProxyService;
  Object.assign(svc, {
    db: db as unknown as PersistencePort,
    budgets: { checkBlocked: () => Promise.resolve(null), notifyBlocked: () => undefined },
    // The one door to the structural, semantic, workload and cascade layers.
    effectiveAutoLayers: layers.mockResolvedValue({
      structural: false,
      cascade: false,
      semantic: false,
      semanticWorkload: false,
      settings: null,
    }),
  });
  return svc;
}

const signal = (): AbortSignal => new AbortController().signal;
const buffered = (asks?: RouteAsks): Promise<unknown> =>
  makeService().completion(P, 'openai', body, {}, null, signal(), null, undefined, asks);
const streamed = (asks?: RouteAsks): Promise<unknown> =>
  makeService().stream(P, 'openai', body, {}, signal(), null, null, undefined, asks);

describe('the path pin through ProxyService', () => {
  it.each([
    ['buffered', buffered],
    ['streamed', streamed],
  ])('reaches the resolver on the %s path', async (_name, run) => {
    await expect(run({ pinnedTier: 'night' })).rejects.toMatchObject({
      code: 'batch_reserved_tier',
    });
    await expect(run({ pinnedTier: 'nope' })).rejects.toMatchObject({ code: 'tier_not_found' });
    await expect(run({ pinnedTier: 'nope' })).rejects.toBeInstanceOf(ProxyError);
  });

  it('a path decision never reaches the automatic layers', async () => {
    const layers = jest.fn();
    const run = (asks?: RouteAsks): Promise<unknown> =>
      makeService(layers).completion(P, 'openai', body, {}, null, signal(), null, undefined, asks);
    await expect(run({ pinnedTier: 'default' })).rejects.toBeDefined();
    expect(layers).not.toHaveBeenCalled();
    // the control: the same tier reached by falling through does
    await expect(run()).rejects.toBeDefined();
    expect(layers).toHaveBeenCalledTimes(1);
  });
});

// add-agent-default-tier: the agent's pin rides the same argument.
describe('the agent default tier through ProxyService', () => {
  it.each([
    ['buffered', buffered],
    ['streamed', streamed],
  ])('reaches the resolver on the %s path', async (_name, run) => {
    await expect(run({ agentDefaultTier: 'night' })).rejects.toMatchObject({
      code: 'batch_reserved_tier',
    });
  });

  it('an agent decision never reaches the automatic layers', async () => {
    const layers = jest.fn();
    const run = (asks: RouteAsks): Promise<unknown> =>
      makeService(layers).completion(P, 'openai', body, {}, null, signal(), null, undefined, asks);
    await expect(run({ agentDefaultTier: 'default' })).rejects.toBeDefined();
    expect(layers).not.toHaveBeenCalled();
    // the control: a pin naming no tier falls through to the default decision, which does
    await expect(run({ agentDefaultTier: 'gone' })).rejects.toBeDefined();
    expect(layers).toHaveBeenCalledTimes(1);
  });
});
