/**
 * The batch error taxonomy (add-batch-inference task 3.7): total by construction —
 * `BATCH_ERROR_MAP` is a `Record` over the closed kind union, so a kind without a
 * mapping does not compile. Every entry is a fixed message with a status that
 * carries the distinction into the Anthropic envelope (which renders no `code`).
 * Budget-exceeded (402) and enforcement-unavailable (503) reuse the proxy's own
 * constructors; a failed submit reuses the provider-error taxonomy.
 */
import { assertNever } from '@polyrouter/data-plane';
import { BATCH_ENDPOINTS, type BatchEndpoint } from '@polyrouter/shared';
import { BATCH_UNBOUNDED_MESSAGE, ProxyError } from '../proxy/proxy-errors';
import type { BridgeProtocol } from '../bridge/bridge.types';
import type { BudgetHit } from '../budgets/budget-service';

export type BatchErrorKind =
  | 'batch_not_supported'
  | 'batch_auto_not_allowed'
  | 'batch_too_large'
  | 'batch_item_invalid'
  | 'batch_invalid'
  | 'batch_unbounded'
  | 'batch_not_found'
  | 'batch_not_ready'
  | 'batch_results_expired'
  | 'batch_cancel_refused';

interface Mapped {
  readonly status: number;
  readonly message: string;
  readonly type: string;
}

export const BATCH_ERROR_MAP: Readonly<Record<BatchErrorKind, Mapped>> = {
  batch_not_supported: {
    status: 400,
    message: 'the resolved provider has no batch API (or batches are disabled)',
    type: 'invalid_request_error',
  },
  batch_auto_not_allowed: {
    status: 400,
    message: 'a batch must name an explicit model or tier; "auto" is not accepted',
    type: 'invalid_request_error',
  },
  batch_too_large: {
    status: 413,
    message: 'batch exceeds the configured item or byte bound',
    type: 'invalid_request_error',
  },
  batch_item_invalid: {
    status: 400,
    message: 'invalid batch item',
    type: 'invalid_request_error',
  },
  batch_invalid: {
    status: 400,
    message: 'invalid batch submission',
    type: 'invalid_request_error',
  },
  batch_unbounded: {
    status: 400,
    // Declared in `proxy-errors.ts`, which the batch bridge's mapping also reads, so the two
    // surfaces share one message (add-batch-bridge).
    message: BATCH_UNBOUNDED_MESSAGE,
    type: 'invalid_request_error',
  },
  batch_not_found: {
    status: 404,
    message: 'batch not found',
    type: 'invalid_request_error',
  },
  batch_not_ready: {
    status: 409,
    message: 'batch results are not ready',
    type: 'invalid_request_error',
  },
  batch_results_expired: {
    status: 410,
    message: 'batch results are no longer available upstream',
    type: 'invalid_request_error',
  },
  // A cancel the provider refuses (OpenRouter answers 403 where an organization has batch
  // cancellation off; fix-openrouter-batch-visibility-lag D9). Its own kind, not
  // `upstream_permission` ("model or region"), because the cause is the account's setting, and
  // `permission_error` stays its type. The Anthropic envelope drops `code`, so the status and
  // message must be unique among the 403 kinds: the surface spec pins that. The message names no
  // provider, model, tier or job, and says what the owner needs to know: the batch keeps running
  // and what it completes is still charged.
  batch_cancel_refused: {
    status: 403,
    message:
      'the provider does not allow this batch to be cancelled for this account; it keeps running and anything it completes is still charged',
    type: 'permission_error',
  },
};

/** ASCII control characters and DEL — built from code points so the source
 * itself carries none. */
const CONTROL_CHARS = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`,
  'g',
);

/** A client-authored `custom_id` echoed back to its author only: bounded and
 * stripped of control characters so it can never break the envelope. */
export function safeCustomId(id: string): string {
  const cleaned = id.replace(CONTROL_CHARS, '?');
  return cleaned.length > 128 ? `${cleaned.slice(0, 125)}...` : cleaned;
}

/** Build the ProxyError for a batch kind; `detail` names the rule (and, for an
 * item error, the offending `custom_id`). */
export function batchError(kind: BatchErrorKind, detail?: string): ProxyError {
  const m = BATCH_ERROR_MAP[kind];
  const message = detail !== undefined ? `${m.message}: ${detail}` : m.message;
  return new ProxyError(m.status, message, m.type, kind);
}

export function batchItemError(customId: string | null, rule: string): ProxyError {
  const who = customId === null ? 'an item without a custom_id' : `"${safeCustomId(customId)}"`;
  return batchError('batch_item_invalid', `${who} ${rule}`);
}

/** The block-budget rejection for a submission — names the budget, its reset,
 * AND the ceiling that did not fit (the synchronous 402 names the first two). */
export function batchBudgetBlocked(hit: BudgetHit, ceilingMicros: number): ProxyError {
  const ceiling = (ceilingMicros / 1_000_000).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return new ProxyError(
    402,
    `budget exceeded: ${hit.budget.name} (resets ${hit.resetAt.toISOString()}; batch ceiling $${ceiling})`,
    'invalid_request_error',
    'budget_exceeded',
  );
}

/** The client protocol a batch's `endpoint` implies — the envelope for every
 * failure raised AFTER the endpoint is known (D22). */
export function protocolForEndpoint(endpoint: string): BridgeProtocol {
  // A stored row types this as text; a value that is no batch endpoint keeps the OpenAI envelope.
  const known: BatchEndpoint | undefined = BATCH_ENDPOINTS.find((e) => e === endpoint);
  if (known === undefined) return 'openai';
  switch (known) {
    case '/v1/chat/completions':
      return 'openai';
    case '/v1/messages':
      return 'anthropic';
    default:
      return assertNever(known);
  }
}
