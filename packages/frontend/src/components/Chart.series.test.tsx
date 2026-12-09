import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { batch, createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type uPlot from 'uplot';
import { AppProvider } from '../state/context';
import { createAppStore } from '../state/appState';
import { FakeApiClient } from '../test/fakeClient';
import { Chart, SERIES_FALLBACKS, type ChartStackEntry } from './Chart';
import { Icon, ICONS } from './Icon';

/* Series colours, read from the options handed to uPlot (split-auto-routing-readout-setup
 * D11). uPlot is mocked for this whole file, so it lives apart from `Chart.test.tsx`, which
 * mounts the REAL uPlot through the canvas shim. */

const plots = vi.hoisted(
  () =>
    [] as {
      options: uPlot.Options;
      data: uPlot.AlignedData;
      root: HTMLElement;
      setData: ReturnType<typeof vi.fn>;
      destroy: ReturnType<typeof vi.fn>;
    }[],
);
vi.mock('uplot', () => ({
  default: class {
    static tzDate(date: Date) {
      return date;
    }
    constructor(options: uPlot.Options, data: uPlot.AlignedData, root: HTMLElement) {
      const item = { options, data, root, setData: vi.fn(), setSize: vi.fn(), destroy: vi.fn() };
      plots.push(item);
      return item;
    }
  },
}));

afterEach(() => {
  plots.length = 0;
  vi.restoreAllMocks();
});

const DATA: [number[], number[], number[]] = [
  [1, 2],
  [3, 4],
  [5, 6],
];
const SERIES = [{ label: 'high' }, { label: 'low', dash: [6, 3] }];

function chartSeries(props: { accentFirst?: boolean; multi: boolean }): uPlot.Series[] {
  const host = document.createElement('div');
  const dispose = render(
    () => (
      <AppProvider store={createAppStore(new FakeApiClient())}>
        <Chart
          data={DATA}
          {...(props.multi ? { series: SERIES } : {})}
          {...(props.accentFirst === undefined ? {} : { accentFirst: props.accentFirst })}
        />
      </AppProvider>
    ),
    host,
  );
  dispose();
  const plot = plots.at(-1);
  if (plot === undefined) throw new Error('no chart built');
  return plot.options.series;
}

describe('Chart series 0 colour (split-auto-routing-readout-setup D11)', () => {
  it('by default series 0 is the accent, stroke and fill — Overview and BudgetChart rely on it', () => {
    for (const multi of [true, false]) {
      const s0 = chartSeries({ multi })[1];
      expect(s0?.stroke).toBe('#4f5dff');
      expect(s0?.fill).toBe('#eff0ff');
    }
  });

  it('accentFirst: false draws series 0 as a neutral solid line with no fill', () => {
    for (const multi of [true, false]) {
      const s0 = chartSeries({ multi, accentFirst: false })[1];
      expect(s0?.stroke).toBe('#17181a');
      expect(s0?.fill).toBeUndefined();
      expect(s0?.dash).toBeUndefined();
    }
    const series = chartSeries({ multi: true, accentFirst: false });
    expect(JSON.stringify(series)).not.toContain('#4f5dff');
    expect(JSON.stringify(series)).not.toContain('#eff0ff');
  });
});

/** Renders one chart and returns the root it marked and the series it handed uPlot. Every CSS
 * variable resolves to `token(--name)`, so a series names exactly the token it read — the
 * literal fallbacks (which happy-dom would otherwise show) cannot stand in for one. */
function chartRoot(props: { accentFirst?: boolean; measure?: string; multi: boolean }): {
  series: string | undefined;
  measure: string | undefined;
  options: uPlot.Series[];
} {
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(
    () =>
      ({
        getPropertyValue: (name: string) => `token(${name})`,
      }) as unknown as CSSStyleDeclaration,
  );
  const host = document.createElement('div');
  const dispose = render(
    () => (
      <AppProvider store={createAppStore(new FakeApiClient())}>
        <Chart
          data={DATA}
          {...(props.multi ? { series: SERIES } : {})}
          {...(props.accentFirst === undefined ? {} : { accentFirst: props.accentFirst })}
          {...(props.measure === undefined ? {} : { measure: props.measure })}
        />
      </AppProvider>
    ),
    host,
  );
  const plot = plots.at(-1);
  if (plot === undefined) throw new Error('no chart built');
  const out = {
    series: plot.root.dataset['series'],
    measure: plot.root.dataset['measure'],
    options: plot.options.series,
  };
  dispose();
  return out;
}

describe('a chart declares its series on its root (the Indigo Budget, adopt-design-tokens-v2 task 7.3)', () => {
  // uPlot draws on a canvas, which no computed style can read: the `data-series` marker is how
  // indigoBudget.spec.ts counts a chart's focal measure, so it must agree with what the chart
  // is told to draw.
  it('by default the root is focal, names its measure, and series 0 reads --accent and --accent-bg', () => {
    for (const multi of [true, false]) {
      const c = chartRoot({ multi, measure: 'requests' });
      expect(c.series).toBe('focal');
      expect(c.measure).toBe('requests');
      expect(c.options[1]?.stroke).toBe('token(--accent)');
      expect(c.options[1]?.fill).toBe('token(--accent-bg)');
    }
  });

  it('accentFirst={false} reads no --accent for any stroke or fill, and the root is neutral', () => {
    for (const multi of [true, false]) {
      const c = chartRoot({ multi, accentFirst: false, measure: 'requests' });
      expect(c.series).toBe('neutral');
      // A neutral chart is no view's focal measure, whatever it was told.
      expect(c.measure).toBeUndefined();
      c.options.slice(1).forEach((s, i) => {
        expect(s.stroke, `series ${String(i)} stroke`).not.toMatch(/--accent/);
        expect(s.fill, `series ${String(i)} fill`).toBeUndefined();
      });
      expect(JSON.stringify(c.options)).not.toContain('--accent');
    }
  });
});

describe('the jump icon', () => {
  it('is registered and decorative', () => {
    expect(typeof ICONS.jump).toBe('function');
    const host = document.createElement('div');
    const dispose = render(() => <Icon name="jump" />, host);
    const svg = host.querySelector('svg[data-icon="jump"]');
    expect(svg?.getAttribute('aria-hidden')).toBe('true');
    dispose();
  });
});

/* The axes' tick labels are figures drawn on a canvas, which cannot turn on tabular numerals
 * (a canvas font string has no `font-variant-numeric`). Until notes/flags.md F7 is decided
 * (adopt-design-tokens-v2 task 9.1, Flagged), they keep the one declared canvas font: Geist
 * Mono at the on-scale 11px, whose digits are tabular. Pinned so that the axis font can move
 * only together with that decision and the spec's figure rule, never silently. */
describe('the canvas axes keep their one declared font until F7 is decided (task 9.1)', () => {
  it("every axis draws its tick figures in 11px 'Geist Mono', in both series modes", () => {
    for (const accentFirst of [true, false]) {
      chartSeries({ multi: true, accentFirst });
      const axes = plots.at(-1)?.options.axes ?? [];
      expect(axes.length, 'the chart configures its axes').toBeGreaterThan(0);
      for (const axis of axes) expect(axis.font).toBe("11px 'Geist Mono', monospace");
    }
  });
});

/* ── The stacked categorical mode (add-model-stack-chart design D7, D9; task 3.2) ──────────────
 * The plot is a canvas, so what it draws is read from the options handed to uPlot: the order of
 * its series, their tokens, the bands between them and what each is filled with. */

/** Bottom first, as the caller hands it: rank 1 to 3 on slots 1 to 3, then `Other`. */
const STACK: ChartStackEntry[] = [
  { label: 'rank 1', slot: 1 },
  { label: 'rank 2', slot: 2 },
  { label: 'rank 3', slot: 3 },
  { label: 'Other', slot: 'other' },
];
const STACK_DATA: [number[], ...number[][]] = [
  [1, 2, 3],
  [0, 1, 2],
  [0, 2, 3],
  [0, 3, 4],
  [0, 4, 6],
];

/** Mounts a stack. Every CSS variable resolves to `token(--name)` and each name read is logged,
 * so a series names exactly the token it read and an accent read cannot hide. */
function mountStack(
  props: { stack?: ChartStackEntry[]; accentFirst?: boolean; measure?: string } = {},
): {
  plot: (typeof plots)[number];
  reads: string[];
  dispose: () => void;
} {
  const reads: string[] = [];
  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(
    () =>
      ({
        getPropertyValue: (name: string) => {
          reads.push(name);
          return `token(${name})`;
        },
      }) as unknown as CSSStyleDeclaration,
  );
  const host = document.createElement('div');
  const dispose = render(
    () => (
      <AppProvider store={createAppStore(new FakeApiClient())}>
        <Chart
          data={STACK_DATA}
          stack={props.stack ?? STACK}
          {...(props.accentFirst === undefined ? {} : { accentFirst: props.accentFirst })}
          {...(props.measure === undefined ? {} : { measure: props.measure })}
        />
      </AppProvider>
    ),
    host,
  );
  const plot = plots.at(-1);
  if (plot === undefined) throw new Error('no chart built');
  return { plot, reads, dispose };
}

describe('a stacked chart draws its boundaries top first, one band between each pair', () => {
  it('orders the series top boundary first: Other first, rank 1 last', () => {
    const { plot, dispose } = mountStack();
    const series = plot.options.series.slice(1);
    expect(series.map((s) => s.label)).toEqual(['Other', 'rank 3', 'rank 2', 'rank 1']);
    dispose();
  });

  it('hands uPlot the stacked data in the same top-first order, with the x axis first', () => {
    const { plot, dispose } = mountStack();
    expect(plot.data).toEqual([
      [1, 2, 3],
      [0, 4, 6],
      [0, 3, 4],
      [0, 2, 3],
      [0, 1, 2],
    ]);
    // The caller's array is read, never reordered in place.
    expect(STACK_DATA[1]).toEqual([0, 1, 2]);
    dispose();
  });

  it('strokes every boundary 2px solid in its own slot token, and reads no accent', () => {
    const { plot, reads, dispose } = mountStack({ accentFirst: true, measure: 'requests' });
    const series = plot.options.series.slice(1);
    expect(series.map((s) => s.stroke)).toEqual([
      'token(--series-other)',
      'token(--series-3)',
      'token(--series-2)',
      'token(--series-1)',
    ]);
    for (const s of series) {
      expect(s.width).toBe(2);
      expect(s.dash).toBeUndefined();
    }
    expect(JSON.stringify(plot.options)).not.toContain('--accent');
    expect(reads.filter((n) => /accent/.test(n))).toEqual([]);
    dispose();
  });

  it('fills the band between each adjacent pair with the UPPER series tint', () => {
    const { plot, dispose } = mountStack();
    expect(plot.options.bands).toEqual([
      { series: [1, 2], fill: 'token(--series-other-bg)' },
      { series: [2, 3], fill: 'token(--series-3-bg)' },
      { series: [3, 4], fill: 'token(--series-2-bg)' },
    ]);
    dispose();
  });

  it('fills only the bottom series, down to the axis, with its own tint', () => {
    const { plot, dispose } = mountStack();
    const series = plot.options.series.slice(1);
    expect(series.map((s) => s.fill)).toEqual([
      undefined,
      undefined,
      undefined,
      'token(--series-1-bg)',
    ]);
    dispose();
  });

  it('hides no series, because a hidden lower edge drops the neighbouring fill', () => {
    const { plot, dispose } = mountStack();
    for (const s of plot.options.series) expect(s.show).not.toBe(false);
    dispose();
  });

  it('draws no points', () => {
    const { plot, dispose } = mountStack();
    for (const s of plot.options.series.slice(1)) expect(s.points).toEqual({ show: false });
    dispose();
  });

  it('draws two series as one band, and one series as a filled line with no band', () => {
    const two = mountStack({ stack: STACK.slice(0, 2) });
    expect(two.plot.options.bands).toEqual([{ series: [1, 2], fill: 'token(--series-2-bg)' }]);
    two.dispose();
    const one = mountStack({ stack: STACK.slice(0, 1) });
    expect(one.plot.options.bands).toEqual([]);
    expect(one.plot.options.series[1]?.fill).toBe('token(--series-1-bg)');
    one.dispose();
  });

  it('declares the root categorical with the model-stack measure, whatever it was told', () => {
    const { plot, dispose } = mountStack({ accentFirst: true, measure: 'requests' });
    expect(plot.root.dataset['series']).toBe('categorical');
    expect(plot.root.dataset['measure']).toBe('model-stack');
    dispose();
  });

  it('leaves a chart without a stack untouched: no bands, its own root', () => {
    const c = chartRoot({ multi: false, measure: 'requests' });
    expect(c.series).toBe('focal');
    expect(plots.at(-1)?.options.bands).toBeUndefined();
  });
});

describe('a stacked chart rebuilds when its series signature changes, and redraws otherwise', () => {
  function reactiveStack() {
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => `token(${name})`,
        }) as unknown as CSSStyleDeclaration,
    );
    const [stack, setStack] = createSignal<ChartStackEntry[]>(STACK);
    const [data, setData] = createSignal<[number[], ...number[][]]>(STACK_DATA);
    const dispose = render(
      () => (
        <AppProvider store={createAppStore(new FakeApiClient())}>
          <Chart data={data()} stack={stack()} />
        </AppProvider>
      ),
      document.createElement('div'),
    );
    return { setStack, setData, dispose };
  }

  it('calls setData only, on the same plot, when the slots are unchanged', () => {
    const { setData, dispose } = reactiveStack();
    expect(plots).toHaveLength(1);
    setData([
      [1, 2, 3],
      [0, 1, 5],
      [0, 2, 6],
      [0, 3, 7],
      [0, 4, 8],
    ]);
    expect(plots).toHaveLength(1);
    expect(plots[0]?.destroy).not.toHaveBeenCalled();
    expect(plots[0]?.setData).toHaveBeenCalledTimes(1);
    // The new stack goes to uPlot reversed, like the first.
    expect(plots[0]?.setData.mock.calls[0]?.[0]).toEqual([
      [1, 2, 3],
      [0, 4, 8],
      [0, 3, 7],
      [0, 2, 6],
      [0, 1, 5],
    ]);
    dispose();
  });

  it('calls setData only when just the labels change: no colour moved', () => {
    const { setStack, dispose } = reactiveStack();
    setStack(STACK.map((e) => ({ ...e, label: `${e.label}!` })));
    expect(plots).toHaveLength(1);
    dispose();
  });

  it('builds a new plot and destroys the old when the series count changes', () => {
    const { setStack, setData, dispose } = reactiveStack();
    batch(() => {
      setStack(STACK.slice(0, 3));
      setData([[1, 2, 3], STACK_DATA[1]!, STACK_DATA[2]!, STACK_DATA[3]!]);
    });
    expect(plots).toHaveLength(2);
    expect(plots[0]?.destroy).toHaveBeenCalledTimes(1);
    // The old plot is never handed data for a different series count.
    expect(plots[0]?.setData).not.toHaveBeenCalled();
    expect(plots[1]?.options.series).toHaveLength(4);
    expect(plots[1]?.data).toHaveLength(4);
    dispose();
  });

  it('builds a new plot when the slots change order, and when Other leaves', () => {
    const { setStack, dispose } = reactiveStack();
    setStack([STACK[1]!, STACK[0]!, STACK[2]!, STACK[3]!]);
    expect(plots).toHaveLength(2);
    expect(plots[1]?.options.series.slice(1).map((s) => s.stroke)).toEqual([
      'token(--series-other)',
      'token(--series-3)',
      'token(--series-1)',
      'token(--series-2)',
    ]);
    setStack(STACK.slice(0, 3));
    expect(plots).toHaveLength(3);
    expect(plots[1]?.destroy).toHaveBeenCalledTimes(1);
    dispose();
  });
});

