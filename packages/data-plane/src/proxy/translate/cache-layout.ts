/**
 * The provider's cache-layout rules, checked before a batch item is paid for
 * (add-bridge-cache-policy). Anthropic validates a batch item only when the whole batch has
 * ended, so a layout it rejects would otherwise fail minutes to hours later. Pure, and judged
 * on the SERIALIZED wire (the bytes the item carries), never on the IR: a marker the
 * serializer flattens away is not counted, and a regrouped block is read where it lands.
 *
 * Only the three deterministic violations are reported. Anything uncertain passes, because a
 * check that guesses would refuse a request the provider accepts.
 */
import { createAnthropicAdapter } from './anthropic';
import { cacheMarkerLifetime, isCacheMarker } from './cache-policy';
import type { NormalizedRequest } from './ir';
import type { AntContentBlock, AntRequest } from './wire/anthropic';

/** "You can define up to 4 cache breakpoints" (prompt-caching page, retrieved 2026-11-26).
 * The request-level (automatic) marker uses one of them. */
const MAX_BREAKPOINTS = 4;

export type CacheLayoutRule = 'too_many_breakpoints' | 'ttl_order' | 'automatic_ttl_conflict';

export type CacheLayoutCheck =
  { readonly ok: true } | { readonly ok: false; readonly rule: CacheLayoutRule };

const markerOn = (holder: object): unknown =>
  (holder as { readonly cache_control?: unknown }).cache_control;

/** A block's markers in prefix order: a tool result's nested blocks, then its own. */
function blockMarkers(block: AntContentBlock): readonly unknown[] {
  const nested =
    block.type === 'tool_result' && Array.isArray(block.content)
      ? block.content.flatMap(blockMarkers)
      : [];
  return [...nested, markerOn(block)].filter(isCacheMarker);
}

/** The block-level markers in wire order: tools, then system, then messages. */
function explicitMarkers(wire: AntRequest): readonly unknown[] {
  return [
    ...(wire.tools ?? []).map(markerOn).filter(isCacheMarker),
    ...(Array.isArray(wire.system) ? wire.system.flatMap(blockMarkers) : []),
    ...wire.messages.flatMap((message) =>
      Array.isArray(message.content) ? message.content.flatMap(blockMarkers) : [],
    ),
  ];
}

/** The lifetime a marker asks for (none stated is the provider's five minutes), or null when
 * its shape cannot be read. */
function askedLifetime(marker: unknown): '5m' | '1h' | null {
  const lifetime = cacheMarkerLifetime(marker);
  if (lifetime === 'unreadable') return null;
  return lifetime === '1h' ? '1h' : '5m';
}

/** "Cache entries with longer TTL must appear before shorter TTLs." */
function shortBeforeLong(markers: readonly unknown[]): boolean {
  let sawShort = false;
  for (const lifetime of markers.map(askedLifetime)) {
    if (lifetime === '5m') sawShort = true;
    else if (lifetime === '1h' && sawShort) return true;
  }
  return false;
}

/** The automatic marker lands on the last block; an explicit marker there with a different
 * lifetime is a 400. No final block that can carry one means no conflict to report. */
function conflictsWithFinalBlock(wire: AntRequest): boolean {
  if (!isCacheMarker(wire.cache_control)) return false;
  const content = wire.messages.at(-1)?.content;
  const finalBlock = Array.isArray(content) ? content.at(-1) : undefined;
  if (finalBlock === undefined) return false;
  const explicit = markerOn(finalBlock);
  if (!isCacheMarker(explicit)) return false;
  const automatic = askedLifetime(wire.cache_control);
  const final = askedLifetime(explicit);
  return automatic !== null && final !== null && automatic !== final;
}

export function checkCacheLayout(wire: AntRequest): CacheLayoutCheck {
  const explicit = explicitMarkers(wire);
  if (explicit.length + (isCacheMarker(wire.cache_control) ? 1 : 0) > MAX_BREAKPOINTS) {
    return { ok: false, rule: 'too_many_breakpoints' };
  }
  // The request-level marker stays out of the order rule: the provider documents where it
  // lands, not that it raises an order error.
  if (shortBeforeLong(explicit)) return { ok: false, rule: 'ttl_order' };
  if (conflictsWithFinalBlock(wire)) return { ok: false, rule: 'automatic_ttl_conflict' };
  return { ok: true };
}

/** `max_tokens` is the one field the wire requires that a request may omit, and the batch seam
 * supplies its own default. It moves no marker, so any figure judges the same layout. */
const layoutSerializer = createAnthropicAdapter({}, { defaultMaxOutputTokens: 1 });

/** The ONE place a request is serialized for the check, so pre-flight and submission judge
 * the same bytes through the same code. */
export function checkRequestCacheLayout(request: NormalizedRequest): CacheLayoutCheck {
  return checkCacheLayout(layoutSerializer.requestOut({ ...request, stream: false }) as AntRequest);
}
