/**
 * Entry mode on the Routing page (add-batch-mode-routing, phase 5).
 *
 * Two properties carry this feature, and both are easy to lose:
 *
 * A mode must survive every LOCAL path. The wire carries ids on legacy clients and
 * the optimistic queue used to carry ids too, so a drag, an add, or a remove could
 * clear a tenant's reservations before any request was sent.
 *
 * Unreserving must always be reachable. The control is gated on the provider being
 * batch-capable — but a provider can lose its seam under a stored reservation, and
 * a chain replacement resubmits every entry, so gating on capability alone would
 * leave that tier uneditable.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { FakeApiClient } from './test/fakeClient';
import type { ModelDto, RuleDto, TierDto, TierEntryDto } from './data/api';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

const TIER: TierDto = {
  interactiveMode: 'refuse',
  bridgeAttemptDeadlineMs: 10_800_000,
  bridgeTurnTotalMs: 86_400_000,
  bridgeCacheTtl: 'keep',
  id: 't1',
  key: 'default',
  displayName: null,
  description: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const model = (id: string, over: Partial<ModelDto> = {}): ModelDto => ({
  id,
  providerId: 'p1',
  externalModelId: id,
  displayName: null,
  // contextWindow omitted: absent = unknown (honest-model-capabilities)
  supportsTools: false,
  supportsVision: false,
  supportsReasoning: false,
  isFree: false,
  inputPricePer1m: 1,
  outputPricePer1m: 2,
  effectivePrice: null,
  listedPrice: null,
  variant: null,
  baseExternalModelId: null,
  batchCapable: true,
  batchEffectivePrice: null,
  lastSyncedAt: null,
  unlistedSince: null,
  ...over,
});

const entry = (modelId: string, position: number, mode: 'any' | 'batch' = 'any'): TierEntryDto => ({
  id: `e-${modelId}`,
  tierId: 't1',
  modelId,
  position,
  mode,
  model: { id: modelId, providerId: 'p1', externalModelId: modelId, displayName: null },
});

function makeFake(
  entries: TierEntryDto[],
  models: ModelDto[] = [model('m1'), model('m2')],
): FakeApiClient {
  return new FakeApiClient({
    tiers: [TIER],
    tierEntries: { t1: entries },
    models: { p1: models },
    providers: [{ id: 'p1', name: 'OpenRouter' } as never],
  });
}

async function mount(fake: FakeApiClient): Promise<{
  host: HTMLElement;
  store: AppStore;
  dispose: () => void;
}> {
  const store = createAppStore(fake);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const dispose = render(
    () => (
      <AppProvider store={store}>
        <App live={false} />
      </AppProvider>
    ),
    host,
  );
  await flush();
  store.go('routing');
  await flush();
  await flush();
  return {
    host,
    store,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

const sentAt = (f: FakeApiClient, i: number): { modelId: string; mode?: string }[] =>
  f.callLog.filter((c) => c.method === 'replaceTierEntries')[i]?.args[1] as never;
const lastSent = (f: FakeApiClient): { modelId: string; mode?: string }[] => {
  const w = f.callLog.filter((c) => c.method === 'replaceTierEntries');
  return w[w.length - 1]?.args[1] as never;
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('a mode survives every local path (task 5.1)', () => {
  it('is preserved by a reorder, an add, and a remove', async () => {
    const fake = makeFake(
      [entry('m1', 0, 'batch'), entry('m2', 1)],
      [model('m1'), model('m2'), model('m3')],
    );
    const h = await mount(fake);
    try {
      h.store.setPrimaryTierModel('t1', 'm2');
      await flush();
      expect(lastSent(fake)).toEqual([
        { modelId: 'm2', mode: 'any' },
        { modelId: 'm1', mode: 'batch' },
      ]);

      h.store.addTierModel('t1', 'm3');
      await flush();
      expect(lastSent(fake).find((e) => e.modelId === 'm1')?.mode).toBe('batch');
      expect(lastSent(fake).find((e) => e.modelId === 'm3')?.mode).toBe('any');

      h.store.removeTierModel('t1', 'm2');
      await flush();
      expect(lastSent(fake).find((e) => e.modelId === 'm1')?.mode).toBe('batch');
    } finally {
      h.dispose();
    }
  });

  it('is restored by a rollback, not just the order', async () => {
    // The confirmed baseline is what a failed write rolls back to. Carrying ids only
    // would silently unreserve the chain on any failure.
    const fake = makeFake([entry('m1', 0, 'batch'), entry('m2', 1)]);
    const h = await mount(fake);
    try {
      expect(h.store.state.confirmedEntries['t1']).toEqual([
        { modelId: 'm1', mode: 'batch' },
        { modelId: 'm2', mode: 'any' },
      ]);
      fake.deferTierWrites = true;
      h.store.setPrimaryTierModel('t1', 'm2');
      await flush();
      fake.tierWriteQueue.shift()?.settle('reject');
      await flush();
      expect(h.store.state.tierEntries['t1']?.map((e) => [e.modelId, e.mode])).toEqual([
        ['m1', 'batch'],
        ['m2', 'any'],
      ]);
    } finally {
      h.dispose();
    }
  });
});

describe('the reservation control (tasks 5.2/5.4)', () => {
  const toggleFor = (host: HTMLElement, modelId: string): HTMLButtonElement | undefined =>
    [...host.querySelectorAll<HTMLButtonElement>('.chain-mode [role="switch"]')].find((b) =>
      (b.getAttribute('aria-label') ?? '').includes(modelId),
    );

  it('reserves the entry it belongs to, at a NON-ZERO position', async () => {
    // Position-independent on purpose: toggling the row at index 0 would pass even if
    // the mutator hardcoded `entries[0]`, so this toggles the middle of three and
    // asserts the other two are untouched.
    const fake = makeFake(
      [entry('m1', 0), entry('m2', 1), entry('m3', 2)],
      [model('m1'), model('m2'), model('m3')],
    );
    const h = await mount(fake);
    try {
      const t = toggleFor(h.host, 'm2')!;
      expect(t.getAttribute('aria-checked')).toBe('false');
      // The name identifies the ENTRY: a chain of five would otherwise present five
      // identically-named switches to a screen reader.
      expect(t.getAttribute('aria-label')).toBe('Reserve m2 for batch only');
      t.click();
      await flush();
      expect(lastSent(fake)).toEqual([
        { modelId: 'm1', mode: 'any' },
        { modelId: 'm2', mode: 'batch' },
        { modelId: 'm3', mode: 'any' },
      ]);
      expect(toggleFor(h.host, 'm2')?.getAttribute('aria-checked')).toBe('true');
      expect(toggleFor(h.host, 'm1')?.getAttribute('aria-checked')).toBe('false');
      expect(toggleFor(h.host, 'm3')?.getAttribute('aria-checked')).toBe('false');
    } finally {
      h.dispose();
    }
  });

  it('unreserves the right entry when two are reserved', async () => {
    // The inverse hazard: a mutator that cleared "the reserved one" rather than the
    // one asked for would pass every single-reservation test.
    const fake = makeFake([entry('m1', 0, 'batch'), entry('m2', 1, 'batch')]);
    const h = await mount(fake);
    try {
      toggleFor(h.host, 'm2')!.click();
      await flush();
      expect(lastSent(fake)).toEqual([
        { modelId: 'm1', mode: 'batch' },
        { modelId: 'm2', mode: 'any' },
      ]);
    } finally {
      h.dispose();
    }
  });

  it('offers no control where the provider cannot run a batch', async () => {
    const fake = makeFake([entry('m1', 0)], [model('m1', { batchCapable: false })]);
    const h = await mount(fake);
    try {
      expect(toggleFor(h.host, 'm1')).toBeUndefined();
    } finally {
      h.dispose();
    }
  });

  it('KEEPS the control on a stored reservation whose provider lost its seam', async () => {
    // Suppressing it on capability alone is the deadlock: the toggle disappears while
    // every chain edit resubmits the offending entry, so the tenant cannot reorder,
    // add, or remove anything in this tier without deleting the model outright.
    const fake = makeFake([entry('m1', 0, 'batch')], [model('m1', { batchCapable: false })]);
    const h = await mount(fake);
    try {
      const t = toggleFor(h.host, 'm1');
      expect(t).toBeDefined();
      expect(t?.getAttribute('aria-checked')).toBe('true');
      // And it says why, rather than leaving a reservation that silently serves nothing.
      expect(h.host.querySelector('[data-mode-orphaned="m1"]')?.textContent).toContain(
        'no batch API',
      );
      // Unreserving works, which is the escape hatch.
      t?.click();
      await flush();
      expect(lastSent(fake)).toEqual([{ modelId: 'm1', mode: 'any' }]);
    } finally {
      h.dispose();
    }
  });
});

describe('the aggregator twin shortcut (task 5.3)', () => {
  const twin = (over: Partial<ModelDto> = {}) =>
    model('m1:batch', { variant: 'batch', baseExternalModelId: 'm1', ...over });
  const rows = (host: HTMLElement): string[] =>
    [...host.querySelectorAll('[role="option"]')].map((o) => o.textContent ?? '');
  const openPicker = async (host: HTMLElement): Promise<void> => {
    const input = host.querySelector<HTMLInputElement>('.mp-input')!;
    input.focus();
    input.dispatchEvent(new Event('focus'));
    input.click();
    await flush();
  };

  it('commits the BASE model reserved, never the twin id', async () => {
    const fake = makeFake([entry('m2', 0)], [model('m1'), model('m2'), twin()]);
    const h = await mount(fake);
    try {
      await openPicker(h.host);
      const option = [...h.host.querySelectorAll<HTMLElement>('[role="option"]')].find((o) =>
        (o.textContent ?? '').includes('m1:batch'),
      );
      expect(option, 'the twin should be offered as a shortcut').toBeDefined();
      option!.click();
      await flush();
      // The stored entry is indistinguishable from toggling `m1` directly, and the
      // non-routable twin never becomes a target.
      expect(lastSent(fake)).toEqual([
        { modelId: 'm2', mode: 'any' },
        { modelId: 'm1', mode: 'batch' },
      ]);
      expect(JSON.stringify(lastSent(fake))).not.toContain('m1:batch');
    } finally {
      h.dispose();
    }
  });

  it('withholds the shortcut for an orphan twin and a seam-less provider', async () => {
    // No routable sibling base on that provider → no id to store.
    const orphan = makeFake([], [model('m2'), twin({ baseExternalModelId: 'gone' })]);
    let h = await mount(orphan);
    await openPicker(h.host);
    expect(rows(h.host).some((r) => r.includes('m1:batch'))).toBe(false);
    h.dispose();

    // Base exists but its provider has no batch API → the save could only be rejected.
    const seamless = makeFake([], [model('m1', { batchCapable: false }), twin()]);
    h = await mount(seamless);
    await openPicker(h.host);
    expect(rows(h.host).some((r) => r.includes('m1:batch'))).toBe(false);
    h.dispose();
  });

  it('withholds the shortcut when that entry is already reserved', async () => {
    // Committing could only be a no-op.
    const fake = makeFake([entry('m1', 0, 'batch')], [model('m1'), twin()]);
    const h = await mount(fake);
    try {
      await openPicker(h.host);
      expect(rows(h.host).some((r) => r.includes('m1:batch'))).toBe(false);
    } finally {
      h.dispose();
    }
  });

  it('reserves an existing entry in place rather than appending a duplicate', async () => {
    // A tenant reserving a model they already route to is the obvious first thing to
    // try, and a second entry for the same model would be refused as a duplicate.
    const fake = makeFake([entry('m1', 0), entry('m2', 1)], [model('m1'), model('m2'), twin()]);
    const h = await mount(fake);
    try {
      await openPicker(h.host);
      [...h.host.querySelectorAll<HTMLElement>('[role="option"]')]
        .find((o) => (o.textContent ?? '').includes('m1:batch'))!
        .click();
      await flush();
      expect(lastSent(fake)).toEqual([
        { modelId: 'm1', mode: 'batch' },
        { modelId: 'm2', mode: 'any' },
      ]);
      expect(lastSent(fake)).toHaveLength(2);
    } finally {
      h.dispose();
    }
  });

  it('does not count a mode change against the five-model cap', async () => {
    const five = ['m1', 'm2', 'm3', 'm4', 'm5'];
    const fake = makeFake(
      five.map((id, i) => entry(id, i)),
      [...five.map((id) => model(id)), twin()],
    );
    const h = await mount(fake);
    try {
      const before = fake.callLog.filter((c) => c.method === 'replaceTierEntries').length;
      h.store.addTierModel('t1', 'm1', 'batch');
      await flush();
      const after = fake.callLog.filter((c) => c.method === 'replaceTierEntries');
      expect(after.length, 'the write must not be refused by the cap').toBe(before + 1);
      expect(sentAt(fake, after.length - 1)).toHaveLength(5);
      expect(lastSent(fake)[0]).toEqual({ modelId: 'm1', mode: 'batch' });
    } finally {
      h.dispose();
    }
  });
});

/* ── A wholly batch-reserved tier (clarify-batch-reserved-tier-refusal, tasks 6.1-6.2) ──
 *
 * The page states what the proxy will do: a tier whose every entry is reserved for batch
 * refuses interactive requests. The condition is the shared predicate, decided from the entries
 * ON SCREEN, so the optimistic toggle changes the card before its PUT returns. */

