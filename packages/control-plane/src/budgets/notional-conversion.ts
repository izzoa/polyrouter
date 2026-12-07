import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { BudgetRow } from '@polyrouter/shared/server';
import {
  BUDGET_CONVERSION_PORT,
  type BudgetConversionPort,
} from '../database/budget-conversion.port';
import { BUDGET_READER, type BudgetReader } from '../database/budget.reader';
import { seedBasisCounter } from './basis-seed';
import { SpendCounter } from './spend-counter';

/** What one run of the conversion did. Counts only: nothing here names an owner or a budget. */
export interface ConversionResult {
  /** Budgets this run switched to `cash`. */
  readonly converted: number;
  /** Budgets that could not be seeded or switched and stay `notional` until the next boot. */
  readonly deferred: number;
}

/**
 * Converts every budget metering `notional` to `cash` on boot (stop-pricing-subscriptions
 * D8; reverses archived split-subscription-spend D5).
 *
 * Plan traffic now records cost 0, so a `notional` budget meters exactly what a `cash`
 * budget meters for new traffic: left alone it would be a throttle that silently stopped
 * throttling. For each budget, DISABLED ONES INCLUDED (a disabled budget re-enabled later
 * must not meter a retired basis):
 *
 *  1. SEED the `cash`-namespaced counter for the budget's current period with the reader's
 *     complete `cash` total (the existing basis-change rule: reconcile onto the new key
 *     BEFORE the change takes effect, so the budget is never read as an authoritative
 *     zero while the global heartbeat is fresh);
 *  2. THEN `convertToCash`, a conditional UPDATE, so it is idempotent and safe across
 *     concurrent boots.
 *
 * It is code, not a SQL migration, because a migration cannot seed Redis and would open
 * enforcement until the next reconcile. It runs from `onApplicationBootstrap`, which Nest
 * completes before the server listens, so no request is served between the two steps, and
 * the scheduler's first reconcile waits for it (see `run`).
 *
 * FAILS SAFE PER BUDGET: if Redis is unavailable or one budget's seed fails, THAT budget
 * stays `notional` (it still enforces what it meters, so a `block` budget is never opened
 * by a failed conversion), a warning names the budget id only, the other budgets still
 * convert, boot is never failed, and the next boot retries it. A failure is returned, never
 * thrown out of the step: a throw inside a transaction would roll back (and nothing here
 * runs in one), and a thrown error would fail boot.
 *
 * Block/alert dedupe markers are keyed by budget and period only, so converting re-fires
 * nothing.
 */
@Injectable()
export class NotionalBudgetConversion implements OnApplicationBootstrap {
  private readonly logger = new Logger('NotionalBudgetConversion');
  private running: Promise<ConversionResult> | undefined;

  constructor(
    @Inject(BUDGET_CONVERSION_PORT) private readonly port: BudgetConversionPort,
    @Inject(BUDGET_READER) private readonly reader: BudgetReader,
    private readonly counter: SpendCounter,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.run();
  }

  /**
   * Run the conversion once per process. Memoized, so the budgets module's own bootstrap
   * hook and the scheduler's first reconcile (which awaits this before it registers its
   * schedule) share one run whichever Nest calls first: the scheduler never reconciles a
   * period ahead of the conversion. Never rejects.
   */
  run(): Promise<ConversionResult> {
    this.running ??= this.convertAll().catch((err: unknown) => {
      // Unreachable by construction (every await below is guarded), kept so that no
      // fault in this step can ever fail boot.
      this.logger.warn(`notional budget conversion deferred to the next boot (${errorClass(err)})`);
      return { converted: 0, deferred: 0 };
    });
    return this.running;
  }

  private async convertAll(): Promise<ConversionResult> {
    let notional: BudgetRow[];
    try {
      notional = await this.port.listNotionalBudgets();
    } catch (err) {
      this.logger.warn(
        `notional budget conversion deferred to the next boot: could not list budgets (${errorClass(err)})`,
      );
      return { converted: 0, deferred: 0 };
    }
    // The common boot (every budget already `cash`) is a single indexed read and no wait.
    if (notional.length === 0) return { converted: 0, deferred: 0 };

    // The seed writes through the counter's fail-fast write connection, which rejects at
    // once until it is ready. A Redis that never comes up lapses this wait and every
    // seed below then fails per budget, so each budget stays notional.
    await this.counter.waitWriteReady();

    let converted = 0;
    let deferred = 0;
    for (const budget of notional) {
      const outcome = await this.convertOne(budget);
      if (outcome === 'converted') converted += 1;
      else if (outcome === 'deferred') deferred += 1;
    }
    if (converted > 0) {
      this.logger.log(
        `converted ${String(converted)} notional budget${converted === 1 ? '' : 's'} to cash`,
      );
    }
    return { converted, deferred };
  }

  /** Seed, then switch. `converted`: this call switched it. `already`: it was not
   * `notional` any more (a concurrent boot, or its owner, got there first), which leaves it
   * on `cash`. `deferred`: it stays `notional`. */
  private async convertOne(budget: BudgetRow): Promise<'converted' | 'already' | 'deferred'> {
    try {
      await seedBasisCounter(this.counter, this.reader, { ...budget, meteringBasis: 'cash' });
    } catch {
      // Not best-effort in the other direction: an unseeded key reads as zero spend, so
      // the switch is NOT made. The reason is not logged (the budget id is all a warning
      // names), and the next boot retries.
      this.deferWarning(budget.id);
      return 'deferred';
    }
    try {
      return (await this.port.convertToCash(budget.id)) ? 'converted' : 'already';
    } catch {
      this.deferWarning(budget.id);
      return 'deferred';
    }
  }

  private deferWarning(budgetId: string): void {
    this.logger.warn(
      `budget ${budgetId} stays notional: its conversion to cash is deferred to the next boot`,
    );
  }
}

function errorClass(err: unknown): string {
  return err instanceof Error ? err.constructor.name : 'unknown';
}
