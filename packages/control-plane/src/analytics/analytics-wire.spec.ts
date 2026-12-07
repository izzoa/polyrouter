// The analytics wire names are a stable public contract (stop-pricing-subscriptions D5, the
// analytics-api requirement "Analytics field names are stable while their rendered words
// differ"). The dashboard words changed (`unpriced` is painted `unknown`, the NULL-kind
// component `unclassified`); no field was renamed. Two guards, each able to fail:
//
//  1. COMPILE TIME: every named field is a `keyof` its surface's DTO, so renaming or removing
//     one fails the root typecheck (jest transpiles, so this file's type half is enforced by
//     `npm run typecheck`, which is why the gate runs it).
//  2. RUN TIME: the real summary producer emits every named field, and `includedRequests` is
//     the ONLY field the change added: the key set equals the previous one plus it.
//
// The other surfaces' producers are asserted against a real database where they already are:
// the listing's `billed` and the workload mix's `unpricedRequests` / `unpricedAttempts` in
// `test/analytics/analytics.e2e-spec.ts`, budget progress's `unpricedRows` in
// `test/budgets/budget-progress.e2e-spec.ts`.
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool } from 'pg';
import type { AvailableBudgetProgress } from '@polyrouter/shared';
import {
  userPrincipal,
  type AnalyticsRequestRow,
  type AnalyticsSummary,
  type WorkloadMixClass,
} from '@polyrouter/shared/server';
import { createAnalyticsAccessor } from '../database/analytics.queries';

/** The summary fields the spec names, each checked against the DTO at compile time. */
const SUMMARY_FIELDS = [
  'unpricedRequests',
  'unknownSpend',
  'subscriptionSpend',
  'subscriptionPricedRequests',
  'cashPricedRequests',
  'paidRequests',
  'freeRequests',
  'notBilledRequests',
] as const satisfies readonly (keyof AnalyticsSummary)[];

/** The request listing's field the spec names. */
const LISTING_FIELDS = ['billed'] as const satisfies readonly (keyof AnalyticsRequestRow)[];

/** The workload mix class row's fields. */
const WORKLOAD_FIELDS = [
  'unpricedRequests',
  'unpricedAttempts',
] as const satisfies readonly (keyof WorkloadMixClass)[];

/** Budget progress's provenance field (a `keyof` of its nested object). */
const PROGRESS_FIELDS = [
  'unpricedRows',
] as const satisfies readonly (keyof AvailableBudgetProgress['provenance'])[];

/** The summary's key set before this change, hand-listed: a rename or a removal shows up as a
 * difference against the producer, and an addition other than `includedRequests` does too. */
const SUMMARY_KEYS_BEFORE = [
  'spend',
  'requests',
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'successCount',
  'fallbackCount',
  'errorCount',
  'escalatedCount',
  'estimatedCount',
  'batchRequests',
  'freeRequests',
  'notBilledRequests',
  'paidRequests',
  'unpricedRequests',
  'subscriptionPricedRequests',
  'cashPricedRequests',
  'nativeFamilySpend',
  'cashSpend',
  'subscriptionSpend',
  'unknownSpend',
];

async function summaryKeys(): Promise<string[]> {
  const client = {
    query: (): Promise<{ rows: unknown[]; fields: unknown[] }> =>
      Promise.resolve({ rows: [], fields: [] }),
  };
  const db = drizzle(client as unknown as Pool);
  const result = await createAnalyticsAccessor(db).summary(userPrincipal('owner-1'), {
    from: new Date('2025-03-01T00:00:00.000Z'),
    to: new Date('2025-04-01T00:00:00.000Z'),
  });
  return Object.keys(result).sort();
}

describe('analytics wire names are unrenamed (stop-pricing-subscriptions D5)', () => {
  it('names every field once, on the surface that owns it', () => {
    // A guard against an emptied list (the `satisfies` above cannot see a deleted entry).
    expect(SUMMARY_FIELDS).toHaveLength(8);
    expect(LISTING_FIELDS).toEqual(['billed']);
    expect(WORKLOAD_FIELDS).toEqual(['unpricedRequests', 'unpricedAttempts']);
    expect(PROGRESS_FIELDS).toEqual(['unpricedRows']);
  });

  it('the summary producer still emits every named field', async () => {
    const keys = await summaryKeys();
    for (const field of SUMMARY_FIELDS) expect(keys).toContain(field);
  });

  it('includedRequests is the only summary field the change added', async () => {
    expect(await summaryKeys()).toEqual([...SUMMARY_KEYS_BEFORE, 'includedRequests'].sort());
  });
});
