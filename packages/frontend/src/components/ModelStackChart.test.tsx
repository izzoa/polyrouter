import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModelStackView } from '@polyrouter/shared';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type uPlot from 'uplot';
import { toModelStackChart } from '../data/modelStack';
import { createAppStore } from '../state/appState';
import { AppProvider } from '../state/context';
import { FakeApiClient } from '../test/fakeClient';
import { ModelStackChart } from './ModelStackChart';

/* The by-model chart's figure and its text key (add-model-stack-chart task 3.4). uPlot is mocked
 * for this whole file, so what the plot is told is read from the options handed to it: its
 * extents, its ticks and how it writes them. A canvas draws nothing a test can read. */

const plots = vi.hoisted(() => [] as { options: uPlot.Options; destroy: () => void }[]);
vi.mock('uplot', () => ({
  default: class {
    static tzDate(date: Date) {
      return date;
    }
    constructor(options: uPlot.Options) {
      const item = { options, setData: vi.fn(), setSize: vi.fn(), destroy: vi.fn() };
      plots.push(item);
      return item;
    }
  },
}));

afterEach(() => {
  plots.length = 0;
  document.body.innerHTML = '';
  vi.useRealTimers();
});

const WINDOW = { from: '2026-12-01T13:30:00.000Z', to: '2026-12-08T13:30:00.000Z' };
const day = (d: number): string => `2026-12-${String(d).padStart(2, '0')}T00:00:00.000Z`;
const pt = (d: number, value: number) => ({ bucket: day(d), value });
const LONG = 'provider/an-extremely-long-model-identifier-that-has-no-spaces-0123456789ab';

/** Four models with usage: the three largest drawn, one folded into Other. */
function spend(extra: Partial<ModelStackView> = {}): ModelStackView {
  return {
    metric: 'spend',
    bucket: 'day',
    series: [
      { key: 'model-a', label: 'claude-opus', total: 9.1, points: [pt(2, 4), pt(5, 5.1)] },
      { key: 'model-b', label: LONG, total: 2.5, points: [pt(3, 2.5)] },
      { key: '', label: null, total: 0.75, points: [pt(4, 0.75)] },
    ],
    other: { total: 3.1, models: 1, points: [pt(6, 3.1)] },
    ...extra,
  };
}

function tokens(top: number): ModelStackView {
  return {
    metric: 'tokens',
    bucket: 'day',
    series: [{ key: 'a', label: 'tiny', total: top, points: [pt(2, top)] }],
    other: null,
  };
}

