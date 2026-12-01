import { parseModelVariant, type ModelRow, type ProviderRow } from '@polyrouter/shared/server';

/** The aggregator twin's captured listed rates for a model (add-batch-inference D7): the batch
 * price's last resort when the catalog has none. Null when the model has no `:batch` twin on its
 * provider. Shared by the submit path, the bridge's pre-flight and the tier's cache-lifetime
 * gate (add-bridge-cache-policy), so all of them read one twin. */
export function listedTwinOf(
  models: readonly ModelRow[],
  provider: ProviderRow,
  model: ModelRow,
): {
  inputPricePer1m: number | null;
  outputPricePer1m: number | null;
  cacheReadPricePer1m: number | null;
  cacheWritePricePer1m: number | null;
} | null {
  const twin = models.find(
    (m) =>
      m.providerId === provider.id &&
      m.variant === 'batch' &&
      parseModelVariant(m.externalModelId)?.base === model.externalModelId,
  );
  return twin !== undefined
    ? {
        inputPricePer1m: twin.listedInputPricePer1m,
        outputPricePer1m: twin.listedOutputPricePer1m,
        cacheReadPricePer1m: twin.listedCacheReadPricePer1m,
        cacheWritePricePer1m: twin.listedCacheWritePricePer1m,
      }
    : null;
}
