import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** WCAG contrast floors for the shipped theme tokens (dashboard-core spec "Dashboard text
 * and control colors meet contrast floors"): meaningful text ≥ 4.5:1, and control
 * boundaries and state indicators ≥ 3:1, on every surface they sit on, in both themes —
 * parsed from the real styles.css so tokens can't drift. Derived (`color-mix`) tokens are
 * EVALUATED, never skipped: --accent-bg, --accent-deep and the primary fills are all mixes,
 * and they are exactly where the old suite had no eyes (adopt-design-tokens-v2). */

const SRC = dirname(fileURLToPath(import.meta.url));
const css = readFileSync(join(SRC, 'styles.css'), 'utf8');
/** Comments are prose; a `--name: value;` written in one must never read as a token. */
const cssCode = css.replace(/\/\*[\s\S]*?\*\//g, '');

function themeBlock(selector: string): Record<string, string> {
  const start = cssCode.indexOf(selector);
  expect(start, `selector ${selector} present in styles.css`).toBeGreaterThanOrEqual(0);
  const open = cssCode.indexOf('{', start);
  const close = cssCode.indexOf('}', open);
  const body = cssCode.slice(open + 1, close);
  const vars: Record<string, string> = {};
  for (const m of body.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    const name = m[1];
    const value = m[2];
    if (name !== undefined && value !== undefined) vars[name] = value.trim();
  }
  return vars;
}

function hexLuminance(hex: string, label: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  expect(m, `${label} is a 6-digit hex (got "${hex}")`).not.toBeNull();
  const int = parseInt((m as RegExpExecArray)[1] as string, 16);
  const chan = (v: number): number => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return (
    0.2126 * chan((int >> 16) & 0xff) + 0.7152 * chan((int >> 8) & 0xff) + 0.0722 * chan(int & 0xff)
  );
}

function ratio(fg: string, bg: string, label: string): number {
  const l1 = hexLuminance(fg, label);
  const l2 = hexLuminance(bg, label);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

/* ── color-mix(in oklab, …) evaluation ────────────────────────────────────────────
 * The accent derivations are mixes, not hexes, so a hex-only parser cannot read them. The
 * evaluator below resolves `var()` against the theme's own variables and evaluates
 * `color-mix(in oklab, …)` the way the browser does, so every derived token is held to its
 * floor like any literal one.
 */
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearToSrgb(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}
function hexToRgb(hex: string): [number, number, number] {
  const int = parseInt(hex.replace('#', ''), 16);
  return [((int >> 16) & 0xff) / 255, ((int >> 8) & 0xff) / 255, (int & 0xff) / 255];
}
function rgbToOklab([r, g, b]: [number, number, number]): [number, number, number] {
  const [lr, lg, lb] = [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b)];
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s2 = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s2,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s2,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s2,
  ];
}
function oklabToHex([L, a, b]: [number, number, number]): string {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s2 = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const rgb = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s2,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s2,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s2,
  ].map((v) => Math.round(Math.min(1, Math.max(0, linearToSrgb(v))) * 255));
  return `#${rgb.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}
/** Evaluate `color-mix(in oklab, <a> P%, <b>)` to a hex. */
function mixOklab(aHex: string, pct: number, bHex: string): string {
  const A = rgbToOklab(hexToRgb(aHex));
  const B = rgbToOklab(hexToRgb(bHex));
  const t = pct / 100;
  return oklabToHex([0, 1, 2].map((i) => A[i]! * t + B[i]! * (1 - t)) as [number, number, number]);
}

/** Split a CSS argument list on its top-level commas (a nested `var(a, b)` stays whole). */
function splitArgs(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

type Vars = Record<string, string>;

/** Resolve a CSS color expression — a hex, a `var()` or a `color-mix(in oklab, …)` — to a
 * 6-digit hex, against one theme's variables. Anything else throws, naming the label, so a
 * token rewritten into a form this cannot read fails loudly instead of being skipped. */
function evalColor(expr: string, vars: Vars, label: string, seen: readonly string[] = []): string {
  const e = expr.trim();
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(e);
  if (short)
    return `#${short[1]!.repeat(2)}${short[2]!.repeat(2)}${short[3]!.repeat(2)}`.toLowerCase();
  if (/^#[0-9a-f]{6}$/i.test(e)) return e.toLowerCase();
  const ref = /^var\(\s*--([\w-]+)\s*(?:,\s*([\s\S]+))?\)$/.exec(e);
  if (ref) {
    const name = ref[1] as string;
    if (seen.includes(name)) throw new Error(`${label}: --${name} refers to itself`);
    const value = vars[name];
    if (value !== undefined) return evalColor(value, vars, label, [...seen, name]);
    if (ref[2] !== undefined) return evalColor(ref[2], vars, label, seen);
    throw new Error(`${label}: --${name} is not defined`);
  }
  const mix = /^color-mix\(\s*in\s+oklab\s*,([\s\S]+)\)$/.exec(e);
  if (mix) {
    const stops = splitArgs(mix[1] as string).map((stop) => {
      const trailing = /^([\s\S]+?)\s+(\d+(?:\.\d+)?)%$/.exec(stop);
      if (trailing) return { color: trailing[1] as string, pct: Number(trailing[2]) };
      const leading = /^(\d+(?:\.\d+)?)%\s+([\s\S]+)$/.exec(stop);
      if (leading) return { color: leading[2] as string, pct: Number(leading[1]) };
      return { color: stop, pct: undefined };
    });
    if (stops.length !== 2) throw new Error(`${label}: color-mix takes two colours ("${e}")`);
    const [a, b] = stops as [(typeof stops)[number], (typeof stops)[number]];
    const pa = a.pct ?? (b.pct === undefined ? 50 : 100 - b.pct);
    const pb = b.pct ?? 100 - pa;
    // Percentages that do not sum to 100 scale alpha; no token here is translucent, so
    // that form is refused rather than evaluated wrongly.
    if (Math.abs(pa + pb - 100) > 1e-9) throw new Error(`${label}: unsupported mix "${e}"`);
    return mixOklab(
      evalColor(a.color, vars, label, seen),
      pa,
      evalColor(b.color, vars, label, seen),
    );
  }
  throw new Error(`${label}: cannot evaluate "${e}"`);
}

/** The light block is `:root`; the dark block only overrides it. `data-theme` is set on
 * the root element itself (App.tsx, appState.ts), so a derivation declared only in
 * `:root` — `--accent-bg: color-mix(…, var(--panel))` — resolves against the DARK panel in
 * dark mode. Evaluating each theme's merged variables lazily reproduces exactly that. */
const LIGHT: Vars = themeBlock(':root');
const THEMES: Record<'light' | 'dark', Vars> = {
  light: LIGHT,
  dark: { ...LIGHT, ...themeBlock("[data-theme='dark']") },
};

/** A token (`accent-deep`) or a literal colour (`#fff`), resolved in one theme. */
function color(vars: Vars, ref: string, label: string): string {
  return evalColor(ref.startsWith('#') ? ref : `var(--${ref})`, vars, label);
}
const named = (ref: string): string => (ref.startsWith('#') ? ref : `--${ref}`);

interface Pair {
  /** The foreground token (text, edge, ring, knob) or a literal such as `#fff`. */
  fg: string;
  /** The surface token it is drawn on or against. */
  bg: string;
  floor: 3 | 4.5;
}

/** Register one `it` per theme per pair. Each title and message names the pair as
 * `--fg/--bg`, so a failure says which token fell below which floor on which surface. */
function floors(pairs: readonly Pair[]): void {
  for (const [themeName, vars] of Object.entries(THEMES)) {
    for (const { fg, bg, floor } of pairs) {
      const pair = `${named(fg)}/${named(bg)}`;
      it(`${themeName}: ${named(fg)} on ${named(bg)} ≥ ${String(floor)}:1`, () => {
        const label = `${themeName} ${pair}`;
        const r = ratio(color(vars, fg, label), color(vars, bg, label), label);
        expect(
          r,
          `${label} = ${r.toFixed(2)}:1, under the ${String(floor)}:1 floor`,
        ).toBeGreaterThanOrEqual(floor);
      });
    }
  }
}
const pairs = (fgs: readonly string[], bgs: readonly string[], floor: 3 | 4.5): Pair[] =>
  fgs.flatMap((fg) => bgs.map((bg) => ({ fg, bg, floor })));

/** A leaf rule's declarations, found by one exact selector in its selector list. */
function ruleBodies(selector: string): string[] {
  const out: string[] = [];
  for (const m of cssCode.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (m[1] ?? '').split(',').map((x) => x.trim().replace(/\s+/g, ' '));
    if (selectors.includes(selector)) out.push(m[2] ?? '');
  }
  return out;
}
function declaration(selector: string, property: string): string {
  const values = ruleBodies(selector).flatMap((body) =>
    [...body.matchAll(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`, 'g'))].map((m) =>
      (m[1] as string).trim(),
    ),
  );
  expect(values, `${selector} declares exactly one ${property}`).toHaveLength(1);
  return values[0] as string;
}
const channelsNear = (hex: string, want: string, tolerance: number): boolean => {
  const a = hexToRgb(hex);
  const b = hexToRgb(want);
  return a.every((v, i) => Math.abs(v - (b[i] as number)) * 255 <= tolerance);
};

const TEXT_TOKENS = ['text', 'text2', 'text3'] as const;
const SURFACE_TOKENS = ['bg', 'panel', 'chip'] as const;

describe('the color-mix evaluator is sound', () => {
  // Self-check: if the mix implementation is wrong, every assertion below is worthless.
  // Asserted against the mix's own invariants rather than a recorded constant — the
  // `#eff0ff` fallback in Chart.tsx is a hand-approximation (the true oklab value is
  // #edf2ff), so pinning to it would encode the approximation as ground truth.
  it('round-trips a colour through oklab exactly', () => {
    for (const hex of ['#4f5dff', '#ffffff', '#16171b', '#fafafa']) {
      expect(mixOklab(hex, 100, '#000000')).toBe(hex);
    }
  });
  it('lands exactly on both endpoints of a mix', () => {
    expect(mixOklab('#4f5dff', 100, '#ffffff')).toBe('#4f5dff');
    expect(mixOklab('#4f5dff', 0, '#ffffff')).toBe('#ffffff');
  });
  it('reads a mix with one, two or no percentages, and a stop given percentage-first', () => {
    const vars: Vars = { a: '#4f5dff', b: '#17181a' };
    const want = mixOklab('#4f5dff', 78, '#17181a');
    expect(evalColor('color-mix(in oklab, var(--a) 78%, var(--b))', vars, 't')).toBe(want);
    expect(evalColor('color-mix(in oklab, var(--a) 78%, var(--b) 22%)', vars, 't')).toBe(want);
    expect(evalColor('color-mix(in oklab, var(--a), 22% var(--b))', vars, 't')).toBe(want);
    expect(evalColor('color-mix(in oklab, var(--a), var(--b))', vars, 't')).toBe(
      mixOklab('#4f5dff', 50, '#17181a'),
    );
  });
  it('refuses what it cannot evaluate rather than skipping it', () => {
    expect(() => evalColor('var(--missing)', {}, 't')).toThrow(/--missing is not defined/);
    expect(() => evalColor('color-mix(in oklab, #000 40%, #fff 40%)', {}, 't')).toThrow(
      /unsupported/,
    );
    expect(() => evalColor('rgb(0 0 0)', {}, 't')).toThrow(/cannot evaluate/);
  });
  it('resolves a root derivation against the dark theme’s own surfaces', () => {
    // A derivation declared once in :root (as --accent-bg is, mixed with var(--panel)) must
    // mix with the DARK panel in dark mode, or every wash pair below is measured on the
    // wrong colour. Shown on a synthetic pair so the check does not encode a token value.
    const root: Vars = {
      surface: '#ffffff',
      wash: 'color-mix(in oklab, #4f5dff 9%, var(--surface))',
    };
    const dark: Vars = { ...root, surface: '#16171b' };
    expect(evalColor('var(--wash)', dark, 't')).toBe(mixOklab('#4f5dff', 9, '#16171b'));
    expect(evalColor('var(--wash)', root, 't')).toBe(mixOklab('#4f5dff', 9, '#ffffff'));
    // And the real dark block does override the surfaces the derivations mix with.
    expect(THEMES.dark['panel']).not.toBe(THEMES.light['panel']);
    expect(THEMES.dark['text']).not.toBe(THEMES.light['text']);
  });
});

describe('the Costs mix-bar accent intensities are numerically distinguishable', () => {
  // The two Costs mix-bar segments (`--accent-bg` beside `--accent`) must be shown to be
  // distinguishable NUMERICALLY, in both themes, rather than by eye
  // (split-subscription-spend). Adjacent tints of one hue are exactly where that fails.
  for (const [themeName, vars] of Object.entries(THEMES)) {
    it(`${themeName}: --accent-bg and --accent differ enough to read as two segments`, () => {
      const label = `${themeName} --accent-bg/--accent`;
      const r = ratio(color(vars, 'accent-bg', label), color(vars, 'accent', label), label);
      // 3:1 is the WCAG floor for a meaningful non-text object. Colour is never the SOLE
      // channel here — each segment also carries a text label and a count — but two
      // adjacent tints of one hue must still be separable at a 10px bar height.
      expect(r, `${label} = ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
    });
  }
});

describe('theme token contrast floors', () => {
  describe('meaningful text on the neutral surfaces (≥ 4.5:1)', () => {
    floors(pairs(TEXT_TOKENS, SURFACE_TOKENS, 4.5));
  });

  describe('indigo text is the deep derivation, legible on every surface it reaches (≥ 4.5:1)', () => {
    floors(pairs(['accent-deep'], ['bg', 'panel', 'chip', 'hover', 'accent-bg'], 4.5));
  });

  describe('text set on the selected wash (≥ 4.5:1)', () => {
    // Selected text is Ink on the wash (11.3:1 in the requirement's rounding), and the
    // selected request row sets its cell text on the wash. Ink 3 is the thin pair
    // (≈ 4.68 / 4.87:1): a heavier wash mix is what fails first.
    floors(pairs(TEXT_TOKENS, ['accent-bg'], 4.5));
  });

  describe('the green `free` word on the selected wash (≥ 4.5:1)', () => {
    // adopt-figure-states (design Risk "Green on the selected wash"): `free` is now set in
    // --green-text inside the request table's cost cell and the model picker's price, and
    // both can sit on the wash: the expanded request row (`.req-row[aria-expanded='true']`)
    // and the picker's active option (`.mp-option.active`). Green on --hover is held below.
    floors([{ fg: 'green-text', bg: 'accent-bg', floor: 4.5 }]);
  });

  describe('white on the primary fill at rest, hovered and pressed (≥ 4.5:1)', () => {
    floors(pairs(['#fff'], ['accent', 'accent-fill-hover', 'accent-fill-pressed'], 4.5));
  });

  describe('Control Edge bounds every entry control on every neutral surface (≥ 3:1)', () => {
    // Fields, filter chips and the off switch track draw it (design.md D2). The chip
    // margin is thin (≈ 3.01 / 3.04:1), so any later lightening of --chip fails here.
    floors(pairs(['border-control'], ['bg', 'panel', 'chip', 'hover'], 3));
  });

  describe('the switch: on track vs off track, and the knob vs each track (≥ 3:1)', () => {
    // design.md D3: the on track is Ink (--text), the off track Control Edge, the knob the
    // panel colour. The tracks differ by lightness, not hue (today 1.08:1 light, 1.42:1 dark).
    floors([
      { fg: 'text', bg: 'border-control', floor: 3 },
      { fg: 'panel', bg: 'text', floor: 3 },
      { fg: 'panel', bg: 'border-control', floor: 3 },
    ]);
  });

  describe('the selected edge against the selected wash (≥ 3:1)', () => {
    // The wash alone never carries the state: the 1px --accent-deep edge does.
    floors([{ fg: 'accent-deep', bg: 'accent-bg', floor: 3 }]);
  });

  describe('the invalid edge against the field fill (≥ 3:1)', () => {
    // Fields are filled with --bg (`.input`, `.select`, `.mp-input`).
    floors([{ fg: 'red', bg: 'bg', floor: 3 }]);
  });

  describe("an invalid field's message on the surfaces a form sits on (≥ 4.5:1)", () => {
    // `.field-error` (task 8.2) is red TEXT, so it takes the text variant: a form sits on a
    // panel (the modals, the page cards) or the page background (sign-in's card margin).
    floors(pairs(['red-text'], ['bg', 'panel'], 4.5));
  });

  describe("a notice's title and body on its tone's wash (≥ 4.5:1)", () => {
    // Notices (task 10.1, design.md D15; `.notice--<tone>`): the status-word title is its
    // tone's text colour on its tone's wash, and the body is Ink 2 on every wash. Both are
    // text, so both take the 4.5:1 floor. The tightest pairs are light --green-text on
    // --green-bg (≈ 4.84:1) and dark --red-text on --red-bg (≈ 4.65:1).
    floors([
      { fg: 'text2', bg: 'chip', floor: 4.5 },
      { fg: 'green-text', bg: 'green-bg', floor: 4.5 },
      { fg: 'amber-text', bg: 'amber-bg', floor: 4.5 },
      { fg: 'red-text', bg: 'red-bg', floor: 4.5 },
    ]);
    floors(pairs(['text2'], ['green-bg', 'amber-bg', 'red-bg'], 4.5));
  });

  describe('the focus ring against every surface it can touch (≥ 3:1)', () => {
    // A notice's ghost action draws its ring on its status wash, so the washes count. The
    // tightest pair is dark --amber-bg (≈ 3.07:1).
    floors(
      pairs(
        ['accent'],
        ['bg', 'panel', 'chip', 'hover', 'accent-bg', 'green-bg', 'amber-bg', 'red-bg'],
        3,
      ),
    );
  });
});

/* ── The categorical series palette (add-model-stack-chart design D6; tasks 2.1 and 2.2) ──────
 * Chart data series only: three hues and a neutral `Other`, each a stroke token with a 10%
 * band tint. A tint is an opaque `color-mix` into the panel (the --accent-bg precedent), so the
 * evaluator above resolves it against each theme's OWN panel and every ratio below is
 * measured on the pixels a band really paints. An alpha colour is refused by the evaluator on
 * purpose. 10% is the largest tint that keeps every stroke at 3:1 against every tint (12%
 * gives 2.94), so the worst margin here is thin by design and a lighter panel or a heavier
 * tint fails by name. */
const SERIES_HUES = ['series-1', 'series-2', 'series-3'] as const;
const SERIES_STROKES = [...SERIES_HUES, 'series-other'] as const;
const SERIES_TINTS = SERIES_STROKES.map((name) => `${name}-bg`);
const DARK_OVERRIDES = themeBlock("[data-theme='dark']");

describe('the series palette is defined for both themes (design D6)', () => {
  const HEX = /^#[0-9a-f]{6}$/i;
  for (const name of SERIES_STROKES) {
    it(`--${name} has its own light value in :root and its own dark value`, () => {
      expect(LIGHT[name] ?? '', `:root declares --${name} as a hex`).toMatch(HEX);
      expect(DARK_OVERRIDES[name] ?? '', `the dark block declares --${name} as a hex`).toMatch(HEX);
      expect(DARK_OVERRIDES[name], `--${name} differs between the themes`).not.toBe(LIGHT[name]);
    });
    it(`--${name}-bg is a 10% mix of --${name} into the panel, evaluated per theme`, () => {
      expect(LIGHT[`${name}-bg`], `:root declares --${name}-bg`).toBe(
        `color-mix(in oklab, var(--${name}) 10%, var(--panel))`,
      );
      const tints: string[] = [];
      for (const [themeName, vars] of Object.entries(THEMES)) {
        const label = `${themeName} --${name}-bg`;
        const tint = color(vars, `${name}-bg`, label);
        expect(tint, `${label} is the 10% mix of its stroke into ${themeName}'s own panel`).toBe(
          mixOklab(color(vars, name, label), 10, color(vars, 'panel', label)),
        );
        tints.push(tint);
      }
      expect(tints[0], `--${name}-bg resolves against each theme's panel`).not.toBe(tints[1]);
    });
  }
  it('defines the four strokes and four tints and no other --series-* token', () => {
    const inRoot = Object.keys(LIGHT).filter((n) => n.startsWith('series-'));
    expect(inRoot.sort()).toEqual([...SERIES_STROKES, ...SERIES_TINTS].sort());
    const inDark = Object.keys(DARK_OVERRIDES).filter((n) => n.startsWith('series-'));
    expect(inDark.every((n) => (SERIES_STROKES as readonly string[]).includes(n))).toBe(true);
  });
});

describe('each series stroke clears 3:1 on the panel and on every band tint (design D6, D7)', () => {
  // The tightest pairs are a stroke on ANOTHER series' tint: light --series-1 on --series-2-bg
  // (≈ 3.05:1) and dark --series-2 on --series-1-bg (≈ 3.04:1). Against its own tint every
  // stroke reads at least 3.17:1.
  floors(pairs(SERIES_STROKES, ['panel', ...SERIES_TINTS], 3));
});

describe("a Live bar's word is Ink on its wash, and the failed word on the red wash (add-live-concurrency-view 5.3)", () => {
  // The bar's text never takes a series colour: it is `--text` on the slot's tint, so it clears the
  // 4.5:1 text floor in both themes without a per-slot fallback. The underline and hatch are marks
  // (3:1, held by the stroke pairs above); the word carries the phase, so colour is never the cue.
  floors(pairs(['text'], [...SERIES_TINTS, 'red-bg'], 4.5));
});

/* ── Separation: OKLab ΔE ×100 and colour-vision simulation ───────────────────────────────
 * The validator that chose these tokens lives outside the repo, so its two measures are
 * ported here and proven by reproducing D6's table before any shipped token is judged. ΔE is
 * the Euclidean distance in OKLab, ×100 (white to black is 100). Colour-vision deficiency is
 * the Machado, Oliveira and Fernandes (2009) severity-1.0 matrix applied to LINEAR sRGB and
 * clamped to the gamut. Tritan is not a floor: violet against `Other` is weak under it (4.8
 * in dark), which is why the text key beside every chart always names its series. */
type Vision = 'normal' | 'protan' | 'deutan';
type Matrix3 = readonly [
  readonly [number, number, number],
  readonly [number, number, number],
  readonly [number, number, number],
];
const MACHADO: Record<Exclude<Vision, 'normal'>, Matrix3> = {
  protan: [
    [0.152286, 1.052583, -0.204868],
    [0.114503, 0.786281, 0.099216],
    [-0.003882, -0.048116, 1.051998],
  ],
  deutan: [
    [0.367322, 0.860646, -0.227968],
    [0.280085, 0.672501, 0.047413],
    [-0.01182, 0.04294, 0.968881],
  ],
};
function seenAs(hex: string, vision: Vision): [number, number, number] {
  const rgb = hexToRgb(hex);
  if (vision === 'normal') return rgb;
  const [r, g, b] = rgb.map(srgbToLinear) as [number, number, number];
  const clamp = (v: number): number => Math.min(1, Math.max(0, v));
  const [m0, m1, m2] = MACHADO[vision];
  return [m0, m1, m2].map((row) => linearToSrgb(clamp(row[0] * r + row[1] * g + row[2] * b))) as [
    number,
    number,
    number,
  ];
}
function deltaE(aHex: string, bHex: string, vision: Vision = 'normal'): number {
  const [l1, a1, b1] = rgbToOklab(seenAs(aHex, vision));
  const [l2, a2, b2] = rgbToOklab(seenAs(bHex, vision));
  return 100 * Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}
const oklabChroma = (hex: string): number => {
  const [, a, b] = rgbToOklab(hexToRgb(hex));
  return Math.hypot(a, b);
};

describe('the ΔE and colour-vision port reproduces design D6’s measurements', () => {
  // D6's table, as literals: the port is proven against the published numbers, never against
  // the stylesheet it then judges. Each figure is the worst case over both themes.
  const D6 = {
    light: {
      hues: ['#1f8ed3', '#6c3c9a', '#ca62a1'],
      other: '#616368',
      status: ['#3bb273', '#c8901a', '#e5484d'],
    },
    dark: {
      hues: ['#20a5ee', '#8656b7', '#dc72b1'],
      other: '#727479',
      status: ['#46c482', '#e7b03c', '#f2555a'],
    },
  } as const;
  const ACCENT = '#4f5dff';
  const worst = (measure: (theme: (typeof D6)[keyof typeof D6]) => number[]): number =>
    Math.min(...Object.values(D6).flatMap(measure));
  const huePairs = (hues: readonly string[]): [string, string][] => [
    [hues[0] as string, hues[1] as string],
    [hues[0] as string, hues[2] as string],
    [hues[1] as string, hues[2] as string],
  ];
  const near = (what: string, actual: number, want: number): void => {
    expect(
      Math.abs(actual - want),
      `${what} measures ${actual.toFixed(2)}, D6 says ${want.toFixed(1)}`,
    ).toBeLessThanOrEqual(0.1);
  };

  it('hue pairs: 17.7 in normal vision, 8.6 under protan and deutan', () => {
    near(
      'hue pairs, normal',
      worst((t) => huePairs(t.hues).map(([a, b]) => deltaE(a, b))),
      17.7,
    );
    near(
      'hue pairs, protan and deutan',
      worst((t) =>
        huePairs(t.hues).flatMap(([a, b]) => [deltaE(a, b, 'protan'), deltaE(a, b, 'deutan')]),
      ),
      8.6,
    );
  });
  it('Other against each hue: 14.5 in normal vision, 9.6 under protan and deutan', () => {
    near(
      'Other, normal',
      worst((t) => t.hues.map((h) => deltaE(h, t.other))),
      14.5,
    );
    near(
      'Other, protan and deutan',
      worst((t) =>
        t.hues.flatMap((h) => [deltaE(h, t.other, 'protan'), deltaE(h, t.other, 'deutan')]),
      ),
      9.6,
    );
  });
  it('each hue against each status colour: 12.0; against the accent: 13.7', () => {
    near(
      'status',
      worst((t) => t.hues.flatMap((h) => t.status.map((s) => deltaE(h, s)))),
      12.0,
    );
    near(
      'accent',
      worst((t) => t.hues.map((h) => deltaE(h, ACCENT))),
      13.7,
    );
  });
  it('agrees with the definitions it ports', () => {
    expect(deltaE('#336699', '#336699')).toBe(0);
    expect(deltaE('#000000', '#ffffff')).toBeCloseTo(100, 4);
    // A neutral is a fixed point of the simulation: grey looks the same to every viewer.
    const grey = deltaE('#888888', '#222222');
    expect(deltaE('#888888', '#222222', 'protan')).toBeCloseTo(grey, 3);
    expect(deltaE('#888888', '#222222', 'deutan')).toBeCloseTo(grey, 3);
    // And red against green collapses, hardest under deutan, which is what it exists to show.
    const redGreen = deltaE('#e5484d', '#3bb273');
    expect(redGreen).toBeGreaterThan(30);
    expect(deltaE('#e5484d', '#3bb273', 'protan')).toBeLessThan(redGreen * 0.7);
    expect(deltaE('#e5484d', '#3bb273', 'deutan')).toBeLessThan(8);
  });
});

describe('series colours stay apart from each other, the status colours and the accent', () => {
  interface Gap {
    a: string;
    b: string;
    floor: number;
    vision: Vision;
  }
  /** One `it` per theme per gap; the title and the message name both tokens and the theme. */
  function gaps(list: readonly Gap[]): void {
    for (const [themeName, vars] of Object.entries(THEMES)) {
      for (const { a, b, floor, vision } of list) {
        const pair = `${named(a)}/${named(b)}`;
        it(`${themeName}: ${named(a)} vs ${named(b)} ΔE ≥ ${String(floor)} (${vision} vision)`, () => {
          const label = `${themeName} ${pair}`;
          const d = deltaE(color(vars, a, label), color(vars, b, label), vision);
          expect(
            d,
            `${label} = ${d.toFixed(1)} (${vision} vision), under the ${String(floor)} floor`,
          ).toBeGreaterThanOrEqual(floor);
        });
      }
    }
  }
  const HUE_PAIRS: [string, string][] = [
    ['series-1', 'series-2'],
    ['series-1', 'series-3'],
    ['series-2', 'series-3'],
  ];
  // The status colours a series can sit beside: the three fills, their text variants and the
  // destructive fill. The status WASHES are excluded on purpose: the pink tint is only 1.2
  // (light) from --red-bg, so a series tint is never a status background (the use-site guard
  // admits a tint only inside a chart) and a status element never shares a view with the chart's
  // washes (design D6).
  const STATUS = [
    'green',
    'amber',
    'red',
    'green-text',
    'amber-text',
    'red-text',
    'red-fill',
  ] as const;

  describe('any two hues: ≥ 15 in normal vision, ≥ 8 under protan and deutan', () => {
    gaps(
      HUE_PAIRS.flatMap(([a, b]) => [
        { a, b, floor: 15, vision: 'normal' as const },
        { a, b, floor: 8, vision: 'protan' as const },
        { a, b, floor: 8, vision: 'deutan' as const },
      ]),
    );
  });
  describe('Other against each hue: ≥ 14 in normal vision, ≥ 9 under protan and deutan', () => {
    // Below the validator's 15 on purpose: a neutral cannot move without leaving grey, and the
    // key's name and final value are Other's non-colour channel (design D6).
    gaps(
      SERIES_HUES.flatMap((hue) => [
        { a: hue, b: 'series-other', floor: 14, vision: 'normal' as const },
        { a: hue, b: 'series-other', floor: 9, vision: 'protan' as const },
        { a: hue, b: 'series-other', floor: 9, vision: 'deutan' as const },
      ]),
    );
  });
  describe('each hue against each status colour: ≥ 11.5', () => {
    // The measured minimum is 12.0 (pink against --red, in both themes). Toward hue 330 the
    // pink moves away from red but fails violet under colour-vision deficiency (6.2).
    gaps(
      SERIES_HUES.flatMap((hue) =>
        STATUS.map((status) => ({ a: hue, b: status, floor: 11.5, vision: 'normal' as const })),
      ),
    );
  });
  describe('each hue against the accent: ≥ 13', () => {
    // Sky and violet sit about 30 degrees from indigo (13.7 at the closest, dark violet). That
    // is acceptable ONLY because a categorical chart draws no indigo.
    gaps(SERIES_HUES.map((hue) => ({ a: hue, b: 'accent', floor: 13, vision: 'normal' as const })));
  });
  for (const [themeName, vars] of Object.entries(THEMES)) {
    it(`${themeName}: --series-other stays neutral (OKLab chroma ≤ 0.02)`, () => {
      const label = `${themeName} --series-other`;
      const c = oklabChroma(color(vars, 'series-other', label));
      expect(c, `${label} has chroma ${c.toFixed(3)}, over the neutral limit`).toBeLessThanOrEqual(
        0.02,
      );
    });
  }
});

describe('the primary button draws its fills from the derivations, darkening in both themes', () => {
  // adopt-design-tokens-v2 D1. The token floors above only hold if the button actually uses
  // those tokens, so the rules are read too — a hover pointed back at --accent-deep (which
  // mixes toward --text and so LIGHTENS to #6c83ff in dark) fails here. The rules are read
  // inside each `it`, so a missing rule fails as a named test, not as a collection error.
  const primaryFills = (): Record<'rest' | 'hover' | 'pressed', string> => ({
    rest: declaration('.btn-primary', 'background'),
    hover: declaration('.btn-primary:hover', 'background'),
    pressed: declaration('.btn-primary:active', 'background'),
  });

  it('rest, hover and pressed take --accent, --accent-fill-hover and --accent-fill-pressed', () => {
    expect(primaryFills()).toEqual({
      rest: 'var(--accent)',
      hover: 'var(--accent-fill-hover)',
      pressed: 'var(--accent-fill-pressed)',
    });
  });

  for (const [themeName, vars] of Object.entries(THEMES)) {
    it(`${themeName}: hover ≈ #414fc7 and pressed ≈ #3947aa, never the old dark #6c83ff`, () => {
      const fills = primaryFills();
      const hover = evalColor(fills.hover, vars, `${themeName} hover`);
      const pressed = evalColor(fills.pressed, vars, `${themeName} pressed`);
      expect(channelsNear(hover, '#414fc7', 2), `${themeName} hover fill = ${hover}`).toBe(true);
      expect(channelsNear(pressed, '#3947aa', 2), `${themeName} pressed fill = ${pressed}`).toBe(
        true,
      );
      expect(hover).not.toBe('#6c83ff');
    });

    it(`${themeName}: each state is darker than the last, and white clears 4.5:1 on all three`, () => {
      const fills = primaryFills();
      const label = declaration('.btn-primary', 'color');
      const lum = (expr: string, state: string): number =>
        hexLuminance(evalColor(expr, vars, `${themeName} ${state}`), `${themeName} ${state}`);
      expect(lum(fills.hover, 'hover'), `${themeName} hover fill is darker than rest`).toBeLessThan(
        lum(fills.rest, 'rest'),
      );
      expect(
        lum(fills.pressed, 'pressed'),
        `${themeName} pressed fill is darker than hover`,
      ).toBeLessThan(lum(fills.hover, 'hover'));
      const text = evalColor(label, vars, `${themeName} label`);
      for (const [state, fill] of Object.entries(fills)) {
        const pairLabel = `${themeName} ${text}/.btn-primary ${state}`;
        const r = ratio(text, evalColor(fill, vars, pairLabel), pairLabel);
        expect(r, `${pairLabel} = ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});

/* ── The destructive treatment (adopt-red-destructive-actions) ─────────────────────────
 * The destructive ghost (the trigger) and the destructive commit (the red fill inside a
 * destructive confirm dialog). The amber ghost they replace is gone: amber is status only.
 */

/** Top-level leaf rules in sheet order. A brace-depth scan, so a rule inside an at-rule (a
 * comfort block, a container query, a keyframe) is not read as part of the desktop cascade. */
function topLevelRules(): { selectors: string[]; body: string; order: number }[] {
  const out: { selectors: string[]; body: string; order: number }[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < cssCode.length; i += 1) {
    const ch = cssCode[i];
    if (ch === '{') {
      const close = cssCode.indexOf('}', i);
      const nextOpen = cssCode.indexOf('{', i + 1);
      const prelude = cssCode.slice(start, i).trim();
      if (depth === 0 && !prelude.startsWith('@') && (nextOpen === -1 || nextOpen > close)) {
        out.push({
          selectors: prelude.split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
          body: cssCode.slice(i + 1, close),
          order: out.length,
        });
        i = close;
        start = close + 1;
        continue;
      }
      depth += 1;
      start = i + 1;
    } else if (ch === '}') {
      depth -= 1;
      start = i + 1;
    }
  }
  return out;
}

type GhostPseudo = ':hover' | ':active';
type GhostStyle = Record<'background' | 'color' | 'border-color' | 'border-width', string> &
  Record<'padding-block' | 'padding-inline', number>;

/** The destructive ghost's computed style in one state, decided the way the browser decides
 * it: every top-level rule on `.btn-ghost` or `.btn-ghost--destructive` whose pseudo-classes
 * the state carries, ordered by specificity and then by source order, with the `border` and
 * `padding` shorthands expanded. A pressed button is also hovered, so pressed carries both. */
function destructiveGhost(pseudos: readonly GhostPseudo[]): GhostStyle {
  const applies = (selector: string): number | null => {
    const m = /^\.btn-ghost(?:--destructive)?((?::hover|:active)*)$/.exec(selector);
    if (!m) return null;
    const need = (m[1] ?? '').match(/:[\w-]+/g) ?? [];
    return need.every((p) => (pseudos as readonly string[]).includes(p)) ? 1 + need.length : null;
  };
  const hits = topLevelRules()
    .flatMap((r) => r.selectors.map((s) => ({ spec: applies(s), body: r.body, order: r.order })))
    .filter((h): h is { spec: number; body: string; order: number } => h.spec !== null)
    .sort((a, b) => a.spec - b.spec || a.order - b.order);
  const style: Record<string, string> = { background: 'none' };
  for (const { body } of hits) {
    for (const m of body.matchAll(/(?:^|[;\s])([\w-]+):\s*([^;]+);/g)) {
      const [prop, value] = [m[1] as string, (m[2] as string).trim()];
      if (prop === 'border') {
        // Split on the spaces outside parentheses: `2px solid var(--red-text)`.
        for (const part of value.split(/\s+(?![^(]*\))/)) {
          if (/^\d/.test(part)) style['border-width'] = part;
          else if (!/^(?:solid|dashed|dotted|none)$/.test(part)) style['border-color'] = part;
        }
      } else if (prop === 'padding') {
        const [block, inline] = value.split(/\s+/);
        style['padding-block'] = block as string;
        style['padding-inline'] = inline ?? (block as string);
      } else style[prop] = value;
    }
  }
  const px = (v: string | undefined, what: string): number => {
    expect(v, `the destructive ghost declares its ${what}`).toMatch(/^\d+px$/);
    return parseFloat(v as string);
  };
  return {
    background: style['background'] as string,
    color: style['color'] as string,
    'border-color': style['border-color'] as string,
    'border-width': style['border-width'] as string,
    'padding-block': px(style['padding-block'], 'block padding'),
    'padding-inline': px(style['padding-inline'], 'inline padding'),
  };
}

const GHOST_STATES: Record<'rest' | 'hover' | 'pressed', readonly GhostPseudo[]> = {
  rest: [],
  hover: [':hover'],
  pressed: [':hover', ':active'],
};
/** Every indigo token (the accent and each derivation `:root` builds from it), so "no indigo"
 * is checked on the evaluated colour too, not only on the declaration's text. */
const INDIGO_TOKENS = Object.keys(LIGHT).filter((n) => n === 'accent' || n.startsWith('accent-'));

describe('the destructive ghost stays red when hovered or pressed, in both themes (task 2.2, D10)', () => {
  it('hovered it takes the Red Wash; pressed, the wash with a 2px Red Text border', () => {
    expect(destructiveGhost(GHOST_STATES.rest)).toMatchObject({
      'border-color': 'var(--red)',
      'border-width': '1px',
      color: 'var(--red-text)',
    });
    expect(destructiveGhost(GHOST_STATES.hover)).toMatchObject({
      background: 'var(--red-bg)',
      'border-color': 'var(--red)',
      'border-width': '1px',
      color: 'var(--red-text)',
    });
    expect(destructiveGhost(GHOST_STATES.pressed)).toMatchObject({
      background: 'var(--red-bg)',
      'border-color': 'var(--red-text)',
      'border-width': '2px',
      color: 'var(--red-text)',
    });
  });

  for (const [themeName, vars] of Object.entries(THEMES)) {
    /** What a state paints, its colours evaluated in this theme. Padding is left out: it only
     * keeps the box still (the box test below), and is not a visible difference. */
    const resolved = (state: keyof typeof GHOST_STATES): Record<string, string> => {
      const s = destructiveGhost(GHOST_STATES[state]);
      const c = (expr: string, what: string): string =>
        expr === 'none' ? 'none' : evalColor(expr, vars, `${themeName} ${state} ${what}`);
      return {
        background: c(s.background, 'background'),
        color: c(s.color, 'label'),
        'border-color': c(s['border-color'], 'border'),
        'border-width': s['border-width'],
      };
    };

    it(`${themeName}: hovered and pressed differ from each other`, () => {
      const hover = resolved('hover');
      const pressed = resolved('pressed');
      // In dark, --red-text equals --red (#f2555a), so the colours alone cannot tell the two
      // apart: the 2px border is the cue that must survive.
      expect(
        JSON.stringify(pressed),
        `${themeName}: pressed paints exactly as hovered (${JSON.stringify(hover)})`,
      ).not.toBe(JSON.stringify(hover));
    });

    it(`${themeName}: no state names or evaluates to an indigo token`, () => {
      const indigo = new Map(INDIGO_TOKENS.map((t) => [color(vars, t, `${themeName} --${t}`), t]));
      for (const state of Object.keys(GHOST_STATES) as (keyof typeof GHOST_STATES)[]) {
        const declared = destructiveGhost(GHOST_STATES[state]);
        for (const [prop, value] of Object.entries(declared)) {
          expect(String(value), `${themeName} ${state} ${prop} names an indigo token`).not.toMatch(
            /var\(\s*--accent/,
          );
        }
        const evaluated = resolved(state);
        for (const prop of ['background', 'color', 'border-color'] as const) {
          const hex = String(evaluated[prop]);
          expect(
            indigo.get(hex),
            `${themeName} ${state} ${prop} is ${hex}, the --${indigo.get(hex) ?? ''} indigo`,
          ).toBeUndefined();
        }
      }
    });
  }

  it('its box is the same at rest, hovered and pressed: border plus padding per side', () => {
    // The rendered half — getBoundingClientRect at rest, hovered and pressed — is
    // browser/destructiveButtons.spec.ts; this holds the declarations that produce it.
    const box = (state: keyof typeof GHOST_STATES): [number, number] => {
      const s = destructiveGhost(GHOST_STATES[state]);
      const edge = parseFloat(s['border-width']);
      return [edge + s['padding-block'], edge + s['padding-inline']];
    };
    expect(box('hover'), 'hovered vs rest').toEqual(box('rest'));
    expect(box('pressed'), 'pressed vs rest').toEqual(box('rest'));
  });

  it('pressed applies at once: no transition', () => {
    expect(declaration('.btn-ghost--destructive:active', 'transition')).toBe('none');
  });
});

describe('the destructive treatment meets its contrast floors', () => {
  // adopt-red-destructive-actions task 2.4 (dashboard-core "The destructive treatment meets its
  // contrast floors in both themes"; design.md D1 / D5). The shipped tokens and the commit's
  // color-mix fills are evaluated in both themes; every message names the token and the
  // surface (`dark --red-fill/--panel = 2.72:1, under the 3:1 floor`).
  const commitFills = (): Record<'rest' | 'hover' | 'pressed', string> => ({
    rest: declaration('.btn-destructive', 'background'),
    hover: declaration('.btn-destructive:hover', 'background'),
    pressed: declaration('.btn-destructive:active', 'background'),
  });

  it('the commit fills are --red-fill and its color-mix derivations toward literal Ink', () => {
    // Derived, never written as literal hexes, and mixed toward #17181a rather than
    // var(--text), which would lighten the dark fill and drop white under 4.5:1.
    expect(commitFills()).toEqual({
      rest: 'var(--red-fill)',
      hover: 'color-mix(in oklab, var(--red-fill) 85%, #17181a)',
      pressed: 'color-mix(in oklab, var(--red-fill) 70%, #17181a)',
    });
    expect(declaration('.btn-destructive', 'color')).toBe('#fff');
  });

  describe('white on the destructive fill at rest, hovered and pressed (≥ 4.5:1)', () => {
    for (const [themeName, vars] of Object.entries(THEMES)) {
      it(`${themeName}: #fff on --red-fill at rest, hovered and pressed ≥ 4.5:1`, () => {
        const label = declaration('.btn-destructive', 'color');
        const text = evalColor(label, vars, `${themeName} label`);
        const lum = (expr: string, state: string): number =>
          hexLuminance(evalColor(expr, vars, `${themeName} ${state}`), `${themeName} ${state}`);
        const fills = commitFills();
        for (const [state, fill] of Object.entries(fills)) {
          const pair = `${themeName} #fff/--red-fill ${state} (${fill})`;
          const r = ratio(text, evalColor(fill, vars, pair), pair);
          expect(r, `${pair} = ${r.toFixed(2)}:1, under the 4.5:1 floor`).toBeGreaterThanOrEqual(
            4.5,
          );
        }
        // Hover and pressed darken toward Ink in both themes, never lighten.
        expect(lum(fills.hover, 'hover'), `${themeName} --red-fill hover is darker`).toBeLessThan(
          lum(fills.rest, 'rest'),
        );
        expect(
          lum(fills.pressed, 'pressed'),
          `${themeName} --red-fill pressed is darker than hover`,
        ).toBeLessThan(lum(fills.hover, 'hover'));
      });
    }
  });

  describe('the rest fill against the panel and the canvas (≥ 3:1)', () => {
    // Only the rest fill holds the 3:1 boundary: the dark hover and pressed fills sit at 2.71
    // and 2.21:1 on the panel, a transient state identified by its white label (D1).
    floors(pairs(['red-fill'], ['panel', 'bg'], 3));
  });

  const GHOST_SURFACES = ['panel', 'bg', 'chip', 'hover', 'red-bg'] as const;

  describe("the destructive ghost's Red Text label on every surface it sits on (≥ 4.5:1)", () => {
    floors(pairs(['red-text'], GHOST_SURFACES, 4.5));
  });

  describe("the destructive ghost's Signal Red border on the same surfaces (≥ 3:1)", () => {
    floors(pairs(['red'], GHOST_SURFACES, 3));
  });
});

describe('the lock admits red for destructive intent, as styles.css spends it (STYLESEED.md L8)', () => {
  // adopt-red-destructive-actions task 2.5 / design.md D9: STYLESEED.md and styles.css change
  // together. The palette stays single-accent with no new hue; red gains one role, the
  // destructive ghost and commit, which the stylesheet defines, filling only the commit.
  const lock = readFileSync(join(SRC, '..', '..', '..', 'STYLESEED.md'), 'utf8').split('\n');
  const palette = lock.find((line) => line.startsWith('- Palette mode:')) ?? '';
  const focal = lock.find((line) => line.startsWith('- **One focal point per screen')) ?? '';

  it('the palette line stays single-accent and names red for destructive intent', () => {
    expect(palette, 'STYLESEED.md lost its "- Palette mode:" line').not.toBe('');
    expect(palette).toMatch(/single-accent/);
    expect(palette).toMatch(/green\/amber\/red are semantic STATUS;/);
    expect(palette).toContain(
      'red also marks destructive intent (destructive ghost + commit only)',
    );
    expect(palette, 'red is no longer status-only').not.toMatch(/semantic STATUS only/);
  });
  it('the focal-point rule admits red for destructive intent beside status', () => {
    expect(focal).toContain(
      'greyscale plus green/amber/red for semantic status, and red for destructive intent.',
    );
  });
  it('styles.css defines the two destructive buttons, the commit filled with --red-fill', () => {
    // Where --red-fill may appear at all is task 5.2's placement guard.
    expect(ruleBodies('.btn-ghost--destructive'), 'the destructive ghost').toHaveLength(1);
    expect(declaration('.btn-destructive', 'background')).toBe('var(--red-fill)');
    expect(LIGHT['red-fill'], 'the light theme declares --red-fill').toBeDefined();
    expect(themeBlock("[data-theme='dark']")['red-fill'], 'dark declares --red-fill').toBeDefined();
  });
});

describe('the lock names every accent derivation styles.css defines (STYLESEED.md L9)', () => {
  // STYLESEED.md and styles.css change together, never one alone: the Key color line lists
  // the derivations agents may use, so a derivation added to (or dropped from) one side
  // alone fails here.
  const lock = readFileSync(join(SRC, '..', '..', '..', 'STYLESEED.md'), 'utf8');
  const keyLine = lock.split('\n').find((line) => line.startsWith('- Key color (accent):')) ?? '';

  it('the Key color line is present', () => {
    expect(keyLine, 'STYLESEED.md lost its "- Key color (accent):" line').not.toBe('');
  });
  it('lists exactly the --accent-* derivations of var(--accent) in :root', () => {
    const defined = Object.entries(LIGHT)
      .filter(([name, value]) => name.startsWith('accent-') && /var\(--accent\)/.test(value))
      .map(([name]) => `--${name}`)
      .sort();
    const locked = [...new Set(keyLine.match(/--accent-[\w-]+/g) ?? [])].sort();
    expect(defined).toEqual(
      expect.arrayContaining(['--accent-fill-hover', '--accent-fill-pressed']),
    );
    expect(locked).toEqual(defined);
  });
});

describe('the lock states the Indigo Budget the accent guard enforces (STYLESEED.md, task 7.4)', () => {
  // STYLESEED.md and styles.css change together (D17): the lock's focal-point rule is the
  // prose of the guard below and of browser/indigoBudget.spec.ts, so it must say what they hold
  // — one filled control plus one series per view, with state marks unbudgeted — and no longer
  // the single-element rule they replaced.
  const lock = readFileSync(join(SRC, '..', '..', '..', 'STYLESEED.md'), 'utf8');
  const rule =
    lock.split('\n').find((line) => line.startsWith('- **One focal point per screen')) ?? '';

  it('the focal-point rule is present', () => {
    expect(rule, 'STYLESEED.md lost its "One focal point per screen" rule').not.toBe('');
  });
  it('states one filled control plus one series per view, with state marks unbudgeted', () => {
    expect(rule).toMatch(/Indigo Budget/);
    expect(rule).toMatch(/Each view\b/);
    expect(rule).toMatch(/one indigo-filled control/);
    expect(rule).toMatch(/one indigo data series/);
    expect(rule).toMatch(/State marks are unbudgeted/);
    // The marks the stylesheet allowlist admits as state marks, and the identity site.
    for (const mark of ['focus ring', 'caret', '`accent-color`', '--accent-deep', 'Selected state'])
      expect(rule, mark).toContain(mark);
    expect(rule).toMatch(/brand mark's lit route/);
    expect(rule).not.toMatch(/marks the single most important element/);
  });
  it('names the two checks that hold it', () => {
    expect(rule).toContain('styles.contrast.test.ts');
    expect(rule).toContain('browser/indigoBudget.spec.ts');
  });
});

describe('the lock admits the series palette as styles.css spends it (STYLESEED.md L8 and L122, DESIGN.md)', () => {
  // add-model-stack-chart task 2.3 / design D6: STYLESEED.md, DESIGN.md and styles.css change
  // together. The `Palette mode` line declares `+categorical`, scopes it, and names every
  // --series-* token the stylesheet defines, in both directions, so a token added to or dropped
  // from one side alone fails here naming it. The existing palette-line tests above keep
  // pinning the substrings this change appended to rather than reworded.
  const ROOT = join(SRC, '..', '..', '..');
  const lock = readFileSync(join(ROOT, 'STYLESEED.md'), 'utf8').split('\n');
  const palette = lock.find((line) => line.startsWith('- Palette mode:')) ?? '';
  const focal = lock.find((line) => line.startsWith('- **One focal point per screen')) ?? '';
  const design = readFileSync(join(ROOT, 'DESIGN.md'), 'utf8');
  const colorsStart = design.indexOf('\n## Colors\n');
  const colorsEnd = design.indexOf('\n## Typography\n');
  const colors =
    colorsStart < 0 || colorsEnd < colorsStart ? '' : design.slice(colorsStart, colorsEnd);
  const defined = Object.keys(LIGHT)
    .filter((name) => name.startsWith('series-'))
    .map((name) => `--${name}`)
    .sort();

  it('the Palette mode line declares +categorical and scopes it to chart data series', () => {
    expect(palette, 'STYLESEED.md lost its "- Palette mode:" line').not.toBe('');
    expect(palette).toMatch(/single-accent \+categorical/);
    expect(palette).toMatch(/scoped to chart data series and their key swatches/);
    expect(palette).toMatch(/never the accent or a status hue/);
  });
  it('the Palette mode line names exactly the --series-* tokens :root defines, both ways', () => {
    expect(defined, 'styles.css defines no --series-* tokens').toHaveLength(
      SERIES_STROKES.length + SERIES_TINTS.length,
    );
    const locked = [...new Set(palette.match(/--series-[\w-]+/g) ?? [])].sort();
    const missingFromLock = defined.filter((name) => !locked.includes(name));
    const missingFromSheet = locked.filter((name) => !defined.includes(name));
    expect(missingFromLock, 'defined in styles.css, absent from the lock').toEqual([]);
    expect(missingFromSheet, 'named by the lock, absent from styles.css').toEqual([]);
  });
  it('the focal-point rule names the +categorical exception and keeps the Indigo Budget', () => {
    expect(focal, 'STYLESEED.md lost its "One focal point per screen" rule').not.toBe('');
    expect(focal).toContain('+categorical');
    expect(focal).toMatch(/never indigo/);
    expect(focal).toMatch(/Indigo Budget/);
    expect(focal).toMatch(/one indigo-filled control/);
    expect(focal).toMatch(/one indigo data series/);
  });
  it("DESIGN.md's Colors section names +categorical, the Series Rule and every token", () => {
    expect(colors, 'DESIGN.md lost its "## Colors" section').not.toBe('');
    expect(colors).toContain('+categorical');
    expect(colors).toContain('**The Series Rule.**');
    for (const name of [...SERIES_STROKES, ...SERIES_TINTS]) {
      expect(colors, `DESIGN.md's Colors section does not name {colors.${name}}`).toContain(
        `{colors.${name}}`,
      );
      expect(colors, `DESIGN.md's Colors section does not name {colors.${name}-dark}`).toContain(
        `{colors.${name}-dark}`,
      );
    }
  });
});

describe('DESIGN.md, its design.json sidecar and the kit conventions say what the lock says about series colour', () => {
  // add-model-stack-chart design D10: the lock, the stylesheet and every document that restates
  // them change together. The block above pins the lock and the DESIGN.md Colors section; this
  // one pins the rest of what states the series scope or the series values, so a later edit that
  // restores "never give each card, series or category its own hue", changes a token in one
  // place, drops the Indigo Budget exception or loosens the Series Rule fails here naming the
  // document and the sentence. Rule and Do/Don't text is held to the SAME phrases in DESIGN.md
  // and in the sidecar generated from it, so neither can carry a scope the other lacks.
  const ROOT = join(SRC, '..', '..', '..');
  const norm = (text: string): string => text.replace(/\s+/g, ' ').trim();
  const designMd = readFileSync(join(ROOT, 'DESIGN.md'), 'utf8');
  interface Sidecar {
    extensions: { colorMeta: Record<string, { canonical?: string }> };
    narrative: { rules: { name: string; body: string }[]; dos: string[]; donts: string[] };
  }
  const sidecar = JSON.parse(
    readFileSync(join(ROOT, '.impeccable', 'design.json'), 'utf8'),
  ) as Sidecar;
  const conventions = readFileSync(join(ROOT, '.design-sync', 'conventions.md'), 'utf8');

  /** Every --series-* token as the stylesheet resolves it: the stroke as a hex, the wash as the
   * 10% mix of that stroke into the theme's own panel, light under its bare name and dark under
   * `-dark`. Derived from styles.css, never restated, so a document is judged against the sheet. */
  const sheetSeriesTokens = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [suffix, themeName] of [
      ['', 'light'],
      ['-dark', 'dark'],
    ] as const) {
      const vars = THEMES[themeName];
      const panel = color(vars, 'panel', `${themeName} --panel`);
      for (const name of SERIES_STROKES) {
        const stroke = color(vars, name, `${themeName} --${name}`);
        out[`${name}${suffix}`] = stroke;
        out[`${name}-bg${suffix}`] = `color-mix(in oklab, ${stroke} 10%, ${panel})`;
      }
    }
    return out;
  };

  const designFrontMatter = /^---\n([\s\S]*?)\n---\n/.exec(designMd)?.[1] ?? '';
  const designMdTokens = (): Record<string, string> => {
    const out: Record<string, string> = {};
    let inColors = false;
    for (const line of designFrontMatter.split('\n')) {
      if (/^\S/.test(line)) {
        inColors = line === 'colors:';
        continue;
      }
      const m = inColors ? /^ {2}(series-[\w-]+):\s*"([^"]*)"\s*$/.exec(line) : null;
      if (m) out[m[1] as string] = (m[2] as string).toLowerCase();
    }
    return out;
  };
  const sidecarTokens = (): Record<string, string> =>
    Object.fromEntries(
      Object.entries(sidecar.extensions.colorMeta)
        .filter(([name]) => name.startsWith('series-'))
        .map(([name, meta]) => [name, (meta.canonical ?? '').toLowerCase()]),
    );

  it('DESIGN.md front matter carries every series token at the stylesheet’s value, and no other', () => {
    expect(
      Object.keys(designMdTokens()),
      'DESIGN.md front matter lost its series tokens',
    ).not.toEqual([]);
    expect(designMdTokens()).toEqual(sheetSeriesTokens());
  });
  it('the design.json sidecar carries every series token at the stylesheet’s value, and no other', () => {
    expect(Object.keys(sidecarTokens()), 'design.json lost its series tokens').not.toEqual([]);
    expect(sidecarTokens()).toEqual(sheetSeriesTokens());
  });

  /** One accessor pair per document that restates the rules: a named rule's text, and a Do or
   * Don't line found by its opening words. */
  const mdRule = (name: string): string => {
    const start = designMd.indexOf(`**${name}.**`);
    if (start < 0) return '';
    const end = designMd.indexOf('\n\n', start);
    return norm(designMd.slice(start + name.length + 5, end < 0 ? undefined : end));
  };
  const mdLine = (opening: string): string =>
    norm(
      (designMd.split('\n').find((line) => line.startsWith(`- ${opening}`)) ?? '').replace(
        /^- /,
        '',
      ),
    );
  const sidecarRule = (name: string): string =>
    norm(sidecar.narrative.rules.find((rule) => rule.name === name)?.body ?? '');
  const sidecarLine = (opening: string): string =>
    norm(
      [...sidecar.narrative.dos, ...sidecar.narrative.donts].find((l) => l.startsWith(opening)) ??
        '',
    );

  const documents = [
    { doc: 'DESIGN.md', rule: mdRule, line: mdLine },
    { doc: '.impeccable/design.json', rule: sidecarRule, line: sidecarLine },
  ] as const;
  for (const { doc, rule, line } of documents) {
    describe(`${doc} scopes series colour as the lock does`, () => {
      it('The No-Rainbow Rule forbids a hue per card, row, tag, bar or category, and admits only a chart’s data series', () => {
        const text = rule('The No-Rainbow Rule');
        expect(text, `${doc} lost The No-Rainbow Rule`).not.toBe('');
        // The prohibition is the first sentence. It must not list a series: that would forbid
        // the palette outright, and the exception below would contradict it.
        const prohibition = text.split('. ')[0] ?? '';
        expect(prohibition).toMatch(
          /^Never give each card, row, tag, bar or category its own hue$/,
        );
        expect(prohibition, 'the prohibition forbids a hue per series').not.toMatch(/series/i);
        expect(text).toContain("The one exception is a chart's data series");
        expect(text).toContain('`+categorical` in the `STYLESEED.md` lock');
        expect(text).toContain('scoped to the series and their key swatches');
        expect(text).toContain('only through its own explicit change to the lock');
      });
      it('The Series Rule keeps the palette to a chart’s series and key swatches, never the indigo budget', () => {
        const text = rule('The Series Rule');
        expect(text, `${doc} lost The Series Rule`).not.toBe('');
        expect(text).toContain(
          "colours a chart's data series and the swatch in that chart's text key, and nothing else",
        );
        expect(text).toContain('no row, tag, chip, icon, card, bar or status');
        expect(text).toContain('so colour is never the only signal');
        expect(text).toContain("spends no indigo and is never its view's focal measure");
      });
      it('The Indigo Budget Rule admits a categorical chart as its one exception, never indigo and never focal', () => {
        const text = rule('The Indigo Budget Rule');
        expect(text, `${doc} lost The Indigo Budget Rule`).not.toBe('');
        expect(text).toContain(
          "The one exception is a categorical chart (see Series): its series take the series tokens, are never indigo and are not the view's focal measure.",
        );
        expect(text).toContain('One indigo data series');
      });
      it('the rainbow Don’t and the series Do name the same scope', () => {
        const dont = line("**Don't** build a rainbow dashboard");
        expect(dont, `${doc} lost the rainbow Don't`).not.toBe('');
        expect(dont).toContain('no hue per card, row, tag or category');
        expect(dont).toContain(
          "no series colour outside a chart's data series and its key swatches",
        );
        const doLine = line('**Do** colour a multi-series chart');
        expect(doLine, `${doc} lost the series Do`).not.toBe('');
        expect(doLine).toContain('from the Series tokens and nowhere else');
        expect(doLine).toContain('name every series in a text key beside the chart');
      });
    });
  }

  describe('DESIGN.md states the series section and its measurements', () => {
    const start = designMd.indexOf('\n### Series (categorical, chart data series only)\n');
    const end = designMd.indexOf('\n### Contrast floors', start);
    const section = start < 0 || end < start ? '' : norm(designMd.slice(start, end));

    it('the Series section scopes the palette and says nothing else takes these colours', () => {
      expect(section, 'DESIGN.md lost its "### Series" section').not.toBe('');
      expect(section).toContain(
        'declares it as `+categorical` and scopes it to chart data series and the swatches in their text key',
      );
      expect(section).toContain(
        'It is not a second accent and not status: nothing else in the system takes these colours.',
      );
      expect(section).toContain('It is solid, never dashed');
      expect(section).toContain('opaque, never alpha');
      expect(section).toContain('A wash is never a status background.');
    });
    it('the separation paragraph quotes the floors the guards hold and the measured closest pairs', () => {
      expect(section).toContain(
        'any two hues differ by at least 15 in normal vision (17.7 at the closest) and by at least 8 under protan and deutan simulation (8.6)',
      );
      expect(section).toContain('Other differs from each hue by at least 14 and 9');
      expect(section).toContain('held below chroma 0.02');
      expect(section).toContain(
        'Each hue differs by at least 11.5 from every status colour (12.0 at the closest, pink against Signal Red) and by at least 13 from the accent (13.7 at the closest, dark violet)',
      );
      expect(section).toContain('a categorical chart draws no indigo');
    });
    it('the contrast row states the stroke range on the panel and the wash floor the guard measures', () => {
      const row = designMd.split('\n').find((l) => l.startsWith('| Series stroke on panel')) ?? '';
      expect(row, 'DESIGN.md lost its series row in the contrast table').not.toBe('');
      const cells = row.split('|').map((c) => c.trim());
      const m =
        /^(\d\.\d\d)–(\d\.\d\d) · ≥ (\d\.\d\d) \/ (\d\.\d\d)–(\d\.\d\d) · ≥ (\d\.\d\d)$/.exec(
          cells[2] ?? '',
        );
      expect(
        m,
        `the series row's figures are not "lo–hi · ≥ floor / lo–hi · ≥ floor": "${cells[2] ?? ''}"`,
      ).not.toBeNull();
      expect(cells[3], 'the row names the 3:1 floor').toBe('3');
      const stated = (m ?? []).slice(1).map(Number);
      for (const [i, themeName] of (['light', 'dark'] as const).entries()) {
        const vars = THEMES[themeName];
        const panel = color(vars, 'panel', `${themeName} --panel`);
        const onPanel = SERIES_STROKES.map((name) =>
          ratio(color(vars, name, `${themeName} --${name}`), panel, `${themeName} --${name}`),
        );
        const onWash = SERIES_STROKES.flatMap((name) =>
          SERIES_TINTS.map((tint) =>
            ratio(
              color(vars, name, `${themeName} --${name}`),
              color(vars, tint, `${themeName} --${tint}`),
              `${themeName} --${name}/--${tint}`,
            ),
          ),
        );
        const [lo, hi, floor] = stated.slice(i * 3, i * 3 + 3) as [number, number, number];
        expect(lo, `${themeName}: lowest stroke on the panel`).toBe(
          Number(Math.min(...onPanel).toFixed(2)),
        );
        expect(hi, `${themeName}: highest stroke on the panel`).toBe(
          Number(Math.max(...onPanel).toFixed(2)),
        );
        // The stated floor is a promise, so it may sit under the measured minimum by rounding,
        // never over it, and never so far under that it stops describing the palette.
        const worst = Math.min(...onWash);
        expect(
          floor,
          `${themeName}: the stated wash floor is above the measured ${worst.toFixed(3)}`,
        ).toBeLessThanOrEqual(worst);
        expect(
          worst - floor,
          `${themeName}: the stated wash floor no longer tracks ${worst.toFixed(3)}`,
        ).toBeLessThan(0.02);
      }
    });
  });

  describe('the kit conventions state the series scope and name the same tokens', () => {
    const lines = conventions.split('\n');
    const seriesLine = lines.find((line) => line.startsWith('- Series (')) ?? '';
    it('the Series line scopes the palette to a chart’s series and key swatches and never indigo', () => {
      expect(seriesLine, 'conventions.md lost its "- Series (" line').not.toBe('');
      expect(seriesLine).toContain(
        "a chart's data series and their key swatches ONLY, never a row, tag, chip, icon, card, bar or status; never indigo",
      );
    });
    it('the Series line names exactly the --series-* tokens :root defines, both ways', () => {
      const named = [...new Set(seriesLine.match(/--series-[\w-]+/g) ?? [])].sort();
      const defined = Object.keys(LIGHT)
        .filter((name) => name.startsWith('series-'))
        .map((name) => `--${name}`)
        .sort();
      expect(named).toEqual(defined);
    });
    it('the hard rules admit the series tokens as the one exception to greyscale', () => {
      const rules = lines.find((line) => line.startsWith('Hard rules')) ?? '';
      expect(rules, 'conventions.md lost its "Hard rules" paragraph').not.toBe('');
      expect(rules).toContain(
        "everything else is greyscale + semantic status, except a chart's data series, which may take the series tokens (`+categorical`)",
      );
    });
  });
});

