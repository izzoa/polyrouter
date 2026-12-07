import {
  IsArray,
  IsBoolean,
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';

const SCOPES = ['global', 'agent'] as const;
const WINDOWS = ['day', 'week', 'month'] as const;
const ACTIONS = ['alert', 'block'] as const;
/** What a budget meters (split-subscription-spend). `cash` = money owed. `notional`
 * (cash plus subscription usage at the vendor's API rate) is DEPRECATED
 * (stop-pricing-subscriptions D8): plan traffic now records cost 0, so it is still
 * ACCEPTED, so that an old client's write does not fail, but it is STORED as `cash`, and
 * the dashboard no longer offers it. The enum value, the column and its default stay for
 * rollback. */
const BASES = ['cash', 'notional'] as const;
type BudgetScope = (typeof SCOPES)[number];
type BudgetWindow = (typeof WINDOWS)[number];
type BudgetAction = (typeof ACTIONS)[number];
type MeteringBasis = (typeof BASES)[number];

/** USD ceiling matching the DB `budget_amount_range` check — `round(amount×1e6)`
 * stays a JS-safe integer (µ$). */
const MAX_AMOUNT = 1_000_000_000;

export class CreateBudgetDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name!: string;

  @IsIn(SCOPES)
  scope!: BudgetScope;

  /** The cross-field "agent scope requires an agentId" rule is enforced in the
   * service (→ 422), not here, so a missing agentId is a business rejection rather
   * than a malformed-input 400. */
  @IsOptional()
  @IsString()
  agentId?: string;

  @IsIn(WINDOWS)
  window!: BudgetWindow;

  @IsIn(ACTIONS)
  action!: BudgetAction;

  /** Omitted → `cash`. A new budget always meters money owed: the deprecated `notional`
   * is accepted and stored as `cash`. `ValidateIf(!undefined)` with NO `IsOptional`, like a
   * provider's `billingMode`: `IsOptional` would also skip an explicit `null`, and `null` is not
   * one of the two permitted values — it must be a 400, never a silent basis change. */
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(BASES)
  meteringBasis?: MeteringBasis;

  @IsNumber()
  @IsPositive()
  @Max(MAX_AMOUNT)
  amount!: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  notifyChannelIds?: string[];

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}

export class UpdateBudgetDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsIn(SCOPES)
  scope?: BudgetScope;

  @IsOptional()
  @IsString()
  agentId?: string;

  @IsOptional()
  @IsIn(WINDOWS)
  window?: BudgetWindow;

  @IsOptional()
  @IsIn(ACTIONS)
  action?: BudgetAction;

  /** Omitted → a legacy basis stays as stored. Any value carried is stored as `cash`
   * (the deprecated `notional` included), after seeding the cash counter when the budget
   * was still `notional`. `ValidateIf(!undefined)` with NO `IsOptional`, like a provider's
   * `billingMode`: an explicit `null` is not one of the two permitted values, and `IsOptional`
   * would let it through to `storedBasis`, which maps everything but `undefined` to `cash` —
   * so a threshold edit carrying `meteringBasis: null` would silently convert a legacy budget
   * and could release a block held by historical subscription value. It is a 400 instead. */
  @ValidateIf((_, v) => v !== undefined)
  @IsIn(BASES)
  meteringBasis?: MeteringBasis;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(MAX_AMOUNT)
  amount?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  notifyChannelIds?: string[];

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;
}
