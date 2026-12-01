/**
 * The pure half of the Routing tier's batch-bridge control and its confirm dialog
 * (add-batch-bridge, task 14.4; design D20).
 *
 * Every rule the dialog states is decided here and unit-tested, so the page carries no logic of
 * its own: which tiers show the control and in what state, what each reserved entry's batch
 * rates amount to, the break-even cache-read share, and the per-turn reservation formula. The
 * rates are the model read's RESOLVED effective prices (`provider-management`), never a figure
 * the SPA works out from a model's name; an unresolved rate is `null` and every rule treats it
 * as unknown rather than zero.
 */
import {
  BRIDGE_TEXT_ONLY_HOSTS,
  BRIDGE_TEXT_ONLY_PROVIDERS,
  DEFAULT_TIER_KEY,
  batchReservedEntries,
  isWhollyBatchReserved,
  type BridgeTextOnlyProvider,
} from '@polyrouter/shared';
import type { ModelDto, TierDto, TierEntryDto } from './api';

/** What the tier card shows for the bridge control.
 * - `hidden`: nothing to offer (the `default` tier, which can never be bridged; or a tier that
 *   is neither wholly reserved nor stored as `bridge`).
 * - `off`: wholly reserved and stored `refuse`; turning it on opens the confirm dialog.
 * - `on`: stored `bridge` and wholly reserved, so requests naming the tier are bridged.
 * - `inactive`: stored `bridge`, but an entry is unreserved, so nothing is bridged. It becomes
 *   active again when the entry is reserved again, with no second opt-in.
 * - `not_offered`: wholly reserved, but the serving entry's provider has no batch API, so the
 *   PATCH could only be refused. `reason` says why, in the card's words. */
export type BridgeControlState =
  | { kind: 'hidden' }
  | { kind: 'off' }
  | { kind: 'on' }
  | { kind: 'inactive' }
  | { kind: 'not_offered'; reason: string };

/** The entries a bridged request walks, in the order it tries them (add-bridge-fallback): every
 * reserved entry, by position. The one shared rule the proxy walks too. */
export const walkOrder = (entries: readonly TierEntryDto[]): TierEntryDto[] =>
  batchReservedEntries(entries);

/** The entry the walk starts on: the lowest-position reserved entry. A request that entry cannot
 * serve starts on the next one that can, which only the proxy can tell. */
export const servingEntry = (entries: readonly TierEntryDto[]): TierEntryDto | null =>
  walkOrder(entries)[0] ?? null;

/** The longest a bridged turn can take, split between the earlier entries and the last one.
 *
 * The final attempt's deadline is the turn's own (design D8), so the whole turn is bounded by the
 * total: every attempt before the last is cut at the per-attempt deadline, and the last runs for
 * whatever is left. The earlier attempts together can never take more than the total. */
export interface WorstCaseWait {
  totalMs: number;
  /** At most this long across the attempts before the last one. */
  nonFinalMs: number;
  /** The rest, which the last attempt may use. */
  finalMs: number;
}

export function worstCaseWait(
  entryCount: number,
  attemptDeadlineMs: number,
  totalMs: number,
): WorstCaseWait {
  const nonFinalMs = Math.min(Math.max(0, entryCount - 1) * attemptDeadlineMs, totalMs);
  return { totalMs, nonFinalMs, finalMs: totalMs - nonFinalMs };
}

const HOUR_MS = 3_600_000;

/** A duration in the words the dialog uses: whole minutes under an hour, otherwise hours with at
 * most two decimals. */
