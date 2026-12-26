/**
 * The `/v1/models` catalog (expand-models-listing).
 *
 * One protocol-neutral entry set, assembled ONCE and rendered into either wire
 * shape. Assembling once is the point: the routable filter and the bare-id
 * ambiguity rule are what keep the listing and the resolver's phase-1 matrix in
 * agreement, and computing them per envelope would let the two drift.
 */
import type { ModelListing } from '@polyrouter/shared';
import {
  autoReachTargets,
  explicitTierOf,
  isRouteError,
  resolveTarget,
  type RoutingSnapshot,
} from '@polyrouter/data-plane';
import { AUTO_ALIAS, isNonRoutableVariant } from '@polyrouter/shared/server';
import type { EffectiveCapabilities } from '../pricing/model-price-context';

/**
 * The router does not track model creation dates, so `created` is FIXED and
 * identical across every entry — present for schema conformance, nothing more.
 * The only per-model timestamp we hold is the provider-sync time, which is
 * rewritten on every sync; backing the field with it would churn a client's
 * cached or sorted catalog for reasons that have nothing to do with the models.
 */
export const CATALOG_CREATED = 0;
const CATALOG_CREATED_AT = new Date(CATALOG_CREATED * 1000).toISOString();

const OWNED_BY = 'polyrouter';

/** The effective display price, already resolved by the shared resolver so this
 * surface, the dashboard, and the cost path can never report different figures.
 * `estimated` carries the resolver's own marking (invariant 4) — a `native_family`
 * or `listed` figure is an estimate and must never render as a bare number.
 *
 * A plan model (a subscription provider's, or a flat-rate custom provider's) arrives
 * as the known zero `0 / 0`, `isFree: false`, `source: 'included'`, and a model of a
 * `free`-billed custom provider as `0 / 0`, `isFree: true`, `source: 'provider'`
 * (stop-pricing-subscriptions). This builder renders them as given: it never
 * substitutes a catalog, native-family or listed figure for a plan model, and an
 * ABSENT price still means unknown, so a client can tell the three apart. */
export interface CatalogPrice {
  inputPricePer1m: number;
  outputPricePer1m: number;
  isFree: boolean;
  source: string;
  estimated: boolean;
}

/** The model fields the catalog reads. Structural on purpose: `SafeModel`
 * satisfies it, so the builder is testable without the management projection. */
export interface CatalogModel {
  providerId: string;
  externalModelId: string;
  displayName: string | null;
  variant: string | null;
  effectivePrice: CatalogPrice | null;
  /** Resolved by the SHARED capability ladder (honest-model-capabilities), not
   * read from the model row — the row never carried capability truth, and the
   * columns that looked as though they did had no writer at all. */
  capabilities: EffectiveCapabilities;
  /** The output cap of the model's EXACT catalog key only: an aggregator channel may cap
   * lower than the native model, and an overstated cap silently truncates a response. */
  maxOutputTokens?: number;
}

/**
 * One advertised id, protocol-neutral.
 *
 * Every optional field is ABSENT rather than null when unknown. A virtual id (`auto`, a
 * tier key) names a SET of models, so it carries only the FLOOR over that set
 * (`tierFloor`), which a client can safely size against, and never a price. An absent key
 * lets a client fall back to its own default; a wrong one makes it size its requests
 * against a figure that was never true.
 */
export interface CatalogEntry {
  id: string;
  displayName: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Tri-state: `true`, `false`, or ABSENT = unknown. A rendered `false` asserts
   * the model is known to lack the capability, which is a different and stronger
   * claim than having no information — and a client reading it will route around
   * a model that may well be capable. */
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  /** Set only when some capability value resolved BELOW the exact catalog key
   * (the aggregator native-family row, or the provider's own captured claim). */
  capabilitiesEstimated?: boolean;
  price?: CatalogPrice;
  /** Which virtual id this is; absent on a real model. Internal: the renderers pick their
   * fields, so it never reaches the wire. */
  virtual?: 'auto' | 'tier' | 'alias';
}

/** One member's stated limits, as the floor reads them. */
export type ModelLimits = EffectiveCapabilities & { readonly maxOutputTokens?: number };