describe('a chart whose y ticks are fixed rebuilds when they stop being fixed', () => {
  // `splits` is read live, so a new set of ticks is only a redraw; but a fixed-tick axis cannot
  // fall back to uPlot's own ticks without a rebuild, and would otherwise read `undefined` at draw.
  it('redraws when the ticks change, and rebuilds when they appear or disappear', () => {
    vi.spyOn(globalThis, 'getComputedStyle').mockImplementation(
      () =>
        ({
          getPropertyValue: (name: string) => `token(${name})`,
        }) as unknown as CSSStyleDeclaration,
    );
    const [splits, setSplits] = createSignal<number[] | undefined>([0, 1, 2]);
    const dispose = render(
      () => (
        <AppProvider store={createAppStore(new FakeApiClient())}>
          <Chart
            data={STACK_DATA}
            stack={STACK}
            {...(splits() === undefined ? {} : { ySplits: splits()! })}
          />
        </AppProvider>
      ),
      document.createElement('div'),
    );
    expect(plots).toHaveLength(1);
    expect(plots[0]?.options.axes?.[1]?.splits).toBeTypeOf('function');
    setSplits([0, 2, 4]);
    expect(plots).toHaveLength(1);
    setSplits(undefined);
    expect(plots).toHaveLength(2);
    expect(plots[0]?.destroy).toHaveBeenCalledTimes(1);
    expect(plots[1]?.options.axes?.[1]?.splits).toBeUndefined();
    dispose();
  });
});

