/**
 * #10-local terminal-error SSE frames. #5's `streamSerialize` cannot carry a
 * safe terminal error (OpenAI drops IR error events; Anthropic forwards the raw
 * upstream message), so the commit-gated coordinator emits these instead — a
 * FIXED, sanitized message in the client's own streaming-error shape. #5 stays
 * unmodified. The upstream terminator ([DONE] / message_stop) is never reached
 * on the error path, so this replaces it.
 */
import type { ProviderErrorKind } from '../providers/errors';
import { assertNever, formatSseData, formatSseEvent, type Protocol } from './translate';

/** The `code` a committed Responses failure carries: the same one the control plane's
 * HTTP mapping gives the kind (`error-taxonomy-surface.spec.ts` pins the two equal). */
const RESPONSES_ERROR_CODE: Readonly<Record<ProviderErrorKind, string>> = {
  auth: 'upstream_auth',
  rate_limit: 'rate_limited',
  unavailable: 'upstream_unavailable',
  credential: 'upstream_credential',
  bad_request: 'bad_request',
  oversized_response: 'upstream_oversized',
  permission: 'upstream_permission',
  insufficient_funds: 'upstream_credits',
  content_policy: 'content_filter',
  policy_block: 'policy_block',
  upstream_rejected: 'upstream_rejected',
  unknown_model: 'model_not_found',
  quota_exhausted: 'plan_quota_exhausted',
  risk_control: 'plan_risk_control',
  plan_entitlement: 'plan_entitlement',
  plan_inactive: 'plan_inactive',
};

export function terminalErrorFrame(
  protocol: Protocol,
  message: string,
  kind?: ProviderErrorKind,
): string {
  switch (protocol) {
    case 'openai':
      // OpenAI clients treat a `data: {"error":…}` frame as a stream error; close with [DONE].
      return (
        formatSseData({ error: { message, type: 'upstream_error', code: null } }) +
        'data: [DONE]\n\n'
      );
    case 'anthropic':
      // Anthropic ends the stream on an `error` event (no message_stop needed).
      return formatSseEvent('error', { type: 'error', error: { type: 'api_error', message } });
    case 'openai_responses':
      // One `error` event and no [DONE]. No `sequence_number`: the core has no counter.
      return formatSseEvent('error', {
        type: 'error',
        code: kind === undefined ? 'upstream_error' : RESPONSES_ERROR_CODE[kind],
        message,
        param: null,
      });
    default:
      return assertNever(protocol);
  }
}