/** The fields a tier or `auto` entry can carry. */
export type ChainFloor = Pick<
  CatalogEntry,
  | 'contextWindow'
  | 'maxOutputTokens'
  | 'supportsTools'
  | 'supportsVision'
  | 'supportsReasoning'
  | 'capabilitiesEstimated'
>;

export interface CatalogFloors {
  readonly auto: ChainFloor;
  readonly tiers: ReadonlyMap<string, ChainFloor>;
}

/**
 * The floor over a set of models (add-tier-limits-to-models-listing). A limit is the
 * minimum, present only when EVERY member states one; a flag is `true` or `false` only when
 * every member says so. One unknown member withholds that field alone: nothing is built
 * from silence, and a price is never among the fields.
 */
export function tierFloor(
  chainModelIds: readonly string[],
  limitsByModelId: ReadonlyMap<string, ModelLimits>,
): ChainFloor {
  const members = [...new Set(chainModelIds)].map((id) => limitsByModelId.get(id));
  if (members.length === 0) return {}; // `every` over nothing would assert every flag
  const minimum = (read: (m: ModelLimits) => number | undefined): number | undefined => {
    const values = members.map((m) => (m === undefined ? undefined : read(m)));
    return values.every((v) => v !== undefined) ? Math.min(...values) : undefined;
  };
  const unanimous = (read: (m: ModelLimits) => boolean | undefined): boolean | undefined => {
    const values = members.map((m) => (m === undefined ? undefined : read(m)));
    if (values.every((v) => v === true)) return true;
    return values.every((v) => v === false) ? false : undefined;
  };
  const contextWindow = minimum((m) => m.contextWindow);
  const maxOutputTokens = minimum((m) => m.maxOutputTokens);
  const tools = unanimous((m) => m.supportsTools);
  const vision = unanimous((m) => m.supportsVision);
  const reasoning = unanimous((m) => m.supportsReasoning);
  // The output cap is exact-key only, so it alone never carries the estimate marker.
  const fromLadder = [contextWindow, tools, vision, reasoning].some((v) => v !== undefined);
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(tools !== undefined ? { supportsTools: tools } : {}),
    ...(vision !== undefined ? { supportsVision: vision } : {}),
    ...(reasoning !== undefined ? { supportsReasoning: reasoning } : {}),
    ...(fromLadder && members.some((m) => m?.estimated === true)
      ? { capabilitiesEstimated: true }
      : {}),
  };
}

/**
 * The floors of every tier and of `auto`, over the chains the DATA PLANE's resolver builds
 * for a synchronous request, so the listing and routing cannot disagree about which members
 * count. A tier the resolver refuses is bare. `auto` is bare when its baseline does not
 * resolve; any other target that does not resolve adds nothing.
 */
export function listingFloors(
  snap: RoutingSnapshot,
  tierKeys: readonly string[],
  limitsByModelId: ReadonlyMap<string, ModelLimits>,
  agentDefaultTier?: string | null,
): CatalogFloors {
  const chainOf = (target: string): string[] | null => {
    const decision = resolveTarget(snap, target, 'default', 'models listing');
    return isRouteError(decision) ? null : decision.chain.map((c) => c.modelId);
  };
  // A tier key that is also an owned model id is read as the model by the `model` field, so its
  // entry describes that model — or nothing when the id is refused (ambiguous, batch-only).
  const reachedByKey = (key: string): string[] => {
    const selection = explicitTierOf(snap, key);
    if (selection?.kind !== 'model') return chainOf(`tier:${key}`) ?? [];
    const [model, second] = selection.models;
    if (model === undefined || second !== undefined) return [];
    return chainOf(`model:${model.id}`) ?? [];
  };
  const tiers = new Map(
    tierKeys.map((key) => [key, tierFloor(reachedByKey(key), limitsByModelId)]),
  );
  // The calling agent's pin, when it names a tier, is all `auto` reaches for it
  // (add-agent-default-tier).
  const reach = autoReachTargets(snap, agentDefaultTier);
  const baseline = reach.baseline === null ? null : chainOf(reach.baseline);
  const auto =
    baseline === null
      ? {}
      : tierFloor([...baseline, ...reach.others.flatMap((t) => chainOf(t) ?? [])], limitsByModelId);
  return { auto, tiers };
}

