import { createHash } from 'node:crypto';

/** The event types the notification service fans out (#15a). `budget_*` producers
 * are #16; `provider_down`/`request_failures_spike`/`weekly_spend_summary` are
 * #15b — the types + subscription plumbing live here so those changes just call
 * `emit`. Only `test` is produced in #15a (via test-send). */
export type EventType =
  | 'budget_alert'
  | 'budget_block'
  | 'provider_down'
  | 'request_failures_spike'
  | 'weekly_spend_summary'
  | 'batch_stalled'
  | 'bridge_failed'
  | 'bridge_cache_below_breakeven'
  | 'agent_silent'
  | 'agent_failures_spike'
  | 'test';

export const EVENT_TYPES: readonly EventType[] = [
  'budget_alert',
  'budget_block',
  'provider_down',
  'request_failures_spike',
  'weekly_spend_summary',
  'batch_stalled',
  'bridge_failed',
  'bridge_cache_below_breakeven',
  'agent_silent',
  'agent_failures_spike',
  'test',
];

/** Scope identifies the owner (whose channels receive it) + optional
 * discriminators. `lifecycleId` (a budget period, a provider incident, a summary
 * week) distinguishes distinct lifecycles so dedup doesn't merge them. */
export interface EventScope {
  readonly ownerUserId: string;
  readonly providerId?: string;
  readonly agentId?: string;
  readonly limitId?: string;
  readonly lifecycleId?: string;
}

/**
 * A structured event. `fields` is **non-secret operator-facing display metadata**
 * (a producer contract — no URLs, tokens, or raw errors); the worker renders the
 * human title/body from it. Never carries a credential.
 */
export interface NotificationEvent {
  readonly type: EventType;
  readonly scope: EventScope;
  readonly fields: Readonly<Record<string, string | number | boolean>>;
  /** Optional per-event channel allow-list (#16 §5 `notify_channel_ids`): when
   * present, fan-out targets only these channel ids (intersected with the owner's
   * enabled + subscribed channels). Absent ⇒ all subscribed channels, as before. */
  readonly channelIds?: readonly string[];
}

/** Canonical, collision-safe scope serialization for dedup. */
export function scopeKey(event: NotificationEvent): string {
  const s = event.scope;
  return [
    event.type,
    s.ownerUserId,
    s.providerId ?? '',
    s.agentId ?? '',
    s.limitId ?? '',
    s.lifecycleId ?? '',
  ].join('|');
}

/** Opaque dedup id (no `:` — BullMQ reserves it) from the scope key. */
export function dedupId(event: NotificationEvent): string {
  return `dd${createHash('sha256').update(scopeKey(event)).digest('hex').slice(0, 32)}`;
}

/** Opaque per-channel delivery id, bucketed to the fan-out timestamp so a
 * retry crossing a window boundary can't mint fresh ids. */
export function deliveryId(
  event: NotificationEvent,
  channelId: string,
  windowBucket: number,
): string {
  return `dl${createHash('sha256')
    .update(`${scopeKey(event)}|${channelId}|${windowBucket}`)
    .digest('hex')
    .slice(0, 32)}`;
}

/** Anti-spam window per type (ms). 0 = no dedup (test). Producers set
 * `lifecycleId` so a *new* lifecycle is not suppressed by the previous window. */
const WINDOW_MS: Record<EventType, number> = {
  test: 0,
  provider_down: 3_600_000,
  request_failures_spike: 900_000,
  weekly_spend_summary: 6 * 86_400_000,
  budget_alert: 3_600_000,
  budget_block: 3_600_000,
  // A stalled batch is a per-job condition an operator acts on once; the
  // `lifecycleId` is `<jobId>|<kind>`, so re-entering a stall after recovery is a
  // NEW lifecycle and is not suppressed (add-batch-inference D26).
  batch_stalled: 3_600_000,
  // The `lifecycleId` is the tier's key, beside the owner and the agent: an unattended agent that
  // re-issues a failing request is announced once an hour per tier (add-bridge-fallback D12).
  bridge_failed: 3_600_000,
  // The lifecycle is one counter bucket's day (`<tierKey>|<entry>|<ttl>|<yyyymmdd>`), so the
  // window spans it (add-bridge-cache-policy D13).
  bridge_cache_below_breakeven: 86_400_000,
  // The `lifecycleId` is the instant of the agent's last use, so one silence is reminded once a
  // day and a use followed by a second silence is a new episode (add-agent-health-alerts D5).
  agent_silent: 86_400_000,
  // The `lifecycleId` is the counter's bucket, so the next window may alert again.
  agent_failures_spike: 3_600_000,
};
export function windowMs(type: EventType): number {
  return WINDOW_MS[type];
}

