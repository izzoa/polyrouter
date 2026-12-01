import { describe, expect, it } from 'vitest';
import { BATCH_JOB_ERROR_KINDS } from '../src/batch-jobs';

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
