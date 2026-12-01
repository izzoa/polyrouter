// add-bridge-cache-policy task 9.3 (design D9): the per-owner cache key is a stable pseudonym of
// the owner id alone, under the agent-key secret and a label of its own.
import { createHmac } from 'node:crypto';
import { promptCacheKeyFor } from './cache-key';
import { bridgeKeys } from './fingerprint';

const SECRET = 'd'.repeat(64);
const OWNER = '0f9d2c7a-5b1e-4c0a-9e4f-2a7b6c1d3e5f';

/** The construction, written out, under any label. */
const underLabel = (label: string, secret: string, owner: string): string =>
  `pck_${createHmac('sha256', createHmac('sha256', secret).update(label).digest())
    .update(owner)
    .digest('hex')
    .slice(0, 32)}`;

describe('promptCacheKeyFor (add-bridge-cache-policy D9)', () => {
  it('is 36 characters, `pck_` and 32 hex, and stable for one owner and secret', () => {
    const key = promptCacheKeyFor(SECRET, OWNER);
    expect(key).toMatch(/^pck_[0-9a-f]{32}$/);
    expect(key).toHaveLength(36);
    expect(promptCacheKeyFor(SECRET, OWNER)).toBe(key);
  });

  it('is HMAC(HMAC(secret, "bridge-cache-key/v1"), owner), and nothing else goes in', () => {
    expect(promptCacheKeyFor(SECRET, OWNER)).toBe(underLabel('bridge-cache-key/v1', SECRET, OWNER));
    // A different label is a different key.
    expect(underLabel('bridge-cache-key/v2', SECRET, OWNER)).not.toBe(
      promptCacheKeyFor(SECRET, OWNER),
    );
  });

  it('differs between owners and rotates with the secret', () => {
    const other = '7c1d3e5f-2a7b-4c0a-9e4f-0f9d2c7a5b1e';
    expect(promptCacheKeyFor(SECRET, other)).not.toBe(promptCacheKeyFor(SECRET, OWNER));
    const rotated = 'e'.repeat(64);
    for (const owner of [OWNER, other]) {
      expect(promptCacheKeyFor(rotated, owner)).not.toBe(promptCacheKeyFor(SECRET, owner));
    }
  });

  it('contains neither the owner id nor an email', () => {
    for (const owner of [OWNER, 'someone@example.test']) {
      const key = promptCacheKeyFor(SECRET, owner);
      expect(key).not.toContain(owner);
      expect(key).not.toContain(owner.replace(/-/g, '').slice(0, 8));
      expect(key).not.toContain('someone');
    }
  });

  it('is not under the fingerprint’s key', () => {
    const fingerprint = bridgeKeys({
      secret: SECRET,
      owner: OWNER,
      agent: 'agent-1',
      tierKey: 'night',
      protocol: 'openai',
      wireBody: { model: 'night' },
      headers: {},
      now: new Date(),
    })[0]!;
    const key = promptCacheKeyFor(SECRET, OWNER);
    expect(fingerprint).not.toContain(key.slice('pck_'.length));
    expect(key).not.toBe(underLabel('bridge-fp/v1', SECRET, OWNER));
  });
});
