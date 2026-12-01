import { describe, expect, it } from 'vitest';
import { BATCH_JOB_CACHE_TTLS, BATCH_JOB_ERROR_KINDS } from '../src/batch-jobs';
import * as root from '../src';
import * as server from '../src/server';

/** The `batch_job.error_kind` vocabulary. The database CHECK is templated from this list, so
 * widening or narrowing it is a migration: pinned here so that is never an accident. */
describe('BATCH_JOB_ERROR_KINDS', () => {
  it('is the provider taxonomy mirror followed by the batch-only kinds', () => {
    expect([...BATCH_JOB_ERROR_KINDS]).toEqual([
      'auth',
      'permission',
      'rate_limit',
      'unavailable',
      'bad_request',
      'unknown_model',
      'insufficient_funds',
      'content_policy',
      'policy_block',
      'upstream_rejected',
      'oversized_response',
      'credential',
      'submit_lost',
      'submit_unresolved',
      'upstream_status_unknown',
      'provider_missing',
      // add-bridge-fallback: the bridge's deadline cancel.
      'bridge_deadline',
    ]);
  });
});

/** The `batch_job.cache_ttl` vocabulary (add-bridge-cache-policy). The database CHECK is
 * templated from it, so a change to the list is a migration. NULL is not a member: it means
 * the item carried no marker, or its seam declares no TTL lever. */
describe('BATCH_JOB_CACHE_TTLS', () => {
  it('is exactly the two lifetimes a submitted item can carry', () => {
    expect([...BATCH_JOB_CACHE_TTLS]).toEqual(['5m', '1h']);
  });

  it('is the one array both entry points export', () => {
    expect(root.BATCH_JOB_CACHE_TTLS).toBe(BATCH_JOB_CACHE_TTLS);
    expect(server.BATCH_JOB_CACHE_TTLS).toBe(BATCH_JOB_CACHE_TTLS);
  });
});
