/**
 * The per-owner `prompt_cache_key` of a bridged OpenAI item (add-bridge-cache-policy D9): a
 * stable pseudonym that separates one tenant's cache accounting from another's without telling
 * the provider anything it can link to a polyrouter identity.
 *
 * It is derived from the owner id ALONE (never a prompt, an agent name, an email or a tier key),
 * so it is not a prompt-derived value. The construction and the secret are the fingerprint's,
 * under a label of its own, so no fingerprint key can equal it and rotating the secret rotates
 * every owner's key. Pure: no clock and no randomness.
 */
import { createHmac } from 'node:crypto';

const DERIVATION_LABEL = 'bridge-cache-key/v1';

/** `pck_` and the first 32 hex characters of `HMAC(K, owner)`: 36 characters, where
 * `K = HMAC(apiKeyHmacSecret, 'bridge-cache-key/v1')`. */
export function promptCacheKeyFor(apiKeyHmacSecret: string, owner: string): string {
  const key = createHmac('sha256', apiKeyHmacSecret).update(DERIVATION_LABEL).digest();
  return `pck_${createHmac('sha256', key).update(owner, 'utf8').digest('hex').slice(0, 32)}`;
}
