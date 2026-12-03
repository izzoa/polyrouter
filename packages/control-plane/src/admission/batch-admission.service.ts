import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, type OnApplicationShutdown } from '@nestjs/common';
import {
  admissionProfileOf,
  type AdmissionDimension,
  type BatchAdapter,
  type BatchAdmissionProfile,
} from '@polyrouter/data-plane';
import { REDIS_CLIENT } from '@polyrouter/shared/server';
import { Redis } from 'ioredis';
import { BATCH_ADMISSION_RUNTIME, capOf, type AdmissionRuntime } from './admission.config';
import {
  BATCH_ADMISSION_FAMILY_OF,
  admissionFamilyOfHost,
  type AdmissionFamilyOf,
} from './admission.family';
import { ProxyMetrics, type BatchAdmissionOutcome } from '../observability/proxy-metrics';
import {
  ADMISSION_KEY_PREFIX,
  DIMENSION_LAYOUT,
  GAUGE_KEY_TTL_MS,
  HEAL_GRACE_MS,
  activeDimensions,
  amountOf,
  couldNeverFit,
  keyOf,
  keysOf,
  retryAfterOf,
  ttlOf,
  type AdmissionDimensionId,
} from './admission.rules';
import {
  HEAL_LUA,
  NOTE_LUA,
  RELEASE_LUA,
  RESERVE_LUA,
  healInvocation,
  noteInvocation,
  parseHealReply,
  parseReserveReply,
  releaseInvocation,
  reserveInvocation,
  type ExpectedHold,
  type ReserveEntry,
  type ScriptInvocation,
} from './admission.scripts';

/** A warning about one cause is logged at most once in this long: a Redis outage or an oversized
 * batch is a standing condition, not an event per request (the spend counter's `warnConn`). */
const WARN_WINDOW_MS = 30_000;

/** One bucket for everything that means "the counter cannot be reached": the connection's own
 * faults, an admission that went through without it and a call that could not be noted. An outage
 * is one standing condition, so it is one line in 30 seconds however many ways it shows (design
 * D6), and the line names the error class and never the message, a key or an address. */
const UNAVAILABLE_BUCKET = 'unavailable';

/**
 * How a hold ends (design D5).
 * - `unused`: the attempt was never made (a lost or refused claim, a budget refusal, a throw before
 *   the row exists). The job's gauge holds go AND its events leave the `creates` and `requests`
 *   windows, so the counters equal what they were before the attempt.
 * - `rejected`: the provider answered the create with a refusal. The gauge holds go; the window
 *   events STAY, because the provider may have counted the attempt and over-counting for at most
 *   one window is the safe side.
 * - `terminal`: the job reached a terminal status. The same as `rejected`.
 * An ambiguous create (a timeout, a network fault, a caller abort) calls nothing at all: the job
 * may exist upstream and its queue share is real.
 */
export type ReleaseMode = 'unused' | 'rejected' | 'terminal';

/** What the counter holds for one job, and the one way to end it. */
export interface AdmissionHold {
  readonly jobId: string;
  /** True when nothing was reserved (admission off, no profile, no cap set): its release does
   * nothing and makes no Redis call. */
  readonly inert: boolean;
  /** Ends the hold by the rule of `mode`. Best-effort and idempotent: a second call changes
   * nothing and a failure is logged by job id and error class only, never thrown. */
  release(mode: ReleaseMode): Promise<void>;
}

/**
 * Everything admission is told about a request: ids and integers, and the resolved profile. It is
 * never given the digest, the fingerprint, the tier key, the body, the credential or the
 * `custom_id` (invariant 8), so none of them can reach a Redis key or value.
 */
export interface AdmitInput {
  readonly ownerUserId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly jobId: string;
  readonly itemCount: number;
  readonly estimatedInputTokens: number;
  /** The resolved seam's profile; null when the family declares none (it is never gated). */
  readonly profile: BatchAdmissionProfile | null;
  /** The provider's display name, bounded by instance configuration: the `provider` LABEL of the
   * admission series and nothing else. It is never written to a key or a value and never logged. A
   * caller that has none leaves it out and the series carries {@link UNNAMED_PROVIDER}. */
  readonly providerName?: string;
}

