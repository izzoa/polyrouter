// Helpers for the suites that drive a bridged TURN across reserved entries (add-bridge-fallback):
// a tier of several entries, a held request that can hop, and the upstream outcomes an attempt can
// end with. The waiter submits every hop itself; a suite only ends attempts and sweeps the lane.
import type { BatchJobRow } from '@polyrouter/shared/server';
import type { App } from 'supertest/types';
import { BRIDGE_RUNTIME } from '../../src/bridge/bridge.config';
import { completeStubBatch } from '../proxy/stub-upstream';
import type { BatchHarness, Tenant } from '../batch/harness';
import { untilTerminal } from './delivery-support';
import {
  addTier,
  eventually,
  jobsOf,
  rawCall,
  stubOf,
  wire,
  type Protocol,
  type ProviderShape,
  type RawCall,
} from './support';

export interface WalkTier {
  /** The tier a request names. */
  readonly tier: string;
  readonly tierId: string;
  /** One per entry, in position order. */
  readonly entries: ReadonlyArray<{
    readonly model: string;
    readonly modelId: string;
    readonly providerId: string;
  }>;
}

/** A bridged tier whose chain is one reserved entry per shape, each on its own priced model. A
 * model id may carry a stub behaviour marker (`create529`...). */
export async function addWalkTier(
  h: BatchHarness,
  t: Tenant,
  label: string,
  entries: ReadonlyArray<{ readonly shape: ProviderShape; readonly marker?: string }>,
): Promise<WalkTier> {
  const made: Array<{ tier: string; model: string; modelId: string; providerId: string }> = [];
  for (const [position, entry] of entries.entries()) {
    const model = `${label}-${String(position)}${entry.marker ?? ''}`;
    const added = await addTier(h, t, {
      tier: position === 0 ? `t-${label}` : `t-${label}-${String(position)}`,
      shape: entry.shape,
      model,
    });
    made.push({
      tier: added.tier,
      model,
      modelId: added.modelId,
      providerId: t.providers![entry.shape],
    });
  }
  const tier = (await h.port.tiers.list(t.principal)).find((x) => x.key === `t-${label}`)!;
  await h.port.routingEntries.replaceForTier(
    t.principal,
    tier.id,
    made.map((e) => ({ modelId: e.modelId, mode: 'batch' as const })),
  );
  return { tier: tier.key, tierId: tier.id, entries: made };
}

/** Makes waiters re-read their turn quickly, so a hop follows an attempt's end at once. */
export function quickWaiters(h: BatchHarness, wakePollMs = 150): void {
  (h.app.get(BRIDGE_RUNTIME) as { wakePollMs: number }).wakePollMs = wakePollMs;
}

/** A request that stays attached to its turn (a long declared hold), so it can hop. */
export function heldCall(
  server: App,
  t: Tenant,
  tier: string,
  opts: { protocol?: Protocol; content?: string; holdS?: number; stream?: boolean } = {},
): RawCall {
  const protocol = opts.protocol ?? 'openai';
  return rawCall(
    server,
    t,
    protocol,
    wire(protocol, tier, {
      messages: [{ role: 'user', content: opts.content ?? 'walk me' }],
      ...(opts.stream === true ? { stream: true } : {}),
    }),
    { 'x-polyrouter-bridge-hold': String(opts.holdS ?? 120) },
  );
}

/** The tenant's attempt number `n`, once its job exists upstream. */
export function attemptNo(h: BatchHarness, t: Tenant, n: number): Promise<BatchJobRow> {
  return eventually(
    async () => {
      const row = (await jobsOf(h, t)).find((j) => (j.bridgeAttempt ?? 1) === n);
      return row !== undefined && row.upstreamBatchId !== null ? row : null;
    },
    `attempt ${String(n)} to be created upstream`,
    30_000,
  );
}

/** The upstream completes the attempt's one item as a failure with this status. */
export async function failItem(
  h: BatchHarness,
  t: Tenant,
  jobId: string,
  code = 429,
): Promise<BatchJobRow> {
  const upstream = await stubOf(h, t, jobId);
  completeStubBatch(upstream, {
    results: [
      {
        custom_id: upstream.requests[0]!.custom_id,
        response: null,
        error: { code, message: 'stub item failure' },
      },
    ],
  });
  return untilTerminal(h, t, jobId);
}

/** The upstream ends the attempt's job with this status and no item. */
export async function endUpstream(
  h: BatchHarness,
  t: Tenant,
  jobId: string,
  status: 'failed' | 'expired' | 'cancelled',
): Promise<BatchJobRow> {
  (await stubOf(h, t, jobId)).status = status;
  return untilTerminal(h, t, jobId);
}

/** The upstream completes the attempt successfully. */
export async function succeed(h: BatchHarness, t: Tenant, jobId: string): Promise<BatchJobRow> {
  completeStubBatch(await stubOf(h, t, jobId));
  return untilTerminal(h, t, jobId);
}
