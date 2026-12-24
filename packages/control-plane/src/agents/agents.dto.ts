import {
  HARNESS_TYPES,
  MODEL_LISTING_MODES,
  type HarnessType,
  type ModelListing,
} from '@polyrouter/shared';
import { IsBoolean, IsIn, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';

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