/** The `provider` label of an admission series when the caller named none. */
export const UNNAMED_PROVIDER = '(unnamed)';

export type AdmitResult =
  | { readonly kind: 'admitted'; readonly hold: AdmissionHold }
  | {
      readonly kind: 'refused';
      /** The first dimension, in profile order, that could not admit. */
      readonly dimension: AdmissionDimensionId;
      /** `Retry-After`, in whole seconds (1 to 60). */
      readonly retryAfterS: number;
    };

/** The ids a release needs: the job's own owner, provider and model, nothing of the provider row. */
export interface ReleaseRef {
  readonly ownerUserId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly jobId: string;
}

/**
 * One non-terminal job as the heal reads it (design D5): ids and integers only, the shape of the
 * maintenance accessor `batchJobs.admissionHolds` (task 9.4). The heal reads nothing else of a row,
 * so no upstream id, digest, price or prompt-shaped value can reach it.
 */
export interface AdmissionHoldRow {
  readonly ownerUserId: string;
  readonly providerId: string;
  readonly modelId: string;
  /** The job id: the field of its hold in a gauge. */
  readonly id: string;
  readonly itemCount: number;
  readonly estimatedInputTokens: number;
}

/** The two things the heal reads of a provider row: its display name (the label of the `used`
 * gauge) and its endpoint (which maps to a family). */
export interface HealProvider {
  readonly name: string;
  readonly baseUrl: string | null;
}

/** An owner-scoped provider lookup (the poller's `providers.findById`), handed in so the admission
 * module imports no persistence port and no maintenance module. `null`: the row no longer exists. */
export type ProviderLookup = (
  ownerUserId: string,
  providerId: string,
) => Promise<HealProvider | null>;

export interface HealInput {
  /** Every non-terminal row. It must be COMPLETE: a hold no row in this list backs, older than the
   * grace, is removed as leaked, so a truncated read would drain the holds of the rows left out. */
  readonly rows: readonly AdmissionHoldRow[];
  readonly providerOf: ProviderLookup;
}

export interface HealIfDueInput {
  /** Reads the rows. Called at most once per heal, and never when admission is off or the heal is
   * not yet due, so an instance that does not heal reads no row. */
  readonly readRows: () => Promise<readonly AdmissionHoldRow[]>;
  readonly providerOf: ProviderLookup;
}

/** What `countCalls` needs to name the counter it adds to: the owner and the provider row. */
export interface CountedCallRef {
  readonly ownerUserId: string;
  readonly providerId: string;
}

const className = (err: unknown): string =>
  err instanceof Error ? err.constructor.name : 'unknown';

const idsOfKind = (kind: 'window' | 'gauge'): AdmissionDimensionId[] =>
  (Object.keys(DIMENSION_LAYOUT) as AdmissionDimensionId[]).filter(
    (id) => DIMENSION_LAYOUT[id].kind === kind,
  );
const GAUGE_IDS = idsOfKind('gauge');
const WINDOW_IDS = idsOfKind('window');

/** Whether a key under the admission prefix is a gauge (its dimension, the segment after the hash
 * tag, is one of the gauge dimensions). A window key and anything else is left alone. */
function isGaugeKey(key: string): boolean {
  const tagEnd = key.indexOf('}');
  if (tagEnd < 0) return false;
  const dimension = key.slice(tagEnd + 2).split(':', 1)[0];
  return GAUGE_IDS.some((id) => id === dimension);
}

/** What the `used` gauge reports for one provider's dimension: the amount held, summed over owners
 * (two owners may name a provider alike, and the label is the display name). */
interface UsedEntry {
  readonly provider: string;
  readonly dimension: AdmissionDimensionId;
  amount: number;
}
/** A `(provider, dimension)` pair as one map key. A NUL cannot occur in a display name. */
const usedKey = (provider: string, dimension: AdmissionDimensionId): string =>
  `${provider}\u0000${dimension}`;