describe('every stack fallback literal equals its token in the light theme (design D9)', () => {
  const SRC = dirname(dirname(fileURLToPath(import.meta.url)));
  const sheet = readFileSync(join(SRC, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const root = sheet.slice(sheet.indexOf(':root'), sheet.indexOf('}', sheet.indexOf(':root')));
  const token = (name: string): string => {
    const m = new RegExp(`--${name}:\\s*([^;]+);`).exec(root);
    if (m?.[1] === undefined) throw new Error(`:root declares no --${name}`);
    return m[1].trim();
  };

  /* `color-mix(in oklab, <stroke> 10%, <panel>)`, evaluated the way a browser does and the way
   * styles.contrast.test.ts evaluates it: the fallback for a tint is the EVALUATED value, never
   * a hand approximation (the repo's `#eff0ff` for --accent-bg is the cautionary case). */
  const lin = (c: number): number =>
    c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  const gamma = (c: number): number =>
    c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  const rgb = (hex: string): number[] => {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
  };
  const toLab = (hex: string): number[] => {
    const [r, g, b] = rgb(hex).map(lin) as [number, number, number];
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
    ];
  };
  const fromLab = ([L, a, b]: [number, number, number]): string => {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const out = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ].map((v) => Math.round(Math.min(1, Math.max(0, gamma(v))) * 255));
    return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  };
  const tint = (stroke: string, panel: string): string => {
    const a = toLab(stroke);
    const b = toLab(panel);
    return fromLab(
      [0, 1, 2].map((i) => (a[i] as number) * 0.1 + (b[i] as number) * 0.9) as [
        number,
        number,
        number,
      ],
    );
  };

  const SLOTS = [1, 2, 3, 'other'] as const;

  it('each stroke literal is the light value of its --series token', () => {
    for (const slot of SLOTS)
      expect(SERIES_FALLBACKS[slot].stroke, `--series-${String(slot)}`).toBe(
        token(`series-${String(slot)}`),
      );
  });

  it('each tint literal is the evaluated 10% mix of its stroke into the light panel', () => {
    for (const slot of SLOTS) {
      const name = `series-${String(slot)}-bg`;
      expect(token(name), `--${name} is the mix the literal evaluates`).toBe(
        `color-mix(in oklab, var(--series-${String(slot)}) 10%, var(--panel))`,
      );
      expect(SERIES_FALLBACKS[slot].wash, `--${name}`).toBe(
        tint(token(`series-${String(slot)}`), token('panel')),
      );
    }
    // The evaluated values themselves, as design D9 records them.
    expect(SLOTS.map((s) => SERIES_FALLBACKS[s].wash)).toEqual([
      '#ebf4fb',
      '#efebf6',
      '#fbeff5',
      '#eeeeef',
    ]);
  });

  it('is what the options carry when the variable reads empty', () => {
    // No stylesheet is loaded under happy-dom, so every read falls back to its literal.
    const host = document.createElement('div');
    const dispose = render(
      () => (
        <AppProvider store={createAppStore(new FakeApiClient())}>
          <Chart data={STACK_DATA} stack={STACK} />
        </AppProvider>
      ),
      host,
    );
    const options = plots.at(-1)?.options;
    expect(options?.series.slice(1).map((s) => s.stroke)).toEqual([
      SERIES_FALLBACKS.other.stroke,
      SERIES_FALLBACKS[3].stroke,
      SERIES_FALLBACKS[2].stroke,
      SERIES_FALLBACKS[1].stroke,
    ]);
    expect(options?.bands?.map((b) => b.fill)).toEqual([
      SERIES_FALLBACKS.other.wash,
      SERIES_FALLBACKS[3].wash,
      SERIES_FALLBACKS[2].wash,
    ]);
    expect(options?.series[4]?.fill).toBe(SERIES_FALLBACKS[1].wash);
    dispose();
  });
});
