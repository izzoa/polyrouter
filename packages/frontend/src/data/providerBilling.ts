/** The words of a provider's billing and of what a kind change does to model prices
 * (stop-pricing-subscriptions D3, D13; dashboard-config "A custom provider carries a Billing
 * control", "The Other subscription connect form states that requests are recorded at zero",
 * "A kind change names what the new kind does to model prices").
 *
 * One module so the Providers card, the edit dialog and the tests read the same sentences. Pure
 * strings: nothing here decides a price (the server's resolver does), and no state is derived
 * from a model's missing price. */
import type { ApiBillingMode } from './api';

/** The Billing control's three choices, in the order they are offered. */
export const BILLING_OPTIONS: readonly { readonly id: ApiBillingMode; readonly label: string }[] = [
  { id: 'per_token', label: 'Per token' },
  { id: 'flat_rate', label: 'Flat-rate plan' },
  { id: 'free', label: 'Free' },
];

/** The one help line under the control. It says what a flat-rate choice does and what it costs
 * if the plan is in fact metered: such an endpoint would under-report spend. */
export const BILLING_HELP =
  'Flat-rate plan: requests are recorded at $0 and read included — pick it only if your plan does not bill per token.';

/** The one line of cost copy on the "Other subscription" connect form, beside its terms-risk
 * notice (which is about the provider's terms, not about cost). A metered key mislabelled as a
 * subscription records a known zero, so the form says so where the choice is made (D3). */
export const SUBSCRIPTION_COST_LINE =
  'Requests are recorded at $0 whatever the key actually bills.';

/** A billing choice's label, for a confirmation toast. */
export function billingLabel(mode: ApiBillingMode): string {
  return BILLING_OPTIONS.find((o) => o.id === mode)?.label ?? mode;
}

/** The amber note an edit that changes a provider's kind shows: accurate for the CHOSEN kind
 * and never claiming a subscription is priced from the catalog. Null for a kind that carries no
 * note (a custom or local endpoint keeps the prices its owner sets). The server clears a
 * provider's per-model prices when its kind becomes API key or subscription. */
export function kindChangeNote(kind: 'api' | 'sub' | 'custom' | 'local'): string | null {
  switch (kind) {
    case 'api':
      return 'An API-key provider is priced from the catalog — any per-model prices you set are cleared on save.';
    case 'sub':
      return 'No price applies to a subscription provider’s models, and any per-model prices you set are cleared on save.';
    case 'custom':
    case 'local':
      return null;
  }
}
