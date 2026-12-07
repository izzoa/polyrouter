import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  PERSISTENCE_PORT,
  type BudgetPatch,
  type BudgetRow,
  type PersistencePort,
  type Principal,
} from '@polyrouter/shared/server';
import { BUDGET_READER, type BudgetReader } from '../database/budget.reader';
import { BudgetCache } from './budget-cache';
import { seedBasisCounter } from './basis-seed';
import type { CreateBudgetDto, UpdateBudgetDto } from './budgets.dto';
import { SpendCounter } from './spend-counter';

/** The API view of a budget (no secrets to hide; channel ids as an array). */
export interface SafeBudget {
  id: string;
  name: string;
  scope: string;
  agentId: string | null;
  window: string;
  action: string;
  /** What this budget meters: `cash` (money owed), or the DEPRECATED `notional` (also counts
   * subscription usage recorded at API rates before subscriptions stopped being priced),
   * which only a budget the boot conversion has not reached yet still carries
   * (stop-pricing-subscriptions D8). */
  meteringBasis: string;
  amount: number;
  notifyChannelIds: string[];
  enabled: boolean;
  createdAt: Date;
}

/** Empty/whitespace agentId is treated as "no agent" (so it can't slip past the
 * agent-requires-agentId rule and land a blank id that never matches a request). */
function normAgentId(a: string | null | undefined): string | null {
  const t = a?.trim();
  return t ? t : null;
}

/** The basis a write is STORED with (stop-pricing-subscriptions D8). The API still accepts
 * `notional` (deprecated) so an old client's write does not fail, but no budget is ever
 * written onto it again: any basis a write carries is stored as `cash`. `undefined` (the
 * write omitted it) stays `undefined`, so an update that leaves it out keeps a legacy
 * basis as stored. */
function storedBasis(requested: 'cash' | 'notional' | undefined): 'cash' | undefined {
  return requested === undefined ? undefined : 'cash';
}

function toSafe(r: BudgetRow): SafeBudget {
  return {
    id: r.id,
    name: r.name,
    scope: r.scope,
    agentId: r.agentId,
    window: r.window,
    action: r.action,
    meteringBasis: r.meteringBasis,
    amount: r.amount,
    notifyChannelIds: r.notifyChannelIds ? r.notifyChannelIds.split(',').filter((s) => s) : [],
    enabled: r.enabled,
    createdAt: r.createdAt,
  };
}

/** Ownership-scoped budget CRUD (#16, spec §5/§10). Every access goes through the
 * owner-scoped `db.budgets` repository (invariant 5). Writes invalidate the
 * owner's block-check cache so enforcement picks up the change promptly. */
@Injectable()
export class BudgetsCrudService {
  private static readonly log = new Logger(BudgetsCrudService.name);

  constructor(
    @Inject(PERSISTENCE_PORT) private readonly db: PersistencePort,
    private readonly cache: BudgetCache,
    // OPTIONAL on purpose: these serve only the best-effort counter seed on a
    // metering-basis change. Budget CRUD is a Postgres concern — editing a budget must
    // not fail because Redis is unavailable, and the scheduler's next reconcile fills
    // the counter in regardless. Production wiring provides both (BudgetsModule).
    @Optional() private readonly counter?: SpendCounter,
    @Optional() @Inject(BUDGET_READER) private readonly reader?: BudgetReader,
  ) {}

  /** Populate the counter key a basis change moves this budget onto, so it is never
   * read as an authoritative zero before the scheduler's next reconcile (the seed itself
   * is `seedBasisCounter`, shared with the boot conversion of notional budgets). */
  private async seedCounterForBasis(b: BudgetRow): Promise<void> {
    if (this.counter === undefined || this.reader === undefined) {
      BudgetsCrudService.log.warn('metering-basis change refused: counter seed unwired');
      throw new ServiceUnavailableException(
        'cannot change what this budget counts right now — spend metering is unavailable',
      );
    }
    try {
      await seedBasisCounter(this.counter, this.reader, b);
    } catch (err) {
      // NOT best-effort. An unseeded key reads as zero spend, so letting the basis
      // change land anyway would silently disable this budget until the next reconcile.
      // Refuse the change instead and leave the budget metering exactly as it was.
      BudgetsCrudService.log.warn(`metering-basis seed failed: ${String((err as Error).message)}`);
      throw new ServiceUnavailableException(
        'could not switch what this budget counts — try again shortly',
      );
    }
  }

