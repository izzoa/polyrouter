/**
 * The bridge's prompt-cache policy (add-bridge-cache-policy): a pure IR-to-IR transform
 * BESIDE the translator, never inside it. `requestIn` and `requestOut` keep copying cache
 * markers opaquely; this file, with `cache-layout.ts`, is the only code that reads a marker's
 * `type` and `ttl`. No I/O, no clock, no randomness (`purity.spec.ts`), and the input is never
 * mutated, so a retry builds the same item.
 *
 * The walk visits exactly the markers the Anthropic wire carries, in wire order: tools, system
 * text blocks, message blocks (a tool result's nested blocks only when the serializer does not
 * flatten them, and ahead of the result's own marker), then the request-level marker. ONE
 * visitor serves the read and the rewrite, so the two cannot disagree about a position.
 */
import type { BatchJobCacheTtl, TierBridgeCacheTtl } from '@polyrouter/shared';
import { isFlattenedToolResult } from './anthropic';
import type { CacheControl, ContentBlock, NormalizedRequest } from './ir';

/** What a marker states. `unstated` is a plain ephemeral marker with no `ttl` (the provider's
 * default, five minutes). `unreadable` is anything else (another `type`, another `ttl` value
 * or another key) and is left whole, so a future marker field is never rewritten around. */
export type CacheMarkerLifetime = 'unstated' | '5m' | '1h' | 'unreadable';

export function cacheMarkerLifetime(marker: unknown): CacheMarkerLifetime {
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return 'unreadable';
  const { type, ttl, ...others } = marker as Readonly<Record<string, unknown>>;
  if (type !== 'ephemeral' || Object.keys(others).length > 0) return 'unreadable';
  if (ttl === undefined) return 'unstated';
  return ttl === '5m' || ttl === '1h' ? ttl : 'unreadable';
}

/** Whether a `cache_control` value is a marker at all: `null` is the API's own spelling of
 * "none", so it is neither counted nor changed. */
export function isCacheMarker(value: unknown): boolean {
  return value !== undefined && value !== null;
}

type Visit = (marker: CacheControl) => CacheControl;

/** `holder` with its own marker passed through `visit`; the same object when unchanged. */
function visitOwn<T extends { readonly cacheControl?: CacheControl }>(holder: T, visit: Visit): T {
  const marker = holder.cacheControl;
  if (marker === undefined || !isCacheMarker(marker)) return holder;
  const next = visit(marker);
  return next === marker ? holder : { ...holder, cacheControl: next };
}