/** Whether the gate can apply at all: it is on and at least one cap is set. */
function gateIsOn(runtime: AdmissionRuntime): boolean {
  return runtime.enabled && Object.values(runtime.caps).some((cap) => cap > 0);
}

/**
 * The batch admission gate (add-batch-admission-limits, Phase B, design D3 to D6): an optional
 * counter in Redis that lets an operator cap how much NEW batch work polyrouter hands to one
 * provider. `admit` checks every capped dimension of a request's profile and reserves it in ONE
 * atomic script (invariant 10); a refusal is a free, typed, retryable answer before any paid work
 * exists. It is an optimization in front of the provider's own limit, never a correctness guard.
 *
 * All commands run on a DEDICATED fail-fast connection (`enableOfflineQueue: false` plus a
 * `commandTimeout`), exactly as the spend counter's, so a slow or down Redis rejects at once
 * instead of stacking on the create path. It is built only when admission is on.
 */
@Injectable()
export class BatchAdmission implements OnApplicationShutdown {
  private readonly logger = new Logger(BatchAdmission.name);
  private readonly conn: Redis | null;
  private readonly lastWarnAt = new Map<string, number>();
  /** When this instance last started a heal; null until the first (which is due at once). */
  private lastHealAt: number | null = null;
  /** The `(provider, dimension)` labels the `used` gauge was last set for, so a label that has
   * nothing to report now can be set back to zero instead of keeping a stale figure. */
  private publishedUsed = new Map<string, UsedEntry>();

  /**
   * `familyOf` and `metrics` are optional and trailing, so a surface assembled without them (the
   * hand-wired e2e harnesses and unit fakes list their dependencies explicitly) behaves as it
   * does with the production defaults: the host rule, and no series.
   */
  constructor(
    @Inject(REDIS_CLIENT) redis: Redis,
    @Inject(BATCH_ADMISSION_RUNTIME) private readonly runtime: AdmissionRuntime,
    @Optional()
    @Inject(BATCH_ADMISSION_FAMILY_OF)
    private readonly familyOf: AdmissionFamilyOf = admissionFamilyOfHost,
    @Optional() private readonly metrics?: ProxyMetrics,
  ) {
    this.conn = runtime.enabled ? this.build(redis, runtime.redisTimeoutMs) : null;
  }

  private build(base: Redis, commandTimeout: number): Redis {
    const conn = base.duplicate({
      enableOfflineQueue: false,
      commandTimeout,
      maxRetriesPerRequest: 1,
    });
    // A fail-fast connection throws at the call site; an `error` event with no listener would
    // crash the process, and one that never connects would be silent, so both are logged (class
    // only, throttled).
    conn.on('error', (err) => this.warnConnection(err));
    if (conn.status === 'wait') void conn.connect().catch((err) => this.warnConnection(err));
    return conn;
  }

  private warnConnection(err: unknown): void {
    this.warnThrottled(
      UNAVAILABLE_BUCKET,
      `batch admission Redis connection fault: ${className(err)}`,
    );
  }

  /** Logs `message` unless `bucket` already logged in the last {@link WARN_WINDOW_MS}. */
  private warnThrottled(bucket: string, message: string): void {
    const now = Date.now();
    const last = this.lastWarnAt.get(bucket);
    if (last !== undefined && now - last < WARN_WINDOW_MS) return;
    this.lastWarnAt.set(bucket, now);
    this.logger.warn(message);
  }

  /** Resolves once the dedicated connection is usable (or the timeout lapses). The hot path never
   * calls this: `enableOfflineQueue: false` rejects a command sent before the socket is ready, so
   * this is for readiness checks and deterministic tests. Resolves false when admission is off. */
  async waitReady(timeoutMs = 2_000): Promise<boolean> {
    const conn = this.conn;
    if (conn === null) return false;
    if (conn.status === 'ready') return true;
    return new Promise<boolean>((resolve) => {
      const done = (v: boolean): void => {
        clearTimeout(t);
        conn.removeListener('ready', onReady);
        resolve(v);
      };
      const onReady = (): void => done(true);
      const t = setTimeout(() => done(false), timeoutMs);
      if (typeof t.unref === 'function') t.unref();
      conn.once('ready', onReady);
    });
  }

