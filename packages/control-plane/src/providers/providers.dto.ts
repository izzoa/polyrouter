import { Transform } from 'class-transformer';
import {
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { REASONING_EFFORT_SCALE } from '@polyrouter/shared';
import { BILLING_MODES, type BillingMode } from '@polyrouter/shared/server';

export const PROVIDER_KINDS = ['api_key', 'subscription', 'custom', 'local'] as const;
export const PROVIDER_PROTOCOLS = ['openai_compatible', 'anthropic_compatible'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];
export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number];

// Per-provider outbound token-cap spelling (add-max-tokens-spelling). Each non-`auto`
// value IS the literal OpenAI wire field to emit; `auto` is kind-derived at resolution.
export const MAX_TOKENS_SPELLINGS = ['auto', 'max_completion_tokens', 'max_tokens'] as const;
export type MaxTokensSpelling = (typeof MAX_TOKENS_SPELLINGS)[number];

/** Resolve the persisted per-provider preference to the concrete data-plane quirk.
 * A non-`auto` value passes through as the literal wire field; `auto` derives from
 * kind — a `local` endpoint gets legacy `max_tokens` (it accepts only that and
 * silently ignores the modern field, which would drop the caller's cap), everything
 * else keeps the modern `max_completion_tokens` that o-series/reasoning models require. */
export function resolveMaxTokensSpelling(
  kind: ProviderKind,
  pref: MaxTokensSpelling,
): 'max_completion_tokens' | 'max_tokens' {
  if (pref !== 'auto') return pref;
  return kind === 'local' ? 'max_tokens' : 'max_completion_tokens';
}

/** The resolved `AdapterQuirks` fragment for a provider — populated ONLY for
 * `openai_compatible` (Anthropic always emits `max_tokens`; Responses drops the cap),
 * so the option is inert elsewhere. Applied at every `ProviderConfig` assembly site. */
export function providerMaxTokensQuirks(
  protocol: string,
  kind: ProviderKind,
  pref: MaxTokensSpelling,
): { readonly maxTokensSpelling: 'max_completion_tokens' | 'max_tokens' } | undefined {
  if (protocol !== 'openai_compatible') return undefined;
  return { maxTokensSpelling: resolveMaxTokensSpelling(kind, pref) };
}

// `require_tld: false` accepts a single-label host like `localhost:11434` (the
// canonical Ollama endpoint, A-42). This is a SHAPE check only — address safety
// (private/loopback/metadata, loopback gated on MODE=selfhosted) is enforced by the
// service's SSRF gate, which is where the address decision belongs.
const urlOpts = { protocols: ['http', 'https'], require_protocol: true, require_tld: false };

export class CreateProviderDto {
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name!: string;

  @IsIn(PROVIDER_KINDS)
  kind!: ProviderKind;

  @IsIn(PROVIDER_PROTOCOLS)
  protocol!: ProviderProtocol;

  // Address safety (private/metadata, userinfo, query/fragment) is enforced by
  // the service's SSRF gate — this only checks URL shape.
  @IsUrl(urlOpts)
  baseUrl!: string;

  @IsOptional()
  @IsString()
  @MaxLength(8192)
  credential?: string;

  /** Upstream patience overrides (fix-long-call-timeouts): 1s–1h; null = inherit. */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1000)
  @Max(3_600_000)
  firstByteTimeoutMs?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1000)
  @Max(3_600_000)
  idleTimeoutMs?: number | null;

  /** Outbound token-cap spelling: an OpenAI wire field or `auto` (kind-derived).
   * `ValidateIf(!undefined)` rejects an explicit `null` (a fourth state the resolver
   * can't take) with 400 while letting an omitted field fall to the `auto` default. */
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(MAX_TOKENS_SPELLINGS)
  maxTokensSpelling?: MaxTokensSpelling;

  /** How a `custom` endpoint is billed (stop-pricing-subscriptions D13): `per_token` (the default,
   * today's behaviour), `flat_rate` (records included) or `free` (records a labelled zero). Omitted
   * takes the schema default. `ValidateIf(!undefined)` with NO `IsOptional`, like `maxTokensSpelling`:
   * an explicit `null` is a fourth state the NOT NULL column and the resolver cannot take, so it is
   * a 400. Anything other than `per_token` is a 422 in the service unless the kind is `custom`. */
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(BILLING_MODES)
  billingMode?: BillingMode;

  /** add-auto-prune-unlisted-models: whether a successful sync deletes this provider's
   * unreferenced models after they have stayed unlisted for seven days. Omitted keeps the
   * default (create: on) or the stored value (update). `ValidateIf(!undefined)` with NO
   * `IsOptional` — `IsOptional` would also skip `null`, letting a fourth value through to
   * a NOT NULL column; an explicit `null` is a 400. */
  @ValidateIf((_, v) => v !== undefined)
  @IsBoolean()
  autoPruneUnlisted?: boolean;
}