export function formatHours(ms: number): string {
  if (ms < HOUR_MS) {
    const minutes = Math.round(ms / 60_000);
    return `${String(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  const hours = Number((ms / HOUR_MS).toFixed(2));
  return `${String(hours)} ${hours === 1 ? 'hour' : 'hours'}`;
}

/** A stored deadline as the hours field shows it. */
export const hoursText = (ms: number): string => String(Number((ms / HOUR_MS).toFixed(4)));

/** The hours field's text as milliseconds, or null where it is not a positive number. The text a
 * stored value was shown as reads back as that stored value exactly, so a value the user did not
 * touch is never rounded into a different one. The BOUNDS are the server's to judge. */
export function parseDeadlineHours(text: string, storedMs: number): number | null {
  const t = text.trim();
  if (t === hoursText(storedMs)) return storedMs;
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(t)) return null;
  const ms = Math.round(Number(t) * HOUR_MS);
  return ms > 0 ? ms : null;
}

const labelOf = (e: TierEntryDto, models: readonly ModelDto[]): string =>
  e.model?.externalModelId ?? models.find((m) => m.id === e.modelId)?.externalModelId ?? e.modelId;

export function bridgeControlState(
  tier: TierDto,
  entries: readonly TierEntryDto[],
  models: readonly ModelDto[],
): BridgeControlState {
  // The seeded `default` tier is never bridged (the database refuses it too), so it offers
  // nothing: a control that could only be refused is worse than none.
  if (tier.key === DEFAULT_TIER_KEY) return { kind: 'hidden' };
  const wholly = isWhollyBatchReserved(entries);
  if (tier.interactiveMode === 'bridge') return { kind: wholly ? 'on' : 'inactive' };
  if (!wholly) return { kind: 'hidden' };
  const serving = servingEntry(entries);
  if (serving === null) return { kind: 'hidden' };
  const capable = models.find((m) => m.id === serving.modelId)?.batchCapable ?? false;
  return capable
    ? { kind: 'off' }
    : {
        kind: 'not_offered',
        reason: `${labelOf(serving, models)}’s provider has no batch API, so the bridge couldn’t serve requests for this tier.`,
      };
}

/** One entry's resolved rates, in dollars per million tokens. `null` = no source resolves it. */
export interface BridgeRates {
  /** The synchronous cache-read rate: what the break-even compares against. */
  syncCacheRead: number | null;
  batchInput: number | null;
  batchOutput: number | null;
  batchCacheRead: number | null;
  batchCacheWrite: number | null;
}

export function bridgeRatesOf(model: ModelDto | undefined): BridgeRates {
  const sync = model?.effectivePrice ?? null;
  const batch = model?.batchEffectivePrice ?? null;
  return {
    syncCacheRead: sync?.cacheReadPricePer1m ?? null,
    batchInput: batch?.inputPricePer1m ?? null,
    batchOutput: batch?.outputPricePer1m ?? null,
    batchCacheRead: batch?.cacheReadPricePer1m ?? null,
    batchCacheWrite: batch?.cacheWritePricePer1m ?? null,
  };
}

/** A reserved entry's batch-rate status.
 * - `complete`: the batch input, output and cache-read rates resolve.
 * - `no_cache_read`: input and output resolve, the cache-read rate does not, so a cached read
 *   records an unknown cost.
 * - `unknown`: the input or output rate does not resolve, so a `block` budget refuses the
 *   request with `batch_unbounded`.
 *
 * It reads the batch cache-READ rate alone. A missing batch cache-WRITE rate never makes an
 * entry incomplete: an OpenAI-protocol write with no write rate is priced at the batch input
 * rate (add-batch-cache-pricing, the user's decision U7). */
export type RateStatus = 'complete' | 'no_cache_read' | 'unknown';

export function rateStatus(rates: BridgeRates): RateStatus {
  if (rates.batchInput === null || rates.batchOutput === null) return 'unknown';
  return rates.batchCacheRead === null ? 'no_cache_read' : 'complete';
}

/** The break-even cache-read share. The share h of a turn's input read from cache at which
 * h × batch cache-read + (1 − h) × batch input equals the synchronous cache-read rate, i.e.
 * against the same input read wholly from cache on a live call. Cache writes, priced above
 * the input rate, raise it; this does not model them.
 * - `unknown`: any of the three rates is unresolved.
 * - `share` of 0: the batch input rate is already at or below the synchronous cache-read rate.
 * - `never`: the batch cache-read rate is not below the synchronous one, so no share gets there.
 * The 0% test comes before `never`: a batch input rate at or under the live cache-read rate
 * is cheaper with no cache at all, whatever the batch cache-read rate is. */
export type BreakEven =
  { kind: 'share'; percent: number } | { kind: 'never' } | { kind: 'unknown' };

export function breakEvenShare(rates: BridgeRates): BreakEven {
  const { syncCacheRead: sync, batchInput: input, batchCacheRead: read } = rates;
  if (sync === null || input === null || read === null) return { kind: 'unknown' };
  if (input <= sync) return { kind: 'share', percent: 0 };
  if (read >= sync) return { kind: 'never' };
  const h = (input - sync) / (input - read);
  return { kind: 'share', percent: Math.min(100, Math.max(0, Math.round(h * 100))) };
}

/** The per-turn reservation a `block` budget holds until the job ends (`batch-inference`):
 * the request's characters ÷ 4 at the input rate the ceiling uses, plus its `max_tokens` (else
 * the model's catalog output cap) at the batch output rate. The ceiling's input rate is the
 * batch input rate, or the batch cache-write rate where that is higher (BR-2 D9).
 * `unknown` when either rate is unresolved: that is the `batch_unbounded` refusal. */
export type ReservationFormula =
  | {
      kind: 'known';
      inputRate: number;
      /** Which rate `inputRate` is: the batch input rate, or the higher batch cache-write rate. */
      inputBasis: 'input' | 'cache_write';
      outputRate: number;
    }
  | { kind: 'unknown' };

export function reservationFormula(rates: BridgeRates): ReservationFormula {
  const { batchInput: input, batchOutput: output, batchCacheWrite: write } = rates;
  if (input === null || output === null) return { kind: 'unknown' };
  const writeHigher = write !== null && write > input;
  return {
    kind: 'known',
    inputRate: writeHigher ? write : input,
    inputBasis: writeHigher ? 'cache_write' : 'input',
    outputRate: output,
  };
}

/** The text-only batch provider a provider row is, or null. Decided from the base URL's host,
 * through the host list the shared recipes pin to the server's own provider-family rule. */
export function textOnlyBatchProvider(
  baseUrl: string | null | undefined,
): BridgeTextOnlyProvider | null {
  if (baseUrl === null || baseUrl === undefined) return null;
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  const key = BRIDGE_TEXT_ONLY_HOSTS[host];
  return key === undefined ? null : BRIDGE_TEXT_ONLY_PROVIDERS[key];
}

/** Whether the tier is bridge-ACTIVE: stored `bridge` and wholly reserved. */
export const isBridgeActive = (tier: TierDto, entries: readonly TierEntryDto[]): boolean =>
  tier.interactiveMode === 'bridge' && isWhollyBatchReserved(entries);