describe('the unavailable switch is drawn in a 3:1 token', () => {
  // split-auto-routing-readout-setup D7: the dashed border and the knob of an unavailable
  // switch carry its shape, so they take --text3, which the floors above hold at >= 3:1
  // on bg and panel in both themes. A cheaper token here would fail silently.
  const rule = (selector: string): string => {
    const start = css.indexOf(`${selector} {`);
    expect(start, `${selector} present in styles.css`).toBeGreaterThanOrEqual(0);
    return css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  };
  it('the track is transparent with a dashed --text3 border', () => {
    const body = rule('.toggle--unavailable');
    expect(body).toMatch(/background:\s*transparent/);
    expect(body).toMatch(/border:\s*1px dashed var\(--text3\)/);
  });
  it('the knob is --text3', () => {
    expect(rule('.toggle--unavailable .toggle-knob')).toMatch(/background:\s*var\(--text3\)/);
  });
});

describe('the switch draws the D3 tokens, so the pairs above are the pairs it renders', () => {
  // adopt-design-tokens-v2 task 5.1 / design.md D3. The switch pairs above are token-level;
  // they only hold if the rules use those tokens. Read inside each `it`, so a missing rule
  // fails as a named test.
  it('on is Ink, off is Control Edge, and the knob is the panel colour', () => {
    expect(declaration('.toggle--on', 'background')).toBe('var(--text)');
    expect(declaration('.toggle--off', 'background')).toBe('var(--border-control)');
    expect(declaration('.toggle-knob', 'background')).toBe('var(--panel)');
  });

  it('no .toggle rule references the accent (a switch is never indigo)', () => {
    const offenders: string[] = [];
    for (const m of cssCode.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = (m[1] ?? '').split(',').map((x) => x.trim().replace(/\s+/g, ' '));
      if (!selectors.some((sel) => /\.toggle/.test(sel))) continue;
      for (const d of (m[2] ?? '').matchAll(/([\w-]+):\s*([^;]+);/g)) {
        if (/var\(--accent\b/.test(d[2] ?? ''))
          offenders.push(`${selectors.join(', ')} { ${d[0]} }`);
      }
    }
    expect(offenders, `switch rules drawing indigo: ${offenders.join(' | ')}`).toEqual([]);
  });

  it('Toggle.tsx draws nothing inline, so these rules are the whole presentation', () => {
    const toggle = readFileSync(join(SRC, 'components/Toggle.tsx'), 'utf8');
    expect(toggle).not.toMatch(/style=/);
    expect(toggle).not.toMatch(/var\(--accent\b/);
  });
});

/* ── The Indigo Budget: where the raw accent may appear (adopt-design-tokens-v2 task 7.1) ──
 * design.md D11, dashboard-core "Indigo is spent by a per-view budget". This generalises the
 * old "Auto routing tab spends its accent on one element" check to the whole stylesheet and
 * every component. The RAW accent is `var(--accent)` itself; its derivations (`--accent-deep`
 * text and edges, the `--accent-bg` wash, the `--accent-fill-*` tones) are state marks and are
 * not budgeted. A use of the raw accent is allowed only where it is named below, by kind:
 *
 * - the stylesheet: the primary fill, the focus ring, a focused field's edge, the caret,
 *   `accent-color`, and the focal-series classes — each by selector AND property, so an
 *   allowed selector cannot quietly grow a second indigo property;
 * - components (inline styles, read through the TypeScript AST, so a comment never counts and
 *   a site is placed by the element it sits in, not by its line): the Costs request mix and
 *   its legend square, inside the element marked `data-measure="request-mix"`; the brand
 *   mark's lit route, inside the `<svg data-brand-mark>`; and Chart.tsx's series 0, read
 *   through `cssVar('--accent', …)` only while `accentFirst()` holds. `BarRows` is not a site.
 *
 * The rendered half — at most one filled control and one focal measure per view, and no other
 * element computing the raw accent — is `browser/indigoBudget.spec.ts`. */

/** `var(--accent)` itself, never a derivation (`--accent-deep`, `--accent-bg`, …). */
const RAW_ACCENT = /var\(\s*--accent\s*[,)]/;

interface AccentRule {
  kind: 'primary fill' | 'focus ring' | 'input focus' | 'caret' | 'accent-color' | 'focal series';
  why: string;
  /** A selector, matched exactly, or a pattern every allowed selector matches. */
  selector: string | RegExp;
  props: readonly string[];
}
const ACCENT_RULES: readonly AccentRule[] = [
  {
    kind: 'primary fill',
    why: "the view's one indigo-filled control",
    selector: '.btn-primary',
    props: ['background', 'background-color'],
  },
  {
    kind: 'focus ring',
    why: 'the focus ring, a state mark (D8)',
    selector: /:focus-visible$/,
    props: ['outline', 'outline-color'],
  },
  {
    kind: 'input focus',
    why: "a focused field's edge, a state mark",
    selector: /^(?:input|select|textarea):focus$/,
    props: ['border-color'],
  },
  { kind: 'caret', why: 'the caret, a state mark', selector: /^/, props: ['caret-color'] },
  {
    kind: 'accent-color',
    why: 'a checked native checkbox or radio, a state mark',
    selector: /^/,
    props: ['accent-color'],
  },
  {
    kind: 'focal series',
    why: "the Pipeline bars, the Auto routing section's one indigo series",
    selector: '.ar-bar-fill',
    props: ['background'],
  },
  {
    kind: 'focal series',
    why: "each batch's progress fill, the Batches page's one indigo series",
    selector: '.rs-batch-bar > span',
    props: ['background'],
  },
  // add-route-trace-inspector design D5 / D6: the Route Trace's served branch is the open
  // inspector's one focal series (DS-1 design D11). Its `li` is the `data-series="focal"` root
  // the rendered audit counts (`data-measure="route-trace"`).
  {
    kind: 'focal series',
    why: "the Route Trace's served branch, its 2px stroke: the inspector's one indigo series",
    selector: '.rt-node--lit .rt-branch',
    props: ['border-top'],
  },
  {
    kind: 'focal series',
    why: "the Route Trace's served node, filled: the inspector's one indigo series",
    selector: '.rt-node--lit .rt-dot',
    props: ['background', 'border-color'],
  },
];
/** The derivations `:root` may build from the raw accent. A custom property anywhere else that
 * carries it would launder the accent past the selector check. */
const ACCENT_DERIVATIONS = ['accent-bg', 'accent-deep', 'accent-fill-hover', 'accent-fill-pressed'];

interface AccentLeaf {
  selector: string;
  body: string;
  context: string;
}
/** Leaf rules with their at-rule context: a brace-depth scan, so a rule inside a media or
 * container query is read as itself (the `[^}]*` pattern the old check used attributed it to
 * the at-rule's prelude). */
function accentLeaves(source: string): AccentLeaf[] {
  const src = source.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: AccentLeaf[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '{') {
      const prelude = src.slice(start, i).trim();
      const close = src.indexOf('}', i);
      const nextOpen = src.indexOf('{', i + 1);
      if (prelude.startsWith('@') || (nextOpen !== -1 && nextOpen < close)) {
        stack.push(prelude);
        start = i + 1;
        continue;
      }
      for (const sel of prelude.split(','))
        out.push({
          selector: sel.trim().replace(/\s+/g, ' '),
          body: src.slice(i + 1, close),
          context: stack.join(' '),
        });
      i = close;
      start = i + 1;
    } else if (ch === '}') {
      stack.pop();
      start = i + 1;
    }
  }
  return out;
}

/** Every stylesheet use of the raw accent that no rule allows, named by selector and
 * declaration; and the selector rules that allowed something. */
function stylesheetAccent(source: string): { offenders: string[]; used: Set<AccentRule> } {
  const offenders: string[] = [];
  const used = new Set<AccentRule>();
  for (const leaf of accentLeaves(source)) {
    for (const m of leaf.body.matchAll(/(?:^|;)\s*([-\w]+)\s*:\s*([^;]+)/g)) {
      const prop = (m[1] as string).trim();
      const value = (m[2] as string).trim();
      if (!RAW_ACCENT.test(value)) continue;
      const where = `${leaf.context ? `${leaf.context} ` : ''}${leaf.selector} { ${prop}: ${value} }`;
      if (prop.startsWith('--')) {
        if (leaf.selector !== ':root' || !ACCENT_DERIVATIONS.includes(prop.slice(2)))
          offenders.push(
            `${where} — a custom property carries the raw accent only as a :root derivation`,
          );
        continue;
      }
      const rule = ACCENT_RULES.find(
        (r) =>
          r.props.includes(prop) &&
          (typeof r.selector === 'string'
            ? r.selector === leaf.selector
            : r.selector.test(leaf.selector)),
      );
      if (rule) used.add(rule);
      else offenders.push(`${where} — not an allowlisted accent use`);
    }
  }
  return { offenders, used };
}

interface InlineSite {
  kind: 'series' | 'chart' | 'identity';
  why: string;
  file: string;
  /** Exactly this many uses at this site, so a stale or a doubled site fails too. */
  count: number;
  /** Whether one use sits at this site. */
  holds: (hit: InlineHit) => boolean;
}
interface InlineHit {
  file: string;
  line: number;
  text: string;
  /** `var` for a `var(--accent)` in a string; `name` for a bare `'--accent'` (a `cssVar` read
   * or any other property lookup). */
  form: 'var' | 'name';
  /** The data-* markers on the JSX elements enclosing the use, innermost first. */
  marks: Record<string, string>[];
  /** The condition text of each conditional expression whose TRUE branch holds the use. */
  whenTrue: string[];
  /** The callee, when the use is a call's argument. */
  callee: string | null;
}

const inBrandMark = (h: InlineHit): boolean =>
  h.form === 'var' && h.marks.some((m) => 'data-brand-mark' in m);
const inFocalMeasure =
  (measure: string) =>
  (h: InlineHit): boolean =>
    h.form === 'var' &&
    h.marks.some((m) => m['data-series'] === 'focal' && m['data-measure'] === measure);

const INLINE_SITES: readonly InlineSite[] = [
  {
    kind: 'series',
    why: 'the Costs request mix: its other-priced segment and its legend square',
    file: 'pages/Costs.tsx',
    count: 2,
    holds: inFocalMeasure('request-mix'),
  },
  {
    kind: 'chart',
    why: "Chart.tsx's series 0, stroke and fill, only while accentFirst() holds",
    file: 'components/Chart.tsx',
    count: 2,
    holds: (h) =>
      h.form === 'name' && h.callee === 'cssVar' && h.whenTrue.includes('accentFirst()'),
  },
  ...['components/Sidebar.tsx', 'pages/Login.tsx', 'pages/AcceptInvite.tsx'].map(
    (file): InlineSite => ({
      kind: 'identity',
      why: "the brand mark's lit route: one node and its edge",
      file,
      count: 2,
      holds: inBrandMark,
    }),
  ),
];

/** Every raw-accent use in one component, read from its AST. */
function inlineAccentHits(file: string, source: string): InlineHit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: InlineHit[] = [];
  const marksOf = (node: ts.Node): Record<string, string>[] => {
    const out: Record<string, string>[] = [];
    for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
      const attrs = ts.isJsxElement(n)
        ? n.openingElement.attributes
        : ts.isJsxSelfClosingElement(n)
          ? n.attributes
          : null;
      if (attrs === null) continue;
      const marks: Record<string, string> = {};
      for (const a of attrs.properties) {
        if (!ts.isJsxAttribute(a)) continue;
        const name = a.name.getText(sf);
        if (!name.startsWith('data-')) continue;
        marks[name] = a.initializer && ts.isStringLiteral(a.initializer) ? a.initializer.text : '';
      }
      out.push(marks);
    }
    return out;
  };
  const whenTrueOf = (node: ts.Node): string[] => {
    const out: string[] = [];
    for (let n: ts.Node = node; n.parent; n = n.parent) {
      const p = n.parent;
      if (ts.isConditionalExpression(p) && p.whenTrue === n) out.push(p.condition.getText(sf));
    }
    return out;
  };
  const visit = (node: ts.Node): void => {
    const isText =
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node);
    if (isText) {
      const raw = node.getText(sf);
      const value = ts.isStringLiteralLike(node) ? node.text : raw;
      const form: InlineHit['form'] | null = RAW_ACCENT.test(raw)
        ? 'var'
        : value === '--accent'
          ? 'name'
          : null;
      if (form !== null) {
        const call = ts.isCallExpression(node.parent) ? node.parent : null;
        hits.push({
          file,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          text: raw,
          form,
          marks: marksOf(node),
          whenTrue: whenTrueOf(call ?? node),
          callee: call ? call.expression.getText(sf) : null,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/** Every component source (not tests, not the test helpers). */
const componentFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === 'test' ? [] : componentFiles(full);
    return /\.tsx?$/.test(full) && !/\.test\.tsx?$/.test(full) ? [full] : [];
  });

/** Every inline use no site allows, by file and line; and every site whose count is off. */
function inlineAccent(sources: readonly (readonly [string, string])[]): {
  offenders: string[];
  stale: string[];
} {
  const offenders: string[] = [];
  const found = new Map<InlineSite, number>();
  for (const [file, src] of sources) {
    for (const h of inlineAccentHits(file, src)) {
      const site = INLINE_SITES.find((s) => s.file === file && s.holds(h));
      if (site) found.set(site, (found.get(site) ?? 0) + 1);
      else
        offenders.push(
          `${file}:${String(h.line)} ${h.text} — not an allowlisted accent site (series, chart or identity)`,
        );
    }
  }
  const stale = INLINE_SITES.filter((s) => (found.get(s) ?? 0) !== s.count).map(
    (s) =>
      `${s.file} (${s.kind}: ${s.why}) expects ${String(s.count)} uses, found ${String(found.get(s) ?? 0)}`,
  );
  return { offenders, stale };
}

describe('the Indigo Budget: the raw accent appears only on allowlisted sites (task 7.1, design.md D11)', () => {
  it('every stylesheet use of the raw accent is an allowlisted selector and property', () => {
    const { offenders } = stylesheetAccent(css);
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('every named stylesheet site is still in use (a stale entry is a hole)', () => {
    const { used } = stylesheetAccent(css);
    const named = ACCENT_RULES.filter((r) => typeof r.selector === 'string');
    expect(named.filter((r) => !used.has(r)).map((r) => r.selector)).toEqual([]);
  });

  it('every inline raw-accent use sits on an allowlisted site, and each site has its count', () => {
    const sources = componentFiles(SRC).map(
      (f) => [f.slice(SRC.length + 1), readFileSync(f, 'utf8')] as const,
    );
    expect(sources.length, 'the guard reads the components').toBeGreaterThan(30);
    const { offenders, stale } = inlineAccent(sources);
    expect(offenders, offenders.join('\n')).toEqual([]);
    expect(stale, stale.join('\n')).toEqual([]);
  });

  it("the Auto routing section's band chart is drawn neutral (its one series is the Pipeline)", () => {
    const routing = readFileSync(join(SRC, 'pages/Routing.tsx'), 'utf8');
    const chart = /<Chart[\s\S]*?\/>/.exec(routing)?.[0] ?? '';
    expect(chart).toContain('accentFirst={false}');
  });

  describe('self-checks: the guard reads what it guards', () => {
    it('names a stylesheet use inside a media query, by selector and declaration', () => {
      const probe = `.btn-primary { background: var(--accent); color: var(--accent); }
        @media (max-width: 768px) { .chip { border-color: var(--accent); } }
        .x:focus-visible { outline: 2px solid var(--accent); background: var(--accent); }
        .y { color: var(--accent-deep); background: var(--accent-bg); }
        .z { --tint: var(--accent); }
        :root { --accent-bg: color-mix(in oklab, var(--accent) 9%, var(--panel)); }`;
      expect(stylesheetAccent(probe).offenders).toEqual([
        '.btn-primary { color: var(--accent) } — not an allowlisted accent use',
        '@media (max-width: 768px) .chip { border-color: var(--accent) } — not an allowlisted accent use',
        '.x:focus-visible { background: var(--accent) } — not an allowlisted accent use',
        '.z { --tint: var(--accent) } — a custom property carries the raw accent only as a :root derivation',
      ]);
    });

    it('places an inline use by the element it sits in, and ignores comments', () => {
      const probe = `export function A() {
  // style="color:var(--accent)" in a comment is prose
  return (
    <div>
      <div data-series="focal" data-measure="request-mix">
        <span style={{ background: 'var(--accent)' }} />
      </div>
      <span style="color:var(--accent)" />
      <svg data-brand-mark><circle fill="var(--accent)" /></svg>
      <svg><circle fill="var(--accent)" /></svg>
    </div>
  );
}`;
      const hits = inlineAccentHits('pages/Costs.tsx', probe);
      expect(hits.map((h) => h.line)).toEqual([6, 8, 9, 10]);
      expect(hits.map((h) => inFocalMeasure('request-mix')(h))).toEqual([
        true,
        false,
        false,
        false,
      ]);
      expect(hits.map((h) => inBrandMark(h))).toEqual([false, false, true, false]);
    });

    it('reads a cssVar("--accent") and whether accentFirst() guards it', () => {
      const probe = `const a = accentFirst() ? cssVar('--accent', '#4f5dff') : cssVar('--text', '#000');
const b = cssVar("--accent", '#4f5dff');
const c = getComputedStyle(el).getPropertyValue('--accent');`;
      const hits = inlineAccentHits('components/Chart.tsx', probe);
      expect(hits.map((h) => [h.line, h.form, h.callee, h.whenTrue])).toEqual([
        [1, 'name', 'cssVar', ['accentFirst()']],
        [2, 'name', 'cssVar', []],
        [3, 'name', 'getComputedStyle(el).getPropertyValue', []],
      ]);
      const chart = INLINE_SITES.find((s) => s.kind === 'chart');
      expect(hits.map((h) => chart?.holds(h))).toEqual([true, false, false]);
    });
  });
});

describe('--faint stays decorative-only in TSX', () => {
  // Pinned allowlist of decorative color:var(--faint) usages (glyphs & legend keys).
  // A new `color: var(--faint)` site fails here until consciously allowlisted —
  // meaningful copy/status must use a contrast-passing token (dashboard-core spec).
  const ALLOWED: Record<string, number> = {
    // The copy glyph left this list in adopt-design-tokens-v2: it carries meaning, so it
    // takes --text3 like the chevrons and close glyphs (dashboard-core contrast floors).
    // The inspector's two flow arrows between its route chips left with the chip row in
    // add-route-trace-inspector: the Route Trace draws its route with styled, aria-hidden
    // spans in styles.css, never with a glyph.
    // The ⋮⋮ drag glyph left this list in fix-tier-chain-drag-reorder: it became a real
    // reorder BUTTON, so it is an interactive control and takes --text3 (≥ 3:1), styled
    // in styles.css. Only the flow arrow remains decorative here.
    'pages/Routing.tsx': 1, // rule arrow
    // Costs left this list in replace-fallback-symbol-glyphs: the ■ legend key was a text
    // GLYPH taking a text colour, and is now a styled element taking `background`. It is
    // still decorative — it just no longer colours any text, so nothing here can regress.
  };

  const tsxFiles = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return name === 'test' ? [] : tsxFiles(full);
      return full.endsWith('.tsx') && !full.endsWith('.test.tsx') ? [full] : [];
    });

  it('every color:var(--faint) occurrence is on the decorative allowlist', () => {
    const counts: Record<string, number> = {};
    for (const file of tsxFiles(SRC)) {
      const rel = file.slice(SRC.length + 1);
      const source = readFileSync(file, 'utf8');
      // Both CSS-property usage and JS token reads (e.g. uPlot axis config) count —
      // axis strokes color tick-label TEXT, so --faint may never reach them.
      const matches = source.match(/color:\s*['"]?var\(--faint\)|cssVar\(\s*'--faint'/g);
      if (matches) counts[rel] = matches.length;
    }
    expect(counts).toEqual(ALLOWED);
  });
});

/* ── Status words are set in the -text tokens, never in the fills ─────────────────────────────
 * dashboard-core "Dashboard text and control colors meet contrast floors": status words and
 * every other meaningful text clear 4.5:1 in BOTH themes. The status FILLS (`--red`, `--amber`,
 * `--green`) are for dots, bars, borders and chip fills; as light-theme text they read 3.75–
 * 3.91:1 (red) and 2.54–2.81:1 (amber) on the canvas, a panel and their own wash. Text takes
 * `--red-text` / `--amber-text` / `--green-text`, whose pairs are held above. The token pairs
 * cannot see WHICH token a site uses, so this guard reads the sites (adopt-design-tokens-v2
 * review fix; notes/flags.md F12 item 5, option a):
 *
 * - the stylesheet: no `color` declaration takes a fill, and no custom property launders one;
 * - components, through the TypeScript AST (a comment never counts): a fill in a `color`
 *   declaration — an inline `style` string, a style-object key, either branch of a ternary
 *   under one — fails. A fill under any other property (`background`, `border-*`, `fill`,
 *   `stroke`) is an edge or a fill and passes. A fill held in a map or a helper (a status dot's
 *   colour by status) is followed to every place that names the map or helper, and each of
 *   those must be a non-text property too, so a dot helper cannot later colour a label. */
const STATUS_FILL = /var\(\s*--(?:red|amber|green)\s*[,)]/;
/** A bare fill NAME, the form a `cssVar('--red', …)` canvas read would take. */
const STATUS_FILL_NAME = /^--(?:red|amber|green)$/;
/** Properties that draw text in a fill's colour. Every other property is an edge or a fill. */
const TEXT_PROPS = new Set(['color', '-webkit-text-fill-color']);

function stylesheetStatusText(source: string): string[] {
  const out: string[] = [];
  for (const leaf of accentLeaves(source)) {
    for (const m of leaf.body.matchAll(/(?:^|;)\s*([-\w]+)\s*:\s*([^;]+)/g)) {
      const prop = (m[1] as string).trim();
      const value = (m[2] as string).trim();
      if (!STATUS_FILL.test(value)) continue;
      const where = `${leaf.context ? `${leaf.context} ` : ''}${leaf.selector} { ${prop}: ${value} }`;
      if (prop.startsWith('--'))
        out.push(`${where} — a custom property would carry a status fill past this guard`);
      else if (TEXT_PROPS.has(prop)) out.push(`${where} — text takes the -text token`);
    }
  }
  return out;
}

/** The CSS property a string literal is the value of, or null when it is held indirectly. */
function propertyOf(node: ts.Node, sf: ts.SourceFile): string | null {
  for (let n: ts.Node = node; n.parent; n = n.parent) {
    const p = n.parent;
    if (
      ts.isConditionalExpression(p) ||
      ts.isParenthesizedExpression(p) ||
      ts.isBinaryExpression(p) ||
      ts.isTemplateSpan(p) ||
      ts.isTemplateExpression(p) ||
      ts.isAsExpression(p)
    )
      continue;
    if (ts.isPropertyAssignment(p) && p.initializer === n) {
      const name = p.name;
      return ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText(sf);
    }
    if (ts.isJsxAttribute(p)) return p.name.getText(sf);
    if (ts.isJsxExpression(p)) continue;
    return null;
  }
  return null;
}

/** The name a value is declared under (`const STATUS_DOT = {…}`, `function statusColor`), so
 * an indirect fill can be followed to where that name is used. */
function declaredName(node: ts.Node): string | null {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) return n.name.text;
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
  }
  return null;
}

/** Every text use of a status fill in one component, by line, with why. */
function inlineStatusText(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const line = (n: ts.Node): string =>
    `${file}:${String(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1)}`;
  const uses = (name: string): ts.Identifier[] => {
    const found: ts.Identifier[] = [];
    const walk = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && n.text === name) {
        const p = n.parent;
        const isDecl = (ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p)) && p.name === n;
        if (!isDecl) found.push(n);
      }
      ts.forEachChild(n, walk);
    };
    walk(sf);
    return found;
  };
  /** Follow a held fill to every use of its holder; each must land on a non-text property. */
  const follow = (holder: string, depth: number, origin: string): void => {
    const refs = uses(holder);
    if (refs.length === 0) out.push(`${origin} — held in ${holder}, which nothing uses`);
    for (const ref of refs) {
      // `STATUS_DOT[s]`, `dot()`, `statusColor(job())`: climb to the expression the value is.
      let expr: ts.Node = ref;
      while (
        ts.isPropertyAccessExpression(expr.parent) ||
        ts.isElementAccessExpression(expr.parent) ||
        (ts.isCallExpression(expr.parent) && expr.parent.expression === expr) ||
        ts.isNonNullExpression(expr.parent)
      )
        expr = expr.parent;
      const prop = propertyOf(expr, sf);
      if (prop !== null) {
        if (TEXT_PROPS.has(prop))
          out.push(`${origin} — reaches \`${prop}\` through ${holder} at ${line(ref)}`);
        continue;
      }
      const next = declaredName(expr);
      if (next !== null && next !== holder && depth < 3) follow(next, depth + 1, origin);
      else out.push(`${origin} — reaches ${holder} at ${line(ref)}, which this guard cannot place`);
    }
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      const raw = node.getText(sf);
      const value = ts.isStringLiteralLike(node) ? node.text : raw;
      const origin = `${line(node)} ${raw}`;
      if (STATUS_FILL_NAME.test(value)) {
        out.push(`${origin} — a status fill read by name (a canvas colour) is not allowed`);
      } else if (STATUS_FILL.test(value)) {
        // An inline style string: each declaration speaks for itself.
        const decls = [...value.matchAll(/(?:^|;)\s*([-\w]+)\s*:\s*([^;]+)/g)];
        if (decls.length > 0 && decls.some((d) => STATUS_FILL.test(d[2] as string))) {
          for (const d of decls)
            if (STATUS_FILL.test(d[2] as string) && TEXT_PROPS.has((d[1] as string).trim()))
              out.push(`${origin} — text takes the -text token`);
        } else {
          const prop = propertyOf(node, sf);
          if (prop !== null) {
            if (TEXT_PROPS.has(prop)) out.push(`${origin} — text takes the -text token`);
          } else {
            const holder = declaredName(node);
            if (holder === null) out.push(`${origin} — held where this guard cannot place it`);
            else follow(holder, 0, origin);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

describe('status words are set in the -text tokens, never in the status fills', () => {
  describe('each -text token clears the text floor on the neutral surfaces (≥ 4.5:1)', () => {
    floors(pairs(['red-text', 'amber-text', 'green-text'], [...SURFACE_TOKENS, 'hover'], 4.5));
  });

  it('no stylesheet rule sets text in --red, --amber or --green', () => {
    const offenders = stylesheetStatusText(css);
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('no component sets text in --red, --amber or --green, directly or through a helper', () => {
    const sources = componentFiles(SRC).map(
      (f) => [f.slice(SRC.length + 1), readFileSync(f, 'utf8')] as const,
    );
    expect(sources.length, 'the guard reads the components').toBeGreaterThan(30);
    const offenders = sources.flatMap(([file, src]) => inlineStatusText(file, src));
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  describe('self-checks: the guard reads what it guards', () => {
    it('names a stylesheet text use, inside a media query too, and passes edges and fills', () => {
      const probe = `.a { color: var(--red); }
        @media (max-width: 768px) { .b:hover { color: var(--amber); } }
        .c { border-color: var(--red); background: var(--green); color: var(--red-text); }
        .d { --x: var(--amber); }`;
      expect(stylesheetStatusText(probe)).toEqual([
        '.a { color: var(--red) } — text takes the -text token',
        '@media (max-width: 768px) .b:hover { color: var(--amber) } — text takes the -text token',
        '.d { --x: var(--amber) } — a custom property would carry a status fill past this guard',
      ]);
    });

    it('places a fill by its property, through ternaries, and follows a helper to its uses', () => {
      const probe = `const DOT = { ok: 'var(--green)', bad: 'var(--red)' };
const dot = (s: string): string => DOT[s] ?? 'var(--text3)';
function tone(t: string): string { return t === 'bad' ? 'var(--red)' : 'var(--text3)'; }
export function A(props: { s: string }) {
  // style="color:var(--red)" in a comment is prose
  return (
    <div>
      <span style={{ background: dot(props.s) }} />
      <span style={{ color: tone(props.s) }} />
      <span style="width:6px;background:var(--green)" />
      <span style="color:var(--amber);margin:0" />
      <span style={{ color: props.s === 'x' ? 'var(--text2)' : 'var(--red)' }} />
      <span style={{ background: props.s ? 'var(--green)' : 'var(--red)' }} />
    </div>
  );
}`;
      expect(inlineStatusText('pages/A.tsx', probe)).toEqual([
        "pages/A.tsx:3 'var(--red)' — reaches `color` through tone at pages/A.tsx:9",
        'pages/A.tsx:11 "color:var(--amber);margin:0" — text takes the -text token',
        "pages/A.tsx:12 'var(--red)' — text takes the -text token",
      ]);
    });
  });
});

/* ── Series tokens are spent only on a chart's data series and its key swatches ──────────────
 * dashboard-core "Chart data series may use a categorical palette" (add-model-stack-chart design
 * D6, D10; tasks 3.2 and 3.4). A `--series-*` token (the three hues, the neutral `Other`, and
 * their 10% band tints) colours a chart's DATA SERIES and the swatch in its text key, and nothing
 * else: never a row, tag, chip, icon, card, bar or status. The token pairs cannot see WHICH rule
 * or component uses one, so this guard reads the sites, in both forms a use can take:
 *
 * - `var(--series-…)` in the stylesheet or in a component string: allowed only where named
 *   below, each by selector AND property, with an exact count, so a stale or a doubled site fails;
 * - a bare `'--series-…'` name, the form a `cssVar` canvas read takes, read through the
 *   TypeScript AST (a comment never counts): allowed only as one of Chart.tsx's eight reads
 *   (four strokes and four tints), by file and callee, with an exact count.
 *
 * A custom property elsewhere would launder a token past the guard, so the only custom
 * properties that may carry one are the four `:root` tint derivations. */
const SERIES_VAR = /var\(\s*--series-/;
const SERIES_SLOTS = ['1', '2', '3', 'other'] as const;

interface SeriesRule {
  why: string;
  /** A selector, matched exactly. */
  selector: string;
  props: readonly string[];
  /** The one token the rule may name: a swatch is its own slot's colour and no other's. */
  value: string;
  /** Exactly this many uses at this rule, so a stale or a doubled rule fails too. */
  count: number;
}
/** The stylesheet rules that may name a series token (besides the `:root` tint derivations). */
const SWATCH_RULES: readonly SeriesRule[] = SERIES_SLOTS.map((slot): SeriesRule => ({
  why: `the key's swatch for slot ${slot}: a decorative square beside a series name`,
  selector: `.ms-swatch[data-slot='${slot}']`,
  props: ['background'],
  value: `var(--series-${slot})`,
  count: 1,
}));

/** The Live page's bars (add-live-concurrency-view task 5.1): a bar is a chart data mark, so it
 * may spend its provider's slot, in three places only: the tint behind it, the 2px underline
 * that names its colour, and the hatch that marks the wait for a first token. Each is its own
 * selector so the count is exact; no custom property carries one. The density strip spends
 * Other's tint as its area fill. */
const LIVE_BAR_RULES: readonly SeriesRule[] = SERIES_SLOTS.flatMap((slot): SeriesRule[] => [
  {
    why: `a Live bar's tint, slot ${slot}`,
    selector: `.rs-live-bar[data-series='${slot}']`,
    props: ['background'],
    value: `var(--series-${slot}-bg)`,
    count: 1,
  },
  {
    why: `a Live bar's underline, slot ${slot}`,
    selector: `.rs-live-bar[data-series='${slot}'] .rs-live-edge`,
    props: ['background'],
    value: `var(--series-${slot})`,
    count: 1,
  },
  {
    why: `a Live bar's wait-for-first-token hatch, slot ${slot}`,
    selector: `.rs-live-bar[data-series='${slot}'] .rs-live-hatch`,
    props: ['background'],
    value: `repeating-linear-gradient(135deg, var(--series-${slot}) 0 2px, transparent 2px 6px)`,
    count: 1,
  },
]);
const LIVE_DENSITY_RULE: SeriesRule = {
  why: "the density strip's area under the requests not drawn as bars",
  selector: '.rs-live-density path',
  props: ['fill'],
  value: 'var(--series-other-bg)',
  count: 1,
};

/** Every stylesheet rule that may name a series token (besides the `:root` tint derivations). */
const SERIES_RULES: readonly SeriesRule[] = [...SWATCH_RULES, ...LIVE_BAR_RULES, LIVE_DENSITY_RULE];

/** `--series-N-bg` is the 10% mix of ITS OWN stroke into the panel, and nothing else. */
const tintDerivation = (slot: string): string =>
  `color-mix(in oklab, var(--series-${slot}) 10%, var(--panel))`;

/** Every stylesheet use of a series token that no rule allows, named by selector and
 * declaration; and how many uses each allowed site had. */
function stylesheetSeries(source: string): { offenders: string[]; counts: Map<string, number> } {
  const offenders: string[] = [];
  const counts = new Map<string, number>();
  const bump = (key: string): void => {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };
  for (const leaf of accentLeaves(source)) {
    for (const m of leaf.body.matchAll(/(?:^|;)\s*([-\w]+)\s*:\s*([^;]+)/g)) {
      const prop = (m[1] as string).trim();
      const value = (m[2] as string).replace(/\s+/g, ' ').trim();
      if (!SERIES_VAR.test(value)) continue;
      const where = `${leaf.context ? `${leaf.context} ` : ''}${leaf.selector} { ${prop}: ${value} }`;
      if (prop.startsWith('--')) {
        const slot = SERIES_SLOTS.find((s) => prop === `--series-${s}-bg`);
        if (
          leaf.selector === ':root' &&
          leaf.context === '' &&
          slot &&
          value === tintDerivation(slot)
        )
          bump(':root tints');
        else
          offenders.push(
            `${where} — a custom property carries a series token only as its own :root tint derivation`,
          );
        continue;
      }
      const rule = SERIES_RULES.find(
        (r) => r.selector === leaf.selector && r.props.includes(prop) && r.value === value,
      );
      if (rule && leaf.context === '') bump(rule.selector);
      else offenders.push(`${where} — not a chart data series or key swatch rule`);
    }
  }
  return { offenders, counts };
}

interface SeriesHit {
  file: string;
  line: number;
  text: string;
  /** `var` for `var(--series-…)` in a string; `name` for a bare `'--series-…'`. */
  form: 'var' | 'name';
  /** The callee, when the use is a call's argument. */
  callee: string | null;
}

/** Every series-token use in one component, read from its AST. */
function inlineSeriesHits(file: string, source: string): SeriesHit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const hits: SeriesHit[] = [];
  const visit = (node: ts.Node): void => {
    const isText =
      ts.isStringLiteralLike(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isJsxText(node);
    if (isText) {
      const raw = node.getText(sf);
      // The cooked text, so a template's `--series-` head reads as a name, backtick or not.
      const value = (node as ts.LiteralLikeNode).text;
      const form: SeriesHit['form'] | null = SERIES_VAR.test(raw)
        ? 'var'
        : value.startsWith('--series-')
          ? 'name'
          : null;
      if (form !== null) {
        const call = ts.isCallExpression(node.parent) ? node.parent : null;
        hits.push({
          file,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
          text: raw,
          form,
          callee: call ? call.expression.getText(sf) : null,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

interface SeriesSite {
  why: string;
  file: string;
  count: number;
  holds: (hit: SeriesHit) => boolean;
}
const SERIES_SITES: readonly SeriesSite[] = [
  {
    why: "Chart.tsx's stack mode: each slot's stroke and band tint, read through cssVar",
    file: 'components/Chart.tsx',
    count: 8,
    holds: (h) => h.form === 'name' && h.callee === 'cssVar',
  },
];

/** Every inline use no site allows, by file and line; and every site whose count is off. */
function inlineSeries(sources: readonly (readonly [string, string])[]): {
  offenders: string[];
  stale: string[];
} {
  const offenders: string[] = [];
  const found = new Map<SeriesSite, number>();
  for (const [file, src] of sources) {
    for (const h of inlineSeriesHits(file, src)) {
      const site = SERIES_SITES.find((s) => s.file === file && s.holds(h));
      if (site) found.set(site, (found.get(site) ?? 0) + 1);
      else
        offenders.push(
          `${file}:${String(h.line)} ${h.text} — not a chart data series or key swatch site`,
        );
    }
  }
  const stale = SERIES_SITES.filter((s) => (found.get(s) ?? 0) !== s.count).map(
    (s) =>
      `${s.file} (${s.why}) expects ${String(s.count)} uses, found ${String(found.get(s) ?? 0)}`,
  );
  return { offenders, stale };
}

describe('series tokens are spent only on chart data series and their key swatches (tasks 3.2, 3.4)', () => {
  it('every stylesheet use of a series token is an allowlisted rule, with its exact count', () => {
    const { offenders, counts } = stylesheetSeries(css);
    expect(offenders, offenders.join('\n')).toEqual([]);
    // The four band tints derive from their own stroke in :root, once each.
    expect(counts.get(':root tints'), 'the :root tint derivations').toBe(SERIES_SLOTS.length);
    for (const rule of SERIES_RULES)
      expect(counts.get(rule.selector) ?? 0, `${rule.selector} (${rule.why})`).toBe(rule.count);
  });

  it('every inline use sits on an allowlisted site, and each site has its exact count', () => {
    const sources = componentFiles(SRC).map(
      (f) => [f.slice(SRC.length + 1), readFileSync(f, 'utf8')] as const,
    );
    expect(sources.length, 'the guard reads the components').toBeGreaterThan(30);
    const { offenders, stale } = inlineSeries(sources);
    expect(offenders, offenders.join('\n')).toEqual([]);
    expect(stale, stale.join('\n')).toEqual([]);
  });

  describe('self-checks: the guard reads what it guards', () => {
    it('names a stylesheet use outside the allowed rules, in a media query too, and any launder', () => {
      const probe = `.row { color: var(--series-1); }
        @media (max-width: 768px) { .chip { border-color: var(--series-2-bg); } }
        .tag { --mine: var(--series-3); }
        :root { --series-1-bg: color-mix(in oklab, var(--series-1) 10%, var(--panel)); }
        :root { --series-2-bg: color-mix(in oklab, var(--series-1) 10%, var(--panel)); }
        [data-theme='dark'] { --series-3-bg: color-mix(in oklab, var(--series-3) 10%, var(--panel)); }`;
      const { offenders, counts } = stylesheetSeries(probe);
      expect(offenders).toEqual([
        '.row { color: var(--series-1) } — not a chart data series or key swatch rule',
        '@media (max-width: 768px) .chip { border-color: var(--series-2-bg) } — not a chart data series or key swatch rule',
        '.tag { --mine: var(--series-3) } — a custom property carries a series token only as its own :root tint derivation',
        ':root { --series-2-bg: color-mix(in oklab, var(--series-1) 10%, var(--panel)) } — a custom property carries a series token only as its own :root tint derivation',
        "[data-theme='dark'] { --series-3-bg: color-mix(in oklab, var(--series-3) 10%, var(--panel)) } — a custom property carries a series token only as its own :root tint derivation",
      ]);
      expect(counts.get(':root tints')).toBe(1);
    });

    it('admits each key swatch rule by selector, property and its own slot token, and only that', () => {
      const probe = `.ms-swatch[data-slot='1'] { background: var(--series-1); }
        @media (max-width: 768px) { .ms-swatch[data-slot='2'] { background: var(--series-2); } }
        .ms-swatch[data-slot='3'] { border-color: var(--series-3); }
        .ms-swatch[data-slot='other'] { background: var(--series-1); }
        .swatch[data-slot='1'] { background: var(--series-1); }`;
      const { offenders, counts } = stylesheetSeries(probe);
      expect(counts.get(".ms-swatch[data-slot='1']")).toBe(1);
      expect(offenders).toEqual([
        "@media (max-width: 768px) .ms-swatch[data-slot='2'] { background: var(--series-2) } — not a chart data series or key swatch rule",
        ".ms-swatch[data-slot='3'] { border-color: var(--series-3) } — not a chart data series or key swatch rule",
        ".ms-swatch[data-slot='other'] { background: var(--series-1) } — not a chart data series or key swatch rule",
        ".swatch[data-slot='1'] { background: var(--series-1) } — not a chart data series or key swatch rule",
      ]);
    });

    it('reads a cssVar name and a var() string, and names an unlisted file and line', () => {
      const probe = `const a = cssVar('--series-1', '#000');
const b = \`--series-\${slot}\`;
const c = { color: 'var(--series-2)' };
// cssVar('--series-1') in a comment is prose
export const D = <span style="color:var(--series-3)" />;`;
      const hits = inlineSeriesHits('components/Other.tsx', probe);
      expect(hits.map((h) => [h.line, h.form, h.callee])).toEqual([
        [1, 'name', 'cssVar'],
        [2, 'name', null],
        [3, 'var', null],
        [5, 'var', null],
      ]);
      const { offenders, stale } = inlineSeries([['components/Other.tsx', probe]]);
      const why = '— not a chart data series or key swatch site';
      expect(offenders).toEqual([
        `components/Other.tsx:1 '--series-1' ${why}`,
        `components/Other.tsx:2 \`--series-\${ ${why}`,
        `components/Other.tsx:3 'var(--series-2)' ${why}`,
        `components/Other.tsx:5 "color:var(--series-3)" ${why}`,
      ]);
      expect(stale, 'a missing Chart.tsx is a stale site').toHaveLength(SERIES_SITES.length);
    });

    it('fails a read of a series token in a file no site lists, naming the file and line', () => {
      const chart = readFileSync(join(SRC, 'components/Chart.tsx'), 'utf8');
      const { offenders } = inlineSeries([
        ['components/Chart.tsx', chart],
        ['components/Stray.tsx', "export const s = cssVar('--series-1', '#1f8ed3');\n"],
      ]);
      expect(offenders).toEqual([
        "components/Stray.tsx:1 '--series-1' — not a chart data series or key swatch site",
      ]);
    });

    it('fails a doubled or a missing read in Chart.tsx by its count', () => {
      const chart = readFileSync(join(SRC, 'components/Chart.tsx'), 'utf8');
      const doubled = `${chart}\nexport const extra = cssVar('--series-2', '#6c3c9a');\n`;
      expect(inlineSeries([['components/Chart.tsx', doubled]]).stale).toEqual([
        "components/Chart.tsx (Chart.tsx's stack mode: each slot's stroke and band tint, read through cssVar) expects 8 uses, found 9",
      ]);
      expect(inlineSeries([['components/Chart.tsx', 'export {};']]).stale).toHaveLength(1);
    });
  });
});

describe('the visible-focus indicator survives (README: "all enforced by regression test suites")', () => {
  // The README's accessibility bullet lists visible focus among the properties "enforced by
  // regression test suites" — and until this test, it was the one item on that list nothing
  // enforced: keyboard/dialog semantics have a11y.test.tsx, contrast and reduced-motion have
  // their suites here, but the focus ring existed only as an unguarded CSS rule. A refactor
  // deleting it would have shipped with every suite green.
  it('declares a global :focus-visible outline that is real, not none', () => {
    const block = /:focus-visible\s*\{([^}]*)\}/.exec(css);
    expect(block, 'the global :focus-visible rule left styles.css').not.toBeNull();
    const body = block![1]!;
    expect(body).toMatch(/outline:\s*(?!none)/);
    // 2px solid accent with offset — the shape locked when the rule was written. Width and
    // offset are asserted as minimums of visibility, not exact pixels, so a deliberate
    // restyle can move them without touching this test's reason to exist.
    expect(body, 'outline thinner than visible').toMatch(/outline:\s*[2-9](\d)?px/);
    expect(body, 'outline-offset removed').toMatch(/outline-offset:/);
  });

  it('never suppresses the outline on a focus-visible selector', () => {
    // `outline: none` on :focus-visible is the classic accessibility regression — allowed
    // nowhere. (Plain `outline: none` with a replacement style is a different pattern and is
    // judged by the contrast suites, not here.)
    for (const m of css.matchAll(/([^{}]+)\{([^}]*outline:\s*none[^}]*)\}/g)) {
      expect(m[1], 'a :focus-visible selector suppresses its outline').not.toContain(
        ':focus-visible',
      );
    }
  });
});

/* ── Browser-drawn surfaces follow the theme (adopt-design-tokens-v2 task 11.3, D9) ──────────
 * dashboard-core "Browser-drawn surfaces follow the theme". Each declaration is read from the
 * shipped stylesheet and held in BOTH theme blocks: `color-scheme` is declared per block (never
 * `light dark` on the root, which would give a user who chose light on a dark OS dark native
 * widgets); every other declaration is made once, the dark block does not override it, and the
 * tokens it draws resolve — and clear their floor — in each theme. */
describe('browser-drawn surfaces follow the theme (task 11.3)', () => {
  /** The first top-level declaration of `prop` on exactly `selector`. */
  const decl = (selector: string, prop: string): string | undefined => {
    for (const leaf of accentLeaves(css)) {
      if (leaf.selector !== selector || leaf.context !== '') continue;
      const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(leaf.body);
      if (m) return (m[1] as string).trim();
    }
    return undefined;
  };
  const DARK = "[data-theme='dark']";

  it('each theme block declares its own color-scheme, never `light dark`', () => {
    expect(decl(':root', 'color-scheme'), ':root').toBe('light');
    expect(decl(DARK, 'color-scheme'), DARK).toBe('dark');
  });

  it('the dark block overrides none of the shared surface declarations', () => {
    for (const prop of ['accent-color', 'caret-color', 'scrollbar-color', 'scrollbar-width'])
      expect(decl(DARK, prop), `${DARK} ${prop}`).toBeUndefined();
  });

  for (const [themeName, vars] of Object.entries(THEMES)) {
    it(`${themeName}: a checked checkbox or radio and the caret take the accent`, () => {
      expect(decl(':root', 'accent-color')).toBe('var(--accent)');
      expect(decl(':root', 'caret-color')).toBe('var(--accent)');
      expect(color(vars, 'accent', `${themeName} --accent`)).toBe('#4f5dff');
    });

    it(`${themeName}: selected text is Ink on the Indigo Wash (≥ 4.5:1)`, () => {
      expect(decl('::selection', 'background')).toBe('var(--accent-bg)');
      expect(decl('::selection', 'color')).toBe('var(--text)');
      const label = `${themeName} ::selection --text/--accent-bg`;
      const r = ratio(color(vars, 'text', label), color(vars, 'accent-bg', label), label);
      expect(r, `${label} = ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
    });

    it(`${themeName}: a scrolling pane draws a thin Control Edge thumb on a transparent track`, () => {
      expect(decl('*', 'scrollbar-width')).toBe('thin');
      expect(decl('*', 'scrollbar-color')).toBe('var(--border-control) transparent');
      // The thumb is a control boundary on the surfaces a pane can be.
      for (const surface of ['bg', 'panel']) {
        const label = `${themeName} scrollbar thumb --border-control/--${surface}`;
        const r = ratio(color(vars, 'border-control', label), color(vars, surface, label), label);
        expect(r, `${label} = ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
      }
    });

    it(`${themeName}: links are Deep Ink, underlined on hover and focus with a 2px offset, and always inside prose`, () => {
      expect(decl('a', 'color')).toBe('var(--accent-deep)');
      expect(decl('a', 'text-decoration')).toBe('none');
      expect(decl('a', 'text-underline-offset')).toBe('2px');
      expect(decl('.link-accent', 'text-underline-offset')).toBe('2px');
      for (const sel of [
        'a:hover',
        'a:focus-visible',
        '.link-accent:hover',
        '.link-accent:focus-visible',
      ])
        expect(decl(sel, 'text-decoration'), sel).toBe('underline');
      for (const sel of ['.prose a', '.prose .link-accent'])
        expect(decl(sel, 'text-decoration'), `${sel} is underlined at rest`).toBe('underline');
      for (const surface of ['bg', 'panel']) {
        const label = `${themeName} link --accent-deep/--${surface}`;
        const r = ratio(color(vars, 'accent-deep', label), color(vars, surface, label), label);
        expect(r, `${label} = ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
    });
  }

  it('the one sentence that holds a link is marked as prose', () => {
    // Setup's "…any time under Routing." is the app's only link set inside body text.
    const setup = readFileSync(join(SRC, 'pages/Setup.tsx'), 'utf8');
    expect(setup).toMatch(/class="t-caption prose"[^>]*>\s*Tune tiers/);
  });
});