const FLAT_TIME = '2026-01-01T00:00:00.000Z';

const tierRow = (id: string, key: string): TierDto => ({
  interactiveMode: 'refuse',
  bridgeAttemptDeadlineMs: 10_800_000,
  bridgeTurnTotalMs: 86_400_000,
  bridgeCacheTtl: 'keep',
  id,
  key,
  displayName: null,
  description: null,
  createdAt: FLAT_TIME,
});

/** A chain from a mode string: `B` = reserved for batch, `a` = any. Model ids are `<prefix>1`,
 * `<prefix>2`, ... so every tier's rows are told apart by their ids. */
function chainOf(tierId: string, prefix: string, modes: string): TierEntryDto[] {
  return [...modes].map((c, i) => ({
    id: `e-${tierId}-${String(i)}`,
    tierId,
    modelId: `${prefix}${String(i + 1)}`,
    position: i,
    mode: c === 'B' ? ('batch' as const) : ('any' as const),
    model: {
      id: `${prefix}${String(i + 1)}`,
      providerId: 'p1',
      externalModelId: `${prefix}${String(i + 1)}`,
      displayName: null,
    },
  }));
}

const ruleRow = (over: Partial<RuleDto>): RuleDto => ({
  id: 'r',
  matchType: 'header',
  headerName: 'x-polyrouter-tier',
  headerValue: 'shopping',
  workloadClass: null,
  target: 'tier:batchy',
  priority: 0,
  createdAt: FLAT_TIME,
  ...over,
});

