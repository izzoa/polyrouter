import { and, asc, eq } from 'drizzle-orm';
import { budgets, type BudgetRow } from '@polyrouter/shared/server';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

/** DI token for the notional-to-cash boot conversion's port (stop-pricing-subscriptions D8). */
export const BUDGET_CONVERSION_PORT = 'polyrouter:budget-conversion-port';

/**
 * The narrow, system-level capability the boot conversion of `notional` budgets needs,
 * beside the scheduler's `BudgetReader` (stop-pricing-subscriptions D8).
 *
 * CROSS-OWNER BY DESIGN, and used ONLY by `NotionalBudgetConversion` at boot. Neither
 * piece of the existing surface can do the job: the scheduler's `listActiveBudgets` lists
 * ENABLED budgets only (a disabled budget re-enabled later must not meter a retired
 * basis), and the owner-scoped `db.budgets` repository cannot write by id without a
 * principal. Invariant 5's central scoping is unchanged for every request handler: this
 * port is not exported to any module that serves one, it exposes exactly the two methods
 * below, and it never takes a caller-selected owner.
 */
export interface BudgetConversionPort {
  /** Every budget whose metering basis is `notional`, enabled or not, across all owners. */
  listNotionalBudgets(): Promise<BudgetRow[]>;
  /**
   * `UPDATE budget SET metering_basis = 'cash' WHERE id = $1 AND metering_basis = 'notional'`.
   * The `notional` predicate makes it idempotent and safe across concurrent boots and
   * against an owner's own write in between: it only ever flips a budget that is still
   * `notional`. Resolves true iff THIS call changed the row.
   */
  convertToCash(id: string): Promise<boolean>;
}

/** Built inside DatabaseModule (which alone holds the private drizzle handle); only the
 * `BUDGET_CONVERSION_PORT` token is exported, never the raw handle. */
export function buildBudgetConversionPort(db: NodePgDatabase): BudgetConversionPort {
  return {
    async listNotionalBudgets() {
      return db
        .select()
        .from(budgets)
        .where(eq(budgets.meteringBasis, 'notional'))
        .orderBy(asc(budgets.createdAt), asc(budgets.id));
    },
    async convertToCash(id) {
      const flipped = await db
        .update(budgets)
        .set({ meteringBasis: 'cash' })
        .where(and(eq(budgets.id, id), eq(budgets.meteringBasis, 'notional')))
        .returning({ id: budgets.id });
      return flipped.length > 0;
    },
  };
}