/** `items` mapped in order; the same array when no element changed. */
function mapShared<T>(items: readonly T[], map: (item: T) => T): readonly T[] {
  let changed = false;
  const mapped = items.map((item) => {
    const next = map(item);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? mapped : items;
}

function visitBlock(block: ContentBlock, visit: Visit): ContentBlock {
  if (block.type === 'image') return block;
  if (block.type !== 'tool_result' || isFlattenedToolResult(block.content)) {
    return visitOwn(block, visit);
  }
  const content = mapShared(block.content, (nested) => visitBlock(nested, visit));
  return visitOwn(content === block.content ? block : { ...block, content }, visit);
}

/** The request with every marker the wire would carry passed through `visit`, in wire order,
 * new objects along each changed path and every other subtree shared. */
function visitCacheMarkers(request: NormalizedRequest, visit: Visit): NormalizedRequest {
  const tools =
    request.tools === undefined
      ? undefined
      : mapShared(request.tools, (tool) => visitOwn(tool, visit));
  // The serializer emits system TEXT blocks only.
  const system =
    request.system === undefined
      ? undefined
      : mapShared(request.system, (block) =>
          block.type === 'text' ? visitOwn(block, visit) : block,
        );
  const messages = mapShared(request.messages, (message) => {
    // From a `role: 'tool'` message the serializer takes the tool results and nothing else.
    const content = mapShared(message.content, (block) =>
      message.role === 'tool' && block.type !== 'tool_result' ? block : visitBlock(block, visit),
    );
    return content === message.content ? message : { ...message, content };
  });
  const changed =
    tools !== request.tools || system !== request.system || messages !== request.messages;
  const rebuilt: NormalizedRequest = changed
    ? {
        ...request,
        ...(tools !== undefined ? { tools } : {}),
        ...(system !== undefined ? { system } : {}),
        messages,
      }
    : request;
  return visitOwn(rebuilt, visit);
}

/** Every cache marker the Anthropic wire would carry for `request`, in wire order. */
export function cacheMarkersOf(request: NormalizedRequest): readonly CacheControl[] {
  const markers: CacheControl[] = [];
  visitCacheMarkers(request, (marker) => {
    markers.push(marker);
    return marker;
  });
  return markers;
}

/** The lifetime an item built from `request` carries: `1h` if any marker says so, `5m` if it
 * has markers and none does (an unreadable one counts as not one hour), `null` if it has no
 * marker. */
export function cacheTtlOf(request: NormalizedRequest): BatchJobCacheTtl | null {
  const markers = cacheMarkersOf(request);
  if (markers.length === 0) return null;
  return markers.some((marker) => cacheMarkerLifetime(marker) === '1h') ? '1h' : '5m';
}

export interface CachePolicyOptions {
  readonly ttl: TierBridgeCacheTtl;
  /** An already-derived pseudonym for OpenAI's `prompt_cache_key`, or null. The caller
   * decides when to pass one; this module derives nothing. */
  readonly promptCacheKey: string | null;
}

/** What the transform did to the lifetimes. Submission adds the outcomes it decides itself. */
export type CachePolicyOutcome = 'applied' | 'unchanged' | 'no_markers';

export interface CachePolicyReport {
  readonly outcome: CachePolicyOutcome;
  readonly upgraded: number;
  /** Whether the RETURNED request carries a one-hour marker. */
  readonly carries1h: boolean;
  readonly keyApplied: boolean;
}

export interface CachePolicyResult {
  readonly request: NormalizedRequest;
  readonly report: CachePolicyReport;
}

interface Lifetimes {
  readonly request: NormalizedRequest;
  readonly outcome: CachePolicyOutcome;
  readonly upgraded: number;
}

/** The `1h` rewrite, all or nothing: only when every marker is plain with no `ttl` or `1h` is
 * each unstated one given `1h`. Every marker then states one hour, so the provider's ordering
 * rules hold at any position, including where the serializer regroups tool results. A stated
 * `5m` is the client's choice, an unreadable marker cannot be reasoned about, and a request
 * with no marker is never given one. */
function toOneHour(request: NormalizedRequest): Lifetimes {
  const lifetimes = cacheMarkersOf(request).map(cacheMarkerLifetime);
  if (lifetimes.length === 0) return { request, outcome: 'no_markers', upgraded: 0 };
  if (lifetimes.some((lifetime) => lifetime === '5m' || lifetime === 'unreadable')) {
    return { request, outcome: 'unchanged', upgraded: 0 };
  }
  let upgraded = 0;
  const rewritten = visitCacheMarkers(request, (marker) => {
    if (cacheMarkerLifetime(marker) !== 'unstated') return marker;
    upgraded += 1;
    return { ...marker, ttl: '1h' };
  });
  return { request: rewritten, outcome: upgraded > 0 ? 'applied' : 'unchanged', upgraded };
}

/** Apply a tier's cache policy to a copy of `request`: `keep` leaves every lifetime as sent,
 * `1h` upgrades plain markers in place (nothing is added, removed or moved), and a non-null
 * key is set on the copy whatever the lifetime setting. */
export function applyCachePolicy(
  request: NormalizedRequest,
  options: CachePolicyOptions,
): CachePolicyResult {
  const lifetimes: Lifetimes =
    options.ttl === '1h' ? toOneHour(request) : { request, outcome: 'unchanged', upgraded: 0 };
  const { promptCacheKey } = options;
  const result =
    promptCacheKey === null ? lifetimes.request : { ...lifetimes.request, promptCacheKey };
  return {
    request: result,
    report: {
      outcome: lifetimes.outcome,
      upgraded: lifetimes.upgraded,
      carries1h: cacheTtlOf(result) === '1h',
      keyApplied: promptCacheKey !== null,
    },
  };
}
