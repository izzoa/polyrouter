import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  MAX_MODELS_PER_TIER,
  RULE_MATCH_TYPES,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS,
  TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS,
  TIER_BRIDGE_CACHE_TTLS,
  TIER_INTERACTIVE_MODES,
  TIER_KEY_PATTERN,
  WORKLOAD_CLASSES,
  type RuleMatchType,
  type TierBridgeCacheTtl,
  type TierInteractiveMode,
  type WorkloadClass,
} from '@polyrouter/shared/server';

// `priority` is stored in an int4 column; bound it so an oversized value is a
// clean 4xx, never an insert-time overflow 500.
const PRIORITY_MAX = 1_000_000;

/** Validate a field only when it is PRESENT (E10.1). Unlike `@IsOptional()`
 * (which skips validators for BOTH `undefined` and `null`), this still runs them
 * for an explicit `null` — so a non-nullable field sent as `null` is a clean 4xx
 * rather than a downstream TypeError / NOT NULL 500. */
const IfDefined = (): PropertyDecorator => ValidateIf((_o, v) => v !== undefined);

/** Validate a field only when PRESENT AND NON-NULL (add-workload-routing D5):
 * `workload_class` is nullable at the DTO boundary — an explicit `null` means
 * "clear it" (how a PATCH moves a rule away from `auto_workload` atomically);
 * the service's effective-merge validation then decides whether the resulting
 * row is legal. */
const IfDefinedNonNull = (): PropertyDecorator =>
  ValidateIf((_o, v) => v !== undefined && v !== null);

export class CreateTierDto {
  // Pattern also bounds length (1–64) and charset (lowercase slug).
  @Matches(TIER_KEY_PATTERN, { message: 'key must be a lowercase slug (1–64 chars)' })
  key!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  displayName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

// No `key` — a tier key is immutable after creation. And no `interactiveMode` on the CREATE
// DTO above either, on purpose (add-batch-bridge, U5 A8): a tier is always created
// `refuse`, so a create body that names it is rejected 400 by the global whitelist
// (`forbidNonWhitelisted`), creating nothing. Opting in needs the tier's chain, which a
// brand-new tier does not have, so the PATCH below is the only way in. `bridgeCacheTtl`
// (add-bridge-cache-policy) is absent from it for the same reason: a tier is created `keep`.
export class UpdateTierDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  displayName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;

  /** What a synchronous request naming this tier gets when every stored entry is reserved
   * for batch: `refuse` keeps `batch_reserved_tier`, `bridge` hands it to the batch bridge.
   * `@IfDefined`, not `@IsOptional`, so an explicit `null` is a clean 400 rather than being
   * read as "not sent". Whether `bridge` is ALLOWED depends on the stored chain, so the
   * service decides that. */
  @IfDefined()
  @IsIn(TIER_INTERACTIVE_MODES)
  interactiveMode?: TierInteractiveMode;

  /** The prompt-cache lifetime the tier's bridged items ask for (add-bridge-cache-policy):
   * `keep` leaves the client's own lifetimes, `1h` upgrades the client's plain markers.
   * `@IfDefined`, so an explicit `null` is a clean 400. Whether `1h` is ALLOWED depends on
   * the stored chain and on the entries' batch prices, so the service decides that. */
  @IfDefined()
  @IsIn(TIER_BRIDGE_CACHE_TTLS)
  bridgeCacheTtl?: TierBridgeCacheTtl;

  /** After how long, in milliseconds, the batch bridge cancels a non-final attempt and tries the
   * next reserved entry (add-bridge-fallback D13). `@IfDefined`, so an explicit `null` is a clean
   * 400. The service also refuses a value above the instance's `BRIDGE_TURN_TOTAL_MS`. Like the
   * mode, it is absent from the CREATE DTO: a tier is created with the default. */
  @IfDefined()
  @IsInt()
  @Min(TIER_BRIDGE_ATTEMPT_DEADLINE_MIN_MS)
  @Max(TIER_BRIDGE_ATTEMPT_DEADLINE_MAX_MS)
  bridgeAttemptDeadlineMs?: number;
}

