import { readdirSync, readFileSync } from 'node:fs';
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

  // add-batch-admission-limits task 13.12 (design D17, H-F5): the request header and every
  // outcome label are read from the code that owns them, so a rename or a new label fails here.
  it('names the request header and every policy outcome, each read from its owning source', () => {
    const signals = read('packages/control-plane/src/bridge/client-signals.ts');
    const header = /export const BRIDGE_CACHE_TTL_HEADER = '([^']+)'/.exec(signals)?.[1];
    expect(header).toBeDefined();
    expect(section).toContain(`${header}: keep`);

    const metrics = read('packages/control-plane/src/observability/proxy-metrics.ts');
    const list = /export const BRIDGE_CACHE_POLICY_OUTCOMES = \[([^\]]+)\] as const/.exec(
      metrics,
    )?.[1];
    expect(list).toBeDefined();
    const outcomes = [...(list as string).matchAll(/'([a-z_]+)'/g)].map((m) => m[1] as string);
    expect(outcomes).toContain('kept_by_request');
    for (const outcome of outcomes) expect(section, outcome).toContain(`\`${outcome}\``);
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

/** add-batch-admission-limits task 13.12 (design D17): no page implies that a one-hour tier
 * respects Claude Code's five-minute settings without the header. The docs are hard-wrapped, so a
 * "line" is read as the unit a reader sees: one table row, one list item, one paragraph or one
 * line of a code block (its wrapped lines joined). Each unit that names either setting must also
 * name the header or the tier setting `keep`. */
describe('docs/*.md never imply that a 1h tier respects a five-minute Claude Code setting', () => {
  const FIVE_MINUTE_SETTINGS = ['FORCE_PROMPT_CACHING_5M', 'CLAUDE_CODE_PROMPT_CACHE_TTL'];
  const header = 'x-polyrouter-cache-ttl';

  /** The units of one page, as described above. Exported shape: the text of each unit. */
  function units(markdown: string): string[] {
    const out: string[] = [];
    let block: string[] = [];
    let fenced = false;
    const flush = (): void => {
      if (block.length > 0) out.push(block.join(' '));
      block = [];
    };
    for (const line of markdown.split('\n')) {
      if (line.trimStart().startsWith('```')) {
        flush();
        fenced = !fenced;
      } else if (fenced || line.trimStart().startsWith('|')) {
        flush();
        out.push(line);
      } else if (line.trim() === '') {
        flush();
      } else {
        if (/^\s{0,3}([-*]|\d+\.) /.test(line)) flush();
        block.push(line.trim());
      }
    }
    flush();
    return out;
  }

  const pages = readdirSync(fileURLToPath(new URL('../../../docs/', import.meta.url)))
    .filter((name) => name.endsWith('.md'))
    .map((name) => ({ name, text: read(`docs/${name}`) }));

  it('finds the units it is meant to guard, so it cannot pass by scanning nothing', () => {
    const mentioning = pages.flatMap(({ name, text }) =>
      units(text)
        .filter((unit) => FIVE_MINUTE_SETTINGS.some((setting) => unit.includes(setting)))
        .map((unit) => ({ name, unit })),
    );
    // The two table rows and the Claude Code recipe's bullet, at least.
    expect(mentioning.length).toBeGreaterThanOrEqual(3);
    expect(mentioning.some(({ unit }) => unit.startsWith('|'))).toBe(true);
  });

  it('names the header or the tier setting `keep` wherever a five-minute setting is named', () => {
    for (const { name, text } of pages) {
      for (const unit of units(text)) {
        if (!FIVE_MINUTE_SETTINGS.some((setting) => unit.includes(setting))) continue;
        expect(
          unit.includes(header) || unit.includes('`keep`'),
          `${name}: ${unit.slice(0, 120)}`,
        ).toBe(true);
      }
    }
  });
});
