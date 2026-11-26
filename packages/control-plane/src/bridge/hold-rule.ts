import { INTERMEDIARY_REAP_FLOOR_MS } from '../intermediary';
import {
  BRIDGE_HOLD_HEADER,
  STAINLESS_READ_TIMEOUT_HEADER,
  STAINLESS_TIMEOUT_HEADER,
  declaredMs,
  isClaudeCode,
  type RequestHeaders,
} from './client-signals';

// How long, and in what way, a bridged attempt waits for its job (add-batch-bridge, design
// D11). PURE: the request's facts in, a decision out; the caller owns the timers, the clock and
// the response. The rule never refuses a request: every input has an answer.

/**
 * The four ways an attempt can wait:
 *
 * - `buffered`: a non-streaming request. Nothing is sent before the result or the bound's
 *   pre-header `429 batch_pending`.
 * - `stream_short`: a stream held like a buffered request, with the pending early commit
 *   cancelled so no header goes out: the same pre-header `429` at the bound.
 * - `stream_long`: a stream that sends only the transport preamble (the early commit's `200`
 *   and SSE headers, then comment keepalives) until the result, the client's cut or a drain
 *   release. A bound ends it in one in-stream `batch_pending` error frame.
 * - `poll`: a pre-header hold whose bound is 0, so the attempt is answered `429` at once after
 *   its claim or attach.
 */
export type HoldKind = 'buffered' | 'stream_short' | 'stream_long' | 'poll';

/** The instance's knobs the rule reads. */
export interface HoldKnobs {
  /** `BRIDGE_NONSTREAM_HOLD_MS`: the longest pre-header hold (boot-validated below the reap
   * floor). */
  readonly nonstreamHoldMs: number;
  /** `PROXY_STREAM_EARLY_COMMIT_MS`: 0 disables the early commit. */
  readonly earlyCommitMs: number;
  /** `PROXY_STREAM_HEARTBEAT_MS`: 0 disables the comment keepalives. */
  readonly heartbeatMs: number;
}

export interface HoldInput {
  /** The client asked for a streamed response. */
  readonly stream: boolean;
  readonly headers: RequestHeaders;
  readonly knobs: HoldKnobs;
  /** The early commit's `200` and SSE headers have already been written. */
  readonly earlyCommitFired: boolean;
  /** The instant the request arrived: every bound is measured from it. */
  readonly arrivedAt: Date;
}

export interface HoldDecision {
  readonly kind: HoldKind;
  /** The hold's bound in milliseconds from arrival; null only for a `stream_long` hold nothing
   * bounds (it ends with the result, a client cut or a drain release). A `stream_long` hold with
   * a bound ends in one in-stream `batch_pending` frame. */
  readonly boundMs: number | null;
  /** `arrivedAt + boundMs`; null exactly when `boundMs` is. */
  readonly boundAt: Date | null;
  /** The pending early commit must be cancelled: the attempt answers before any header. */
  readonly cancelEarlyCommit: boolean;
}

/** What a Stainless SDK's per-attempt deadline leaves for the hold: the deadline less this much,
 * so the answer lands inside the client's own timeout. */
export const STAINLESS_DEADLINE_MARGIN_MS = 10_000;

/**
 * The pre-header bound, from arrival: the least of `BRIDGE_NONSTREAM_HOLD_MS`, each
 * `x-stainless-timeout` and `x-stainless-read-timeout` present less 10 s, and a declared
 * `x-polyrouter-bridge-hold`, never below 0. A declared hold is clamped to the knob, never
 * compared with it.
 */
function preHeaderBoundMs(headers: RequestHeaders, knobs: HoldKnobs): number {
  const candidates = [knobs.nonstreamHoldMs];
  for (const name of [STAINLESS_TIMEOUT_HEADER, STAINLESS_READ_TIMEOUT_HEADER]) {
    const deadline = declaredMs(headers, name);
    if (deadline !== null) candidates.push(deadline - STAINLESS_DEADLINE_MARGIN_MS);
  }
  const declared = declaredMs(headers, BRIDGE_HOLD_HEADER);
  if (declared !== null) candidates.push(declared);
  return Math.max(0, Math.min(...candidates));
}

/**
 * Chooses the hold, first match winning (design D11):
 *
 * 1. A non-streaming request: pre-header.
 * 2. A stream while either keepalive knob is 0: pre-header, early commit cancelled, because
 *    without the preamble a bridged stream would be an unbounded silent hold or a committed
 *    `200` an intermediary would reap.
 * 3. A stream that declares `x-polyrouter-bridge-hold` below the 60 s reap floor, or that
 *    declares none and is Claude Code: pre-header, early commit cancelled. The declared value
 *    is compared only with the floor, never with `BRIDGE_NONSTREAM_HOLD_MS`, so a recipe's
 *    `x-polyrouter-bridge-hold: 50` means the same on every instance.
 * 4. Every other stream: the long hold, bounded in-stream at a declared value of 60 s or more.
 *
 * An early commit that has already fired leaves no pre-header hold to give: the stream gets the
 * long hold bounded in-stream at the pre-header bound. A malformed, empty or negative value of
 * any of the three headers is ignored as absent.
 */
export function chooseHold(input: HoldInput): HoldDecision {
  const { stream, headers, knobs, arrivedAt } = input;
  const at = (boundMs: number | null): Date | null =>
    boundMs === null ? null : new Date(arrivedAt.getTime() + boundMs);

  const preHeader = (cancelEarlyCommit: boolean): HoldDecision => {
    const boundMs = preHeaderBoundMs(headers, knobs);
    if (input.earlyCommitFired && stream) {
      return { kind: 'stream_long', boundMs, boundAt: at(boundMs), cancelEarlyCommit: false };
    }
    const kind: HoldKind = boundMs === 0 ? 'poll' : stream ? 'stream_short' : 'buffered';
    return { kind, boundMs, boundAt: at(boundMs), cancelEarlyCommit };
  };

  if (!stream) return preHeader(false);
  if (knobs.earlyCommitMs === 0 || knobs.heartbeatMs === 0) return preHeader(true);

  const declared = declaredMs(headers, BRIDGE_HOLD_HEADER);
  if (declared !== null ? declared < INTERMEDIARY_REAP_FLOOR_MS : isClaudeCode(headers)) {
    return preHeader(true);
  }

  // The long hold: only a declared value (here, necessarily at or above the floor) bounds it.
  const boundMs = declared;
  return { kind: 'stream_long', boundMs, boundAt: at(boundMs), cancelEarlyCommit: false };
}