  /**
   * Admits a request or refuses it, reserving its amounts in one atomic step.
   *
   * It makes no Redis call, and returns an inert hold, when admission is off, the profile is
   * absent, or every dimension of the profile is off (a zero cap). Otherwise it reserves every
   * capped dimension or none: a refusal reports the first dimension, in profile order, that could
   * not admit, and writes nothing. A request whose own amount exceeds a gauge's whole cap is
   * admitted and held like any other, with a throttled warning that names the knob and nothing
   * else (design D3).
   *
   * It FAILS OPEN (design D6, invariants 1 and 11). When the counter cannot answer (a connection
   * fault, a command that outlasts `BATCH_ADMISSION_REDIS_TIMEOUT_MS`, a script error, a reply it
   * does not understand) the request is admitted exactly as it is without the gate, with an inert
   * hold whose release does nothing, counted as `unavailable`, and logged once in 30 seconds by
   * error class alone. A refusal never comes from an error path, and nothing here can throw. A
   * reserve whose reply was lost may still have written its hold: the job's row, if one follows,
   * releases it at its terminal status, and the heal removes it otherwise.
   */
  async admit(input: AdmitInput): Promise<AdmitResult> {
    const conn = this.conn;
    const profile = input.profile;
    if (conn === null || profile === null) return this.inert(input.jobId);
    try {
      const dimensions = activeDimensions(profile, this.runtime);
      if (dimensions.length === 0) return this.inert(input.jobId);
      return await this.reserve(conn, input, dimensions);
    } catch (err) {
      return this.unavailable(input, err);
    }
  }

  private async reserve(
    conn: Redis,
    input: AdmitInput,
    dimensions: readonly AdmissionDimension[],
  ): Promise<AdmitResult> {
    const entries = dimensions.map((d) => this.entryOf(d, input));
    const reply = parseReserveReply(
      await this.run(conn, RESERVE_LUA, reserveInvocation(input.jobId, entries)),
    );
    if (!reply.admitted) {
      const refused = dimensions[reply.index];
      if (refused === undefined) {
        throw new RangeError('admission reserve script named a dimension outside the request');
      }
      this.count(input, 'refused', refused.id);
      return {
        kind: 'refused',
        dimension: refused.id,
        retryAfterS: retryAfterOf(
          refused.kind === 'window'
            ? { kind: 'window', retryAfterMs: reply.retryAfterMs }
            : { kind: 'gauge' },
          this.runtime,
        ),
      };
    }
    dimensions.forEach((d, i) => {
      if (entries[i]?.oversize === true) {
        this.warnThrottled(
          `oversize:${d.knob}`,
          `batch admission: a request is larger than the whole cap of ${d.knob}; admitting it and leaving the provider to decide`,
        );
      }
    });
    this.count(input, 'admitted');
    return { kind: 'admitted', hold: this.holdFor(input) };
  }

  /**
   * Counts one admission decision (design D15), once: `admitted` and `refused` here, where the
   * counter answered, and `unavailable` where it could not. A decision the gate never made (it is
   * off, the family has no profile, or no cap is set, so the call returned an inert hold without
   * touching Redis) is not counted, so a provider that is not gated has no series. A refusal also
   * raises the refusals-by-dimension series. A counter is never allowed to turn a request that
   * was admitted into one that throws, or a refusal into an admission, so this swallows anything.
   */
  private count(
    input: AdmitInput,
    outcome: BatchAdmissionOutcome,
    dimension?: AdmissionDimensionId,
  ): void {
    try {
      const provider = input.providerName ?? UNNAMED_PROVIDER;
      this.metrics?.recordBatchAdmission(provider, outcome);
      if (dimension !== undefined) this.metrics?.recordBatchAdmissionRefusal(provider, dimension);
    } catch {
      // A metric is not part of the decision.
    }
  }

