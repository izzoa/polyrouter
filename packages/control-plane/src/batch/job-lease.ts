import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

// A short per-job Redis lease (add-batch-bridge, design D12): at most one advance of a bridged
// job runs at a time across instances and overlapping occurrences. Two lanes can reach the same
// job (the bridged lane, and the main sweep's backstop), and so can two instances; the
// per-process `inFlight` set guards only one process.
//
// `SET key token PX ttl NX` takes it; a compare-and-delete releases it, so a holder whose lease
// already expired can never delete its successor's. The key is hash-tagged on the job id
// (`{id}`), so it maps to one Redis Cluster slot like every other key of this application.
//
// FAILS CLOSED: a Redis that cannot answer means no lease, and the job is skipped this
// occurrence, because an advance that cannot prove it is the only one could double-settle. The
// next occurrence tries again.

/** The longest an advance may keep a job before another holder may take it. An advance is a
 * status read and, at the end, one settlement of a one-item job: seconds. The ceiling only
 * bounds how long a crashed holder blocks its job. */
export const JOB_LEASE_TTL_MS = 60_000;

const RELEASE_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`;

/** The lease's Redis key for a job. */
export const jobLeaseKey = (jobId: string): string => `batch:bridge:lease:{${jobId}}`;

/** The marker that a job's deadline cancel has been counted (add-bridge-fallback D15). */
export const deadlineCountedKey = (jobId: string): string =>
  `batch:bridge:deadline-counted:{${jobId}}`;

/**
 * The marker that the poller's cancel for a job was refused (fix-openrouter-batch-visibility-lag
 * D8): set `NX` with `CANCEL_REFUSED_PAUSE_MS` when the seam reports a refusal, checked before every
 * poller cancel. It holds the job id only (invariants 8 and 10); an owner's cancel never reads it.
 * Hash-tagged on the job id like the keys above, so it maps to one Redis Cluster slot.
 */
export const cancelRefusedKey = (jobId: string): string => `batch:bridge:cancel-refused:{${jobId}}`;

/** How long a refused poller cancel is not re-sent: long enough that a job polled every 10 or 15
 * seconds costs about one refused call per 15 minutes instead of one per poll, short enough that an
 * organization that switches batch cancellation on is used within a quarter of an hour. */
export const CANCEL_REFUSED_PAUSE_MS = 15 * 60_000;

/** A lease held on one job: hand it back with `release()`. */
export interface JobLease {
  release(): Promise<void>;
}

export class JobLeases {
  constructor(
    private readonly redis: Pick<Redis, 'set' | 'eval'>,
    private readonly ttlMs: number = JOB_LEASE_TTL_MS,
  ) {}

  /** The lease on `jobId`, or null when another holder has it or Redis cannot say. Never throws. */
  async acquire(jobId: string): Promise<JobLease | null> {
    const key = jobLeaseKey(jobId);
    const token = randomUUID();
    try {
      const got = await this.redis.set(key, token, 'PX', this.ttlMs, 'NX');
      if (got !== 'OK') return null;
    } catch {
      return null;
    }
    return {
      release: async () => {
        try {
          await this.redis.eval(RELEASE_LUA, 1, key, token);
        } catch {
          // An unreleased lease expires on its own; the next occurrence waits out the TTL at worst.
        }
      },
    };
  }
}
