// The contract between the inference proxy and the batch bridge (add-batch-bridge, design D3).
//
// The proxy never imports the bridge's implementation. It is handed a `BridgeHook` per call
// (an optional trailing argument, NOT a constructor dependency, so the hand-wired proxy
// harnesses stay valid) and, at the branch point, throws a typed `BridgeRequired` whose payload
// is a `BridgeHandoff`. `proxy-http` catches it and gives the bridge the attempt, with a
// `HoldControl` for the two things only the HTTP layer can do: cancel the pending early commit
// and set the response header that names the caller's job.
import {
  assertNever,
  type NormalizedRequest,
  type RouteEntry,
  type RouteTier,
} from '@polyrouter/data-plane';
import type { BatchJobRow, Principal } from '@polyrouter/shared/server';
import type { ClientProtocol } from '../proxy/proxy-errors';
import type { StreamKeepaliveConfig } from '../proxy/proxy.config';
import type { MatchDecision } from './retry-rule';

/** The response header that names the caller's own job on every bridged answer given while the
 * attempt is bound to a committed job row (design D13, D16). Its value is a server-generated
 * job id: readable only through that agent's own `GET /v1/batches/:id`. */
export const BRIDGE_BATCH_ID_HEADER = 'x-polyrouter-batch-id';
/** Response header: the id of the request's `request_log` row (add-request-id-echo-and-tag).
 * Never set on a bridged answer, whose join key is the batch id. */
export const REQUEST_ID_HEADER = 'x-polyrouter-request-id';
/** Request header: the client's own label for the request (add-request-id-echo-and-tag).
 * Defined in shared, where the resolver and rule writes exclude it from routing. */
export { CLIENT_TAG_HEADER } from '@polyrouter/shared/server';

/** The client wires the bridge serves. Responses is not one (add-responses-endpoint), so the
 * bridge cannot be handed it. */
export type BridgeProtocol = Exclude<ClientProtocol, 'openai_responses'>;

/** The request's protocol as the bridge knows it, or null when the bridge does not serve it. */
export function bridgeProtocolOf(protocol: ClientProtocol): BridgeProtocol | null {
  switch (protocol) {
    case 'openai':
    case 'anthropic':
      return protocol;
    case 'openai_responses':
      return null;
    default:
      return assertNever(protocol);
  }
}

/** A request's headers as Node parses them. */
export type BridgeRequestHeaders = NodeJS.Dict<string | string[]>;

/** What a lookup hit that is NOT new work means: attach to a running job, or deliver a result
 * or failure the claim still owes (the rule's `attach`, `deliver` and `redeliver`). */
export type AttachDecision = Exclude<MatchDecision<BatchJobRow>, { readonly action: 'newWork' }>;

export interface BridgeLookupInput {
  readonly principal: Principal;
  /** The agent the key resolved to. A session-plane caller has none and never reaches a lookup. */
  readonly agentId: string;
  /** The tier key the request's `model` field named. */
  readonly tierKey: string;
  readonly protocol: BridgeProtocol;
  /** The parsed client body, exactly as the client sent it: the fingerprint's input. */
  readonly wireBody: unknown;
  readonly headers: BridgeRequestHeaders;
}

/** The lookup's answer after the retry rule has read the matched rows (design D6). */
export type BridgeLookupResult =
  /** An open claim answers this request: wait on it, deliver it, or redeliver it. */
  | { readonly kind: 'attach'; readonly decision: AttachDecision }
  /** Nothing answers it: it is new work, in this slot, where the tier is eligible for it. */
  | { readonly kind: 'miss'; readonly slot: number };

/** What `ProxyService` is given per call to reach the bridge. */
export interface BridgeHook {
  /**
   * Whether the lookup runs for this tier at all (design D3, D7): the tier is stored `bridge`
   * with a wholly reserved STORED chain, or its drain hint is still ahead of `now` (an open
   * claim may still answer). Pure: no I/O, so a request that reaches no bridge-active tier
   * pays nothing.
   */
  isActive(tier: RouteTier, entries: readonly RouteEntry[], now: Date): boolean;
  /** The owner-scoped claim lookup and the retry rule. Failures carry no digest (task 4.3). */
  lookup(input: BridgeLookupInput): Promise<BridgeLookupResult>;
}

