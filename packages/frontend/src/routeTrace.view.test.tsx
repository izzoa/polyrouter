/**
 * The request inspector's Route Trace and Price Receipt on screen (add-route-trace-inspector
 * tasks 4.1, 4.3 and 4.5; design D5–D8; dashboard-analytics "The inspector draws the recorded
 * route as a trace", "The route trace lights only a served outcome", "The route trace states
 * every outcome in text", "The inspector's Decision section states the served tier" and the
 * price-receipt requirements; DESIGN.md Route Trace, Price Receipt).
 *
 * The real App renders the Requests page on a fake client with the real stylesheet loaded, and
 * the inspector is opened on rows of each shape the trace draws: an `error` row with its ERROR
 * card, a recovered `fallback` row with a failed and a skipped member, a `success` row with no
 * agent, an escalated cascade row whose superseded call sits between its legs, and a settled
 * batch item. The node rules themselves are table-driven in `data/analytics.test.ts`; this
 * asserts they reach the screen as an ordered list of text, with the decoration hidden.
 *
 * happy-dom resolves `font-family` and `white-space` from the stylesheet in `getComputedStyle`
 * (neither is layout); widths, the 32px gutter and the 20px chip are measured in the browser
 * suites (`browser/responsive.spec.ts`, `browser/heightFamily.spec.ts`).
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { render } from 'solid-js/web';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { PAUSE_LABEL, SKIP_LABEL, TRACE_NOT_RECORDED } from './data/analytics';
import type { RequestRow, TierDto, TierEntryDto } from './data/api';
import { createAppStore, type AppStore } from './state/appState';
import { AppProvider } from './state/context';
import { buildRequestRows, FakeApiClient, type FakeOptions } from './test/fakeClient';

const css = readFileSync(join(import.meta.dirname, 'styles.css'), 'utf8');

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};

const BASE = buildRequestRows(1)[0]!;
const at = (n: number): string =>
  new Date(Date.parse('2026-11-03T12:00:00Z') - n * 1000).toISOString();

/** A settled row with nothing the trace would draw beyond source, decision and outcome. */
const plain: Partial<RequestRow> = {
  status: 'success',
  decisionLayer: 'explicit',
  routingReason: 'explicit model requested',
  routingHeaderName: null,
  routingHeaderValue: null,
  tierAssigned: null,
  escalated: false,
  escalationSource: null,
  qualitySignal: null,
  attemptFailures: null,
  attemptCostMicros: 0,
  agentLabel: 'billing-bot',
  providerLabel: 'Provider C',
  modelLabel: 'model-c',
  durationMs: 1_240,
  cost: 0.0123,
  billed: true,
  priceSource: 'bundled',
  priceEstimated: false,
  usageEstimated: false,
  priceMode: null,
  batchId: null,
  hasBodies: false,
  workloadClass: null,
  workloadSource: null,
  semanticSource: null,
  semanticBand: null,
  errorKind: null,
  errorStatus: null,
  errorMessage: null,
  errorRequestId: null,
  errorMarkers: null,
};

/** The fixture rows, newest first. */
const ROWS: Record<'error' | 'fallback' | 'success' | 'cascade' | 'batch', RequestRow> = {
  // An exhausted chain: its terminal member is a dispatched failure, so the outcome reads
  // `Provider A · failed · 2.10s` and names no model again. Its one member is the recorded
  // provider, so that provider is the last one tried (flag RF-1).
  error: {
    ...BASE,
    ...plain,
    id: 'rt-error',
    createdAt: at(0),
    status: 'error',
    providerId: 'p1',
    providerLabel: 'Provider A',
    durationMs: 2_100,
    errorKind: 'rate_limit',
    errorStatus: 429,
    errorMessage: 'Rate limit reached for requests',
    errorRequestId: 'req_upstream_1',
    attemptFailures: [
      {
        index: 0,
        providerId: 'p1',
        model: 'gpt-a',
        kind: 'rate_limit',
        status: 429,
        dispatched: true,
        terminal: true,
      },
    ],
  },
  // A recovered request: A rate-limited with HTTP 429, B skipped (circuit open), C served.
  fallback: {
    ...BASE,
    ...plain,
    id: 'rt-fallback',
    createdAt: at(1),
    status: 'fallback',
    decisionLayer: 'header',
    routingReason: 'header x-polyrouter-tier: heavy → rate_limit@gpt-a → skip@gpt-b → model-c',
    routingHeaderName: 'x-polyrouter-tier',
    routingHeaderValue: 'heavy',
    tierAssigned: 'heavy',
    attemptFailures: [
      {
        index: 0,
        providerId: 'p1',
        model: 'gpt-a',
        kind: 'rate_limit',
        status: 429,
        dispatched: true,
        markers: ['rate_limit_exceeded'],
      },
      { index: 1, providerId: 'p2', model: 'gpt-b', kind: 'unavailable', dispatched: false },
    ],
  },
  // A keyless request, priced exactly, with no tier.
  success: {
    ...BASE,
    ...plain,
    id: 'rt-success',
    createdAt: at(2),
    agentId: null,
    agentLabel: null,
    durationMs: 412,
  },
  // design D2: a cheap-leg failure, the superseded call, an escalation-leg failure, the outcome.
  cascade: {
    ...BASE,
    ...plain,
    id: 'rt-cascade',
    createdAt: at(3),
    status: 'fallback',
    decisionLayer: 'cascade',
    routingReason: 'cascade cheap → quality_gate q=0.42 → strong',
    tierAssigned: 'default',
    escalated: true,
    escalationSource: 'quality_gate',
    qualitySignal: 0.42,
    attemptCostMicros: 3_100,
    cost: 0.012346,
    providerLabel: 'Provider S',
    modelLabel: 'model-strong',
    attemptFailures: [
      {
        index: 0,
        providerId: 'p1',
        model: 'cheap-a',
        kind: 'timeout',
        dispatched: true,
        leg: 'cheap',
      },
      {
        index: 0,
        providerId: 'p2',
        model: 'strong-a',
        kind: 'server_error',
        status: 503,
        dispatched: true,
        leg: 'escalation',
      },
    ],
  },
  // A settled batch item: its latency is the job's wall time.
  batch: {
    ...BASE,
    ...plain,
    id: 'rt-batch',
    createdAt: at(4),
    batchId: 'batch_01',
    priceMode: 'batch',
    durationMs: 7_412_300,
    routingReason: 'explicit model requested (batch)',
  },
};

interface Harness {
  host: HTMLElement;
  store: AppStore;
  client: FakeApiClient;
  dispose: () => void;
}

let h: Harness | null = null;
let sheet: HTMLStyleElement;

beforeEach(() => {
  sheet = document.createElement('style');
  sheet.textContent = css;
  document.head.appendChild(sheet);
});

afterEach(() => {
  h?.dispose();
  h = null;
  sheet.remove();
  document.body.innerHTML = '';
});