/** `modes` per tier key, in the order given, and the rules snapshot. `default` is t-default,
 * every other tier `t-<key>`; entries' model ids are `<first letter of key>1...`. */
function makeTiersFake(
  chains: Record<string, string>,
  rules: RuleDto[] = [],
  prefixes: Record<string, string> = {},
): FakeApiClient {
  const keys = Object.keys(chains);
  const tierEntries: Record<string, TierEntryDto[]> = {};
  const models: ModelDto[] = [];
  for (const key of keys) {
    const prefix = prefixes[key] ?? key[0]!;
    const id = `t-${key}`;
    const chain = chainOf(id, prefix, chains[key]!);
    tierEntries[id] = chain;
    for (const e of chain) models.push(model(e.modelId));
  }
  return new FakeApiClient({
    tiers: keys.map((k) => tierRow(`t-${k}`, k)),
    tierEntries,
    models: { p1: models },
    providers: [{ id: 'p1', name: 'OpenRouter' } as never],
    rules,
  });
}

const squash = (t: string | null | undefined): string => (t ?? '').replace(/\s+/g, ' ').trim();
const card = (host: HTMLElement, key: string): HTMLElement => {
  const el = host.querySelector<HTMLElement>(`[data-tier-id="t-${key}"]`);
  if (!el) throw new Error(`no card for tier ${key}`);
  return el;
};
const chip = (host: HTMLElement, key: string): HTMLElement | null =>
  card(host, key).querySelector<HTMLElement>('[data-testid="tier-batch-only-chip"]');