/** A tier key, `auto` or a tier alias: an id that resolves, described only by its floor,
 * and an alias by none (add-tier-aliases). */
function virtualEntry(
  id: string,
  virtual: NonNullable<CatalogEntry['virtual']>,
  floor: ChainFloor = {},
): CatalogEntry {
  return { id, displayName: id, virtual, ...floor };
}

function modelEntry(id: string, m: CatalogModel): CatalogEntry {
  const c = m.capabilities;
  return {
    id,
    displayName: m.displayName ?? id,
    // Absent, never null — and for the capability flags, absent rather than
    // `false`: the resolver already omits what no tier of the ladder stated.
    ...(c.contextWindow !== undefined ? { contextWindow: c.contextWindow } : {}),
    ...(m.maxOutputTokens !== undefined ? { maxOutputTokens: m.maxOutputTokens } : {}),
    ...(c.supportsTools !== undefined ? { supportsTools: c.supportsTools } : {}),
    ...(c.supportsVision !== undefined ? { supportsVision: c.supportsVision } : {}),
    ...(c.supportsReasoning !== undefined ? { supportsReasoning: c.supportsReasoning } : {}),
    // `estimated` is true only when a value actually resolved from a lower tier,
    // so this never marks an entry that describes nothing.
    ...(c.estimated ? { capabilitiesEstimated: true } : {}),
    ...(m.effectivePrice !== null ? { price: m.effectivePrice } : {}),
  };
}

/**
 * Every id this tenant may address, in listing order: `auto`, the tier keys, the tier
 * aliases that resolve (already filtered by `listTierAliases`), then per routable model its always-routable provider-qualified id plus its
 * bare id when that id is unambiguous.
 *
 * Non-routable variants (today, batch-priced twins) are excluded entirely, and
 * ambiguity is counted over the ROUTABLE set only — so excluding one can never
 * withdraw a bare id that does resolve.
 */
export function buildCatalog(
  models: readonly CatalogModel[],
  tierKeys: readonly string[],
  floors?: CatalogFloors,
  aliases: readonly string[] = [],
): CatalogEntry[] {
  const routable = models.filter((m) => !isNonRoutableVariant(m.variant));
  const bareCount = new Map<string, number>();
  for (const m of routable) {
    bareCount.set(m.externalModelId, (bareCount.get(m.externalModelId) ?? 0) + 1);
  }
  const entries: CatalogEntry[] = [
    virtualEntry(AUTO_ALIAS, 'auto', floors?.auto),
    ...tierKeys.map((key) => virtualEntry(key, 'tier', floors?.tiers.get(key))),
    ...aliases.map((alias) => virtualEntry(alias, 'alias')),
  ];
  for (const m of routable) {
    entries.push(modelEntry(`${m.providerId}:${m.externalModelId}`, m));
    if (bareCount.get(m.externalModelId) === 1) entries.push(modelEntry(m.externalModelId, m));
  }
  return entries;
}

/** Narrow an assembled catalog to a listing scope (add-model-listing-scope). `tiers` keeps
 * `auto` and the tier keys, in order; it only ever removes entries. This is what a listing
 * shows, never what resolves or routes. */
export function narrowCatalog(
  entries: readonly CatalogEntry[],
  scope: ModelListing,
): readonly CatalogEntry[] {
  if (scope === 'all') return entries;
  return entries.filter((e) => e.virtual === 'auto' || e.virtual === 'tier');
}

/** The additive descriptive fields, in either envelope's snake_case. Prices are
 * per-1M USD — the convention the rest of the system and the whole dashboard
 * speak, deliberately not OpenRouter's per-token strings. */