async function mount(
  rows: RequestRow[] = Object.values(ROWS),
  opts: Omit<FakeOptions, 'requestRows'> = {},
): Promise<Harness> {
  const client = new FakeApiClient({ ...opts, requestRows: rows });
  const store = createAppStore(client);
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
  store.go('requests');
  await flush();
  return {
    host,
    store,
    client,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

/** Opens the inspector on one fixture row and returns its root. */
async function open(id: keyof typeof ROWS): Promise<HTMLElement> {
  return openRow(ROWS[id].id);
}

/** Opens the inspector on a mounted row by its id and returns its root. */
async function openRow(rowId: string): Promise<HTMLElement> {
  h ??= await mount();
  h.store.select(rowId);
  await flush();
  const drawer = h.host.querySelector<HTMLElement>('#inspector-drawer');
  if (drawer === null) throw new Error(`the inspector did not open on ${rowId}`);
  return drawer;
}

describe('thinking settings in the inspector', () => {
  it('labels client and sent settings on the correct fallback nodes with body capture off', async () => {
    const fallback: RequestRow = {
      ...ROWS.fallback,
      hasBodies: false,
      routeLegs: [{ leg: 'primary', end: 'served', servedIndex: 2, endedMs: 400 }],
      thinkingTrace: {
        requested: { effort: 'high' },
        attempts: [
          { leg: 'primary', index: 0, sent: {}, mapping: 'dropped_unknown' },
          {
            leg: 'primary',
            index: 2,
            sent: { effort: 'medium' },
            mapping: 'clamped',
            reasoningTokens: 0,
          },
        ],
      },
    };
    h = await mount([fallback]);
    const drawer = await open('fallback');
    expect(drawer.querySelector('[data-testid="inspector-thinking-requested"]')?.textContent).toBe(
      'high effort',
    );
    const [failed, skipped] = items(drawer).filter((node) => node.dataset['kind'] === 'attempt');
    expect(failed?.textContent).toContain('Provider default');
    expect(skipped?.querySelector('[data-testid="rt-thinking"]')).toBeNull();
    const outcome = items(drawer).find((node) => node.dataset['kind'] === 'outcome');
    expect(outcome?.textContent).toContain('medium effort · clamped');
    expect(outcome?.textContent).toContain('0 reasoning tokens');
    expect(failed?.textContent).not.toContain('reasoning tokens');
  });

  it('separates cascade legs whose member indexes repeat', async () => {
    const cascade: RequestRow = {
      ...ROWS.cascade,
      routeLegs: [
        { leg: 'cheap', end: 'gate_failed', servedIndex: 1, endedMs: 50 },
        { leg: 'escalation', end: 'served', servedIndex: 1, endedMs: 100 },
      ],
      thinkingTrace: {
        requested: {},
        attempts: [
          { leg: 'cheap', index: 0, sent: { effort: 'low' } },
          { leg: 'cheap', index: 1, sent: { effort: 'minimal' } },
          {
            leg: 'escalation',
            index: 0,
            sent: {},
            policy: { source: 'agent', effort: 'high', disposition: 'unsupported_target' },
          },
          {
            leg: 'escalation',
            index: 1,
            sent: { effort: 'high' },
            policy: { source: 'agent', effort: 'high', disposition: 'applied' },
          },
        ],
      },
    };
    h = await mount([cascade, ROWS.success]);
    const drawer = await open('cascade');
    expect(drawer.querySelector('[data-testid="inspector-thinking-requested"]')?.textContent).toBe(
      'Not specified',
    );
    expect(
      Array.from(drawer.querySelectorAll('[data-testid="rt-thinking"]'), (node) =>
        node.textContent?.trim(),
      ),
    ).toEqual([
      'Thinking sent · low effort',
      'Thinking sent · minimal effort',
      'Thinking sent · Provider default · Agent’s high setting skipped · target unsupported',
      'Thinking sent · high effort · Agent setting',
    ]);
    const legacy = await open('success');
    expect(legacy.querySelector('[data-testid="inspector-thinking-requested"]')?.textContent).toBe(
      'Not recorded',
    );
  });
});

const trace = (drawer: HTMLElement): HTMLOListElement => {
  const ol = drawer.querySelector<HTMLOListElement>('ol.rt');
  if (ol === null) throw new Error('no route trace');
  return ol;
};
const items = (drawer: HTMLElement): HTMLLIElement[] => [
  ...trace(drawer).querySelectorAll<HTMLLIElement>(':scope > li'),
];
const texts = (drawer: HTMLElement): string[] =>
  items(drawer).map((li) => (li.textContent ?? '').replace(/\s+/g, ' ').trim());

/** The Decision section's row value, found by its key. */
function decisionRow(drawer: HTMLElement, key: string): HTMLElement | null {
  const box = drawer.querySelector('[data-testid="inspector-decision"]');
  const row = [...(box?.querySelectorAll<HTMLElement>(':scope > div') ?? [])].find(
    (d) => d.firstElementChild?.textContent === key,
  );
  return (row?.lastElementChild as HTMLElement | null | undefined) ?? null;
}

/** A stylesheet rule's body, whitespace-collapsed (the `notices.view.test.tsx` pattern). */
const rule = (sel: string): string => {
  const m = new RegExp(`(?:^|\\n)${sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(
    css,
  );
  expect(m, `${sel} is declared`).not.toBeNull();
  return m![1]!.replace(/\s+/g, ' ').trim();
};

const family = (el: Element): string => getComputedStyle(el).fontFamily.replace(/["']/g, '');

/** Does `a` come before `b` in document order? */
const before = (a: Node, b: Node): boolean =>
  (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

describe('the inspector draws the recorded route as a trace (task 4.1)', () => {
  it('the ERROR card sits above the trace, and the routing reason below it', async () => {
    const drawer = await open('error');
    const card = drawer.querySelector('[data-testid="inspector-error"]');
    expect(card, 'an error row with detail shows its card').not.toBeNull();
    const ol = trace(drawer);
    const reason = decisionRow(drawer, 'routing reason');
    expect(reason?.textContent).toBe(ROWS.error.routingReason);
    expect(before(card!, ol), 'the ERROR card comes first').toBe(true);
    expect(before(ol, reason!), 'the reason row comes after the trace').toBe(true);
    // The trace still renders beneath the card, ending in its unlit outcome.
    expect(texts(drawer)).toEqual([
      'billing-bot',
      'router · explicit',
      'gpt-a · rate_limit · HTTP 429',
      'Provider A · failed · 2.10s',
    ]);
    // The receipt follows the Decision section; nothing of the removed layout is left.
    const receipt = drawer.querySelector('[data-testid="inspector-receipt"]')!;
    expect(before(reason!, receipt)).toBe(true);
    expect(drawer.textContent).not.toContain('Fallback trail');
    expect(drawer.textContent).not.toContain('Timing');
    expect(drawer.textContent).not.toContain('Usage & cost');
  });

  it('the ERROR label and headline are the red text token', async () => {
    const drawer = await open('error');
    const card = drawer.querySelector<HTMLElement>('[data-testid="inspector-error"]')!;
    const label = card.querySelector<HTMLElement>('.upper-label')!;
    expect(label.textContent?.trim()).toBe('Error');
    const headline = [...card.querySelectorAll<HTMLElement>('span')].find(
      (s) => s.textContent === 'rate_limit · HTTP 429',
    );
    expect(headline, 'the card headline').toBeDefined();
    // happy-dom resolves the custom property from the loaded sheet, so the computed colour is
    // the token's own value: the text token, never the `--red` fill.
    const root = getComputedStyle(document.documentElement);
    const redText = root.getPropertyValue('--red-text').trim();
    expect(redText, 'the stylesheet defines --red-text').not.toBe('');
    expect(redText).not.toBe(root.getPropertyValue('--red').trim());
    for (const el of [label, headline!]) {
      expect(el.style.color).toBe('var(--red-text)');
      expect(getComputedStyle(el).color).toBe(redText);
    }
  });

  it('a fallback row reads its walk in order, as an ordered list of text', async () => {
    const drawer = await open('fallback');
    expect(trace(drawer).tagName).toBe('OL');
    // `.rt` removes the list markers, and WebKit stops exposing a marker-less list as a list
    // (VoiceOver reads its items as plain text), so the list role is explicit.
    expect(trace(drawer).getAttribute('role')).toBe('list');
    expect(texts(drawer)).toEqual([
      'billing-bot',
      'router · header',
      'gpt-a · rate_limit · HTTP 429 · rate_limit_exceeded',
      `gpt-b · ${SKIP_LABEL}`,
      'Provider C · model-c · served · 1.24s',
    ]);
    // A recovered row with recorded attempts carries no not-recorded caption.
    expect(drawer.textContent).not.toContain(TRACE_NOT_RECORDED);
    // No node is drawn for a member the request never walked, and no raw agent id shows.
    expect(drawer.querySelector('ol.rt')!.textContent).not.toContain(BASE.agentId ?? 'agent-0');
  });

  it("a deleted agent's request reads `(no agent)` on its source node, never the raw id", async () => {
    // dashboard-analytics "The source node never shows a raw id": the agent id is recorded but
    // its label no longer resolves (the agent was deleted), the shape where the old chip row's
    // `labelOf(agentLabel, agentId)` printed the id.
    const deleted: RequestRow = {
      ...ROWS.success,
      id: 'rt-deleted-agent',
      agentId: 'agent-raw-7f3a',
      agentLabel: null,
    };
    h = await mount([deleted, ROWS.fallback]);
    const drawer = await openRow(deleted.id);
    const source = items(drawer)[0]!;
    expect(source.dataset['kind']).toBe('source');
    expect(source.textContent).toBe('(no agent)');
    expect(trace(drawer).textContent).not.toContain('agent-raw-7f3a');
    // A request whose label is present reads that label.
    const labelled = await open('fallback');
    expect(items(labelled)[0]!.textContent).toBe('billing-bot');
  });

  it('editing the tier afterwards (removing B, adding D) leaves the open trace unchanged', async () => {
    // dashboard-analytics "A fallback request draws its walk, not its tier": the request's tier
    // chain was [A, B, C]; A was rate-limited, B skipped, and C served.
    const tier: TierDto = {
      interactiveMode: 'refuse',
      bridgeAttemptDeadlineMs: 10_800_000,
      bridgeTurnTotalMs: 86_400_000,
      bridgeCacheTtl: 'keep',
      id: 'tier-heavy',
      key: 'heavy',
      displayName: 'Heavy',
      description: null,
      createdAt: at(60),
    };
    const member = (modelId: string, position: number): TierEntryDto => ({
      id: `e-${modelId}`,
      tierId: tier.id,
      modelId,
      position,
      mode: 'any',
      model: null,
    });
    h = await mount(Object.values(ROWS), {
      tiers: [tier],
      tierEntries: { [tier.id]: [member('gpt-a', 0), member('gpt-b', 1), member('model-c', 2)] },
    });
    await h.store.loadRouting();
    await flush();
    const chain = (): string[] => (h!.store.state.tierEntries[tier.id] ?? []).map((e) => e.modelId);
    expect(chain(), 'the store holds the tier as configured').toEqual([
      'gpt-a',
      'gpt-b',
      'model-c',
    ]);
    const walk = texts(await open('fallback'));
    expect(walk).toEqual([
      'billing-bot',
      'router · header',
      'gpt-a · rate_limit · HTTP 429 · rate_limit_exceeded',
      `gpt-b · ${SKIP_LABEL}`,
      'Provider C · model-c · served · 1.24s',
    ]);
    // Today's configuration moves on while the inspector is open: B is removed and D added,
    // and the store reloads it.
    await h.client.replaceTierEntries(tier.id, [
      { modelId: 'gpt-a' },
      { modelId: 'model-c' },
      { modelId: 'model-d' },
    ]);
    await h.store.loadRouting();
    await flush();
    expect(chain(), 'the store saw the edit').toEqual(['gpt-a', 'model-c', 'model-d']);
    const drawer = h.host.querySelector<HTMLElement>('#inspector-drawer');
    expect(drawer, 'the inspector stays open').not.toBeNull();
    expect(texts(drawer!)).toEqual(walk);
    expect(trace(drawer!).textContent).not.toContain('model-d');
  });

  it('every node label may break where it must, never overflowing its column', () => {
    // DESIGN.md Long content: identifiers and agent names wrap with `overflow-wrap: anywhere`
    // in the inspector. The free-text agent and provider names are plain text in the block, so
    // the rule is on the block itself (laid out in browser/responsive.spec.ts, at 320px and
    // 440px, on 80-character names with no break opportunity).
    expect(rule('.rt-text')).toBe('overflow-wrap: anywhere;');
  });

  it('every stroke and node mark is aria-hidden, and no item is', async () => {
    for (const id of ['error', 'fallback', 'cascade'] as const) {
      const drawer = await open(id);
      const lis = items(drawer);
      expect(lis.length).toBeGreaterThanOrEqual(3);
      for (const li of lis) {
        expect(li.getAttribute('aria-hidden'), `${id}: an item is announced`).toBeNull();
        const marks = [...li.querySelectorAll<HTMLElement>('.rt-spine, .rt-branch, .rt-dot')];
        expect(marks.length, `${id}: each node draws a spine and a node mark`).toBeGreaterThan(1);
        for (const m of marks) expect(m.getAttribute('aria-hidden')).toBe('true');
        // The decoration holds no text: every word is in the text block.
        for (const m of marks) expect(m.textContent).toBe('');
        // Decoration is styled spans, never a glyph or a registry icon.
        expect(li.querySelector('svg')).toBeNull();
      }
    }
  });

  it('the failure label is its own Mono red-text span; nothing else in the trace is', async () => {
    const drawer = await open('fallback');
    const failures = [...trace(drawer).querySelectorAll<HTMLElement>('.rt-failure')];
    expect(failures, 'exactly one failure label (the skip label is not one)').toHaveLength(1);
    const failure = failures[0]!;
    expect(failure.textContent).toBe('rate_limit · HTTP 429');
    expect(failure.classList.contains('mono')).toBe(true);
    expect(family(failure)).toMatch(/^Geist Mono,/);
    expect(rule('.rt-failure')).toBe('color: var(--red-text);');
    // The model id, the markers and the leg tag sit outside it.
    const failedLi = failure.closest('li')!;
    expect(failedLi.textContent).toContain('gpt-a');
    expect(failure.textContent).not.toContain('gpt-a');
    expect(failure.textContent).not.toContain('rate_limit_exceeded');
    const skipped = items(drawer).find((li) => li.classList.contains('rt-node--skipped'))!;
    expect(skipped.querySelector('.rt-failure')).toBeNull();
    // On an exhausted chain the unlit `<provider> · failed · <latency>` outcome is not a
    // failure label.
    const error = await open('error');
    const outcome = items(error).at(-1)!;
    expect(outcome.textContent).toBe('Provider A · failed · 2.10s');
    expect(outcome.querySelector('.rt-failure')).toBeNull();
    expect(trace(error).querySelectorAll('.rt-failure')).toHaveLength(1);
  });

  it('the decision chip is the neutral static chip, with no accent token', async () => {
    for (const id of ['success', 'fallback', 'cascade'] as const) {
      const drawer = await open(id);
      const decision = items(drawer).find((li) => li.dataset['kind'] === 'decision')!;
      const chip = decision.querySelector<HTMLElement>('.chip');
      expect(chip, `${id}: the decision chip`).not.toBeNull();
      expect(chip!.textContent).toBe(`router · ${ROWS[id].decisionLayer}`);
      expect(chip!.style.color).toBe('var(--text2)');
      expect(chip!.getAttribute('style') ?? '').not.toMatch(/--accent/);
      expect(decision.classList.contains('rt-node--neutral')).toBe(true);
      // It is the trace's only chip: no node is an inline-padded tag.
      expect(trace(drawer).querySelectorAll('.chip')).toHaveLength(1);
      expect(trace(drawer).innerHTML).not.toMatch(/padding/);
    }
  });

  it('only a served outcome is lit, and it is the focal series root', async () => {
    for (const [id, lit] of [
      ['success', true],
      ['fallback', true],
      ['error', false],
    ] as const) {
      const drawer = await open(id);
      const litNodes = items(drawer).filter((li) => li.classList.contains('rt-node--lit'));
      expect(
        litNodes.map((li) => li.dataset['kind']),
        id,
      ).toEqual(lit ? ['outcome'] : []);
      const focal = [...drawer.querySelectorAll<HTMLElement>('[data-series="focal"]')];
      expect(focal, id).toEqual(litNodes);
      for (const f of focal) expect(f.dataset['measure']).toBe('route-trace');
    }
  });

  it('an unrecognised status renders neutrally: a verbatim badge and an unlit outcome', async () => {
    // `request_log.status` is unconstrained text, so `RequestStatus` admits any string.
    const throttled: RequestRow = { ...ROWS.success, id: 'rt-throttled', status: 'throttled' };
    const blank: RequestRow = { ...ROWS.success, id: 'rt-blank', status: '' };
    h = await mount([throttled, blank]);
    for (const [row, word] of [
      [throttled, 'throttled'],
      [blank, 'unknown'],
    ] as const) {
      const drawer = await openRow(row.id);
      const badge = drawer.querySelector<HTMLElement>('.drawer-head .chip')!;
      expect(badge.textContent, `${word}: the status badge`).toBe(word);
      expect(badge.style.background).toBe('var(--chip)');
      expect(badge.style.color).toBe('var(--text3)');
      const outcome = items(drawer).at(-1)!;
      expect(outcome.textContent).toBe(`Provider C · ${word} · 412ms`);
      expect(outcome.classList.contains('rt-node--neutral')).toBe(true);
      expect(drawer.querySelectorAll('[data-series="focal"]')).toHaveLength(0);
    }
  });

  it('an unlit outcome names the recorded provider only when it was the last one tried (flag RF-1)', async () => {
    // A cancelled row keeps no trail; its outcome names the recorded provider, then the model.
    const cancelled: RequestRow = { ...ROWS.success, id: 'rt-cancelled', status: 'cancelled' };
    // An exhausted chain whose terminal member is on another provider: the row records the
    // first member's provider, which was not the last one tried, so the outcome names none.
    const elsewhere: RequestRow = {
      ...ROWS.error,
      id: 'rt-elsewhere',
      attemptFailures: [
        { index: 0, providerId: 'p1', model: 'gpt-a', kind: 'rate_limit', dispatched: true },
        {
          index: 1,
          providerId: 'p2',
          model: 'gpt-b',
          kind: 'unavailable',
          status: 503,
          dispatched: true,
          terminal: true,
        },
      ],
    };
    h = await mount([cancelled, elsewhere]);
    const drawer = await openRow(cancelled.id);
    const outcome = items(drawer).at(-1)!;
    expect(outcome.textContent).toBe('Provider C · model-c · cancelled by client · 412ms');
    expect(outcome.classList.contains('rt-node--neutral')).toBe(true);
    // The provider name is plain text, outside the Mono model id; nothing is a failure label.
    expect(outcome.querySelector('.rt-model')?.textContent).toBe('model-c');
    expect(outcome.querySelector('.rt-failure')).toBeNull();
    expect(drawer.querySelectorAll('[data-series="focal"]')).toHaveLength(0);
    const other = await openRow(elsewhere.id);
    expect(texts(other).at(-1)).toBe('failed · 2.10s');
  });

  it('the outcome carries the latency in the table format, as a tabular figure', async () => {
    for (const [id, latency] of [
      ['success', '412ms'],
      ['fallback', '1.24s'],
      ['batch', '2h 3m'],
    ] as const) {
      const drawer = await open(id);
      const figure = drawer.querySelectorAll<HTMLElement>('[data-testid="rt-latency"]');
      expect(figure, `${id}: one latency`).toHaveLength(1);
      expect(figure[0]!.textContent).toBe(latency);
      expect(figure[0]!.classList.contains('figure')).toBe(true);
      expect(family(figure[0]!)).toMatch(/^Geist,/);
      // The model id on the outcome is an identifier.
      const model = items(drawer).at(-1)!.querySelector('.rt-model');
      if (model !== null) expect(family(model)).toMatch(/^Geist Mono,/);
    }
  });

  it('a cascade walk keeps its legs, with the superseded call between them', async () => {
    // add-route-trace-cascade-legs: each leg is a row on the spine, and no attempt node
    // carries a leg tag. The superseded call sits under the cheap leg, before the escalation.
    const drawer = await open('cascade');
    expect(texts(drawer)).toEqual([
      'billing-bot',
      'router · cascade',
      'cheap leg',
      'cheap-a · timeout',
      'cheap attempt superseded · q=0.42 · $0.0031',
      'escalation · quality gate',
      'strong-a · server_error · HTTP 503',
      'Provider S · model-strong · served · 1.24s',
    ]);
    expect(items(drawer).map((li) => li.dataset['kind'])).toEqual([
      'source',
      'decision',
      'leg',
      'attempt',
      'superseded',
      'leg',
      'attempt',
      'outcome',
    ]);
    const superseded = items(drawer)[4]!;
    expect(superseded.dataset['kind']).toBe('superseded');
    for (const f of superseded.querySelectorAll('.figure')) expect(family(f)).toMatch(/^Geist,/);
  });

  it('a recovered row without recorded attempts says so under the trace', async () => {
    h = await mount([{ ...ROWS.fallback, attemptFailures: null }]);
    const drawer = await open('fallback');
    expect(texts(drawer)).toEqual([
      'billing-bot',
      'router · header',
      'Provider C · model-c · served · 1.24s',
    ]);
    const caption = drawer.querySelector<HTMLElement>('.rt-caption');
    expect(caption?.textContent).toBe(TRACE_NOT_RECORDED);
    expect(before(trace(drawer), caption!)).toBe(true);
  });
});

describe("the inspector's Decision section (task 4.1)", () => {
  it('states the served tier when one was recorded, and draws no row when none was', async () => {
    const heavy = await open('fallback');
    expect(decisionRow(heavy, 'tier')?.textContent).toBe('heavy');
    // A tier name is an identifier: the kv-box's Mono, wrapping only where it must (DESIGN.md
    // Long content), never split mid-token by `word-break: break-all`.
    expect(family(decisionRow(heavy, 'tier')!)).toMatch(/^Geist Mono,/);
    expect(decisionRow(heavy, 'tier')!.style.overflowWrap).toBe('anywhere');
    expect(decisionRow(heavy, 'tier')!.style.wordBreak).toBe('');
    // The trace never names the tier.
    expect(trace(heavy).textContent).not.toContain('heavy');
    const none = await open('success');
    expect(decisionRow(none, 'tier')).toBeNull();
    expect(none.querySelector('[data-testid="inspector-tier"]')).toBeNull();
    for (const d of [heavy, none]) {
      expect(decisionRow(d, 'decision layer')).not.toBeNull();
      expect(decisionRow(d, 'routing reason')).not.toBeNull();
    }
  });

  it('states the recorded provider only when the trace outcome names none (add-docked-inspector flag F3)', async () => {
    // The docked list hides the table's Provider cell, so the inspector must hold that value.
    // Where the outcome names the provider (lit, confirmed unlit, cancelled) the row is absent:
    // nothing is said twice.
    const cancelled: RequestRow = { ...ROWS.success, id: 'rt-cancelled-f3', status: 'cancelled' };
    // An exhausted chain whose terminal member is on another provider: the row records the
    // first member's provider (`Provider A`), the outcome names none (flag RF-1).
    const elsewhere: RequestRow = {
      ...ROWS.error,
      id: 'rt-elsewhere-f3',
      attemptFailures: [
        { index: 0, providerId: 'p1', model: 'gpt-a', kind: 'rate_limit', dispatched: true },
        {
          index: 1,
          providerId: 'p2',
          model: 'gpt-b',
          kind: 'unavailable',
          status: 503,
          dispatched: true,
          terminal: true,
        },
      ],
    };
    // A failed row recording no provider at all: nothing to state.
    const nameless: RequestRow = {
      ...elsewhere,
      id: 'rt-nameless-f3',
      providerId: null,
      providerLabel: null,
    };
    h = await mount([...Object.values(ROWS), cancelled, elsewhere, nameless]);

    const hidden = await openRow(elsewhere.id);
    expect(texts(hidden).at(-1)).toBe('failed · 2.10s');
    const recorded = decisionRow(hidden, 'recorded provider');
    expect(recorded?.textContent).toBe('Provider A');
    expect(recorded?.dataset['testid']).toBe('inspector-provider');
    // A provider label is a name, not a machine string: Geist, where the kv-box's other values
    // (tier, decision layer) are Mono; it wraps only where it must.
    expect(family(recorded!)).toMatch(/^Geist,/);
    expect(recorded!.style.overflowWrap).toBe('anywhere');
    // It states what was recorded and claims nothing about who failed: the trace never names
    // the provider, and no row is labelled `provider`.
    expect(trace(hidden).textContent).not.toContain('Provider A');
    expect(decisionRow(hidden, 'provider')).toBeNull();

    for (const id of [ROWS.success.id, ROWS.fallback.id, ROWS.error.id, cancelled.id]) {
      const drawer = await openRow(id);
      expect(decisionRow(drawer, 'recorded provider'), `${id}: the outcome names it`).toBeNull();
      expect(drawer.querySelector('[data-testid="inspector-provider"]')).toBeNull();
    }
    const none = await openRow(nameless.id);
    expect(decisionRow(none, 'recorded provider')).toBeNull();
    expect(decisionRow(none, 'decision layer')).not.toBeNull();
  });

  it('keeps the decision layer row beside the header row, and beside the batch mode and job', async () => {
    const header = await open('fallback');
    expect(decisionRow(header, 'decision layer')?.textContent).toBe('header');
    expect(decisionRow(header, 'header')?.textContent).toBe('x-polyrouter-tier: heavy');
    const batch = await open('batch');
    expect(decisionRow(batch, 'decision layer')?.textContent).toBe('explicit');
    expect(decisionRow(batch, 'mode')?.textContent).toBe('batch');
    expect(decisionRow(batch, 'batch job')?.textContent).toBe('batch_01');
    expect(decisionRow(batch, 'routing reason')?.textContent).toBe(ROWS.batch.routingReason);
    expect(texts(batch).slice(1, 2)).toEqual(['router · explicit']);
  });

  it('draws a tier-path row neutrally: its layer, its verbatim reason and no header row', async () => {
    const pinned: RequestRow = {
      ...ROWS.success,
      id: 'rt-path',
      decisionLayer: 'path',
      routingReason: 'tier path: heavy',
      tierAssigned: 'heavy',
    };
    const unknown: RequestRow = { ...ROWS.success, id: 'rt-future', decisionLayer: 'l9_future' };
    h = await mount([pinned, unknown]);
    const drawer = await openRow(pinned.id);
    expect(decisionRow(drawer, 'decision layer')?.textContent).toBe('path');
    expect(decisionRow(drawer, 'routing reason')?.textContent).toBe('tier path: heavy');
    expect(decisionRow(drawer, 'header')).toBeNull();
    expect(texts(drawer)[1]).toBe('router · path');
    const decidedBy = [...h.host.querySelectorAll<HTMLElement>('button.req-row .rs-cell')]
      .filter((c) => c.querySelector('.rs-cell-label')?.textContent === 'Decided by')
      .map((c) => c.querySelector('.chip')?.textContent?.trim());
    expect(decidedBy).toContain('path');
    // A layer this build does not know still renders.
    expect(texts(await openRow(unknown.id))[1]).toBe('router · l9_future');
  });
});

describe('the price receipt on screen (task 4.1)', () => {
  it('is headed Price snapshot with its caption, rows of count × unit price, and an exact total', async () => {
    const drawer = await open('cascade');
    const receipt = drawer.querySelector<HTMLElement>('[data-testid="inspector-receipt"]')!;
    expect(receipt.firstElementChild?.textContent?.trim()).toBe('Price snapshot');
    expect(receipt.querySelector('[data-testid="receipt-caption"]')?.textContent).toBe(
      'Recorded with the request — later price changes never apply.',
    );
    const rows = [...receipt.querySelectorAll<HTMLElement>('[data-testid="receipt-token-row"]')];
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const r of rows) {
      const groups = [...r.querySelectorAll<HTMLElement>('.rt-nowrap')];
      // A count group and a price group, each one no-wrap unit, split only at the ` × `.
      expect(groups.length === 2 || groups.length === 1, r.textContent ?? '').toBe(true);
      for (const g of groups) expect(getComputedStyle(g).whiteSpace).toBe('nowrap');
      if (groups.length === 2) expect(r.lastElementChild?.textContent).toMatch(/ × /);
    }
    // The count test ids sit on the count group alone; the price id on each price group.
    const input = receipt.querySelector<HTMLElement>('[data-testid="inspector-input-tokens"]')!;
    expect(input.textContent).toBe(ROWS.cascade.inputTokens.toLocaleString());
    expect(input.classList.contains('rt-nowrap')).toBe(true);
    for (const p of receipt.querySelectorAll<HTMLElement>('[data-testid="inspector-price"]'))
      expect(p.classList.contains('rt-nowrap')).toBe(true);
    expect(receipt.querySelector('[data-testid="receipt-source"]')?.textContent).toBe('bundled');
    expect(receipt.querySelector('[data-testid="inspector-served-cost"]')?.textContent).toBe(
      '$0.0123',
    );
    expect(receipt.querySelector('[data-testid="inspector-attempt-cost"]')?.textContent).toBe(
      '$0.0031',
    );
    // 12,346 + 3,100 micro-dollars (the half-unit case, where the rounded rows would sum to a
    // different figure, is table-driven in data/analytics.test.ts).
    expect(receipt.querySelector('[data-testid="inspector-total-cost"]')?.textContent).toBe(
      '$0.0154',
    );
  });

  it('draws no attempts row without attempt cost, and a batch row names submission pricing', async () => {
    const drawer = await open('batch');
    const receipt = drawer.querySelector<HTMLElement>('[data-testid="inspector-receipt"]')!;
    expect(receipt.querySelector('[data-testid="inspector-attempt-cost"]')).toBeNull();
    expect(receipt.querySelector('[data-testid="receipt-caption"]')?.textContent).toBe(
      'Batch rate, recorded at submission.',
    );
    expect(receipt.querySelector('[data-testid="receipt-source"]')?.textContent).toBe(
      'batch · bundled',
    );
    expect(drawer.textContent).not.toMatch(/snapshotted\s+at\s+request\s+time/);
  });
});

describe('the route trace states every outcome in text and never animates (tasks 4.3, 4.5)', () => {
  it('a skipped and a failed member differ in their text, not only in their stroke', async () => {
    const drawer = await open('fallback');
    const failed = items(drawer).find((li) => li.classList.contains('rt-node--failed'))!;
    const skipped = items(drawer).find((li) => li.classList.contains('rt-node--skipped'))!;
    // Forced colours or greyscale drop every colour and dash: the words still tell them apart.
    const words = (li: HTMLElement): string => (li.textContent ?? '').replace(/^\S+ · /, '');
    expect(words(failed)).toBe('rate_limit · HTTP 429 · rate_limit_exceeded');
    expect(words(skipped)).toBe(SKIP_LABEL);
    expect(words(failed)).not.toBe(words(skipped));
  });

  it('no rt-* rule declares a transition or an animation', () => {
    const src = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...src.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .map((m) => ({ sel: (m[1] ?? '').trim(), body: m[2] ?? '' }))
      .filter((r) => /\.rt(?:-[\w-]+)?\b/.test(r.sel));
    expect(rules.length, 'the trace rules were read').toBeGreaterThan(10);
    for (const r of rules) {
      expect(r.body, `${r.sel} moves`).not.toMatch(/(?:^|;)\s*(?:transition|animation)[\w-]*\s*:/);
    }
  });

  it('changing the selection re-renders the trace in its final state, with no animation class', async () => {
    const first = await open('fallback');
    const before1 = texts(first);
    const second = await open('cascade');
    expect(texts(second)).not.toEqual(before1);
    expect(texts(second).at(-1)).toBe('Provider S · model-strong · served · 1.24s');
    for (const el of [trace(second), ...trace(second).querySelectorAll<HTMLElement>('*')]) {
      const cls = el.getAttribute('class') ?? '';
      expect(cls, 'an animation class').not.toMatch(/anim|enter|fade|slide|draw|transition/i);
      const cs = getComputedStyle(el);
      expect(cs.animationName === '' || cs.animationName === 'none').toBe(true);
      expect(el.getAttribute('style') ?? '').not.toMatch(/animation|transition/);
    }
  });
});

describe('a plan-paused member is drawn as paused, not as circuit open (classify-plan-quota-errors)', () => {
  const skipped = (id: string, at0: string, skipReason?: 'plan_cooldown'): RequestRow => ({
    ...BASE,
    ...plain,
    id,
    createdAt: at0,
    status: 'error',
    providerId: 'p1',
    providerLabel: 'Provider A',
    errorKind: 'quota_exhausted',
    attemptFailures: [
      {
        index: 0,
        providerId: 'p1',
        model: 'kimi-k2',
        kind: 'quota_exhausted',
        dispatched: false,
        terminal: true,
        ...(skipReason !== undefined ? { skipReason } : {}),
      },
    ],
  });
  const PAUSED = skipped('rt-paused', at(0), 'plan_cooldown');
  const CIRCUIT = skipped('rt-circuit', at(1));

  it('the node reads the pause label from the recorded skip reason, and the circuit node its own', async () => {
    h = await mount([PAUSED, CIRCUIT]);
    const paused = await openRow(PAUSED.id);
    const node = items(paused).find((li) => li.classList.contains('rt-node--skipped'))!;
    expect(node.textContent).toBe(`kimi-k2 · ${PAUSE_LABEL}`);
    expect(PAUSE_LABEL).toBe('skipped — plan paused (provider not contacted)');
    expect(paused.textContent).not.toMatch(/circuit open/);

    const circuit = await openRow(CIRCUIT.id);
    const other = items(circuit).find((li) => li.classList.contains('rt-node--skipped'))!;
    expect(other.textContent).toBe(`kimi-k2 · ${SKIP_LABEL}`);
  });

  it('the never-contacted sentence names the plan pause for a paused terminal entry, never the circuit', async () => {
    h = await mount([PAUSED, CIRCUIT]);
    const paused = await openRow(PAUSED.id);
    const card = paused.querySelector<HTMLElement>('[data-testid="inspector-error"]')!;
    expect(card.textContent).toMatch(
      /The last chain member was never contacted — its provider's plan was paused/,
    );
    expect(card.textContent).not.toMatch(/circuit/);

    const circuit = await openRow(CIRCUIT.id);
    const circuitCard = circuit.querySelector<HTMLElement>('[data-testid="inspector-error"]')!;
    expect(circuitCard.textContent).toMatch(
      /The last chain member was never contacted — its provider's circuit was open/,
    );
    expect(circuitCard.textContent).not.toMatch(/plan was paused/);
  });
});

/* ---- add-route-trace-cascade-legs (tasks 3.1, 3.4) ----------------------------------- */

/** The maintainer's row (2026-11-12): the cheap leg did not serve and left no record, the
 * heavy tier served cleanly (`success`), and the proxy wrote a placeholder 0 as the score. */
const UNRECORDED: RequestRow = {
  ...BASE,
  ...plain,
  id: 'rt-unrecorded',
  createdAt: at(5),
  decisionLayer: 'cascade',
  routingReason:
    'cascade: escalated cheap→heavy; esc[capability_deferred ~z-ai/glm-latest(vision)] (q=0.00)',
  tierAssigned: 'heavy',
  escalated: true,
  escalationSource: 'cheap_error',
  qualitySignal: 0,
  agentLabel: 'Lobechat',
  providerLabel: 'XiaomiMiMo',
  modelLabel: 'mimo-v2.6-pro',
  durationMs: 38_890,
};
/** A cascade request whose cheap answer the quality gate passed and the cascade kept. */
const KEPT: RequestRow = {
  ...BASE,
  ...plain,
  id: 'rt-kept',
  createdAt: at(6),
  decisionLayer: 'cascade',
  routingReason: 'cascade: cheap served (q=0.87)',
  qualitySignal: 0.87,
  providerLabel: 'Groq',
  modelLabel: 'llama-cheap',
};

describe('a cascade request is grouped under leg rows on screen (add-route-trace-cascade-legs 3.1)', () => {
  it("the maintainer's row reads five items: its legs, the recorded cause, and what was not recorded", async () => {
    h = await mount([UNRECORDED, KEPT, ...Object.values(ROWS)]);
    const drawer = await openRow(UNRECORDED.id);
    expect(texts(drawer)).toEqual([
      'Lobechat',
      'router · cascade',
      'cheap leg · attempts not recorded',
      'escalation · cheap leg did not serve',
      'XiaomiMiMo · mimo-v2.6-pro · served · 38.89s',
    ]);
    // Nothing names a cheap model, the deferred member, the tier or the placeholder score: the
    // verbatim reason row still carries them.
    expect(trace(drawer).textContent).not.toMatch(/glm|heavy|q=|0\.00/);
    expect(decisionRow(drawer, 'routing reason')?.textContent).toBe(UNRECORDED.routingReason);
  });

  it('a leg row is a neutral router decision on the spine: no branch, never lit, never red', async () => {
    h = await mount([UNRECORDED, KEPT, ...Object.values(ROWS)]);
    for (const id of [UNRECORDED.id, KEPT.id, ROWS.cascade.id]) {
      const drawer = await openRow(id);
      const legs = items(drawer).filter((li) => li.dataset['kind'] === 'leg');
      expect(legs.length, `${id}: a cheap leg row at least`).toBeGreaterThanOrEqual(1);
      for (const leg of legs) {
        expect(leg.classList.contains('rt-node--neutral')).toBe(true);
        expect(leg.classList.contains('rt-node--lit')).toBe(false);
        expect(leg.querySelector('.rt-branch'), 'a leg row sits on the spine').toBeNull();
        expect(leg.querySelector('.rt-spine')).not.toBeNull();
        expect(leg.querySelector('.rt-dot')).not.toBeNull();
        expect(leg.querySelector('.rt-failure')).toBeNull();
        expect(leg.querySelector('.chip')).toBeNull();
        expect(leg.dataset['series']).toBeUndefined();
        // The leg word is its own span, at the Label weight in Ink.
        const word = leg.querySelector<HTMLElement>('.rt-leg');
        expect(word?.textContent).toMatch(/^(cheap leg|escalation)$/);
        // The leg word is the text block's only element: its detail stays bare text in the
        // row's Ink 2, never a Caption-size Ink 3 meta span (design D1).
        expect(leg.querySelector('.rt-text')!.children).toHaveLength(1);
        // The node mark sits ON the spine (left 0), as the source and decision marks do, never
        // at a branch's end (left 12px).
        expect(getComputedStyle(leg.querySelector('.rt-dot')!).left).toBe('0px');
        // Nothing but the decoration is hidden: the leg word and its detail are announced.
        for (const hidden of leg.querySelectorAll('[aria-hidden="true"]'))
          expect(hidden.matches('.rt-spine, .rt-branch, .rt-dot')).toBe(true);
      }
      // The served branch is still the trace's only accent root.
      const focal = [...drawer.querySelectorAll<HTMLElement>('[data-series="focal"]')];
      expect(focal.map((f) => f.dataset['kind'])).toEqual(['outcome']);
    }
    expect(rule('.rt-leg')).toBe('font-weight: 500; color: var(--text);');
  });

  it('a kept cheap answer states its passing verdict on a second line, never in the accent', async () => {
    h = await mount([UNRECORDED, KEPT, ...Object.values(ROWS)]);
    const drawer = await openRow(KEPT.id);
    expect(texts(drawer)).toEqual([
      'billing-bot',
      'router · cascade',
      'cheap leg',
      'Groq · llama-cheap · served · 1.24s · quality gate passed · q=0.87',
    ]);
    const outcome = items(drawer).at(-1)!;
    const kept = outcome.querySelector<HTMLElement>('[data-testid="rt-kept"]');
    expect(kept?.textContent).toBe('quality gate passed · q=0.87');
    // The separator before it is visually hidden, so the first line ends on the latency, and it
    // is announced, so the node reads as one sentence; nothing but the decoration is hidden.
    const sep = kept!.previousElementSibling as HTMLElement;
    expect(sep.className).toBe('sr-only');
    expect(sep.textContent).toBe(' · ');
    for (const hidden of outcome.querySelectorAll('[aria-hidden="true"]'))
      expect(hidden.matches('.rt-spine, .rt-branch, .rt-dot')).toBe(true);
    // A branch node's mark sits at the branch's end, unlike a leg row's.
    expect(getComputedStyle(outcome.querySelector('.rt-dot')!).left).toBe('12px');
    // The caption-size Ink 3 meta treatment, on its own line, inside the text block: never on a
    // stroke or a node mark, which hold the only accent.
    expect(kept!.classList.contains('rt-meta')).toBe(true);
    expect(kept!.classList.contains('rt-sub')).toBe(true);
    expect(kept!.closest('.rt-text')).not.toBeNull();
    expect(kept!.getAttribute('style')).toBeNull();
    expect(rule('.rt-meta')).toBe('font-size: 0.6875rem; color: var(--text3);');
    expect(rule('.rt-sub')).toBe('display: block; margin-top: 4px;');
    // The score is a tabular figure, and the latency stays the node's one time.
    expect(kept!.querySelector('.figure')?.textContent).toBe('q=0.87');
    expect(outcome.querySelectorAll('[data-testid="rt-latency"]')).toHaveLength(1);
    // Only a kept answer carries the line.
    for (const id of [UNRECORDED.id, ROWS.cascade.id, ROWS.success.id]) {
      const other = await openRow(id);
      expect(other.querySelector('[data-testid="rt-kept"]'), id).toBeNull();
    }
  });

  it('every leg row and the kept line keep the decoration hidden and the trace free of controls', async () => {
    h = await mount([UNRECORDED, KEPT, ...Object.values(ROWS)]);
    for (const id of [UNRECORDED.id, KEPT.id]) {
      const drawer = await openRow(id);
      expect(drawer.querySelectorAll('ol')).toHaveLength(1);
      expect(trace(drawer).querySelectorAll('.chip')).toHaveLength(1);
      for (const li of items(drawer)) {
        for (const m of li.querySelectorAll<HTMLElement>('.rt-spine, .rt-branch, .rt-dot')) {
          expect(m.getAttribute('aria-hidden')).toBe('true');
          expect(m.textContent).toBe('');
        }
        expect(li.querySelector('svg')).toBeNull();
      }
      expect(
        trace(drawer).querySelectorAll('button, a, input, select, textarea, [tabindex]'),
      ).toHaveLength(0);
    }
  });
});

describe('the Decision section prints no quality signal on a cheap-leg escalation (add-route-trace-cascade-legs 3.4)', () => {
  it('a cheap-leg escalation draws no quality signal row, while its escalated row and reason stay', async () => {
    h = await mount([UNRECORDED, KEPT, ...Object.values(ROWS)]);
    const drawer = await openRow(UNRECORDED.id);
    expect(decisionRow(drawer, 'quality signal')).toBeNull();
    const box = drawer.querySelector('[data-testid="inspector-decision"]')!;
    expect(box.textContent).not.toContain('quality signal');
    expect(decisionRow(drawer, 'escalated')?.textContent?.trim()).toBe('yes');
    expect(decisionRow(drawer, 'routing reason')?.textContent).toContain('(q=0.00)');
    expect(decisionRow(drawer, 'tier')?.textContent).toBe('heavy');
  });

  it('a quality-gate escalation and a kept answer still print their measured signal', async () => {
    h = await mount([UNRECORDED, KEPT, ...Object.values(ROWS)]);
    const gated = await openRow(ROWS.cascade.id);
    expect(decisionRow(gated, 'quality signal')?.textContent).toBe('0.42');
    const kept = await openRow(KEPT.id);
    expect(decisionRow(kept, 'quality signal')?.textContent).toBe('0.87');
  });
});

/** keep-cheap-leg-attempt-trail: the maintainer's row as it now records — the cheap call the
 * deadline cut off is kept, and the heavy tier served cleanly, so the row is `success`. */
const DEADLINE: RequestRow = {
  ...UNRECORDED,
  id: 'rt-deadline',
  createdAt: at(7),
  attemptFailures: [
    {
      index: 0,
      providerId: 'p-cheap',
      model: 'cheap-1',
      kind: 'unavailable',
      dispatched: true,
      leg: 'cheap',
      stopReason: 'deadline',
    },
  ],
};

describe('a cheap call cut off by the deadline reads as such on screen (keep-cheap-leg-attempt-trail 5.2)', () => {
  it('draws the cut call under the cheap leg, its cause in words, with no ERROR card', async () => {
    h = await mount([DEADLINE, UNRECORDED, ...Object.values(ROWS)]);
    const drawer = await openRow(DEADLINE.id);
    expect(texts(drawer)).toEqual([
      'Lobechat',
      'router · cascade',
      'cheap leg',
      'cheap-1 · no reply by the cheap deadline',
      'escalation · cheap leg did not serve',
      'XiaomiMiMo · mimo-v2.6-pro · served · 38.89s',
    ]);
    expect(trace(drawer).textContent).not.toContain('unavailable');
    expect(trace(drawer).textContent).not.toContain('attempts not recorded');
    expect(drawer.querySelector('[data-testid="inspector-error"]')).toBeNull();
  });

  it('sets the deadline words in the failure red as prose; the model stays Mono', async () => {
    h = await mount([DEADLINE, UNRECORDED, ...Object.values(ROWS)]);
    const drawer = await openRow(DEADLINE.id);
    const attempt = items(drawer).find((li) => li.dataset['kind'] === 'attempt');
    expect(attempt, 'one attempt node').toBeDefined();
    const failure = attempt!.querySelector<HTMLElement>('.rt-failure')!;
    expect(failure.textContent).toBe('no reply by the cheap deadline');
    expect(failure.classList.contains('mono')).toBe(false);
    const model = attempt!.querySelector<HTMLElement>('.rt-model')!;
    expect(model.classList.contains('mono')).toBe(true);
    expect(family(failure)).not.toBe(family(model));
    // A kind is still a Mono token: the same row recorded before this change, with the cut
    // call's plain kind, keeps its failure text in Mono.
    const { stopReason: _drop, ...plainEntry } = DEADLINE.attemptFailures![0]!;
    h.dispose();
    h = await mount([{ ...DEADLINE, attemptFailures: [plainEntry] }, ...Object.values(ROWS)]);
    const before = await openRow(DEADLINE.id);
    const kind = before.querySelector<HTMLElement>('li[data-kind="attempt"] .rt-failure')!;
    expect(kind.textContent).toBe('unavailable');
    expect(kind.classList.contains('mono')).toBe(true);
  });
});

/* ---- record-route-legs (task 7.2): a row without a route record renders as before ------ */

/** The golden: each legacy row's trace texts and a hash of its rendered route trace and Decision
 * section, captured from the code BEFORE record-route-legs (commit 2406bd1) over the corpus below.
 * Regenerate only for a deliberate change to how a row without a route record renders:
 * `UPDATE_LEGACY_TRACE_GOLDEN=1 npx vitest run src/routeTrace.view.test.tsx`, then
 * `npx prettier --write src/test/legacyRouteTrace.golden.json`. */
const LEGACY_GOLDEN_FILE = join(import.meta.dirname, 'test/legacyRouteTrace.golden.json');

interface LegacyRender {
  texts: string[];
  sha256: string;
}

/** Every row the suites above open, a few more legacy shapes, and the default fake corpus, each
 * also with an empty route record (`[]`, which the writer never stores: it is no record). */
function legacyCorpus(): RequestRow[] {
  const named: RequestRow[] = [
    ...Object.values(ROWS),
    UNRECORDED,
    KEPT,
    DEADLINE,
    { ...ROWS.success, id: 'lg-cancelled', status: 'cancelled' },
    { ...ROWS.success, id: 'lg-throttled', status: 'throttled' },
    { ...ROWS.cascade, id: 'lg-cascade-cancelled', status: 'cancelled' },
    { ...ROWS.cascade, id: 'lg-cascade-error', status: 'error' },
    { ...UNRECORDED, id: 'lg-unrecorded-error', status: 'error' },
    { ...UNRECORDED, id: 'lg-unrecorded-replayed', attemptCostMicros: 3_100, qualitySignal: 0.81 },
    { ...KEPT, id: 'lg-kept-cancelled', status: 'cancelled' },
    // A non-retryable stop at member 1 after member 0 failed: no terminal entry.
    {
      ...ROWS.error,
      id: 'lg-error-stop',
      attemptFailures: [
        {
          index: 0,
          providerId: 'p1',
          model: 'gpt-a',
          kind: 'rate_limit',
          status: 429,
          dispatched: true,
        },
      ],
    },
    ...buildRequestRows(30),
  ];
  return [...named, ...named.map((r) => ({ ...r, id: `${r.id}-empty`, routeLegs: [] }))];
}

describe('a row without a route record renders exactly as before (record-route-legs 7.2)', () => {
  it('legacy rows keep the trace and existing Decision markup, with a Not recorded thinking row', async () => {
    const corpus = legacyCorpus();
    const got: Record<string, LegacyRender> = {};
    // Twenty rows a mount: the Requests page loads 25 a page, and `select` reads loaded rows.
    for (let i = 0; i < corpus.length; i += 20) {
      h?.dispose();
      h = await mount(corpus.slice(i, i + 20));
      for (const r of corpus.slice(i, i + 20)) {
        const drawer = await openRow(r.id);
        const decision = drawer
          .querySelector('[data-testid="inspector-decision"]')
          ?.cloneNode(true) as HTMLElement;
        const thinking = decision.querySelector('[data-testid="inspector-thinking-requested"]');
        expect(thinking?.textContent).toBe('Not recorded');
        thinking?.parentElement?.remove();
        const traceHtml = drawer.querySelector('[data-testid="route-trace"]')?.outerHTML ?? '';
        const html = [traceHtml, decision.outerHTML].join('\n');
        got[r.id] = {
          texts: texts(drawer),
          sha256: createHash('sha256').update(html).digest('hex'),
        };
      }
    }
    if (process.env['UPDATE_LEGACY_TRACE_GOLDEN'] === '1') {
      writeFileSync(LEGACY_GOLDEN_FILE, `${JSON.stringify(got, null, 2)}\n`);
    }
    const golden = JSON.parse(readFileSync(LEGACY_GOLDEN_FILE, 'utf8')) as Record<
      string,
      LegacyRender
    >;
    expect(Object.keys(got)).toHaveLength(Object.keys(golden).length);
    // Texts first, so a regression names the words it changed before the markup hash does.
    for (const [id, want] of Object.entries(golden)) expect(got[id]?.texts, id).toEqual(want.texts);
    for (const [id, want] of Object.entries(golden)) expect(got[id]?.sha256, id).toBe(want.sha256);
    // About a hundred inspector opens: well past the default 5s on a loaded machine.
  }, 120_000);
});

/* ---- record-route-legs (task 7.3): the route record on screen ------------------------- */

/** A member A that failed first, on a primary chain. */
const FAILED_A = {
  index: 0,
  providerId: 'p1',
  model: 'gpt-a',
  kind: 'rate_limit',
  status: 429,
  dispatched: true,
} as const;

/** A non-retryable stop at member B, sent, after A failed (dashboard-analytics "A non-retryable
 * stop at a later member is drawn"). */
const STOPPED: RequestRow = {
  ...BASE,
  ...plain,
  id: 'rl-stopped',
  createdAt: at(8),
  status: 'error',
  durationMs: 1_200,
  attemptFailures: [FAILED_A],
  routeLegs: [
    {
      leg: 'primary',
      end: 'stopped',
      endedMs: 1_150,
      stopped: { index: 1, model: 'gpt-b', sent: true, kind: 'policy_block', status: 451 },
    },
  ],
};
/** A cancel that caught member B in flight, clamped, after A failed, with C deferred ("Recorded
 * deferrals, clamps and stoppers are read as text"). */
const IN_FLIGHT_ROW: RequestRow = {
  ...BASE,
  ...plain,
  id: 'rl-in-flight',
  createdAt: at(9),
  status: 'cancelled',
  durationMs: 800,
  attemptFailures: [FAILED_A],
  routeLegs: [
    {
      leg: 'primary',
      end: 'cancelled',
      endedMs: 790,
      ask: 100_000,
      stopped: { index: 1, model: 'gpt-b', sent: true },
      deferred: [{ index: 2, model: 'gpt-text', reason: 'capability', capabilities: ['tools'] }],
      clamps: [{ index: 1, model: 'gpt-b', to: 4_096 }],
    },
  ],
};
/** A kept cheap answer whose served member was clamped ("A kept cheap answer states its cap
 * above its verdict"). */
const CLAMPED_KEPT: RequestRow = {
  ...KEPT,
  id: 'rl-clamped-kept',
  createdAt: at(10),
  routeLegs: [
    {
      leg: 'cheap',
      end: 'served',
      endedMs: 1_100,
      servedIndex: 0,
      ask: 100_000,
      clamps: [{ index: 0, model: 'llama-cheap', to: 4_096 }],
    },
  ],
};
/** An escalation with a deferral on each leg, its cheap leg exhausted at 2.45s. */
const DEFERRED_CASCADE: RequestRow = {
  ...UNRECORDED,
  id: 'rl-deferred-cascade',
  createdAt: at(11),
  status: 'fallback',
  attemptFailures: [
    {
      index: 0,
      providerId: 'p-cheap',
      model: 'cheap-1',
      kind: 'timeout',
      dispatched: true,
      leg: 'cheap',
    },
    {
      index: 0,
      providerId: 'p-strong',
      model: 'strong-1',
      kind: 'rate_limit',
      status: 429,
      dispatched: true,
      leg: 'escalation',
    },
  ],
  routeLegs: [
    {
      leg: 'cheap',
      end: 'exhausted',
      endedMs: 2_450,
      deferred: [{ index: 1, model: 'cheap-vl', reason: 'capability', capabilities: ['vision'] }],
    },
    {
      leg: 'escalation',
      end: 'served',
      endedMs: 38_000,
      servedIndex: 1,
      ask: 100_000,
      deferred: [{ index: 2, model: 'strong-small', reason: 'output_cap', cap: 4_096 }],
    },
  ],
};
/** A passing cheap answer whose replay failed: its signal is the gate's real score. */
const REPLAYED: RequestRow = {
  ...UNRECORDED,
  id: 'rl-replayed',
  createdAt: at(12),
  qualitySignal: 0.81,
  routeLegs: [
    { leg: 'cheap', end: 'replay_failed', endedMs: 2_450, servedIndex: 0 },
    { leg: 'escalation', end: 'served', endedMs: 38_000, servedIndex: 0 },
  ],
};
const RECORDED = [STOPPED, IN_FLIGHT_ROW, CLAMPED_KEPT, DEFERRED_CASCADE, REPLAYED];

/** Every stylesheet rule whose selector names `needle`, as `selector { body }`. */
const rulesNaming = (needle: string): string[] =>
  [...css.matchAll(/(?:^|\n)([^\n{}@]*?)\s*\{([^}]*)\}/g)]
    .filter((m) => m[1]!.includes(needle))
    .map((m) => `${m[1]!.trim()} { ${m[2]!.replace(/\s+/g, ' ').trim()} }`);

describe('the inspector draws the route record (record-route-legs 7.3)', () => {
  it('a non-retryable stopper is the leg’s last branch, in the failure red; the outcome names no one', async () => {
    h = await mount([...RECORDED, ...Object.values(ROWS)]);
    const drawer = await openRow(STOPPED.id);
    expect(texts(drawer)).toEqual([
      'billing-bot',
      'router · explicit',
      'gpt-a · rate_limit · HTTP 429',
      'gpt-b · policy_block · HTTP 451',
      'failed · 1.20s',
    ]);
    const stopper = items(drawer)[3]!;
    expect(stopper.dataset['kind']).toBe('attempt');
    expect(stopper.classList.contains('rt-node--failed')).toBe(true);
    expect(stopper.querySelector('.rt-branch')).not.toBeNull();
    const failure = stopper.querySelector<HTMLElement>('.rt-failure')!;
    expect(failure.textContent).toBe('policy_block · HTTP 451');
    expect(failure.classList.contains('mono')).toBe(true);
    // The outcome names no provider and no model; the Decision section states what was recorded.
    expect(items(drawer).at(-1)!.querySelector('.rt-model')).toBeNull();
    expect(decisionRow(drawer, 'recorded provider')?.textContent).toBe('Provider C');
  });

  it('a deferral is a neutral spine row and the in-flight member a neutral, solid branch, both read as text', async () => {
    h = await mount([...RECORDED, ...Object.values(ROWS)]);
    const drawer = await openRow(IN_FLIGHT_ROW.id);
    expect(texts(drawer)).toEqual([
      'billing-bot',
      'router · explicit',
      'deferred · gpt-text · lacks tools',
      'gpt-a · rate_limit · HTTP 429',
      'gpt-b · in flight · output capped at 4,096',
      'cancelled by client · 800ms',
    ]);
    const [, , deferral, failed, inFlight, outcome] = items(drawer);
    // The deferral: a router decision on the spine, its word at the Label weight like a leg's,
    // its model Mono, its reason bare text in the row's Ink 2. Never red, accent or a chip.
    expect(deferral!.dataset['kind']).toBe('deferral');
    expect(deferral!.classList.contains('rt-node--neutral')).toBe(true);
    expect(deferral!.querySelector('.rt-branch'), 'a deferral sits on the spine').toBeNull();
    expect(getComputedStyle(deferral!.querySelector('.rt-dot')!).left).toBe('0px');
    expect(deferral!.querySelector('.rt-leg')?.textContent).toBe('deferred');
    expect(deferral!.querySelector('.mono.rt-model')?.textContent).toBe('gpt-text');
    expect(deferral!.querySelector('.rt-failure, .chip, [style]')).toBeNull();
    expect(deferral!.dataset['series']).toBeUndefined();
    // The in-flight member: a branch, neither failed nor skipped, so neither red nor dashed.
    expect(inFlight!.dataset['kind']).toBe('attempt');
    expect(inFlight!.className).toBe('rt-node rt-node--in_flight');
    expect(inFlight!.querySelector('.rt-branch')).not.toBeNull();
    expect(getComputedStyle(inFlight!.querySelector('.rt-dot')!).left).toBe('12px');
    expect(inFlight!.querySelector('.rt-failure')).toBeNull();
    expect(inFlight!.dataset['series']).toBeUndefined();
    // Its one rule is the Ink 3 words: no stroke or ring rule, so they stay the solid Control
    // Edge, and nothing makes it red, dashed or the accent.
    expect(rulesNaming('in_flight')).toEqual(['.rt-node--in_flight { color: var(--text3); }']);
    // Its clamp is the Caption-size Ink 3 meta part after its label, its figure tabular.
    const clamp = inFlight!.querySelector<HTMLElement>('.rt-meta')!;
    expect(clamp.textContent).toBe('output capped at 4,096');
    expect(clamp.querySelector('.figure')?.textContent).toBe('4,096');
    expect(clamp.closest('.rt-failure')).toBeNull();
    // The failed member keeps its red label: the two differ in text and treatment.
    expect(failed!.querySelector('.rt-failure')?.textContent).toBe('rate_limit · HTTP 429');
    expect(outcome!.querySelector('.rt-model')).toBeNull();
    expect(drawer.querySelectorAll('[data-series="focal"]')).toHaveLength(0);
  });

  it('a clamped kept answer states its cap on its own line, above its verdict, never the accent', async () => {
    h = await mount([...RECORDED, ...Object.values(ROWS)]);
    const drawer = await openRow(CLAMPED_KEPT.id);
    const outcome = items(drawer).at(-1)!;
    expect(outcome.textContent).toBe(
      'Groq · llama-cheap · served · 1.24s · output capped at 4,096 of 100,000 asked · quality gate passed · q=0.87',
    );
    const clamp = outcome.querySelector<HTMLElement>('[data-testid="rt-clamp"]')!;
    const kept = outcome.querySelector<HTMLElement>('[data-testid="rt-kept"]')!;
    expect(clamp.textContent).toBe('output capped at 4,096 of 100,000 asked');
    expect(before(clamp, kept)).toBe(true);
    for (const line of [clamp, kept]) {
      expect(line.className).toBe('rt-meta rt-sub');
      expect(line.getAttribute('style')).toBeNull();
      // Each line is set off by a visually hidden separator, so the node reads as one sentence.
      expect((line.previousElementSibling as HTMLElement).className).toBe('sr-only');
    }
    expect([...clamp.querySelectorAll('.figure')].map((f) => f.textContent)).toEqual([
      '4,096',
      '100,000',
    ]);
    // The served branch is still the trace's one accent root; the latency its one time.
    const focal = [...drawer.querySelectorAll<HTMLElement>('[data-series="focal"]')];
    expect(focal).toEqual([outcome]);
    expect(outcome.querySelectorAll('[data-testid="rt-latency"]')).toHaveLength(1);
  });

  it("each leg's deferrals sit under its leg row, and the escalation row states the cheap leg's end and time", async () => {
    h = await mount([...RECORDED, ...Object.values(ROWS)]);
    const drawer = await openRow(DEFERRED_CASCADE.id);
    expect(texts(drawer)).toEqual([
      'Lobechat',
      'router · cascade',
      'cheap leg',
      'deferred · cheap-vl · lacks vision',
      'cheap-1 · timeout',
      'escalation · cheap leg exhausted · at 2.45s',
      'deferred · strong-small · output cap 4,096 < 100,000 asked',
      'strong-1 · rate_limit · HTTP 429',
      'XiaomiMiMo · mimo-v2.6-pro · served · 38.89s',
    ]);
    const kinds = items(drawer).map((li) => li.dataset['kind']);
    expect(kinds).toEqual([
      'source',
      'decision',
      'leg',
      'deferral',
      'attempt',
      'leg',
      'deferral',
      'attempt',
      'outcome',
    ]);
    const escalation = items(drawer)[5]!;
    // The time is one no-wrap unit, `at <time>`, its figure tabular; the row stays neutral.
    const time = escalation.querySelector<HTMLElement>('.rt-nowrap')!;
    expect(time.textContent).toBe('at 2.45s');
    expect(time.querySelector('.figure')?.textContent).toBe('2.45s');
    expect(escalation.classList.contains('rt-node--neutral')).toBe(true);
    expect(escalation.querySelector('.rt-branch, .rt-failure, .chip')).toBeNull();
    // The output-cap figures are tabular, the reason's words bare text.
    const capRow = items(drawer)[6]!;
    expect([...capRow.querySelectorAll('.figure')].map((f) => f.textContent)).toEqual([
      '4,096',
      '100,000',
    ]);
    // The served branch is still the only accent.
    const focal = [...drawer.querySelectorAll<HTMLElement>('[data-series="focal"]')];
    expect(focal.map((f) => f.dataset['kind'])).toEqual(['outcome']);
    // No stylesheet rule styles a deferral row apart from a neutral spine row.
    expect(rulesNaming('deferral')).toEqual([]);
  });

  it('a replay-failed cheap answer prints its quality signal, and the trace still draws no q=', async () => {
    h = await mount([...RECORDED, ...Object.values(ROWS)]);
    const drawer = await openRow(REPLAYED.id);
    expect(decisionRow(drawer, 'quality signal')?.textContent).toBe('0.81');
    expect(texts(drawer)).toEqual([
      'Lobechat',
      'router · cascade',
      'cheap leg',
      'escalation · cheap answer not delivered · at 2.45s',
      'XiaomiMiMo · mimo-v2.6-pro · served · 38.89s',
    ]);
    expect(trace(drawer).textContent).not.toContain('q=');
  });

  it('every recorded row keeps one ordered list, its decoration hidden and free of controls', async () => {
    h = await mount([...RECORDED, ...Object.values(ROWS)]);
    for (const r of RECORDED) {
      const drawer = await openRow(r.id);
      expect(drawer.querySelectorAll('ol'), r.id).toHaveLength(1);
      for (const li of items(drawer)) {
        for (const hidden of li.querySelectorAll('[aria-hidden="true"]'))
          expect(hidden.matches('.rt-spine, .rt-branch, .rt-dot')).toBe(true);
        expect(li.querySelector('svg')).toBeNull();
      }
      expect(
        trace(drawer).querySelectorAll('button, a, input, select, textarea, [tabindex]'),
      ).toHaveLength(0);
      // Only the failure label is red.
      for (const red of trace(drawer).querySelectorAll('.rt-failure'))
        expect(red.closest('li')!.classList.contains('rt-node--failed')).toBe(true);
    }
  });
});

/* ---- record-commit-time task 7.3: the commit line on screen ----------------------------- */

/** A served stream whose served member was clamped and whose commit was recorded at 412ms. */
const COMMITTED_CLAMPED: RequestRow = {
  ...BASE,
  ...plain,
  id: 'ct-committed-clamped',
  createdAt: at(20),
  providerLabel: 'Provider A',
  modelLabel: 'gpt-a',
  durationMs: 1_240,
  committedMs: 412,
  routeLegs: [
    {
      leg: 'primary',
      end: 'served',
      endedMs: 413,
      servedIndex: 0,
      ask: 100_000,
      clamps: [{ index: 0, model: 'gpt-a', to: 4_096 }],
    },
  ],
};
/** A stream that committed at 412ms and then failed: the unlit outcome carries the line. */
const COMMITTED_FAILED: RequestRow = {
  ...BASE,
  ...plain,
  id: 'ct-committed-failed',
  createdAt: at(21),
  status: 'error',
  providerLabel: 'Provider A',
  modelLabel: 'gpt-a',
  durationMs: 1_200,
  committedMs: 412,
  errorKind: 'unavailable',
  routeLegs: [{ leg: 'primary', end: 'served', endedMs: 413, servedIndex: 0 }],
};
/** A stream whose client left after it committed at 412ms: the unlit outcome carries the line. */
const COMMITTED_CANCELLED: RequestRow = {
  ...COMMITTED_FAILED,
  id: 'ct-committed-cancelled',
  createdAt: at(22),
  status: 'cancelled',
  durationMs: 800,
  errorKind: null,
};
const COMMITTED = [COMMITTED_CLAMPED, COMMITTED_FAILED, COMMITTED_CANCELLED];

describe('the commit line on screen (record-commit-time 7.3)', () => {
  it('a clamped stream states its cap, then its commit, each on its own line, never the accent', async () => {
    h = await mount([...COMMITTED, ...Object.values(ROWS)]);
    const drawer = await openRow(COMMITTED_CLAMPED.id);
    const outcome = items(drawer).at(-1)!;
    expect(outcome.textContent).toBe(
      'Provider A · gpt-a · served · 1.24s · output capped at 4,096 of 100,000 asked · committed at 412ms',
    );
    const clamp = outcome.querySelector<HTMLElement>('[data-testid="rt-clamp"]')!;
    const commit = outcome.querySelector<HTMLElement>('[data-testid="rt-commit"]')!;
    expect(commit.textContent).toBe('committed at 412ms');
    expect(before(clamp, commit)).toBe(true);
    expect(commit.className).toBe('rt-meta rt-sub');
    expect(commit.getAttribute('style')).toBeNull();
    expect((commit.previousElementSibling as HTMLElement).className).toBe('sr-only');
    expect(commit.querySelector('.figure')?.textContent).toBe('412ms');
    expect(commit.closest('.rt-failure, .rt-nowrap')).toBeNull();
    // The latency is still the node's first figure, and the lit branch its one accent root.
    expect(outcome.querySelector('.figure')?.textContent).toBe('1.24s');
    expect(outcome.querySelectorAll('[data-testid="rt-latency"]')).toHaveLength(1);
    expect([...drawer.querySelectorAll<HTMLElement>('[data-series="focal"]')]).toEqual([outcome]);
  });

  it('a stream that failed after commit carries the line on its unlit outcome, with no cap', async () => {
    h = await mount([...COMMITTED, ...Object.values(ROWS)]);
    const drawer = await openRow(COMMITTED_FAILED.id);
    const outcome = items(drawer).at(-1)!;
    expect(outcome.classList.contains('rt-node--neutral')).toBe(true);
    expect(outcome.textContent).toBe('Provider A · gpt-a · failed · 1.20s · committed at 412ms');
    expect(outcome.querySelectorAll('[data-testid="rt-commit"]')).toHaveLength(1);
    expect(outcome.querySelector('[data-testid="rt-clamp"]')).toBeNull();
    expect(drawer.querySelectorAll('[data-series="focal"]')).toHaveLength(0);
  });

  // codex implementation review (record-commit-time, Low): the cancel after commit, rendered.
  it('a stream whose client left after commit carries the line on its unlit outcome, with no cap', async () => {
    h = await mount([...COMMITTED, ...Object.values(ROWS)]);
    const drawer = await openRow(COMMITTED_CANCELLED.id);
    const outcome = items(drawer).at(-1)!;
    expect(outcome.classList.contains('rt-node--neutral')).toBe(true);
    expect(outcome.textContent).toBe(
      'Provider A · gpt-a · cancelled by client · 800ms · committed at 412ms',
    );
    const commit = outcome.querySelector<HTMLElement>('[data-testid="rt-commit"]')!;
    expect(commit.className).toBe('rt-meta rt-sub');
    expect(outcome.querySelectorAll('[data-testid="rt-commit"]')).toHaveLength(1);
    expect(outcome.querySelector('[data-testid="rt-clamp"]')).toBeNull();
    expect(drawer.querySelectorAll('[data-series="focal"]')).toHaveLength(0);
  });

  it('a row with no recorded commit time draws no commit line', async () => {
    h = await mount([...COMMITTED, ...Object.values(ROWS)]);
    for (const row of Object.values(ROWS)) {
      const drawer = await openRow(row.id);
      expect(drawer.querySelector('[data-testid="rt-commit"]'), row.id).toBeNull();
      expect(trace(drawer).textContent).not.toMatch(/commit/);
    }
  });
});

/* ---- add-bridge-dashboard (task 10.3): a bridged request's job and delivery ------------ */

/** A wall-clock time of the viewer's own day, so `HH:MM` reads the same in any zone. */
const clockAt = (hours: number, minutes: number): string =>
  new Date(2026, 11, 2, hours, minutes).toISOString();

const BRIDGE_FACTS: NonNullable<RequestRow['bridge']> = {
  submittedAt: clockAt(14, 2),
  terminalAt: clockAt(14, 41),
  deliveredAt: clockAt(14, 42),
  claimOpen: false,
  attempt: 1,
};

/** A settled bridged request: its reason text ends as a bridged one's does, and nothing may
 * read that. */
const bridgedRow = (
  id: string,
  n: number,
  facts: Partial<NonNullable<RequestRow['bridge']>> = {},
  over: Partial<RequestRow> = {},
): RequestRow => ({
  ...ROWS.batch,
  id,
  createdAt: at(10 + n),
  agentLabel: 'claude-agent',
  providerLabel: 'Anthropic',
  modelLabel: 'claude-sonnet-5.5',
  routingReason: 'explicit model bridge',
  batchId: 'job-1',
  durationMs: 39 * 60_000,
  bridge: { ...BRIDGE_FACTS, ...facts },
  ...over,
});

describe("a bridged request's trace draws its job and delivery (add-bridge-dashboard 10.3)", () => {
  const JOB = 'batch job · submitted 14:02 · finished 14:41 · 39m';
  const SERVED = 'Anthropic · claude-sonnet-5.5 · served · 39m';

  it('draws source, decision, the job, its delivery and the served outcome, only the outcome lit', async () => {
    h = await mount([bridgedRow('br-plain', 0)]);
    const drawer = await openRow('br-plain');
    expect(texts(drawer)).toEqual([
      'claude-agent',
      'router · explicit',
      JOB,
      'delivered 14:42',
      SERVED,
    ]);
    const lis = items(drawer);
    expect(lis.map((li) => li.dataset['kind'])).toEqual([
      'source',
      'decision',
      'job',
      'delivery',
      'outcome',
    ]);
    // The provider side of the spine: the job and its delivery are branches, like an attempt.
    for (const kind of ['job', 'delivery']) {
      const li = lis.find((n) => n.dataset['kind'] === kind)!;
      expect(li.querySelector('.rt-branch'), `${kind} is a branch`).not.toBeNull();
      expect(li.classList.contains('rt-node--neutral'), `${kind} is neutral`).toBe(true);
      expect(li.classList.contains('rt-node--lit'), `${kind} is lit`).toBe(false);
      expect(li.getAttribute('data-series')).toBeNull();
    }
    // Only the served outcome is lit, and it is the one focal series.
    expect(lis.filter((li) => li.classList.contains('rt-node--lit'))).toEqual([lis.at(-1)]);
    expect([...drawer.querySelectorAll('[data-series="focal"]')]).toEqual([lis.at(-1)]);
    // The job's times are figures; the words around them are not.
    const job = lis.find((li) => li.dataset['kind'] === 'job')!;
    expect([...job.querySelectorAll('.figure')].map((f) => f.textContent)).toEqual([
      '14:02',
      '14:41',
      '39m',
    ]);
    // No job time is drawn as a commit.
    expect(trace(drawer).textContent).not.toMatch(/committed|commit/);
    expect(drawer.querySelector('[data-testid="rt-commit"]')).toBeNull();
  });

  it('draws the recorded attempts in stored order, before the job that ended the turn', async () => {
    h = await mount([
      bridgedRow(
        'br-walk',
        0,
        {},
        {
          status: 'fallback',
          attemptFailures: [
            {
              index: 0,
              providerId: 'p1',
              model: 'model-a',
              kind: 'rate_limit',
              status: 429,
              dispatched: true,
            },
            {
              index: 1,
              providerId: 'p2',
              model: 'model-b',
              kind: 'unavailable',
              status: 503,
              dispatched: true,
            },
          ],
        },
      ),
    ]);
    const drawer = await openRow('br-walk');
    expect(texts(drawer)).toEqual([
      'claude-agent',
      'router · explicit',
      'model-a · rate_limit · HTTP 429',
      'model-b · unavailable · HTTP 503',
      JOB,
      'delivered 14:42',
      SERVED,
    ]);
    // Neither attempt is lit, and no attempt the row did not record is drawn.
    expect(items(drawer).filter((li) => li.dataset['kind'] === 'attempt')).toHaveLength(2);
    expect(items(drawer).filter((li) => li.classList.contains('rt-node--lit'))).toHaveLength(1);
  });

  it('says a job with no terminal time did not finish', async () => {
    h = await mount([
      bridgedRow('br-open', 0, { terminalAt: null, deliveredAt: null, claimOpen: true }),
    ]);
    const drawer = await openRow('br-open');
    expect(texts(drawer).slice(2, 4)).toEqual([
      'batch job · submitted 14:02 · not finished',
      'waiting to be collected',
    ]);
    // No elapsed time is derived from the page's clock.
    expect(items(drawer)[2]!.querySelectorAll('.figure')).toHaveLength(1);
  });

  it('reads in order for a screen reader on a never-delivered job, with the decoration hidden', async () => {
    h = await mount([bridgedRow('br-never', 0, { deliveredAt: null, claimOpen: false })]);
    const drawer = await openRow('br-never');
    const list = trace(drawer);
    expect(list.getAttribute('role')).toBe('list');
    expect(texts(drawer).slice(2)).toEqual([JOB, 'never delivered', SERVED]);
    for (const li of items(drawer)) {
      expect(li.getAttribute('aria-hidden')).toBeNull();
      const marks = [...li.querySelectorAll<HTMLElement>('.rt-spine, .rt-branch, .rt-dot')];
      expect(marks.length).toBeGreaterThan(1);
      for (const m of marks) {
        expect(m.getAttribute('aria-hidden')).toBe('true');
        expect(m.textContent).toBe('');
      }
      expect(li.querySelector('svg')).toBeNull();
    }
    // The delivery state is its words alone: no dot or colour carries it.
    const delivery = items(drawer).find((li) => li.dataset['kind'] === 'delivery')!;
    expect(delivery.querySelector('.rt-text')!.textContent).toBe('never delivered');
    expect(delivery.querySelector('.rt-failure')).toBeNull();
  });

  it('draws the same final state under either motion preference, with no animation', async () => {
    const rendered: string[] = [];
    for (const reduce of [false, true]) {
      h?.dispose();
      const real = window.matchMedia;
      // Only the reduced-motion query is answered, and nothing changes after mount.
      window.matchMedia = ((q: string) => ({
        matches: q.includes('prefers-reduced-motion') ? reduce : false,
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof window.matchMedia;
      try {
        h = await mount([bridgedRow('br-motion', 0)]);
        const drawer = await openRow('br-motion');
        rendered.push(trace(drawer).outerHTML);
        for (const el of [trace(drawer), ...trace(drawer).querySelectorAll<HTMLElement>('*')]) {
          const cls = el.getAttribute('class') ?? '';
          expect(cls, 'an animation class').not.toMatch(/anim|enter|fade|slide|draw|transition/i);
          const cs = getComputedStyle(el);
          expect(cs.animationName === '' || cs.animationName === 'none').toBe(true);
          expect(el.getAttribute('style') ?? '').not.toMatch(/animation|transition/);
        }
      } finally {
        window.matchMedia = real;
      }
    }
    expect(rendered[0]).toBe(rendered[1]);
  });

  it('keeps the archived caption on a fallback row that recorded no attempt', async () => {
    h = await mount([
      bridgedRow('br-caption', 0, {}, { status: 'fallback', attemptFailures: null }),
    ]);
    const drawer = await openRow('br-caption');
    expect(drawer.querySelector('.rt-caption')?.textContent).toBe(TRACE_NOT_RECORDED);
  });

  it('draws no leg row, deferral row or stopper for a bridged row, and no job for any other', async () => {
    h = await mount([
      bridgedRow(
        'br-legs',
        0,
        {},
        {
          decisionLayer: 'cascade',
          escalated: true,
          escalationSource: 'quality_gate',
          routeLegs: [
            {
              leg: 'cheap',
              end: 'quality_failed',
              endedMs: 800,
              members: [],
              deferrals: [{ index: 0, model: 'model-x', lacks: 'tools' }],
            } as never,
          ],
        },
      ),
      { ...ROWS.batch, id: 'br-none', routingReason: 'explicit model requested bridge' },
    ]);
    const drawer = await openRow('br-legs');
    const kinds = items(drawer).map((li) => li.dataset['kind']);
    expect(kinds).not.toContain('leg');
    expect(kinds).not.toContain('deferral');
    expect(kinds.filter((k) => k === 'job' || k === 'delivery')).toEqual(['job', 'delivery']);
    // A `/v1/batches` item whose reason ends in `bridge` is not bridged: it says nothing of a job.
    const none = await openRow('br-none');
    expect(items(none).map((li) => li.dataset['kind'])).toEqual(['source', 'decision', 'outcome']);
    expect(none.textContent).not.toMatch(/batch job ·|never delivered|waiting to be collected/);
  });

  it('is unchanged when the tier it named has since been reordered or its reason reworded', async () => {
    h = await mount([
      bridgedRow('br-a', 0),
      bridgedRow('br-b', 1, {}, { tierAssigned: 'a-tier-that-moved', routingReason: 'anything' }),
    ]);
    const a = texts(await openRow('br-a'));
    const b = texts(await openRow('br-b'));
    expect(b).toEqual(a);
  });
});

describe('the reply end in the inspector', () => {
  it.each([
    ['stop', 'finished (stop)'],
    ['length', 'cut off at a length limit (length)'],
    ['tool_use', 'called a tool (tool_use)'],
    ['content_filter', 'stopped by a content filter (content_filter)'],
    ['pause', 'paused (pause)'],
    ['error', 'ended in an error (error)'],
    ['other', 'another reason (other)'],
    [null, null],
    ['unknown', 'unknown'],
  ])('renders the bounded reason %s', async (finishReason, label) => {
    h = await mount([{ ...ROWS.success, finishReason }]);
    const drawer = await open('success');
    const value = drawer.querySelector('[data-testid="inspector-finish-reason"]');
    expect(value?.textContent ?? null).toBe(label);
  });
});
