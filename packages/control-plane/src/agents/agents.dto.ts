import {
  AGENT_LIMIT_MAX,
  AGENT_LIMIT_MIN,
  AGENT_SILENT_AFTER_MAX,
  AGENT_SILENT_AFTER_MIN,
  AUTO_THINKING_EFFORTS,
  type AutoThinkingEffort,
  HARNESS_TYPES,
  MODEL_LISTING_MODES,
  TIER_KEY_PATTERN,
  type HarnessType,
  type ModelListing,
} from '@polyrouter/shared';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class CreateAgentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;

  @IsIn(HARNESS_TYPES)
  harness!: HarnessType;
}

/** `PATCH /api/agents/:id` admits two fields, each optional and, when present, strictly typed:
 * `bridgeReady` (add-batch-bridge D2) and `modelListing` (add-model-listing-scope). The global
 * whitelist (`forbidNonWhitelisted`) rejects any other, so a patch can never change the key, the
 * name or the harness. The controller refuses a body carrying neither. `ValidateIf`, not
 * `IsOptional`: the latter would also let an explicit `null` through. */
export class PatchAgentDto {
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  bridgeReady?: boolean;

  @ValidateIf((_, value) => value !== undefined)
  @IsIn(MODEL_LISTING_MODES)
  modelListing?: ModelListing;
}

/** `PUT /api/agents/:id/limits` replaces the pair as a unit (add-agent-rate-and-concurrency-
 * caps): both fields are required, each a whole number or null (no limit). `ValidateIf` skips
 * only an explicit null, so an absent field still fails. */
export class PutAgentLimitsDto {
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(AGENT_LIMIT_MIN)
  @Max(AGENT_LIMIT_MAX)
  maxRequestsPerMinute!: number | null;

  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(AGENT_LIMIT_MIN)
  @Max(AGENT_LIMIT_MAX)
  maxConcurrent!: number | null;
}

/** `PUT /api/agents/:id/silence-alert` (add-agent-health-alerts): the field is required, a whole
 * number of minutes or null (no alert). */
export class SilenceAlertDto {
  @ValidateIf((_, value) => value !== null)
  @IsInt()
  @Min(AGENT_SILENT_AFTER_MIN)
  @Max(AGENT_SILENT_AFTER_MAX)
  afterMinutes!: number | null;
}

/** `PUT /api/agents/:id/default-tier` (add-agent-default-tier): the field is required, a tier
 * key or null (the routing defaults). Whether the key is one of the caller's tiers is the
 * controller's check. */
export class PutAgentDefaultTierDto {
  @ValidateIf((_, value) => value !== null)
  @IsString()
  @Matches(TIER_KEY_PATTERN, { message: 'tierKey must be a lowercase slug (1–64 chars) or null' })
  tierKey!: string | null;
}

export class PutAgentAutoThinkingEffortDto {
  @ValidateIf((_, value) => value !== null)
  @IsIn(AUTO_THINKING_EFFORTS)
  effort!: AutoThinkingEffort | null;
}