const statement = (host: HTMLElement, key: string): HTMLElement | null =>
  card(host, key).querySelector<HTMLElement>('[data-testid="tier-batch-statement"]');
const cautionBox = (host: HTMLElement, key: string): HTMLElement => {
  const el = card(host, key).querySelector<HTMLElement>('[data-testid="tier-cautions"]');
  if (!el) throw new Error(`tier ${key} renders no caution container`);
  return el;
};
const cautionLines = (host: HTMLElement, key: string): HTMLElement[] => [
  ...cautionBox(host, key).querySelectorAll<HTMLElement>('[data-testid="tier-caution"]'),
];
const toggleIn = (host: HTMLElement, key: string, modelId: string): HTMLButtonElement => {
  const el = [
    ...card(host, key).querySelectorAll<HTMLButtonElement>('.chain-mode [role="switch"]'),
  ].find((b) => (b.getAttribute('aria-label') ?? '') === `Reserve ${modelId} for batch only`);
  if (!el) throw new Error(`no reservation toggle for ${modelId} in ${key}`);
  return el;
};
const rowNote = (host: HTMLElement, key: string, modelId: string): HTMLElement | null =>
  card(host, key).querySelector<HTMLElement>(
    `[data-model-id="${modelId}"] [data-mode-unused="${modelId}"]`,
  );

