import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DOCUMENTED_1H_WRITE_RULE } from '../src/pricing-rules';

const read = (path: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

/** The operator docs mirror the cache policy (add-bridge-cache-policy, task 12.1): every name an
 * operator types or reads back is checked against the code that owns it, inside the one section
 * the server's `422` sends them to. */
describe('docs/batch-bridge.md "Cache lifetime" mirrors the code', () => {
  const docs = read('docs/batch-bridge.md');
  const start = docs.indexOf('\n### Cache lifetime\n');
  const length = docs.slice(start + 1).search(/\n##{1,2} /);
  const section = docs.slice(start + 1, start + 1 + length);

  it('is the section the tier refusal points at', () => {
    expect(start).toBeGreaterThan(0);
    expect(length).toBeGreaterThan(0);
    expect(read('packages/control-plane/src/routing-config/routing-config.service.ts')).toContain(
      'docs/batch-bridge.md under "Cache lifetime"',
    );
  });

  it('names the four cache variables and no other bridge variable', () => {
    const schema = read('packages/control-plane/src/bridge/bridge-cache.config.ts');
    const owned = [...schema.matchAll(/^ {2}(BRIDGE_[A-Z0-9_]+): z\b/gm)].map((m) => m[1]);
    expect(owned).toHaveLength(4);
    const named = new Set(section.match(/BRIDGE_[A-Z0-9_]+/g));
    expect([...named].sort()).toEqual([...owned].sort());
  });

  it('names the setting, the override field, the label, the read and the event', () => {
    for (const name of [
      'bridgeCacheTtl',
      'batchCacheWrite1hPricePer1m',
      DOCUMENTED_1H_WRITE_RULE.basis,
      DOCUMENTED_1H_WRITE_RULE.url,
      'GET /api/bridge/cache-stats',
      'bridge_cache_below_breakeven',
    ]) {
      expect(section, name).toContain(name);
    }
  });

  it('quotes the layout refusal exactly as the client receives it', () => {
    const errors = read('packages/control-plane/src/proxy/proxy-errors.ts');
    const message = /batch_item_invalid_cache_control: \{[^}]*?message:\s*"([^"]+)"/.exec(
      errors,
    )?.[1];
    expect(message).toBeDefined();
    expect(section).toContain(message);
  });
});
