import type { BudgetRow } from '@polyrouter/shared/server';
import type { BudgetReader, MeteringBasis } from '../database/budget.reader';
import { periodInfo, type BudgetWindow } from './period';
import type { SpendCounter } from './spend-counter';

/**
 * Populate the counter key a budget's metering basis lives on, for its CURRENT period,
 * with that period's complete total for that basis (the monotonic `reconcileMax`), so the
 * budget is never read as an authoritative zero before the scheduler's next reconcile.
 * Reconciliation recomputes the WHOLE period from the ledgers, so nothing is lost by the
 * move: the seed carries the complete total.
 *
 * The one seed rule, shared by the two callers that move a budget onto another basis:
 * `BudgetsCrudService` (an owner's switch, or a deprecated `notional` write stored as
 * `cash`) and `NotionalBudgetConversion` (the boot conversion, stop-pricing-subscriptions
 * D8). `b.meteringBasis` is the basis being moved ONTO. A failure is thrown as it came:
 * each caller decides what a failed seed means (the API refuses the change with a 503,
 * the boot conversion leaves the budget as it was).
 */
export async function seedBasisCounter(
  counter: SpendCounter,
  reader: BudgetReader,
  b: BudgetRow,
  now: Date = new Date(),
): Promise<void> {
  const window = b.window as BudgetWindow;
  const { periodId, startMs, endMs } = periodInfo(window, now);
  const scopeId = b.scope === 'agent' ? (b.agentId ?? 'global') : 'global';
  const owner = b.ownerUserId;
  const basis = b.meteringBasis as MeteringBasis;
  const spend = await reader.spendMicrosFor(
    owner,
    b.scope === 'agent' ? b.agentId : null,
    new Date(startMs),
    new Date(endMs),
    basis,
  );
  await counter.reconcileMax(
    counter.key(owner, b.scope, scopeId, window, periodId, basis),
    spend.micros,
    Math.max(1, endMs - now.getTime()),
  );
}