export class UpdateProviderDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsIn(PROVIDER_KINDS)
  kind?: ProviderKind;

  @IsOptional()
  @IsIn(PROVIDER_PROTOCOLS)
  protocol?: ProviderProtocol;

  @IsOptional()
  @IsUrl(urlOpts)
  baseUrl?: string;

  // Present-but-empty clears the stored credential; omitted preserves it.
  @IsOptional()
  @IsString()
  @MaxLength(8192)
  credential?: string;

  /** Explicit null clears back to inherit; omitted preserves (fix-long-call-timeouts). */
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1000)
  @Max(3_600_000)
  firstByteTimeoutMs?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1000)
  @Max(3_600_000)
  idleTimeoutMs?: number | null;

  /** Omitted preserves the stored value; an explicit `null` is rejected (400). */
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(MAX_TOKENS_SPELLINGS)
  maxTokensSpelling?: MaxTokensSpelling;

  /** stop-pricing-subscriptions D13. Omitted preserves the stored value; an explicit `null` is
   * rejected (400), like `maxTokensSpelling`. Anything other than `per_token` is a 422 in the
   * service when the RESULTING kind (the patch merged over the stored row) is not `custom`. */
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(BILLING_MODES)
  billingMode?: BillingMode;

  /** add-auto-prune-unlisted-models: whether a successful sync deletes this provider's
   * unreferenced models after they have stayed unlisted for seven days. Omitted keeps the
   * default (create: on) or the stored value (update). `ValidateIf(!undefined)` with NO
   * `IsOptional` — `IsOptional` would also skip `null`, letting a fourth value through to
   * a NOT NULL column; an explicit `null` is a 400. */
  @ValidateIf((_, v) => v !== undefined)
  @IsBoolean()
  autoPruneUnlisted?: boolean;

  /** allow-preset-client-identity: the per-provider identity-imitation switch. UPDATE only
   * (create builds non-preset rows, so `forbidNonWhitelisted` rejects it there). Omitted
   * preserves; an explicit `null` is a 400 (same idiom as `autoPruneUnlisted`, no
   * `IsOptional`). `true` is a 422 in the service unless imitation is available. This
   * boolean is the ONLY identity input the API accepts: no header names or values. */
  @ValidateIf((_, v) => v !== undefined)
  @IsBoolean()
  imitateClientIdentity?: boolean;

  /** add-subscription-usage-history (design D7): the per-provider usage-schedule switch. Omitted
   * preserves; an explicit `null` is a 400 (same idiom as `imitateClientIdentity`). Accepted only
   * on a provider whose preset declares a usage endpoint (else the service answers 422). */
  @ValidateIf((_, v) => v !== undefined)
  @IsBoolean()
  checkPlanUsage?: boolean;
}

const asBool = ({ value }: { value: unknown }): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export class ListModelsQueryDto {
  @IsOptional()
  @IsString()
  providerId?: string;

  @IsOptional()
  @Transform(asBool)
  @IsBoolean()
  isFree?: boolean;

  @IsOptional()
  @Transform(asBool)
  @IsBoolean()
  supportsTools?: boolean;

  @IsOptional()
  @Transform(asBool)
  @IsBoolean()
  supportsVision?: boolean;
}

/** Set a custom/local model's user-entered prices (#18 §7.7). Primitive shape
 * only — the paired/free cross-field rule is enforced in the service against the
 * fields PRESENT in the body (not merged with the existing row). */
export class UpdateModelPricingDto {
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  inputPricePer1m?: number;

  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  outputPricePer1m?: number;

  @IsOptional()
  @IsBoolean()
  isFree?: boolean;

  /** The owner's statement of the reasoning-effort levels this model supports
   * (add-reasoning-effort-mapping): distinct levels from the neutral scale, or `null` to clear
   * (back to the bundled table, else unknown). An empty list means "takes no effort". Applies
   * to a model of ANY provider kind and may be sent alone, without any price field. */
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(REASONING_EFFORT_SCALE as readonly string[], { each: true })
  reasoningEfforts?: string[] | null;
}
