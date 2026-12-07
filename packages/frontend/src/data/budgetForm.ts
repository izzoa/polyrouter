import type { BudgetForm, MeteringBasis } from '../types';

/**
 * The budget form's metering basis (stop-pricing-subscriptions D8). `notional` is deprecated:
 * every budget on it is converted to `cash` on the server's boot, the API stores a write that
 * carries it as `cash`, and the form offers `cash` alone. A budget the conversion has not
 * reached yet still reports `notional`, so the form keeps the basis it LOADED beside the one
 * currently picked, and only a change the owner made is ever sent.
 */

/** The part of the form these rules read. */
type BasisState = Pick<BudgetForm, 'meteringBasis' | 'loadedBasis'>;

/** What the owner changed: the picked basis differs from the one the form opened with. */
export function basisChanged(f: BasisState): boolean {
  return f.meteringBasis !== f.loadedBasis;
}

/**
 * The `meteringBasis` a save carries: the picked basis when the owner changed it, nothing
 * otherwise. Sending the loaded basis back on every save would convert a legacy budget
 * silently on an unrelated edit of its amount (the server stores any basis it is sent as
 * `cash`), and a new budget needs no basis at all (the server's default is `cash`).
 */
export function basisToSend(f: BasisState): { meteringBasis?: MeteringBasis } {
  return basisChanged(f) ? { meteringBasis: f.meteringBasis } : {};
}

/**
 * True while saving WOULD convert a legacy budget to cash: the budget was loaded on the
 * deprecated `notional` basis and the owner picked money spent. The form says so in one line.
 */
export function convertsLegacyBasis(f: BasisState): boolean {
  return f.loadedBasis === 'notional' && f.meteringBasis === 'cash';
}

/** True for a budget the conversion has not reached: its stored basis is shown read-only. */
export function isLegacyBasis(f: Pick<BudgetForm, 'loadedBasis'>): boolean {
  return f.loadedBasis === 'notional';
}

/* The Counts control's painted words (dashboard-config "The budget form offers the cash basis
 * alone and shows a legacy basis read-only", "The budget form sends a basis only when changed
 * and says a change converts"). Beside the rules that decide which of them shows, so the form
 * and its tests read the same sentences. */

/** The one option the control offers. */
export const CASH_OPTION = 'Money spent';

/** The stored basis of a legacy budget, as read-only text beside the option: labelled legacy,
 * never a control, because the basis is deprecated and cannot be picked. */
export const LEGACY_BASIS_OPTION = 'Legacy basis';

/** The caption under the control for a new budget or one on `cash`. It states that subscription
 * requests never use the budget up. */
export const CASH_CAPTION =
  'Counts only what you are billed for. Subscription requests are prepaid, so they never use up this budget.';

/** The caption for a legacy budget, whose stored basis is neither of the two the form offers
 * to pick. It says what that basis still counts, and that subscription requests never use the
 * budget up, so the stored basis is never read as a claim about money spent alone. The second
 * sentence is scoped to traffic served SINCE the pricing change, because a notional budget whose
 * boot conversion failed can still be held at its limit by historical subscription usage — the
 * unconditional claim would contradict the first sentence (the Limits card already scopes it). */
export const LEGACY_CAPTION =
  'This budget still counts subscription usage recorded at API rates before subscriptions stopped being priced. Subscription requests served since never use it up.';

/** The one line shown while saving WOULD convert a legacy budget to cash. */
export const CONVERTS_LINE = 'Saving converts this budget to count money spent alone.';
