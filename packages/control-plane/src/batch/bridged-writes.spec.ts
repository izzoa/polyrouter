// add-batch-bridge task 8.1: the values a write to a bridged row is brought within before the
// statement, so a constraint violation (whose server-log detail would print the row, digest
// included) is never a way the system behaves (design D5).
import { BATCH_JOB_ERROR_KINDS } from '@polyrouter/shared';
import { bridgedErrorKind, clampBridgedCounts } from './bridged-writes';

describe('clampBridgedCounts', () => {
  it('leaves counts inside the CHECK alone', () => {
    expect(clampBridgedCounts({ completed: 1, failed: 0 }, 1)).toEqual({ completed: 1, failed: 0 });
    expect(clampBridgedCounts({ completed: 0, failed: 1 }, 1)).toEqual({ completed: 0, failed: 1 });
    expect(clampBridgedCounts({ completed: 0, failed: 0 }, 1)).toEqual({ completed: 0, failed: 0 });
    expect(clampBridgedCounts({ completed: 3, failed: 2 }, 5)).toEqual({ completed: 3, failed: 2 });
  });

  it('cuts an upstream that reports more than the job holds: completed 2, failed 1 on one item', () => {
    // `completed + failed <= item_count`: the successes win and the surplus failures are dropped.
    expect(clampBridgedCounts({ completed: 2, failed: 1 }, 1)).toEqual({ completed: 1, failed: 0 });
    expect(clampBridgedCounts({ completed: 0, failed: 2 }, 1)).toEqual({ completed: 0, failed: 1 });
    expect(clampBridgedCounts({ completed: 1, failed: 1 }, 1)).toEqual({ completed: 1, failed: 0 });
  });

  it('always satisfies batch_job_counts_bounded, for any numbers the upstream reports', () => {
    const reported = [-5, -1, 0, 0.5, 1, 1.9, 2, 7, 1e9, Number.NaN, Infinity, -Infinity];
    for (const itemCount of [1, 2, 10]) {
      for (const completed of reported) {
        for (const failed of reported) {
          const out = clampBridgedCounts({ completed, failed }, itemCount);
          expect(Number.isInteger(out.completed)).toBe(true);
          expect(Number.isInteger(out.failed)).toBe(true);
          expect(out.completed).toBeGreaterThanOrEqual(0);
          expect(out.failed).toBeGreaterThanOrEqual(0);
          expect(out.completed + out.failed).toBeLessThanOrEqual(itemCount);
        }
      }
    }
  });
});

describe('bridgedErrorKind', () => {
  it('passes every kind the CHECK allows and drops anything else', () => {
    for (const kind of BATCH_JOB_ERROR_KINDS) expect(bridgedErrorKind(kind)).toBe(kind);
    expect(bridgedErrorKind('quota_exhausted')).toBeNull();
    expect(bridgedErrorKind('')).toBeNull();
    expect(bridgedErrorKind(null)).toBeNull();
  });
});