/** One member of a chain replacement in the canonical body. */
export class ReplaceEntryItemDto {
  @IsString()
  modelId!: string;

  /** Omitted PRESERVES the mode already stored for this model in this tier — it
   * does not assert `any` (add-batch-mode-routing D11). */
  // Same reason: `null` must be a clean 400, not silently read as "preserve".
  // `mode: 'any'` is the canonical way to unreserve.
  @IfDefined()
  @IsIn(['any', 'batch'])
  mode?: 'any' | 'batch';
}

/**
 * Either form is accepted, and exactly one must be present.
 *
 * `entries` is canonical. `modelIds` stays because every client that predates the
 * mode field sends it — including the dashboard's own optimistic queue — and it
 * PRESERVES stored modes rather than clearing them (the persistence layer applies
 * that rule, so no handler can forget it).
 *
 * Both are `@IsOptional()` with a cross-field check rather than one required
 * property, because the global `ValidationPipe` runs `forbidNonWhitelisted`: an
 * undeclared `entries` would be rejected 400 before any service logic ran.
 */
export class ReplaceEntriesDto {
  // `@IfDefined()`, not `@IsOptional()`: the latter skips validators for `null` too,
  // so `{"modelIds": null}` would pass, the controller's exactly-one-form check would
  // read it as "present", and `?? []` would silently CLEAR the tier's chain. The
  // project already carries this decorator for precisely this hazard (E10.1).
  @IfDefined()
  @IsArray()
  @ArrayMaxSize(MAX_MODELS_PER_TIER, {
    message: `a tier holds at most ${MAX_MODELS_PER_TIER} models`,
  })
  @IsString({ each: true })
  modelIds?: string[];

  @IfDefined()
  @IsArray()
  @ArrayMaxSize(MAX_MODELS_PER_TIER, {
    message: `a tier holds at most ${MAX_MODELS_PER_TIER} models`,
  })
  @ValidateNested({ each: true })
  @Type(() => ReplaceEntryItemDto)
  entries?: ReplaceEntryItemDto[];
}

export class CreateRuleDto {
  @IsIn(RULE_MATCH_TYPES)
  matchType!: RuleMatchType;

  // Optional on create; defaults to the tier header (normalized in the service).
  @IfDefined()
  @IsString()
  @MaxLength(128)
  headerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  headerValue?: string;

  /** The ONE workload class an `auto_workload` rule binds (add-workload-routing):
   * required on that match type; OPTIONAL on `auto_high`/`auto_low` as a class
   * SCOPE (add-workload-scoped-bands); forbidden on `header`/`default` — decided
   * on the effective row in the service; never `none`. */
  @IfDefinedNonNull()
  @IsIn(WORKLOAD_CLASSES)
  workloadClass?: WorkloadClass | null;

  // Structured reference: `tier:<key>` or `model:<id>` (validated in the service).
  @IsString()
  @MinLength(1)
  @MaxLength(320)
  target!: string;

  @IfDefined()
  @IsInt()
  @Min(0)
  @Max(PRIORITY_MAX)
  priority?: number;
}

// Every field optional — the service validates the effective merged row.
export class UpdateRuleDto {
  @IfDefined()
  @IsIn(RULE_MATCH_TYPES)
  matchType?: RuleMatchType;

  @IfDefined()
  @IsString()
  @MaxLength(128)
  headerName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  headerValue?: string;

  /** Nullable: `null` clears the class (see CreateRuleDto). */
  @IfDefinedNonNull()
  @IsIn(WORKLOAD_CLASSES)
  workloadClass?: WorkloadClass | null;

  @IfDefined()
  @IsString()
  @MinLength(1)
  @MaxLength(320)
  target?: string;

  @IfDefined()
  @IsInt()
  @Min(0)
  @Max(PRIORITY_MAX)
  priority?: number;
}
