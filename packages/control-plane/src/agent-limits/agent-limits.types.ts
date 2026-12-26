/** An agent's admission limits as the agent-key guard attaches them
 * (add-agent-rate-and-concurrency-caps). NULL = no limit. */
export interface AgentLimits {
  readonly maxRequestsPerMinute: number | null;
  readonly maxConcurrent: number | null;
}

export type AgentLimitKind = 'rate' | 'concurrency';

export type Admission =
  /** `release` returns the concurrency slot (and stops its renewal); safe to call twice. */
  | { readonly outcome: 'admitted'; release(): void }
  | { readonly outcome: 'refused'; readonly kind: AgentLimitKind; readonly retryAfterS: number }
  /** Redis could not answer: the request is admitted uncounted (fail open). */
  | { readonly outcome: 'faulted' };