function metadata(e: CatalogEntry): Record<string, unknown> {
  return {
    ...(e.contextWindow !== undefined ? { context_window: e.contextWindow } : {}),
    ...(e.supportsTools !== undefined ? { supports_tools: e.supportsTools } : {}),
    ...(e.supportsVision !== undefined ? { supports_vision: e.supportsVision } : {}),
    ...(e.supportsReasoning !== undefined ? { supports_reasoning: e.supportsReasoning } : {}),
    // Flat booleans stay flat and the marker rides beside them: the consumers of
    // this envelope are OpenAI- and Anthropic-SDK clients that read flat fields,
    // so nesting the flags to hang one shared marker off the group would move a
    // released field for symmetry no client benefits from.
    ...(e.capabilitiesEstimated === true ? { capabilities_estimated: true } : {}),
    ...(e.price !== undefined
      ? {
          pricing: {
            input_per_1m: e.price.inputPricePer1m,
            output_per_1m: e.price.outputPricePer1m,
            is_free: e.price.isFree,
            source: e.price.source,
            estimated: e.price.estimated,
          },
        }
      : {}),
  };
}

/** `["text","image"]` or `["text"]` from a STATED vision fact; absent when unknown. */
export function inputModalities(e: CatalogEntry): string[] | undefined {
  if (e.supportsVision === undefined) return undefined;
  return e.supportsVision ? ['text', 'image'] : ['text'];
}

/** Tokens for the capabilities known `true`, never an empty list. `reasoning` describes the
 * model (every counted member of a tier or `auto`), not what reaches the upstream wire. */
export function supportedParameters(e: CatalogEntry): string[] | undefined {
  const tokens = [
    ...(e.supportsTools === true ? ['tools', 'tool_choice'] : []),
    ...(e.supportsReasoning === true ? ['reasoning', 'include_reasoning'] : []),
  ];
  return tokens.length > 0 ? tokens : undefined;
}

/** OpenRouter's and LiteLLM's spellings, OpenAI envelope only. Every window key and every
 * output key is rendered from ONE value: a client takes the first one it finds. */
function openAiLimits(e: CatalogEntry): Record<string, unknown> {
  const window = e.contextWindow;
  const output = e.maxOutputTokens;
  const modalities = inputModalities(e);
  const parameters = supportedParameters(e);
  return {
    ...(window !== undefined ? { context_length: window, max_input_tokens: window } : {}),
    ...(output !== undefined
      ? { top_provider: { max_completion_tokens: output }, max_output_tokens: output }
      : {}),
    ...(modalities !== undefined ? { architecture: { input_modalities: modalities } } : {}),
    ...(parameters !== undefined ? { supported_parameters: parameters } : {}),
  };
}

/** Anthropic's own `ModelInfo` names; never a hybrid with the OpenAI-only keys. */
function anthropicLimits(e: CatalogEntry): Record<string, unknown> {
  return {
    ...(e.contextWindow !== undefined ? { max_input_tokens: e.contextWindow } : {}),
    ...(e.maxOutputTokens !== undefined ? { max_tokens: e.maxOutputTokens } : {}),
  };
}

export function renderOpenAiEntry(e: CatalogEntry): Record<string, unknown> {
  return {
    id: e.id,
    object: 'model',
    created: CATALOG_CREATED,
    owned_by: OWNED_BY,
    ...metadata(e),
    ...openAiLimits(e),
  };
}

export function renderAnthropicEntry(e: CatalogEntry): Record<string, unknown> {
  return {
    type: 'model',
    id: e.id,
    display_name: e.displayName,
    created_at: CATALOG_CREATED_AT,
    ...metadata(e),
    ...anthropicLimits(e),
  };
}

export function renderOpenAiList(entries: readonly CatalogEntry[]): Record<string, unknown> {
  return { object: 'list', data: entries.map(renderOpenAiEntry) };
}

/** The Anthropic list shape. The catalog is returned as ONE complete page — no
 * cursor is accepted or honored — so `has_more` is always false. */
export function renderAnthropicList(entries: readonly CatalogEntry[]): Record<string, unknown> {
  return {
    data: entries.map(renderAnthropicEntry),
    has_more: false,
    first_id: entries[0]?.id ?? null,
    last_id: entries[entries.length - 1]?.id ?? null,
  };
}