/** Whether a channel receives this event: enabled, subscribed to the type, and —
 * when the event carries a per-event allow-list (#16 per-budget targeting) — in
 * that set. An absent allow-list means all subscribed channels (as before). */
export function channelMatchesEvent(
  channel: { readonly id: string; readonly enabled: boolean; readonly eventsSubscribed: string },
  event: NotificationEvent,
): boolean {
  if (!channel.enabled) return false;
  if (!channel.eventsSubscribed.split(',').includes(event.type)) return false;
  if (event.channelIds !== undefined && !event.channelIds.includes(channel.id)) return false;
  return true;
}

/** `bridge_failed`'s fixed reason words, as a reader reads them. */
const BRIDGE_FAILED_REASONS: Readonly<Record<string, string>> = {
  exhausted: 'no other reserved entry was left that could serve it',
  deadline: 'the turn ran out of time',
  terminal: 'the request itself was refused, which no other entry would answer differently',
  budget: 'a spend limit refused another attempt',
  gated: 'another attempt was no longer allowed to start',
  unattended: 'no client came back to continue it',
};

/** How many attempts ran, of how many reserved entries; the second is left out once unknown. */
function attemptsNote(attempts: unknown, entries: unknown): string {
  const tried = `${typeof attempts === 'number' ? String(attempts) : '?'} attempt${attempts === 1 ? '' : 's'}`;
  return typeof entries === 'number' && entries > 0
    ? `${tried} (reserved entries on the tier: ${String(entries)})`
    : tried;
}

/** The cache lifetime a bridged item carried, as a reader reads it. */
const CACHE_LIFETIMES: Readonly<Record<string, string>> = {
  '5m': '5-minute cache lifetime',
  '1h': '1-hour cache lifetime',
  none: 'no cache lifetime sent',
};

/** Render the human title/body from the structured fields (in the worker). */
/** Spend-provenance sentence (add-native-price-fallback): 'true' = includes
 * estimates; 'unknown' = the lookup failed — say so rather than implying exact. */
/** What a budget's notice says about what it meters (stop-pricing-subscriptions D8).
 *
 * A budget still metering `notional` (the deprecated basis the boot conversion has not reached
 * yet) also counts subscription usage recorded at API rates BEFORE subscriptions stopped being
 * priced, so its figure is not all money spent — say so rather than letting a dollar amount imply
 * it. Decided on the budget's metering basis ALONE: the payload carries no subscription component
 * and no lookup is made, so the sentence appears whether or not the period holds any such value.
 *
 * A `cash` budget states its basis too ("counts money spent"), because a notice that says nothing
 * cannot be distinguished from one that merely omits the legacy sentence — and the `spend-limits`
 * cash-notice scenario requires the notice to state its basis. It carries no subscription wording
 * at all. The producer omits the field for a cash budget by design (an absent field IS cash), so
 * the renderer treats absent and `cash` identically: no new payload field and no lookup. */
function basisNote(v: unknown): string {
  return v === 'notional'
    ? ' This budget also counts subscription usage recorded at API rates before subscriptions stopped being priced.'
    : ' This budget counts money spent.';
}

function estimateNote(v: unknown): string {
  if (v === 'true')
    return ' The metered spend includes estimate-priced components (native-family rates).';
  if (v === 'unknown') return ' Price provenance was unavailable for this notice.';
  return '';
}

