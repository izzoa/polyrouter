import { describe, expect, it } from 'vitest';
import type { AvailableBudgetProgress } from '@polyrouter/shared';
import type { AnalyticsSummary, RequestRow, WorkloadMixClass } from './api';
import { DEFAULT_SUMMARY, buildRequestRows } from '../test/fakeClient';

// stop-pricing-subscriptions D5 / task 4.2: the analytics wire names did not change when the
// dashboard's words did (`unpriced` is painted `unknown`, the NULL-kind component
// `unclassified`). The SPA's types are hand-copied from the server's, so this holds the copy to
// the named fields in two ways, each able to fail:
//
//  1. COMPILE TIME (the root typecheck): every named field is a `keyof` its surface, so a
//     rename or removal in `api.ts` fails `satisfies`.
//  2. RUN TIME: the default fixture (the shape every view test mounts) carries every named
//     field, and `includedRequests` is the ONE summary field the change added.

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

const LISTING_FIELDS = [
  'billed',
  'priceSource',
  'providerKind',
] as const satisfies readonly (keyof RequestRow)[];

const WORKLOAD_FIELDS = [
  'unpricedRequests',
  'unpricedAttempts',
] as const satisfies readonly (keyof WorkloadMixClass)[];

const PROGRESS_FIELDS = [
  'unpricedRows',
] as const satisfies readonly (keyof AvailableBudgetProgress['provenance'])[];

/** The summary's keys before this change: the SPA type may add `includedRequests` and nothing else. */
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

describe('analytics wire names are unrenamed (stop-pricing-subscriptions D5)', () => {
  it('the summary fixture carries every named field and includedRequests is the only addition', () => {
    for (const field of SUMMARY_FIELDS) expect(DEFAULT_SUMMARY).toHaveProperty(field);
    expect(Object.keys(DEFAULT_SUMMARY).sort()).toEqual(
      [...SUMMARY_KEYS_BEFORE, 'includedRequests'].sort(),
    );
    expect(DEFAULT_SUMMARY.includedRequests).toBe(0);
  });

  it('the listing fixture carries the billed marker, the price source and the kind snapshot', () => {
    const [row] = buildRequestRows(1);
    for (const field of LISTING_FIELDS) expect(row).toHaveProperty(field);
  });

  it('names the workload and budget-progress fields on their own surfaces', () => {
    expect(WORKLOAD_FIELDS).toEqual(['unpricedRequests', 'unpricedAttempts']);
    expect(PROGRESS_FIELDS).toEqual(['unpricedRows']);
  });
});