/** Thrown by the proxy at the branch point, carried by `BridgeRequired.payload`. */
export type BridgeHandoff =
  | {
      readonly kind: 'attach';
      readonly tier: RouteTier;
      /** The row the request attaches to, its turn's newest job: the decision's row, for the callers
       * that need only it. The waiter is bound to its TURN (add-bridge-fallback D7). */
      readonly job: BatchJobRow;
      readonly decision: AttachDecision;
      /** The client's request in the IR with its wire length (add-bridge-fallback D5), set where
       * the proxy had parsed it, so the waiter can hop. The budget-refusal probe attaches before
       * parsing and sets neither: its waiter waits and delivers, but cannot hop. */
      readonly request?: NormalizedRequest;
      readonly chars?: number;
    }
  | {
      readonly kind: 'claim';
      readonly tier: RouteTier;
      /** The tier's STORED chain, the one eligibility was decided from. */
      readonly entries: readonly RouteEntry[];
      readonly protocol: BridgeProtocol;
      readonly wireBody: unknown;
      /** The client's request in the `Normalized*` IR, which the proxy already parsed. */
      readonly request: NormalizedRequest;
      /** The wire body's length: the `chars/4` input of the batch ceiling. */
      readonly chars: number;
      /** The slot the claim takes when the retry rule found a hit that is new work. */
      readonly slot: number;
    };

/**
 * The things only the HTTP layer can do or know for a held attempt (design D3, D11, D13). The
 * waiter's binding, not an error constructor, decides which answers carry the caller's job id.
 */
export interface HoldControl {
  /** Whether the response's headers have already gone out: the early commit fired before the
   * bridge decided (design D11), so a pre-header hold is no longer possible. The buffered path
   * has no early commit and answers false until it writes its one response. */
  headersSent(): boolean;
  /** Clears the pending early-commit timer when it has not fired. True only when it did. The
   * buffered path has no early commit and always answers false. */
  cancelEarlyCommit(): boolean;
  /** Sets (or, with `null`, removes) `x-polyrouter-batch-id` on the response, only while its
   * headers are unsent. True only when it did. */
  setBatchIdHeader(jobId: string | null): boolean;
  /**
   * Runs `callback` once, when the response this attempt is answered with has been written in
   * full (the response's `finish` event): a delivered result, a stream's last frame, a redelivered
   * error (design D6, D13). Never when the connection is cut mid-write, so a delivery the client
   * did not receive is not stamped. Registered before the answer is written; the callback must not
   * throw and must not await the response.
   */
  onFinish(callback: () => void): void;
}

/** One bridged attempt, as the HTTP layer saw it. */
export interface BridgeRequestContext {
  readonly principal: Principal;
  readonly agentId: string;
  /** The owner's attestation for the agent's client, from the guard's record (D2). */
  readonly bridgeReady: boolean;
  readonly protocol: BridgeProtocol;
  readonly headers: BridgeRequestHeaders;
  readonly wireBody: unknown;
  /** Aborts when the client disconnects or a shutdown drain aborts the stream. */
  readonly signal: AbortSignal;
  /** When the request arrived: every hold bound is measured from here (D11). */
  readonly arrivedAt: Date;
  /**
   * The stream keepalive knobs the hold rule reads (`PROXY_STREAM_HEARTBEAT_MS`,
   * `PROXY_STREAM_EARLY_COMMIT_MS`). Passed by the HTTP layer, which owns them, because the
   * bridge cannot import the proxy's runtime without a cycle. Absent reads as both disabled, so
   * a stream is then given the pre-header hold, the one that never depends on a preamble.
   */
  readonly keepalive?: Pick<StreamKeepaliveConfig, 'heartbeatMs' | 'earlyCommitMs'>;
}