  /** The fail-open answer: admit with nothing held, count it, and say so once in a while. */
  private unavailable(input: AdmitInput, err: unknown): AdmitResult {
    this.count(input, 'unavailable');
    this.warnThrottled(
      UNAVAILABLE_BUCKET,
      `batch admission: the counter could not answer, admitting the request without it: error=${className(err)}`,
    );
    return this.inert(input.jobId);
  }

  private entryOf(d: AdmissionDimension, input: AdmitInput): ReserveEntry {
    const cap = capOf(this.runtime, d.knob);
    const amount = amountOf(d, input);
    return {
      key: keyOf(input.ownerUserId, input.providerId, d, input.modelId),
      kind: d.kind,
      cap,
      amount,
      windowMs: d.windowMs ?? 0,
      ttlMs: ttlOf(d),
      oversize: d.kind === 'gauge' && couldNeverFit(amount, cap),
    };
  }

  private run(conn: Redis, script: string, inv: ScriptInvocation): Promise<unknown> {
    return conn.eval(script, inv.numKeys, ...inv.keys, ...inv.argv);
  }

  private inert(jobId: string): AdmitResult {
    return {
      kind: 'admitted',
      hold: { jobId, inert: true, release: () => Promise.resolve() },
    };
  }

  private holdFor(ref: ReleaseRef): AdmissionHold {
    const ids: ReleaseRef = {
      ownerUserId: ref.ownerUserId,
      providerId: ref.providerId,
      modelId: ref.modelId,
      jobId: ref.jobId,
    };
    return {
      jobId: ids.jobId,
      inert: false,
      release: (mode) => this.releaseJob(ids, mode),
    };
  }

  /**
   * Ends a terminal job's gauge holds from the row alone (`finish()` holds nothing else). One
   * script removes the job id from every gauge key of its own owner, provider and model, so it
   * needs neither the provider row nor its family nor an adapter: a job whose provider was
   * deleted (`provider_missing`) is released the same way. Makes no Redis call when admission is
   * off or no cap is set at all (a hold made under an earlier setting ends by the heal or its 72
   * hour lifetime). Never throws.
   */
  async releaseTerminal(ref: ReleaseRef): Promise<void> {
    if (!gateIsOn(this.runtime)) return;
    await this.releaseJob(ref, 'terminal');
  }

  /** The one release path: the gauge keys of the job's own owner, provider and model, and the two
   * window keys when the attempt was never made. Best-effort: a failure is logged by job id and
   * error class only and never thrown, because a release runs after the transition that
   * caused it has committed and the heal is the guarantee, not the release (design D5). */
  private async releaseJob(ref: ReleaseRef, mode: ReleaseMode): Promise<void> {
    const conn = this.conn;
    if (conn === null) return;
    try {
      const keys = keysOf(ref.ownerUserId, ref.providerId, ref.modelId);
      const pick = (ids: readonly AdmissionDimensionId[]): string[] =>
        ids.flatMap((id) => {
          const key = keys[id];
          return key === undefined ? [] : [key];
        });
      const windowKeys = mode === 'unused' ? pick(WINDOW_IDS) : [];
      await this.run(conn, RELEASE_LUA, releaseInvocation(ref.jobId, pick(GAUGE_IDS), windowKeys));
    } catch (err) {
      this.logger.warn(`batch admission release failed: job=${ref.jobId} error=${className(err)}`);
    }
  }

  // -- The heal (design D5) ----------------------------------------------------------------------

  /**
   * Reconciles every gauge hold with the job rows, once, now: it ADDS a hold a non-terminal row has
   * and the gauge lacks (a Redis flush, a job that predates the gate), REMOVES a hold no row backs
   * once it is older than the grace, and recomputes each total, so a leak (a crash between reserve
   * and release, a missed terminal release, a deleted provider) lasts at most one heal interval
   * plus the grace. Window dimensions are never healed: they age out by themselves.
   *
   * Per owner and provider it looks the provider row up (`providerOf`, owner-scoped), maps it to a
   * family by its endpoint (no adapter is built, no credential decrypted) and merges each gauge
   * dimension that has a cap, in one script call per key. A `SCAN` then merges every other gauge key
   * with an empty expectation, so a key whose jobs have all ended, or whose provider row was
   * deleted, drains to zero and is deleted. The amounts held are published as
   * `polyrouter_batch_admission_used`.
   *
   * It does nothing when admission is off, and it NEVER throws: a failing `providerOf` or
   * connection logs the error class and ends the heal, and the next one repairs what this left.
   */
  async heal(input: HealInput): Promise<void> {
    const conn = this.conn;
    if (conn === null) return;
    try {
      await this.healKeys(conn, input);
    } catch (err) {
      this.warnThrottled('heal', `batch admission heal failed: error=${className(err)}`);
    }
  }