export function renderEvent(event: NotificationEvent): { title: string; body: string } {
  const f = event.fields;
  switch (event.type) {
    case 'test':
      return {
        title: 'polyrouter — test notification',
        body: `This is a test notification from your "${f['channelName'] ?? 'channel'}" channel.`,
      };
    case 'provider_down':
      return {
        title: `polyrouter — provider unavailable: ${f['providerName'] ?? 'a provider'}`,
        body: `The circuit breaker for ${f['providerName'] ?? 'a provider'} is open after repeated failures.`,
      };
    case 'request_failures_spike':
      return {
        title: 'polyrouter — request failure spike',
        body: `${f['count'] ?? 'Several'} failed requests in the recent window.`,
      };
    case 'budget_alert':
      return {
        title: `polyrouter — budget alert: ${f['limitName'] ?? 'a budget'}`,
        // Estimate provenance (add-native-price-fallback): never present
        // estimate-priced spend as exact. Metering itself is identical.
        body: `Spend ${f['spent'] ?? '?'} crossed the alert threshold ${f['threshold'] ?? '?'}.${estimateNote(f['spendEstimated'])}${basisNote(f['meteringBasis'])}`,
      };
    case 'budget_block':
      return {
        title: `polyrouter — budget block: ${f['limitName'] ?? 'a budget'}`,
        body: `The budget ${f['limitName'] ?? ''} is blocking new requests until the window resets.${estimateNote(f['spendEstimated'])}${basisNote(f['meteringBasis'])}`,
      };
    case 'batch_stalled':
      return {
        // Metadata only (invariant 8): an opaque job id, a taxonomy reason and a
        // duration. Never an item, a `custom_id`, or upstream text.
        title: 'polyrouter — batch job needs attention',
        body:
          f['reason'] === 'submission_unknown'
            ? `Batch ${f['jobId'] ?? ''} (${f['model'] ?? 'a model'}) has been reconciling with the provider for ${f['stalledMinutes'] ?? '?'} minutes: polyrouter cannot yet confirm whether the provider accepted it. Its reserved budget is held until it resolves.`
            : `Batch ${f['jobId'] ?? ''} (${f['model'] ?? 'a model'}) has been reporting a status polyrouter does not recognize ("${f['status'] ?? '?'}") for ${f['stalledMinutes'] ?? '?'} minutes. It keeps polling and its reserved budget is held.`,
      };
    case 'bridge_failed':
      return {
        // Metadata only (invariant 8): the owner's tier key, counts and a fixed reason. Never a
        // request, a model, a URL or upstream text.
        title: 'polyrouter — a batch-bridged request failed',
        body: `A batch-bridged request on tier "${String(f['tier'] ?? '')}" ended without a result after ${attemptsNote(f['attempts'], f['entries'])}: ${BRIDGE_FAILED_REASONS[String(f['reason'])] ?? 'it could not be completed'}. No model output was sent.`,
      };
    case 'bridge_cache_below_breakeven':
      return {
        // Metadata only (invariant 8): the owner's tier key, a model name, counts and shares.
        title: "polyrouter — batch caching isn't paying off",
        body: `So far today (UTC), ${f['readPercent'] ?? '?'}% of the input in one agent's batch requests on tier "${String(f['tier'] ?? '')}" came from the prompt cache (${f['model'] ?? 'a model'}, ${CACHE_LIFETIMES[String(f['ttl'])] ?? 'cache lifetime unknown'}, ${f['turns'] ?? '?'} requests). ${
          f['breakEvenPercent'] === 'never'
            ? 'On this model a batch cache read costs as much as a live one or more, so no cache share would make batch cheaper than a fully cached live request.'
            : `Batch only costs less than a fully cached live request from about ${f['breakEvenPercent'] ?? '?'}%.`
        } Time since the agent's previous request: 5 minutes or less ${f['gapLe5mPercent'] ?? '?'}%, 5 minutes to 1 hour ${f['gapLe1hPercent'] ?? '?'}%, over 1 hour ${f['gapGt1hPercent'] ?? '?'}%. If this keeps up, take a look at the tier's batch settings.`,
      };
    case 'agent_silent':
      return {
        // Metadata only (invariant 8): the agent's display name and its threshold.
        title: `polyrouter — agent silent: ${f['agentName'] ?? 'an agent'}`,
        body: `No authenticated request from agent "${String(f['agentName'] ?? '')}" for more than ${f['afterMinutes'] ?? '?'} minutes, its silence threshold.`,
      };
    case 'agent_failures_spike':
      return {
        title: `polyrouter — agent failure spike: ${f['agentName'] ?? 'an agent'}`,
        body: `${f['count'] ?? 'Several'} failed requests from agent "${String(f['agentName'] ?? '')}" in the recent window.`,
      };
    case 'weekly_spend_summary':
      return {
        // "Known spend": unknown-price rows count as 0, so an all-unknown owner
        // isn't shown a misleading total (#15b).
        title: 'polyrouter — weekly spend summary',
        body: `Known spend this week: ${f['total'] ?? '0'}.${f['estimatedSpend'] !== undefined ? ` Includes ${f['estimatedSpend']} priced by estimate (native-family or provider-listed rates).` : ''}`,
      };
  }
}
