import { HARNESS_TYPES, type HarnessType } from '@polyrouter/shared';
import { IsBoolean, IsIn, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateAgentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;

  @IsIn(HARNESS_TYPES)
  harness!: HarnessType;
}

/** `PATCH /api/agents/:id` admits exactly one field (add-batch-bridge D2): the owner's
 * attestation that the agent's client is set up for the batch bridge's long waits. It is
 * required and strictly boolean, and the global whitelist (`forbidNonWhitelisted`) rejects any
 * other field, so a patch can change nothing but this flag, and never the key, the name or the
 * harness. */
export class PatchAgentDto {
  @IsBoolean()
  bridgeReady!: boolean;
}