  /**
   * Heals when this instance has not for `BATCH_ADMISSION_HEAL_INTERVAL_MS` (the first call is due
   * at once): the method the bridged lane's maintenance step calls on every sweep. With admission
   * off it reads no row and touches no key. The rows are read only once the heal is due, through
   * `readRows`, so an instance between two heals costs nothing; a read that fails logs the error
   * class and ends the attempt like any other fault of the heal.
   */
  async healIfDue(input: HealIfDueInput): Promise<void> {
    if (this.conn === null) return;
    const now = Date.now();
    if (this.lastHealAt !== null && now - this.lastHealAt < this.runtime.healIntervalMs) return;
    this.lastHealAt = now;
    let rows: readonly AdmissionHoldRow[];
    try {
      rows = await input.readRows();
    } catch (err) {
      this.warnThrottled('heal', `batch admission heal failed: error=${className(err)}`);
      return;
    }
    await this.heal({ rows, providerOf: input.providerOf });
  }

  private async healKeys(conn: Redis, input: HealInput): Promise<void> {
    const groups = new Map<string, AdmissionHoldRow[]>();
    for (const row of input.rows) {
      const id = `${row.ownerUserId}\u0000${row.providerId}`;
      const group = groups.get(id);
      if (group === undefined) groups.set(id, [row]);
      else group.push(row);
    }

    const mentioned = new Set<string>();
    const used = new Map<string, UsedEntry>();
    for (const rows of groups.values()) {
      const first = rows[0];
      if (first === undefined) continue;
      const provider = await input.providerOf(first.ownerUserId, first.providerId);
      if (provider === null || provider.baseUrl === null) continue;
      const family = this.familyOf(provider.baseUrl);
      const profile = family === null ? null : admissionProfileOf(family);
      if (profile === null) continue;

      for (const d of activeDimensions(profile, this.runtime)) {
        if (d.kind !== 'gauge') continue;
        // One key per model for a per-model dimension, one for the provider row otherwise.
        const expectedByKey = new Map<string, ExpectedHold[]>();
        for (const row of rows) {
          const key = keyOf(row.ownerUserId, row.providerId, d, row.modelId);
          const hold: ExpectedHold = { jobId: row.id, amount: amountOf(d, row) };
          const holds = expectedByKey.get(key);
          if (holds === undefined) expectedByKey.set(key, [hold]);
          else holds.push(hold);
        }
        const label = usedKey(provider.name, d.id);
        let entry = used.get(label);
        if (entry === undefined) {
          entry = { provider: provider.name, dimension: d.id, amount: 0 };
          used.set(label, entry);
        }
        for (const [key, holds] of expectedByKey) {
          mentioned.add(key);
          entry.amount += (await this.merge(conn, key, holds)).total;
        }
      }
    }
    this.publishUsed(used);

    // Every gauge key no row mentioned drains: its jobs have all ended, its provider row is gone,
    // its model has no job left, or its cap was switched off since the holds were made.
    const visited = new Set<string>();
    let cursor = '0';
    do {
      const [next, keys] = await conn.scan(
        cursor,
        'MATCH',
        `${ADMISSION_KEY_PREFIX}*`,
        'COUNT',
        1000,
      );
      for (const key of keys) {
        if (mentioned.has(key) || visited.has(key) || !isGaugeKey(key)) continue;
        visited.add(key);
        await this.merge(conn, key, []);
      }
      cursor = next;
    } while (cursor !== '0');
  }