describe('the Batch only chip and statement (task 6.1)', () => {
  it('shows for a wholly reserved tier, and not for a mixed or an empty one', async () => {
    const fake = makeTiersFake({ default: 'aa', batchy: 'BB', mixed: 'Ba', empty: '' });
    const h = await mount(fake);
    try {
      expect(chip(h.host, 'batchy')?.textContent).toBe('Batch only');
      expect(chip(h.host, 'batchy')?.classList.contains('chip')).toBe(true);
      // The card says what the chip means, and names the entry a batch will use.
      expect(squash(statement(h.host, 'batchy')?.textContent)).toBe(
        'Interactive requests to this tier are refused — every entry is reserved for batch. ' +
          'Batches sent to POST /v1/batches use b1 only.',
      );
      for (const key of ['default', 'mixed', 'empty']) {
        expect(chip(h.host, key), `${key}: chip`).toBeNull();
        expect(statement(h.host, key), `${key}: statement`).toBeNull();
      }
      // An empty tier keeps its own line: it holds NO models, which is a different statement.
      expect(card(h.host, 'empty').textContent).toContain('No models — add one below.');
      expect(card(h.host, 'batchy').textContent).not.toContain('No models');
      // A mixed tier is not described as refusing anything.
      expect(card(h.host, 'mixed').textContent).not.toContain('refused');
    } finally {
      h.dispose();
    }
  });

  it('names the LOWEST-position reserved entry, not the first row', async () => {
    const fake = makeTiersFake({ default: 'a', batchy: 'BB' });
    const h = await mount(fake);
    try {
      expect(squash(statement(h.host, 'batchy')?.textContent)).toContain('use b1 only.');
      // Not wholly reserved: no statement, even though a reserved row exists.
      toggleIn(h.host, 'batchy', 'b1').click();
      await flush();
      expect(statement(h.host, 'batchy')).toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('appears the moment the last unreserved row is switched on, without waiting for the PUT', async () => {
    const fake = makeTiersFake({ default: 'a', batchy: 'Ba' });
    fake.deferTierWrites = true;
    const h = await mount(fake);
    try {
      expect(chip(h.host, 'batchy')).toBeNull();
      toggleIn(h.host, 'batchy', 'b2').click();
      await flush();
      // The write is still in flight: nothing has settled it...
      expect(fake.tierWriteQueue.length).toBeGreaterThan(0);
      // ...and the page already says the tier is batch only.
      expect(chip(h.host, 'batchy')?.textContent).toBe('Batch only');
      expect(squash(statement(h.host, 'batchy')?.textContent)).toContain('use b1 only.');
      // Turning it back off retires both.
      toggleIn(h.host, 'batchy', 'b2').click();
      await flush();
      expect(chip(h.host, 'batchy')).toBeNull();
      expect(statement(h.host, 'batchy')).toBeNull();
    } finally {
      h.dispose();
    }
  });
});

describe('the caution for an implicit path (task 6.1)', () => {
  it('the default tier says so, auto requests included, while no default-match rule exists', async () => {
    const fake = makeTiersFake({ default: 'BB', other: 'a' });
    const h = await mount(fake);
    try {
      const lines = cautionLines(h.host, 'default');
      expect(lines).toHaveLength(1);
      expect(lines[0]?.dataset['path']).toBe('default_tier');
      const text = squash(lines[0]?.textContent);
      expect(text).toBe(
        'This is the default tier: requests that fall through to it are refused, auto requests included.',
      );
      // Words, never colour alone: the line says what happens.
      expect(text).toContain('refused');
      // Only the wholly reserved tier carries it.
      expect(cautionLines(h.host, 'other')).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it('the default tier has no fall-through caution once a default-match rule exists, whatever it targets', async () => {
    for (const target of ['tier:other', 'model:m-1', 'tier:gone']) {
      const fake = makeTiersFake({ default: 'BB', other: 'a' }, [
        ruleRow({ id: 'd', matchType: 'default', headerValue: null, target }),
      ]);
      const h = await mount(fake);
      try {
        expect(chip(h.host, 'default'), target).not.toBeNull(); // still batch only
        expect(cautionLines(h.host, 'default'), `target ${target}`).toHaveLength(0);
      } finally {
        h.dispose();
      }
    }
  });

  it('a header rule and the default rule each get their own line; a shadowed duplicate adds none', async () => {
    const fake = makeTiersFake({ default: 'a', batchy: 'BB' }, [
      ruleRow({ id: 'h-eff', priority: 5, headerValue: 'shopping' }),
      // Shadowed: the same header name and value as h-eff, but lower priority.
      ruleRow({ id: 'h-shadow', priority: 0, headerValue: 'shopping' }),
      ruleRow({ id: 'd-eff', matchType: 'default', headerValue: null, priority: 5 }),
      // Shadowed: a second default-match rule.
      ruleRow({ id: 'd-shadow', matchType: 'default', headerValue: null, priority: 0 }),
      // An auto rule degrades and a rule at another tier reaches nothing here.
      ruleRow({ id: 'a-high', matchType: 'auto_high', headerValue: null }),
      ruleRow({ id: 'h-other', headerValue: 'other', target: 'tier:default' }),
    ]);
    const h = await mount(fake);
    try {
      const lines = cautionLines(h.host, 'batchy');
      expect(lines.map((l) => l.dataset['path'])).toEqual(['default_rule', 'header_rule']);
      expect(squash(lines[0]?.textContent)).toBe(
        'A default rule sends unmatched requests here — they are refused.',
      );
      expect(squash(lines[1]?.textContent)).toBe(
        'Header rule x-polyrouter-tier: shopping sends requests here — they are refused.',
      );
    } finally {
      h.dispose();
    }
  });

  it('a tier reached only by name gets no caution — a tier set aside for batch work is supported', async () => {
    const fake = makeTiersFake({ default: 'a', batchy: 'BB' }, [
      // Rules that reach OTHER tiers, and an auto rule: none of them reaches `batchy` implicitly.
      ruleRow({ id: 'h', target: 'tier:default' }),
      ruleRow({ id: 'a-low', matchType: 'auto_low', headerValue: null }),
    ]);
    const h = await mount(fake);
    try {
      expect(chip(h.host, 'batchy')).not.toBeNull();
      expect(statement(h.host, 'batchy')).not.toBeNull();
      expect(cautionLines(h.host, 'batchy')).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it('the container exists BEFORE the toggle and is filled by it, so the change is announced', async () => {
    const fake = makeTiersFake({ default: 'Ba' });
    const h = await mount(fake);
    try {
      const box = cautionBox(h.host, 'default');
      // A polite live region, in the tree and empty: the toggle changes its content, which is
      // what an assistive technology announces. Inserting it already full would not be.
      expect(box.getAttribute('role')).toBe('status');
      expect(box.textContent).toBe('');
      expect(cautionLines(h.host, 'default')).toHaveLength(0);

      toggleIn(h.host, 'default', 'd2').click();
      await flush();

      // The SAME node, now holding the caution.
      expect(cautionBox(h.host, 'default')).toBe(box);
      expect(box.isConnected).toBe(true);
      expect(squash(box.textContent)).toContain('requests that fall through to it are refused');

      // And empty again when the tier stops being batch only.
      toggleIn(h.host, 'default', 'd2').click();
      await flush();
      expect(cautionBox(h.host, 'default')).toBe(box);
      expect(box.textContent).toBe('');
    } finally {
      h.dispose();
    }
  });

  it('keeps a caution line in place across an edit that does not change what it says', async () => {
    // A caution rebuilt on every recomputation reads, to a screen reader, as the same caution
    // announced again. Reordering the chain re-derives the tier's reservation from fresh
    // objects, so the line must be updated in place — the SAME node — rather than rebuilt.
    const fake = makeTiersFake({ default: 'BB' });
    const h = await mount(fake);
    try {
      const before = cautionLines(h.host, 'default')[0];
      expect(before).toBeDefined();
      h.store.setPrimaryTierModel('t-default', 'd2');
      await flush();
      expect(h.store.state.tierEntries['t-default']?.map((e) => e.modelId)).toEqual(['d2', 'd1']);
      expect(cautionLines(h.host, 'default')).toHaveLength(1);
      expect(cautionLines(h.host, 'default')[0]).toBe(before);
    } finally {
      h.dispose();
    }
  });

  it('a card that is not batch only carries an inert, empty container', async () => {
    const fake = makeTiersFake({ default: 'Ba', mixed: 'aa', empty: '' });
    const h = await mount(fake);
    try {
      for (const key of ['default', 'mixed', 'empty']) {
        const box = cautionBox(h.host, key);
        expect(cautionLines(h.host, key), key).toHaveLength(0);
        expect(box.children, key).toHaveLength(0);
        expect(box.hasAttribute('hidden'), `${key}: hidden`).toBe(false);
        // No inline spacing or display: an empty container must be a 0px box that stays in the
        // accessibility tree, and an inline value would also outrank the stylesheet.
        const style = box.getAttribute('style') ?? '';
        for (const prop of ['padding', 'margin', 'min-height', 'display', 'border']) {
          expect(style, `${key}: inline ${prop}`).not.toContain(prop);
        }
      }
    } finally {
      h.dispose();
    }
  });

  it('the stylesheet gives the container no spacing and never hides it, empty or not', () => {
    // happy-dom does not apply the stylesheet, so this reads its source, as responsive.test.ts
    // does. Comments stripped: the container's own comment names the properties it must not set.
    const raw = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'styles.css'), 'utf8');
    const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
      selectors: (m[1] ?? '').split(',').map((x) => x.trim()),
      body: m[2] ?? '',
    }));
    // The container's class and nothing longer: `.chain-caution-line` is the spaced child.
    const ofContainer = rules.filter((r) =>
      r.selectors.some((sel) => /\.chain-caution(?![\w-])/.test(sel)),
    );
    expect(ofContainer.length, 'the container has a rule').toBeGreaterThan(0);
    for (const r of ofContainer) {
      expect(r.body, r.selectors.join(', ')).not.toMatch(
        /(?:^|[;\s])(?:padding|margin|border|min-height|height|display|visibility)[\w-]*\s*:/,
      );
    }
    // Hidden-when-empty is the trap: `:empty` anywhere on the container is a failure in itself.
    expect(ofContainer.some((r) => r.selectors.some((sel) => sel.includes(':empty')))).toBe(false);
    // The spacing is the line's.
    const line = rules.find((r) => r.selectors.includes('.chain-caution-line'));
    expect(line?.body).toMatch(/padding:/);
  });
});

describe('the row note on a reserved row that nothing uses (task 6.2)', () => {
  it('in [B, any, B] only the third row carries it, and it names the first row', async () => {
    const fake = makeTiersFake({ default: 'BaB' });
    const h = await mount(fake);
    try {
      expect(rowNote(h.host, 'default', 'd1')).toBeNull();
      expect(rowNote(h.host, 'default', 'd2')).toBeNull();
      const third = rowNote(h.host, 'default', 'd3');
      expect(third).not.toBeNull();
      expect(squash(third?.textContent)).toBe(
        'Not used: interactive requests skip it, and a batch goes only to d1.',
      );
      // The note is the row's annotation, on its own line across the tracks.
      expect(third?.closest('.chain-notes')).not.toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('in [B, B] the second row carries it and the first does not', async () => {
    const fake = makeTiersFake({ default: 'BB' });
    const h = await mount(fake);
    try {
      expect(rowNote(h.host, 'default', 'd1')).toBeNull();
      expect(squash(rowNote(h.host, 'default', 'd2')?.textContent)).toContain('only to d1.');
    } finally {
      h.dispose();
    }
  });

  it('a lone reserved row, and a chain with no reservation, carry none', async () => {
    const fake = makeTiersFake({ default: 'Ba', plain: 'aa' });
    const h = await mount(fake);
    try {
      expect(card(h.host, 'default').querySelector('[data-mode-unused]')).toBeNull();
      expect(card(h.host, 'plain').querySelector('[data-mode-unused]')).toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('unreserving the first moves the note`s referent', async () => {
    const fake = makeTiersFake({ default: 'BBB' });
    const h = await mount(fake);
    try {
      expect(squash(rowNote(h.host, 'default', 'd2')?.textContent)).toContain('only to d1.');
      expect(squash(rowNote(h.host, 'default', 'd3')?.textContent)).toContain('only to d1.');
      toggleIn(h.host, 'default', 'd1').click();
      await flush();
      // d1 is no longer reserved, so d2 is now the first reserved row: it loses its note and d3
      // names it instead. A batch would now go to d2.
      expect(rowNote(h.host, 'default', 'd1')).toBeNull();
      expect(rowNote(h.host, 'default', 'd2')).toBeNull();
      expect(squash(rowNote(h.host, 'default', 'd3')?.textContent)).toContain('only to d2.');
    } finally {
      h.dispose();
    }
  });

  it('is independent of whether the whole tier is reserved', async () => {
    // [B, any, B]: not batch only, yet the third row still serves neither mode.
    const fake = makeTiersFake({ default: 'BaB' });
    const h = await mount(fake);
    try {
      expect(chip(h.host, 'default')).toBeNull();
      expect(rowNote(h.host, 'default', 'd3')).not.toBeNull();
    } finally {
      h.dispose();
    }
  });
});

/* ── An active bridge's later rows (add-bridge-fallback task 12.3) ──
 *
 * While a tier's bridge is active the bridge walks its reserved entries, so "not used" would be
 * false for them: each later row reads as a fallback instead. Off or inactive, the note is the
 * one above, unchanged. */
describe('the later reserved rows of an active bridge read as fallbacks', () => {
  /** `nightly` stored as `bridge`, with the modes given, beside an ordinary default tier. */
  const bridged = (modes: string): FakeApiClient => {
    const fake = makeTiersFake({ default: 'a', nightly: modes });
    fake.tiers = fake.tiers.map((t) =>
      t.key === 'nightly' ? { ...t, interactiveMode: 'bridge' as const } : t,
    );
    return fake;
  };
  const fallbackNote = (host: HTMLElement, modelId: string): HTMLElement | null =>
    card(host, 'nightly').querySelector<HTMLElement>(
      `[data-model-id="${modelId}"] [data-mode-fallback="${modelId}"]`,
    );
  const text = (modelId: string): string =>
    `Bridge fallback: tried in position order, after the entries before it fail or run past their deadline, at its own batch rate. A /v1/batches submission still goes only to ${modelId}.`;

  it('B and C carry the fallback note in words on their own line, and A none', async () => {
    const h = await mount(bridged('BBB'));
    try {
      expect(fallbackNote(h.host, 'n1')).toBeNull();
      for (const id of ['n2', 'n3']) {
        const note = fallbackNote(h.host, id);
        expect(squash(note?.textContent), id).toBe(text('n1'));
        // The row's annotation line, which spans the tracks and is its last child, so no column
        // of the row moves; neutral ink, so the words carry it and no status colour does.
        const row = card(h.host, 'nightly').querySelector(`.chain-row[data-model-id="${id}"]`)!;
        expect(note?.parentElement?.classList.contains('chain-notes'), id).toBe(true);
        expect(note?.parentElement, id).toBe(row.lastElementChild);
        expect(note?.classList.contains('chain-note-neutral'), id).toBe(true);
      }
      expect(card(h.host, 'nightly').querySelector('[data-mode-unused]')).toBeNull();
      expect(card(h.host, 'nightly').querySelector('[data-model-id="n1"] .chain-notes')).toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('keeps the not-used note while the bridge is off', async () => {
    const h = await mount(makeTiersFake({ default: 'a', nightly: 'BBB' }));
    try {
      for (const id of ['n2', 'n3']) {
        expect(squash(rowNote(h.host, 'nightly', id)?.textContent), id).toBe(
          'Not used: interactive requests skip it, and a batch goes only to n1.',
        );
        expect(fallbackNote(h.host, id), id).toBeNull();
      }
    } finally {
      h.dispose();
    }
  });

  it('keeps the not-used note while a stored bridge is inactive, and switches when it is active', async () => {
    const h = await mount(bridged('BBBa'));
    try {
      for (const id of ['n2', 'n3']) {
        expect(squash(rowNote(h.host, 'nightly', id)?.textContent), id).toBe(
          'Not used: interactive requests skip it, and a batch goes only to n1.',
        );
        expect(fallbackNote(h.host, id), id).toBeNull();
      }
      toggleIn(h.host, 'nightly', 'n4').click();
      await flush();
      for (const id of ['n2', 'n3', 'n4']) {
        expect(squash(fallbackNote(h.host, id)?.textContent), id).toBe(text('n1'));
        expect(rowNote(h.host, 'nightly', id), id).toBeNull();
      }
    } finally {
      h.dispose();
    }
  });
});

describe('the Header rules note (task 6.2)', () => {
  const note = (host: HTMLElement, ruleId: string): HTMLElement | null =>
    host.querySelector<HTMLElement>(`[data-batch-only-rule="${ruleId}"]`);

  it('appears only on a rule whose tier is wholly reserved', async () => {
    const fake = makeTiersFake({ default: 'a', batchy: 'BB', mixed: 'Ba' }, [
      ruleRow({ id: 'to-batchy', headerValue: 'shopping', target: 'tier:batchy' }),
      ruleRow({ id: 'to-mixed', headerValue: 'heavy', target: 'tier:mixed' }),
      ruleRow({ id: 'to-model', headerValue: 'fast', target: 'model:d1' }),
      ruleRow({ id: 'to-gone', headerValue: 'ghost', target: 'tier:gone' }),
    ]);
    const h = await mount(fake);
    try {
      expect(squash(note(h.host, 'to-batchy')?.textContent)).toBe(
        'tier is batch only — matching requests are refused',
      );
      for (const id of ['to-mixed', 'to-model', 'to-gone']) expect(note(h.host, id), id).toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('of two rules with the same name and value, only the effective one carries it', async () => {
    const fake = makeTiersFake({ default: 'a', batchy: 'BB' }, [
      ruleRow({ id: 'eff', priority: 5 }),
      ruleRow({ id: 'shadow', priority: 0 }),
      // A different value is a different rule: effective for its own pair.
      ruleRow({ id: 'other-value', headerValue: 'heavy' }),
    ]);
    const h = await mount(fake);
    try {
      expect(note(h.host, 'eff')).not.toBeNull();
      expect(note(h.host, 'shadow')).toBeNull();
      expect(note(h.host, 'other-value')).not.toBeNull();
    } finally {
      h.dispose();
    }
  });

  it('follows the toggle: it appears when the tier becomes batch only and goes when it stops', async () => {
    const fake = makeTiersFake({ default: 'a', batchy: 'Ba' }, [
      ruleRow({ id: 'r', target: 'tier:batchy' }),
    ]);
    const h = await mount(fake);
    try {
      expect(note(h.host, 'r')).toBeNull();
      toggleIn(h.host, 'batchy', 'b2').click();
      await flush();
      expect(note(h.host, 'r')).not.toBeNull();
      toggleIn(h.host, 'batchy', 'b2').click();
      await flush();
      expect(note(h.host, 'r')).toBeNull();
    } finally {
      h.dispose();
    }
  });
});
