/**
 * The ONE rate polyrouter computes rather than reads (add-bridge-cache-policy; decided by the
 * user, 2026-11-26): Anthropic's documented 1-hour batch cache write, 2 x the batch input rate.
 * The statements it rests on and the page that documents it are in `pricing-rules`. Pure: no
 * clock, no I/O. It is applied by price resolution only, and nothing it returns is ever written
 * back to the catalog.
 */
import { DOCUMENTED_1H_WRITE_RULE } from '../../pricing-rules';
import type { ModelPriceRow } from '../db/schema';

/** The computed batch 1-hour write rate of one catalog row, per 1M, or null when the rule does
 * not apply to it: another family, no batch input rate, or a 1-hour figure of its own (a
 * sourced value always wins). */
export function documentedBatch1hWrite(
  row: Pick<ModelPriceRow, 'modelKey' | 'batchInputPricePer1m' | 'batchCacheWrite1hPricePer1m'>,
): number | null {
  const input = row.batchInputPricePer1m;
  if (!row.modelKey.startsWith(`${DOCUMENTED_1H_WRITE_RULE.family}:`)) return null;
  if (row.batchCacheWrite1hPricePer1m !== null) return null;
  if (input === null || !Number.isFinite(input) || input < 0) return null;
  return DOCUMENTED_1H_WRITE_RULE.multiplier * input;
}