  private async merge(conn: Redis, key: string, holds: readonly ExpectedHold[]) {
    return parseHealReply(
      await this.run(conn, HEAL_LUA, healInvocation(key, holds, HEAL_GRACE_MS, GAUGE_KEY_TTL_MS)),
    );
  }

  /** Sets `polyrouter_batch_admission_used` for every label this heal reports, and back to zero for
   * every label an earlier heal reported and this one does not, so a provider that no longer holds
   * anything reads zero instead of its last figure. */
  private publishUsed(used: ReadonlyMap<string, UsedEntry>): void {
    const metrics = this.metrics;
    for (const { provider, dimension, amount } of used.values()) {
      metrics?.setBatchAdmissionUsed(provider, dimension, amount);
    }
    for (const [label, { provider, dimension }] of this.publishedUsed) {
      if (!used.has(label)) metrics?.setBatchAdmissionUsed(provider, dimension, 0);
    }
    this.publishedUsed = new Map(used);
  }

  // -- Counting every call (design D10) ----------------------------------------------------------

  /**
   * Wraps a batch seam so every call after the create is noted as one event on the provider's
   * `requests` window, for a family whose profile says every call counts (Anthropic: its limit is
   * requests a minute to ALL batch endpoints). It only RECORDS: a poll is never refused, delayed or
   * throttled, because a job already paid for must always be able to reach a terminal state.
   *
   * It returns the SAME seam object, wrapping nothing and making no Redis call, unless admission is
   * on, the seam's profile has `countsEveryCall` and its `requests` cap is set. Otherwise `status`,
   * `results`, `list` and `cancel` call the original first and then, fire and forget on the
   * fail-fast connection, add one event with a random nonce; a failure of that is logged once in
   * 30 seconds and swallowed, never awaited and never thrown. `submit` passes through uncounted (the
   * reserve already added its event) and every other member, `limits` included, is spread as it is.
   */
  countCalls(batch: BatchAdapter, ref: CountedCallRef): BatchAdapter {
    const conn = this.conn;
    if (conn === null) return batch;
    let counter: { readonly key: string; readonly windowMs: number; readonly ttlMs: number };
    try {
      const profile = batch.limits.admission;
      if (!profile.countsEveryCall) return batch;
      const requests = profile.dimensions.find((d) => d.id === 'requests' && d.kind === 'window');
      if (requests === undefined || capOf(this.runtime, requests.knob) <= 0) return batch;
      counter = {
        key: keyOf(ref.ownerUserId, ref.providerId, requests),
        windowMs: requests.windowMs ?? 0,
        ttlMs: ttlOf(requests),
      };
    } catch {
      // Counting is a courtesy to the next create: a seam it cannot read is left as it is.
      return batch;
    }
    const note = (): void => this.noteCall(conn, counter);
    return {
      ...batch,
      status: (id, ctx) => {
        const out = batch.status(id, ctx);
        note();
        return out;
      },
      results: (id, ctx) => {
        const out = batch.results(id, ctx);
        note();
        return out;
      },
      list: (ctx) => {
        const out = batch.list(ctx);
        note();
        return out;
      },
      cancel: (id, ctx) => {
        const out = batch.cancel(id, ctx);
        note();
        return out;
      },
    };
  }

  private noteCall(
    conn: Redis,
    counter: { readonly key: string; readonly windowMs: number; readonly ttlMs: number },
  ): void {
    const failed = (err: unknown): void =>
      this.warnThrottled(
        UNAVAILABLE_BUCKET,
        `batch admission: a provider call could not be counted: error=${className(err)}`,
      );
    try {
      void this.run(
        conn,
        NOTE_LUA,
        noteInvocation(counter.key, randomUUID(), counter.windowMs, counter.ttlMs),
      ).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  /** Closes the dedicated connection: QUIT lets a command already sent finish, and a connection
   * that cannot say it (down, or already closed) is dropped instead. */
  async onApplicationShutdown(): Promise<void> {
    const conn = this.conn;
    if (conn === null || conn.status === 'end') return;
    try {
      await conn.quit();
    } catch {
      try {
        conn.disconnect();
      } catch {
        /* already closed */
      }
    }
  }
}