function mount(view: ModelStackView, titleText = 'Cumulative spend by model · 7d') {
  const chart = toModelStackChart(view, WINDOW, []);
  const host = document.createElement('div');
  document.body.appendChild(host);
  const dispose = render(
    () => (
      <AppProvider store={createAppStore(new FakeApiClient())}>
        <div class="section-title" id="ms-title">
          {titleText}
        </div>
        <ModelStackChart chart={chart} titleId="ms-title" />
      </AppProvider>
    ),
    host,
  );
  const figure = host.querySelector('figure') as HTMLElement;
  const rows = [...host.querySelectorAll('.ms-key-row')] as HTMLElement[];
  return {
    chart,
    figure,
    rows,
    options: plots.at(-1)!.options,
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

const text = (el: Element | null | undefined): string => (el?.textContent ?? '').trim();

describe('ModelStackChart: the figure and its text key', () => {
  it('lists every series in rank order with its name and final value, Other last', () => {
    const m = mount(spend());
    expect(
      m.rows.map((r) => [text(r.querySelector('.ms-name')), text(r.querySelector('.ms-value'))]),
    ).toEqual([
      ['claude-opus', '$9.10'],
      [LONG, '$2.50'],
      ['unknown', '$0.75'],
      ['Other · 1 model', '$3.10'],
    ]);
    m.dispose();
  });

  it('writes Other with the folded model count, singular for one', () => {
    const m = mount(spend({ other: { total: 3.1, models: 7, points: [pt(6, 3.1)] } }));
    expect(text(m.rows.at(-1)?.querySelector('.ms-name'))).toBe('Other · 7 models');
    m.dispose();
  });

  it('sets each model name in Mono and Other, a word, in the sans face', () => {
    const m = mount(spend());
    const names = m.rows.map((r) => r.querySelector('.ms-name') as HTMLElement);
    for (const n of names.slice(0, 3)) expect(n.classList.contains('mono')).toBe(true);
    expect(names[3]?.classList.contains('mono')).toBe(false);
    // Values are figures: Geist with tabular numerals, never Mono.
    for (const r of m.rows) {
      const v = r.querySelector('.ms-value') as HTMLElement;
      expect(v.classList.contains('figure')).toBe(true);
      expect(v.classList.contains('mono')).toBe(false);
    }
    m.dispose();
  });

  it('colours each swatch by its slot, decorative and hidden from assistive technology', () => {
    const m = mount(spend());
    const swatches = m.rows.map((r) => r.querySelector('.ms-swatch') as HTMLElement);
    expect(swatches.map((s) => s.dataset['slot'])).toEqual(['1', '2', '3', 'other']);
    for (const s of swatches) {
      expect(s.getAttribute('aria-hidden')).toBe('true');
      expect(s.textContent).toBe('');
      // The colour is a stylesheet rule keyed on the slot, never set here.
      expect(s.getAttribute('style')).toBeNull();
    }
    m.dispose();
  });

  it('hides the plot from assistive technology and declares one categorical root', () => {
    const m = mount(spend());
    const plot = m.figure.querySelector('.ms-plot') as HTMLElement;
    expect(plot.getAttribute('aria-hidden')).toBe('true');
    expect(plot.querySelector('[data-series="categorical"]')).not.toBeNull();
    expect(m.figure.querySelectorAll('[data-series]')).toHaveLength(1);
    expect(m.figure.querySelector('[data-series="focal"]')).toBeNull();
    // Everything outside the plot is text, so a reader loses nothing.
    expect(m.figure.querySelector('figcaption')).not.toBeNull();
    expect(m.figure.querySelector('ul')).not.toBeNull();
    m.dispose();
  });

  it('takes the figure’s accessible name from the card title: metric, range and cumulative', () => {
    const m = mount(spend());
    const ids = (m.figure.getAttribute('aria-labelledby') ?? '').split(/\s+/);
    const name = ids.map((id) => text(document.getElementById(id))).join(' ');
    expect(name).toBe('Cumulative spend by model · 7d');
    expect(name).toMatch(/cumulative/i);
    expect(name).toContain('spend');
    expect(name).toContain('7d');
    m.dispose();
    const t = mount(tokens(5), 'Cumulative tokens by model · 30d');
    const tokenName = text(document.getElementById(t.figure.getAttribute('aria-labelledby') ?? ''));
    expect(tokenName).toBe('Cumulative tokens by model · 30d');
    t.dispose();
  });

  it('states the total and the cut in the caption', () => {
    const m = mount(spend());
    expect(text(m.figure.querySelector('figcaption'))).toBe(
      '$15.45 total · top 3 of 4 models, the rest as Other · recorded requests · days are UTC',
    );
    expect(m.chart.models).toBe(4);
    m.dispose();
    const all = mount(spend({ other: null }));
    expect(text(all.figure.querySelector('figcaption'))).toBe(
      '$12.35 total · all 3 models · recorded requests · days are UTC',
    );
    all.dispose();
  });

  it('keeps a 60-character model name whole and lets its row wrap it', () => {
    expect(LONG.length).toBeGreaterThanOrEqual(60);
    const m = mount(spend());
    const long = m.rows[1]?.querySelector('.ms-name') as HTMLElement;
    // Never truncated: the full id is in the DOM, and no inline style clips or pins it.
    expect(text(long)).toBe(LONG);
    expect(long.getAttribute('style')).toBeNull();
    expect(m.figure.innerHTML).not.toMatch(/text-overflow|ellipsis|white-space:\s*nowrap/);
    // The wrap is the stylesheet's: the name may shrink below its content and break anywhere, and
    // its figure stays whole beside it. `browser/responsive.spec.ts` measures it at 320px.
    const sheet = readFileSync(
      join(dirname(dirname(fileURLToPath(import.meta.url))), 'styles.css'),
      'utf8',
    ).replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = (selector: string): string =>
      new RegExp(`(?:^|\\})\\s*${selector.replace(/[.[\]]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(
        sheet,
      )?.[1] ?? '';
    expect(rule('.ms-name')).toMatch(/min-width:\s*0/);
    expect(rule('.ms-name')).toMatch(/overflow-wrap:\s*anywhere/);
    expect(rule('.ms-name')).not.toMatch(/white-space|text-overflow|overflow:\s*hidden/);
    expect(rule('.ms-value')).toMatch(/flex:\s*none/);
    expect(rule('.ms-key-row')).toMatch(/display:\s*flex/);
    m.dispose();
  });

  it('hands the plot its extents and writes spend ticks as money', () => {
    const m = mount(spend());
    expect(m.options.scales?.x?.range).toBeTypeOf('function');
    const xr = (m.options.scales?.x?.range as () => [number, number])();
    expect(xr).toEqual(m.chart.xExtent);
    const yr = (m.options.scales?.y?.range as () => [number, number])();
    expect(yr).toEqual(m.chart.yExtent);
    expect(yr[0]).toBe(0);
    const values = m.options.axes?.[1]?.values as (u: unknown, ticks: number[]) => string[];
    expect(values(null, [0, 5, 10, 1500])).toEqual(['$0', '$5', '$10', '$1.5K']);
    m.dispose();
  });

  it('writes token ticks compact, and gives a four-token fixture integer ticks with no repeated label', () => {
    const m = mount(tokens(4));
    const axis = m.options.axes?.[1];
    expect(axis?.splits).toBeTypeOf('function');
    const splits = (axis?.splits as () => number[])();
    expect(splits).toEqual([0, 1, 2, 3, 4]);
    const labels = (axis?.values as (u: unknown, ticks: number[]) => string[])(null, splits);
    expect(labels).toEqual(['0', '1', '2', '3', '4']);
    expect(new Set(labels).size).toBe(labels.length);
    const big = mount({
      ...tokens(12_400),
      series: [{ ...tokens(12_400).series[0]!, total: 12_400 }],
    });
    const bigValues = big.options.axes?.[1]?.values as (u: unknown, ticks: number[]) => string[];
    expect(bigValues(null, [0, 5_000, 12_400])).toEqual(['0', '5k', '12.4k']);
    expect(big.options.axes?.[1]?.splits).toBeUndefined();
    m.dispose();
    big.dispose();
  });

  it('keeps the x extent on the loaded window when the clock moves and it renders again', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T13:30:00.000Z'));
    const first = mount(spend());
    const range = (m: ReturnType<typeof mount>): [number, number] =>
      (m.options.scales?.x?.range as () => [number, number])();
    const before = range(first);
    first.dispose();
    vi.advanceTimersByTime(6 * 3_600_000);
    vi.setSystemTime(new Date('2026-12-09T09:00:00.000Z'));
    const second = mount(spend());
    expect(range(second)).toEqual(before);
    expect(before).toEqual([Date.parse(WINDOW.from) / 1000, Date.parse(WINDOW.to) / 1000]);
    second.dispose();
  });

  it('draws no indigo of its own: no accent read, no inline colour anywhere in the figure', () => {
    const m = mount(spend());
    expect(JSON.stringify(m.options)).not.toContain('--accent');
    expect(m.figure.innerHTML).not.toMatch(/var\(--accent|var\(--series|#[0-9a-f]{6}/i);
    m.dispose();
  });
});