  async list(principal: Principal): Promise<SafeBudget[]> {
    return (await this.db.budgets.list(principal)).map(toSafe);
  }

  async get(principal: Principal, id: string): Promise<SafeBudget> {
    const row = await this.db.budgets.findById(principal, id);
    if (row === null) throw new NotFoundException();
    return toSafe(row);
  }

  async create(principal: Principal, dto: CreateBudgetDto): Promise<SafeBudget> {
    const agentId = dto.scope === 'agent' ? normAgentId(dto.agentId) : null;
    if (dto.scope === 'agent' && agentId === null) {
      throw new UnprocessableEntityException('an agent-scoped budget requires an agentId');
    }
    const row = await this.db.budgets.insert(principal, {
      name: dto.name,
      scope: dto.scope,
      agentId,
      window: dto.window,
      action: dto.action,
      // A new budget ALWAYS meters money owed, whatever it asked for: the deprecated
      // `notional` is accepted and stored as `cash` (stop-pricing-subscriptions D8). The
      // DB column still defaults to `notional` (rollback and old clients stay valid), so a
      // new one is always written explicitly and that default never applies to it.
      meteringBasis: storedBasis(dto.meteringBasis) ?? 'cash',
      amount: dto.amount,
      notifyChannelIds: (dto.notifyChannelIds ?? []).join(','),
      enabled: dto.enabled ?? true,
    });
    this.cache.invalidate(principal);
    return toSafe(row);
  }

  async update(principal: Principal, id: string, dto: UpdateBudgetDto): Promise<SafeBudget> {
    const existing = await this.db.budgets.findById(principal, id);
    if (existing === null) throw new NotFoundException();

    // Validate the MERGED state (a scope/agentId change is re-validated): an agent
    // budget must carry an agent; a global budget must not.
    const scope = dto.scope ?? existing.scope;
    let agentId = dto.agentId !== undefined ? normAgentId(dto.agentId) : existing.agentId;
    if (scope === 'agent') {
      if (agentId === null) {
        throw new UnprocessableEntityException('an agent-scoped budget requires an agentId');
      }
    } else {
      agentId = null;
    }

    const patch: BudgetPatch = { agentId };
    if (dto.name !== undefined) patch.name = dto.name;
    if (dto.scope !== undefined) patch.scope = dto.scope;
    if (dto.window !== undefined) patch.window = dto.window;
    if (dto.action !== undefined) patch.action = dto.action;
    // A write that carries a basis stores `cash` whatever it names (the deprecated
    // `notional` included); one that omits it leaves a legacy basis exactly as stored.
    const requestedBasis = storedBasis(dto.meteringBasis);
    if (requestedBasis !== undefined) patch.meteringBasis = requestedBasis;
    if (dto.amount !== undefined) patch.amount = dto.amount;
    if (dto.notifyChannelIds !== undefined) patch.notifyChannelIds = dto.notifyChannelIds.join(',');
    if (dto.enabled !== undefined) patch.enabled = dto.enabled;

    // A basis change moves this budget onto a different counter key, which does not
    // exist yet — and a missing counter reads as an authoritative ZERO (not as
    // "enforcement unavailable") while the global reconcile heartbeat stays fresh from
    // other budgets. So the new key must be populated BEFORE the change is visible:
    // seeding after the commit leaves a window where a concurrent request loads the new
    // basis and meters against nothing.
    // The only basis change left is a legacy `notional` budget moving to `cash` — by its
    // owner's choice or by a `notional` write stored as `cash` — and it is seeded first.
    const changingBasis = requestedBasis !== undefined && requestedBasis !== existing.meteringBasis;
    if (changingBasis) {
      await this.seedCounterForBasis({ ...existing, ...patch } as BudgetRow);
    }

    const row = await this.db.budgets.update(principal, id, patch);
    if (row === null) throw new NotFoundException();
    this.cache.invalidate(principal);
    return toSafe(row);
  }

  async remove(principal: Principal, id: string): Promise<{ deleted: boolean }> {
    const deleted = await this.db.budgets.remove(principal, id);
    if (!deleted) throw new NotFoundException();
    this.cache.invalidate(principal);
    return { deleted };
  }
}
