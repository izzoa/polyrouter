/** Responsive layout, measured in a real browser (group 8).
 *
 * The unit suites assert DECLARATIONS because happy-dom performs no layout. These assert
 * the actual rendered result: that no page overflows its root at any locked viewport, that
 * in-flow content stays inside its pane, that hit targets meet their floor, and that every
 * destination stays reachable at phone width.
 *
 * The fixture (`src/browserHarness.tsx`) mounts the real App against `FakeApiClient` with
 * adversarial content — a 26-character model id, a 50-character email — because short
 * placeholder data would make every overflow assertion pass for the wrong reason.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertBetween, assertWithin } from './geometry-contract';
import { expect, test, type Page } from '@playwright/test';

/** The locked verification matrix (STYLESEED.md § Responsive). Dimensions, not widths:
 * a short viewport is what proves the account menu stays reachable. */
const MATRIX = [
  { name: '320x568', width: 320, height: 568 }, // WCAG 2.2 reflow reference width
  { name: '390x844', width: 390, height: 844 },
  { name: '768x1024', width: 768, height: 1024 },
  { name: '1025x768', width: 1025, height: 768 },
  { name: '1440x900', width: 1440, height: 900 },
] as const;

const PAGES = [
  'overview',
  'requests',
  // The widest table in the app (ten columns). It joins the all-page sweeps rather than
  // getting a bespoke overflow test, because the sweeps are the ones that would actually
  // catch a tenth column shipping without a reflow.
  'batches',
  'costs',
  'agents',
  'providers',
  'routing',
  'limits',
  'settings',
  'users',
  'setup',
] as const;

async function open(page: Page, hash = '', query = ''): Promise<void> {
  await page.goto(`/browser-harness.html${query}${hash}`);
  await page.waitForSelector('html[data-harness-ready="true"]');
  await page.waitForSelector('[data-pane="sidebar"]');
}

/** Open the inspector on the first request row and read its Previous / Next boxes
 * (add-docked-inspector task 4.3), once the presentation's entrance has finished. */
async function inspectorStepBoxes(
  page: Page,
): Promise<{ label: string | null; width: number; height: number }[]> {
  await open(page, '#/requests');
  await page.locator('button.req-row').first().click();
  await page.locator('#inspector-drawer .rs-inspector-step').first().waitFor({ state: 'visible' });
  await page.evaluate(() =>
    Promise.all(
      (document.getElementById('inspector-drawer')?.getAnimations() ?? []).map((a) => a.finished),
    ),
  );
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('#inspector-drawer .rs-inspector-step')].map(
      (el) => {
        const r = el.getBoundingClientRect();
        return { label: el.getAttribute('aria-label'), width: r.width, height: r.height };
      },
    ),
  );
}

/** The Routing page's two tabs (redesign-auto-routing-pipeline D1–D3), in the order the
 * tab control offers them. */
const ROUTING_TABS = ['Tiers & headers', 'Auto routing'] as const;
type RoutingTab = (typeof ROUTING_TABS)[number];

/** The five stages with a detail — every stage except Confident band, which links to the
 * Targets matrix instead (D8). */
const EXPANDABLE_STAGES = ['Classify', 'Workload claim', 'Semantic', 'Cascade', 'Default'] as const;
type StageName = (typeof EXPANDABLE_STAGES)[number];

/** Switch the Routing page to a tab. Each tab MOUNTS AND UNMOUNTS with the switch (D4),
 * so a test asserting on Auto routing content must switch first — otherwise it fails as
 * a `waitForSelector` TIMEOUT on an element that is simply not in the DOM, which reads
 * like flake and is not. Scoped to the tab control's own group, so it can never hit the
 * range selector, which is the same `Segmented` control. */
async function openRoutingSection(page: Page, label: RoutingTab): Promise<void> {
  const seg = page
    .locator('[data-testid="routing-sections"] .rs-seg')
    .filter({ hasText: new RegExp(`^${label}$`) });
  await seg.waitFor({ state: 'visible' });
  await seg.click();
  await expect(seg, `Routing tab "${label}" did not become active`).toHaveAttribute(
    'aria-pressed',
    'true',
  );
}

/** Open one stage's detail on the Auto routing tab and wait for it to render. Stages
 * start collapsed and their details mount only when opened, so a test reading a
 * detail's content must expand it first. */
async function expandStage(page: Page, name: StageName): Promise<void> {
  const btn = page.locator(`button.ar-expander[aria-label="${name} details"]`);
  await btn.waitFor({ state: 'visible' });
  await btn.click();
  const back = page.getByRole('button', { name: 'Back to pipeline' });
  if (await back.isVisible()) {
    await expect(page.getByTestId('stage-detail')).toBeVisible();
    return;
  }
  await expect(btn, `stage "${name}" was not selected`).toHaveAttribute('aria-pressed', 'true');
  const id = await btn.getAttribute('aria-controls');
  expect(id, `stage "${name}" names no detail`).not.toBeNull();
  await page.locator(`[id="${id ?? ''}"]`).waitFor({ state: 'visible' });
}

/** The Batches page on `?operating=1` once the held read and the summary have landed: the held
 * band lists its entries, the wait card its rows and the cost card its figures. A sweep that
 * measured the skeletons would pass for the wrong reason. */
async function waitForOperatingView(page: Page): Promise<void> {
  await page.waitForSelector('[data-testid="bridge-held"] .rs-bridge-entry');
  await page.waitForSelector('[data-testid="bridge-wait-row"]');
  await page.waitForSelector('[data-testid="bridge-cost"] .rs-cost-figures');
}

/** Every distinct rendered state of a page that the all-page sweeps must measure.
 * Only `routing` has more than one: its tabs (redesign-auto-routing-pipeline) unmount
 * whichever one is not shown, and Auto routing's stage details mount only when opened.
 * A sweep that measured only what `goto` paints would silently shrink to Tiers &
 * headers — no pipeline, no stage detail, no Targets matrix — which is exactly the
 * failure the comfort-target sweep exists to prevent. So every tab is visited, and on
 * Auto routing every stage is expanded. Yields a label per state, with the page
 * already switched to it. */
async function* pageStates(page: Page, name: string): AsyncGenerator<string> {
  // Routing runs on `?semantic=1` (split-auto-routing-readout-setup): the semantic layer
  // effective, so its Semantic learning drawer can open and be measured too. Batches runs on
  // `?operating=1` (add-bridge-dashboard task 12.1): the bridge's held band, Wait by entry card,
  // cost card, origin and range controls and its bridged rows, a superset of the default
  // fixture's rows, so every sweep below measures the operating view at every width.
  const query = name === 'routing' ? '?semantic=1' : name === 'batches' ? '?operating=1' : '';
  await page.goto(`/browser-harness.html${query}#/${name}`);
  await page.waitForSelector('html[data-harness-ready="true"]');
  // The two bridge reads land after the page does: sweep the settled surfaces, not skeletons.
  if (name === 'batches') await waitForOperatingView(page);
  const sections: string[] = await page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="routing-sections"] .rs-seg')].map((b) =>
      (b.textContent ?? '').trim(),
    ),
  );
  if (name !== 'routing') {
    expect(sections, `${name} unexpectedly renders the Routing tab control`).toEqual([]);
    yield name;
    return;
  }
  // Not a silent fallback: if the tab control's testid or labels change, the sweeps
  // would quietly go back to measuring the landing tab alone and still report green —
  // the exact vacuous pass this generator exists to prevent.
  expect(sections, 'the Routing tab control does not offer both tabs').toEqual([...ROUTING_TABS]);
  for (const label of ROUTING_TABS) {
    await openRoutingSection(page, label);
    yield `${name}/${label}`;
    if (label !== 'Auto routing') continue;
    await expect(page.locator('button.ar-expander')).toHaveCount(EXPANDABLE_STAGES.length);
    for (const stage of EXPANDABLE_STAGES) {
      await expandStage(page, stage);
      await expect(page.locator('[data-testid="detail-loading"]')).toHaveCount(0);
      yield `${name}/${label}/${stage}`;
      const back = page.getByRole('button', { name: 'Back to pipeline' });
      if (await back.isVisible()) await back.click();
    }
    await page.getByRole('button', { name: 'Targets', exact: true }).first().click();
    yield `${name}/${label}/Targets`;
    await page.getByRole('button', { name: 'Layers', exact: true }).click();
    yield `${name}/${label}/Layers`;
    // The tuning drawers mount only when opened — measure each, then close it.
    for (const drawer of ['calibration', 'learning'] as const) {
      await page.locator(`[data-testid="tuning-entry"][data-tuning="${drawer}"]`).click();
      await page
        .locator(`[data-testid="tuning-drawer"][data-tuning="${drawer}"]`)
        .waitFor({ state: 'visible' });
      await page.waitForTimeout(250); // the entrance transform, as the overlay suites wait
      yield `${name}/${label}/drawer:${drawer}`;
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-testid="tuning-drawer"]')).toHaveCount(0);
    }
  }
}

for (const vp of MATRIX) {
  test.describe(`viewport ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('no page overflows the document horizontally', async ({ page }) => {
      await open(page);
      for (const name of PAGES) {
        for await (const state of pageStates(page, name)) {
          const overflow = await page.evaluate(() => ({
            scrollWidth: document.documentElement.scrollWidth,
            clientWidth: document.documentElement.clientWidth,
          }));
          expect(
            overflow.scrollWidth,
            `${state} overflows at ${vp.name} (${String(overflow.scrollWidth)} > ${String(overflow.clientWidth)})`,
          ).toBeLessThanOrEqual(overflow.clientWidth + 1);
        }
      }
    });

    test('in-flow content stays inside its pane, on every page', async ({ page }) => {
      for (const name of PAGES) {
        for await (const state of pageStates(page, name)) {
          const escapes = await page.evaluate(() => {
            const pane = document.querySelector('[data-pane="content"]');
            if (!pane) return ['no content pane'];
            const bounds = pane.getBoundingClientRect();
            const out: string[] = [];
            for (const el of pane.querySelectorAll('*')) {
              const s = getComputedStyle(el);
              if (s.position === 'fixed' || s.position === 'absolute') continue;
              const r = el.getBoundingClientRect();
              if (r.width === 0) continue;
              if (r.right > bounds.right + 1) {
                const cls = el.className.toString().trim();
                const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
                out.push(
                  `${el.tagName}${cls ? '.' + cls.split(/\s+/).join('.') : ''}` +
                    ` over=${String(Math.round(r.right - bounds.right))}px text="${text}"`,
                );
              }
            }
            return out.slice(0, 5);
          });
          expect(escapes, `content escaping its pane on ${state} at ${vp.name}`).toEqual([]);
        }
      }
    });
  });
}

test.describe('phone width', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('every destination is reachable in one of the two rail states', async ({ page }) => {
    await open(page);
    const toggle = page.locator('.rs-nav-toggle');
    await expect(toggle).toBeVisible();

    // `toBeVisible()` is not enough, and this is not hypothetical: the toggle once
    // rendered at x=47..71 inside a rail ending at 56 — a non-empty box, so "visible",
    // but clipped and untappable, which made the expanded nav (and with it the account
    // menu) unreachable. Containment is the property that actually matters.
    const fits = await page.evaluate(() => {
      const t = document.querySelector('.rs-nav-toggle')?.getBoundingClientRect();
      const r = document.querySelector('[data-pane="sidebar"]')?.getBoundingClientRect();
      if (!t || !r) return null;
      return { toggleRight: Math.round(t.right), railRight: Math.round(r.right) };
    });
    expect(fits).not.toBeNull();
    expect(
      fits?.toggleRight,
      'the rail toggle renders outside the rail and cannot be tapped',
    ).toBeLessThanOrEqual((fits?.railRight ?? 0) + 1);

    await toggle.click();
    const items = page.locator('#sidebar-nav .nav-item');
    const names = await items.allTextContents();
    for (const expected of ['Overview', 'Requests', 'Costs', 'Agents', 'Settings', 'Users']) {
      expect(names.join(' '), `${expected} unreachable at phone width`).toContain(expected);
    }
    // The account menu and setup guide live in the expanded state — the shell contract
    // requires them to stay reachable somewhere.
    await expect(page.locator('.rs-sidebar-footer')).toBeVisible();
  });

  test('the account footer stays on screen however long the nav gets', async ({ page }) => {
    // A regression guard with a known cause: adding the Batches page made the expanded
    // nav taller than a 320x568 screen, and the footer — the only route to Settings, the
    // theme toggle, Users and Log out — fell below the fold. It was still reachable by
    // scrolling, so `toBeVisible()` passed; the account menu, which opens upward from a
    // trigger inside it, rendered off-screen. Pinning the footer makes nav length
    // irrelevant, and this measures that rather than the current page count.
    await page.setViewportSize({ width: 320, height: 568 });
    await open(page);
    await page.locator('.rs-nav-toggle').click();
    await page.waitForTimeout(250);
    const box = await page
      .locator('.rs-sidebar-footer')
      .evaluate((el) => el.getBoundingClientRect().toJSON() as { top: number; bottom: number });
    expect(box.top, 'the account footer starts below the fold').toBeLessThan(568);
    expect(box.bottom, 'the account footer runs past the bottom of the screen').toBeLessThanOrEqual(
      568.5,
    );
  });

  test('the collapsed rail keeps the group names for assistive technology, and rules the groups apart (task 11.1)', async ({
    page,
  }) => {
    await open(page);
    // Each group is still named: a clipped label is in the accessibility tree.
    for (const name of ['Observe', 'Configure', 'Admin'])
      await expect(page.getByRole('group', { name, exact: true })).toHaveCount(1);
    const rail = await page.evaluate(() => {
      const groups = [...document.querySelectorAll<HTMLElement>('#sidebar-nav .nav-group')];
      return groups.map((g) => {
        const label = g.querySelector<HTMLElement>('.nav-group-label');
        const lr = label?.getBoundingClientRect();
        const cs = getComputedStyle(g);
        return {
          label: lr
            ? { w: lr.width, h: lr.height, display: getComputedStyle(label!).display }
            : null,
          ruleTop: `${cs.borderTopWidth} ${cs.borderTopStyle}`,
          ruleColor: cs.borderTopColor,
          border2: getComputedStyle(document.documentElement).getPropertyValue('--border2').trim(),
        };
      });
    });
    expect(rail).toHaveLength(3);
    for (const g of rail) {
      // Hidden visually only: clipped to 1px, never `display:none` (which would drop the name).
      expect(g.label).not.toBeNull();
      expect(g.label!.display).not.toBe('none');
      expect(g.label!.w).toBeLessThanOrEqual(1);
      expect(g.label!.h).toBeLessThanOrEqual(1);
    }
    // A Soft Hairline above every group but the first.
    expect(rail.map((g) => g.ruleTop)).toEqual(['0px none', '1px solid', '1px solid']);
    const hex = (rgb: string): string =>
      `#${(rgb.match(/\d+/g) ?? [])
        .slice(0, 3)
        .map((n) => Number(n).toString(16).padStart(2, '0'))
        .join('')}`;
    expect(hex(rail[1]!.ruleColor)).toBe(rail[1]!.border2.toLowerCase());
  });

  test('the rail reclaims the viewport when collapsed', async ({ page }) => {
    await open(page);
    const width = await page
      .locator('[data-pane="sidebar"]')
      .evaluate((el) => el.getBoundingClientRect().width);
    // 208px would be 53% of a 390px screen; the locked rail is 56px.
    expect(width).toBeLessThanOrEqual(60);
  });

  test('the requests table renders as stacked records, not a 9-column grid', async ({ page }) => {
    await open(page, '#/requests');
    const shape = await page.evaluate(() => {
      const row = document.querySelector('.req-row');
      const head = document.querySelector('.table-head');
      const label = document.querySelector('.rs-cell-label');
      return {
        row: row ? getComputedStyle(row).display : null,
        head: head ? getComputedStyle(head).display : null,
        label: label ? getComputedStyle(label).display : null,
      };
    });
    expect(shape.row).toBe('block');
    expect(shape.head).toBe('none');
    expect(shape.label).not.toBe('none');
  });

  test('the agent run boundary survives the stacked reflow (add-agent-request-attribution)', async ({
    page,
  }) => {
    await open(page, '#/requests');
    const panel = await page
      .locator('.rs-table-requests')
      .evaluate((el) => el.getBoundingClientRect().width);
    const boundaries = page.locator('.rs-agent-boundary');
    expect(await boundaries.count(), 'no agent boundary rendered at all').toBeGreaterThan(0);

    const first = boundaries.first();
    // Still laid out (a stacked record must not collapse its own group label) …
    await expect(first).toBeVisible();
    const box = await first.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height, display: getComputedStyle(el).display };
    });
    expect(box.height, 'the boundary collapsed to zero height when stacked').toBeGreaterThan(0);
    // … and it cannot be what makes the table overflow: it is a sibling block, not a
    // participant in `.req-row`'s grid, so it can never be wider than the panel.
    expect(box.width).toBeLessThanOrEqual(panel + 0.5);
    // It must carry TEXT, not a decorative mark alone.
    expect((await first.textContent())?.trim().length ?? 0).toBeGreaterThan(0);

    // Between stacked records, as an overline label over a rule with no fill
    // (adopt-design-tokens-v2 task 9.3): each boundary that follows a record sits after a
    // stacked row and before one, and none paints a band.
    const placed = await boundaries.evaluateAll((els) =>
      els.map((el) => {
        const prev = el.previousElementSibling;
        const next = el.nextElementSibling;
        const stacked = (e: Element | null): boolean =>
          e !== null && e.classList.contains('req-row') && getComputedStyle(e).display === 'block';
        const cs = getComputedStyle(el);
        return {
          text: (el.textContent ?? '').trim(),
          afterRecord: stacked(prev),
          beforeRecord: stacked(next),
          fill: cs.backgroundColor,
          rule: `${cs.borderBottomStyle} ${cs.borderBottomWidth}`,
        };
      }),
    );
    expect(
      placed.every((b) => b.beforeRecord),
      'a boundary not followed by its record',
    ).toBe(true);
    expect(
      placed.some((b) => b.afterRecord),
      'no boundary sits between two stacked records',
    ).toBe(true);
    for (const b of placed) {
      expect(b.fill, `"${b.text}" paints a band`).toBe('rgba(0, 0, 0, 0)');
      expect(b.rule, `"${b.text}" has no rule under it`).toBe('solid 1px');
    }
  });

  test('the batches table renders as stacked records, not a 10-column grid', async ({ page }) => {
    await open(page, '#/batches');
    const shape = await page.evaluate(() => {
      const row = document.querySelector('.rs-batch-row');
      const head = document.querySelector('.rs-table-batches .table-head');
      const label = document.querySelector('.rs-batch-row .rs-cell-label');
      // The row's own last cell: the priority wrappers (add-docked-inspector D11) hold cells
      // that are the last child of their wrapper, so a bare `.rs-cell:last-child` would match
      // one of those first.
      const terminalAction = document
        .querySelector('[data-batch-job="bj-done"]')
        ?.querySelector(':scope > .rs-cell:last-child');
      return {
        row: row ? getComputedStyle(row).display : null,
        head: head ? getComputedStyle(head).display : null,
        label: label ? getComputedStyle(label).display : null,
        // A finished job offers no Cancel, so its action cell holds only its own empty
        // label. Stacked, that would close every completed record with a blank strip.
        terminalAction: terminalAction ? getComputedStyle(terminalAction).display : null,
      };
    });
    expect(shape.row).toBe('block');
    expect(shape.head).toBe('none');
    expect(shape.label).not.toBe('none');
    expect(shape.terminalAction).toBe('none');
  });

  test('every rendered control meets the comfort target, on every page', async ({ page }) => {
    // Identified SEMANTICALLY, not by a class list. The earlier version checked six
    // hand-picked classes on one page and passed while bare `<button>`/`<select>` controls
    // with inline padding shipped at 22-28px — a class list can only ever cover controls
    // somebody remembered to class.
    for (const name of PAGES) {
      for await (const state of pageStates(page, name)) {
        const small = await page.evaluate(() => {
          const out: string[] = [];
          for (const el of document.querySelectorAll<HTMLElement>(
            'button, a[href], input, select, textarea, [role="menuitem"]',
          )) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue; // not rendered in this state
            // Locked exceptions (STYLESEED.md): the switch keeps its 32x18 drawn track and meets
            // the floor through an expanded hit area, asserted separately below; checkboxes
            // and radios would be stretched rather than given a bigger tap area.
            if (el.classList.contains('toggle')) continue;
            if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio'))
              continue;
            if (r.height < 44) {
              out.push(
                `${el.tagName}.${el.className.toString().split(/\s+/)[0] ?? ''}` +
                  ` ${String(Math.round(r.width))}x${String(Math.round(r.height))}`,
              );
            }
          }
          return out;
        });
        expect(small, `controls under the comfort target on ${state}`).toEqual([]);
      }
    }
  });

  test('icon-only controls meet the floor in BOTH axes', async ({ page }) => {
    // A minimum target is two-dimensional. These have no text to widen them — the rail
    // toggle shipped at 24x44 before this was checked.
    await open(page, '#/routing');
    const narrow = await page.evaluate(() => {
      const out: string[] = [];
      for (const sel of ['.rs-nav-toggle', '.icon-x', '.drag-handle', '.drawer-close']) {
        for (const el of document.querySelectorAll<HTMLElement>(sel)) {
          const r = el.getBoundingClientRect();
          if (r.width === 0) continue;
          if (r.width < 44) out.push(`${sel} w=${String(Math.round(r.width))}`);
        }
      }
      return out;
    });
    expect(narrow, 'icon-only controls under the inline-axis floor').toEqual([]);

    // The inspector's Previous / Next (add-docked-inspector task 4.3), in the sheet: icon-only
    // too, so 44px in BOTH axes. They are absent until a row opens the inspector.
    const steps = await inspectorStepBoxes(page);
    expect(steps.map((b) => b.label)).toEqual(['Previous request', 'Next request']);
    for (const b of steps) {
      expect(Math.round(b.width), `${b.label ?? '?'} width in the sheet`).toBe(44);
      expect(Math.round(b.height), `${b.label ?? '?'} height in the sheet`).toBe(44);
    }
  });

  test('the switch meets the floor by hit area, not by its box', async ({ page }) => {
    // Its 32x18 drawn track is locked design. Conformance therefore has to be established by
    // hit-testing — measuring the rectangle would report a false failure.
    //
    // The auto-layer switches live in the Auto routing tab's Setup panel, which a visit
    // does not land on — so the tab is opened first and the switch is taken from the Layers
    // cells, never "the first `.toggle` on the page", which on Tiers & headers is not a
    // layer switch.
    await open(page, '#/routing');
    await openRoutingSection(page, 'Auto routing');
    const sw = page.locator('[data-testid="auto-layers"] .toggle').first();
    await sw.waitFor({ state: 'visible' });
    await sw.scrollIntoViewIfNeeded();
    const hit = await page.evaluate(() => {
      const t = document.querySelector('[data-testid="auto-layers"] .toggle');
      if (!t) return null;
      const r = t.getBoundingClientRect();
      const owns = (dx: number, dy: number): boolean => {
        const el = document.elementFromPoint(r.left + r.width / 2 + dx, r.top + r.height / 2 + dy);
        return el === t || t.contains(el as Node);
      };
      return { above: owns(0, -18), below: owns(0, 18), right: owns(20, 0) };
    });
    expect(hit).not.toBeNull();
    expect(hit?.above, 'switch hit area does not extend above its box').toBe(true);
    expect(hit?.below, 'switch hit area does not extend below its box').toBe(true);
    expect(hit?.right, 'switch hit area does not extend beside its box').toBe(true);
  });

  test('expanding the nav then leaving narrow width does not strand the dashboard', async ({
    page,
  }) => {
    // The production lock-up: above 768px the toggle is display:none, so an expanded nav
    // that survives a resize leaves a full-screen scrim over inert content with nothing
    // able to dismiss it. Rotating a phone to landscape is enough to reach it.
    await open(page);
    await page.locator('.rs-nav-toggle').click();
    await expect(page.locator('.rs-nav-scrim')).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(150);

    await expect(page.locator('.rs-nav-scrim')).toHaveCount(0);
    const inert = await page.evaluate(() =>
      document.querySelector('[data-pane="content"]')?.hasAttribute('inert'),
    );
    expect(inert, 'the content pane is still inert after leaving narrow width').toBe(false);
  });
});

test.describe('coarse pointer above the narrow threshold', () => {
  // A 1024px tablet is touch-first but nowhere near `narrow` — the branch that exists
  // solely for this case would otherwise never be exercised.
  test.use({ viewport: { width: 1024, height: 768 }, hasTouch: true });

  test('controls still meet the comfort target', async ({ page }) => {
    await open(page, '#/agents');
    const heights = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.btn-ghost')]
        .map((el) => el.getBoundingClientRect().height)
        .filter((h) => h > 0),
    );
    expect(heights.length).toBeGreaterThan(0);
    for (const h of heights) expect(h).toBeGreaterThanOrEqual(44);
  });

  test('the inspector’s Previous / Next are 44px in both axes in the modal drawer (add-docked-inspector 4.3)', async ({
    page,
  }) => {
    // Above `narrow` and below the dock threshold the inspector is the modal drawer; a coarse
    // pointer still gets the comfort target, in the inline axis too, because they are icon-only.
    const steps = await inspectorStepBoxes(page);
    await expect(page.locator('#inspector-drawer')).toHaveAttribute('aria-modal', 'true');
    expect(steps.map((b) => b.label)).toEqual(['Previous request', 'Next request']);
    for (const b of steps) {
      expect(Math.round(b.width), `${b.label ?? '?'} width`).toBe(44);
      expect(Math.round(b.height), `${b.label ?? '?'} height`).toBe(44);
    }
  });

  test('icon-only controls meet the floor in BOTH axes under a coarse pointer (add-docked-inspector flag F1)', async ({
    page,
  }) => {
    // `target-comfort` asks 44px in the inline axis for icon-only controls under `pointer:
    // coarse` at ANY width. The inspector's Close sits beside the 44 x 44 Previous / Next in
    // the modal drawer, so a 29px-wide Close would be the one small target in that head.
    // `?chain=1` mounts the fixture's tier chains, which carry the drag handles and the
    // tier delete buttons; the default Routing landing renders neither.
    await open(page, '#/routing', '?chain=1');
    await page.waitForSelector('.chain-row');
    const measured = await page.evaluate(() => {
      const out: { sel: string; width: number }[] = [];
      for (const sel of ['.icon-x', '.drag-handle']) {
        for (const el of document.querySelectorAll<HTMLElement>(sel)) {
          const w = el.getBoundingClientRect().width;
          if (w > 0) out.push({ sel, width: w });
        }
      }
      return out;
    });
    expect(
      new Set(measured.map((m) => m.sel)),
      'the Routing page renders both icon-only controls',
    ).toEqual(new Set(['.icon-x', '.drag-handle']));
    expect(
      measured.filter((m) => m.width < 44).map((m) => `${m.sel} w=${String(Math.round(m.width))}`),
      'icon-only controls under the inline-axis floor on a coarse pointer',
    ).toEqual([]);

    // The inspector's Close, in the modal drawer, beside Previous / Next.
    await inspectorStepBoxes(page);
    await expect(page.locator('#inspector-drawer')).toHaveAttribute('aria-modal', 'true');
    const close = await page.locator('#inspector-drawer .drawer-close').boundingBox();
    expect(close, 'the inspector renders its Close control').not.toBeNull();
    expect(Math.round(close?.width ?? 0), 'Close width on a coarse pointer').toBeGreaterThanOrEqual(
      44,
    );
    expect(
      Math.round(close?.height ?? 0),
      'Close height on a coarse pointer',
    ).toBeGreaterThanOrEqual(44);
  });
});

/** One box of the readout strip as laid out: its edges and its rules. */
interface ReadoutBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  ruleLeft: string;
  ruleTop: string;
}

/** The readout strip as laid out (redesign-readout-strip D1): the focal cell, then each row,
 * with its id, box, its figure's computed size and left edge, and its rules; plus the rows
 * column's own box and rules (`null` when the strip has no rows). */
async function readoutCells(page: Page): Promise<{
  cells: (ReadoutBox & { id: string | null; figure: string; figureLeft: number })[];
  rows: ReadoutBox | null;
}> {
  return page.evaluate(() => {
    const box = (e: HTMLElement) => {
      const r = e.getBoundingClientRect();
      const cs = getComputedStyle(e);
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        ruleLeft: `${cs.borderLeftWidth} ${cs.borderLeftStyle}`,
        ruleTop: `${cs.borderTopWidth} ${cs.borderTopStyle}`,
      };
    };
    const rows = document.querySelector<HTMLElement>('[data-readout-strip] [data-readout-rows]');
    return {
      cells: [...document.querySelectorAll<HTMLElement>('[data-readout-strip] [data-readout]')].map(
        (c) => {
          const fig = c.querySelector<HTMLElement>('.readout-figure');
          return {
            id: c.getAttribute('data-readout'),
            ...box(c),
            figure: fig ? getComputedStyle(fig).fontSize : '',
            figureLeft: fig ? fig.getBoundingClientRect().left : Number.NaN,
          };
        },
      ),
      rows: rows === null ? null : box(rows),
    };
  });
}

/** The readout strip (dashboard-analytics "Overview and Costs state their headline figures in
 * one readout strip", scenarios "The strip reflows at narrow width" and "The two sides end
 * level"; adopt-design-tokens-v2 tasks 12.1 / 12.2, redesign-readout-strip 3.2). At 320 × 568
 * the rows stack under the focal cell and nothing overflows; at desktop the rows sit beside it
 * in one panel, ruled from it by a Soft Hairline, with every figure starting at one x. Box
 * edges are compared with a 0.5px sub-pixel allowance: an order, a containment and a level,
 * not a size. */
test.describe('the readout strip', () => {
  // Costs with `?costs=split`: an estimate-priced portion and pre-snapshot spend at once, so
  // the strip holds its row and its longest qualification. The range also holds
  // `subscriptionSpend`, and no cell states it (stop-pricing-subscriptions D10): the strip is
  // the focal cell and the one estimate-priced row.
  for (const [route, query, count] of [
    ['#/overview', '', 4],
    ['#/costs', '?costs=split', 2],
  ] as const) {
    test(`${route}${query} at 320x568: the rows stack under the focal cell, and nothing overflows`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 568 });
      await open(page, route, query);
      await page.waitForSelector('[data-readout-strip] [data-readout-rows]');
      const { cells, rows } = await readoutCells(page);
      expect(cells.length, 'every figure is present').toBe(count);
      expect(
        cells.map((c) => c.id),
        'no cell states a subscription dollar figure, whatever the range holds',
      ).not.toContain('subscription');
      expect(cells[0]!.id, 'the focal cell comes first').toBe('spend');
      expect(cells[0]!.figure, 'and holds the Display figure').toBe('26px');
      expect(rows, 'the rows column renders').not.toBeNull();
      expect(rows!.top, 'the rows sit below the focal cell').toBeGreaterThanOrEqual(
        cells[0]!.bottom - 0.5,
      );
      expect(rows!.ruleTop, 'the rows are ruled from the focal cell above').toBe('1px solid');
      expect(rows!.ruleLeft, 'with no left rule once stacked').toBe('0px none');
      for (let i = 2; i < cells.length; i++) {
        expect(
          cells[i]!.top,
          `${cells[i]!.id ?? ''} sits below the row before it`,
        ).toBeGreaterThanOrEqual(cells[i - 1]!.bottom - 0.5);
        expect(cells[i]!.ruleTop, `${cells[i]!.id ?? ''} is ruled from the row above`).toBe(
          '1px solid',
        );
      }
      for (const c of cells.slice(2))
        expect(
          Math.abs(c.figureLeft - cells[1]!.figureLeft),
          `${c.id ?? ''}'s figure starts at the rows' one figure column`,
        ).toBeLessThan(0.5);
      const box = await page.evaluate(() => {
        const s = document.querySelector('[data-readout-strip]')!.getBoundingClientRect();
        return {
          left: s.left,
          right: s.right,
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          mainOverflow: (() => {
            const m = document.querySelector('main')!;
            return m.scrollWidth - m.clientWidth;
          })(),
        };
      });
      for (const c of cells) {
        expect(c.left, `${c.id ?? ''} starts inside the strip`).toBeGreaterThanOrEqual(
          box.left - 0.5,
        );
        expect(c.right, `${c.id ?? ''} ends inside the strip`).toBeLessThanOrEqual(box.right + 0.5);
      }
      expect(box.scrollWidth, `${route} overflows at 320x568`).toBeLessThanOrEqual(box.clientWidth);
      expect(box.mainOverflow, `${route}'s page pane scrolls sideways`).toBeLessThanOrEqual(0);
    });
  }

  test('#/overview at 1440x900: the rows stack beside the focal cell in one panel, figures on one column', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, '#/overview');
    await page.waitForSelector('[data-readout-strip] [data-readout-rows]');
    const { cells, rows } = await readoutCells(page);
    expect(cells.map((c) => [c.id, c.figure])).toEqual([
      ['spend', '26px'],
      ['requests', '15px'],
      ['tokens', '15px'],
      ['success', '15px'],
    ]);
    expect(rows!.left, 'the rows column sits beside the focal cell').toBeGreaterThanOrEqual(
      cells[0]!.right - 0.5,
    );
    expect(rows!.ruleLeft, 'ruled from it by a Soft Hairline').toBe('1px solid');
    expect(cells.map((c) => c.ruleTop)).toEqual(['0px none', '0px none', '1px solid', '1px solid']);
    for (let i = 2; i < cells.length; i++)
      expect(cells[i]!.top, `${cells[i]!.id ?? ''} stacks below`).toBeGreaterThanOrEqual(
        cells[i - 1]!.bottom - 0.5,
      );
    for (const c of cells.slice(2))
      expect(
        Math.abs(c.figureLeft - cells[1]!.figureLeft),
        `${c.id ?? ''}'s figure starts at one column`,
      ).toBeLessThan(0.5);
  });

  // "The two sides end level": the focal cell at its tallest on Overview (label, figure, the
  // qualifier and the estimated-usage line; no subscription line sits under spend,
  // stop-pricing-subscriptions D10), beside three one-line rows.
  test('#/overview?costs=split at 1280x800: the focal cell and the rows column end level', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await open(page, '#/overview', '?costs=split');
    await page.waitForSelector('[data-readout-strip] [data-readout-rows]');
    const { cells, rows } = await readoutCells(page);
    const focal = cells[0]!;
    expect(Math.abs(rows!.top - focal.top), 'the two sides start level').toBeLessThan(0.5);
    expect(Math.abs(rows!.bottom - focal.bottom), 'the two sides end level').toBeLessThan(0.5);
    // The rows divide the column's height: no blank band under the last row.
    expect(Math.abs(cells[1]!.top - rows!.top), 'the first row starts the column').toBeLessThan(
      1.5,
    );
    expect(Math.abs(cells.at(-1)!.bottom - rows!.bottom), 'the last row ends it').toBeLessThan(1.5);
    const heights = cells.slice(1).map((c) => c.bottom - c.top);
    for (const h of heights)
      expect(Math.abs(h - heights[0]!), 'the rows share the height evenly').toBeLessThan(1.5);
  });
});

/** The Overview's chart card on its by-model view (add-model-stack-chart task 4.7; dashboard-
 * analytics "The Overview chart card offers a by-model view beside requests"; dashboard-core "A
 * multi-series chart names its series in text beside the colours"), on `?stack=long`: six models,
 * the largest named by 60 characters with no break opportunity. Measured, once the read has
 * landed and the plot is drawn: a card measured as a skeleton would pass for the wrong reason. */
for (const vp of MATRIX) {
  test.describe(`the by-model chart card @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    async function openByModel(page: Page): Promise<void> {
      await open(page, '#/overview', '?stack=long');
      await page
        .getByRole('group', { name: 'Chart view' })
        .getByRole('button', { name: 'by model' })
        .click();
      await page.waitForSelector('[data-testid="model-stack"] canvas');
      await page.waitForSelector('[data-testid="model-stack-key"] .ms-key-row');
    }

    test('does not scroll sideways, and a 60-character model name wraps inside its key', async ({
      page,
    }) => {
      await openByModel(page);
      const m = await page.evaluate(() => {
        const key = document.querySelector('[data-testid="model-stack-key"]') as HTMLElement;
        const names = [...key.querySelectorAll<HTMLElement>('.ms-name')];
        const long = names.find((n) => (n.textContent ?? '').trim().length === 60) ?? null;
        const k = key.getBoundingClientRect();
        const l = long?.getBoundingClientRect() ?? null;
        const lineHeight = long ? parseFloat(getComputedStyle(long).lineHeight) : NaN;
        const values = [...key.querySelectorAll<HTMLElement>('.ms-value')].map(
          (v) => v.getBoundingClientRect().right,
        );
        const pane = document.querySelector('[data-pane="content"]')!.getBoundingClientRect();
        const escapes: string[] = [];
        for (const el of document.querySelector('[data-pane="content"]')!.querySelectorAll('*')) {
          const cs = getComputedStyle(el);
          if (cs.position === 'fixed' || cs.position === 'absolute') continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0) continue;
          if (r.right > pane.right + 1)
            escapes.push(`${el.tagName}.${el.className.toString().trim().split(/\s+/).join('.')}`);
        }
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          rows: key.querySelectorAll('.ms-key-row').length,
          found: long !== null,
          keyRight: k.right,
          nameRight: l?.right ?? null,
          nameHeight: l?.height ?? null,
          lineHeight,
          valuesRight: Math.max(...values),
          escapes: escapes.slice(0, 5),
        };
      });
      // Not vacuous: all four series are named (three models and Other), and the long one is there.
      expect(m.rows, 'the key lists three models and Other').toBe(4);
      expect(m.found, 'the 60-character name is in the key').toBe(true);
      expect(m.scrollWidth, `the page scrolls sideways at ${vp.name}`).toBeLessThanOrEqual(
        m.clientWidth + 1,
      );
      expect(m.escapes, `content escaping its pane at ${vp.name}`).toEqual([]);
      expect(m.nameRight!, 'the name stays inside its key').toBeLessThanOrEqual(m.keyRight + 1);
      expect(m.valuesRight, 'every figure stays inside its key').toBeLessThanOrEqual(
        m.keyRight + 1,
      );
      // Where the card cannot hold sixty Mono characters on a line the name WRAPS (it is never
      // truncated): at a phone's width its box is taller than one line.
      if (vp.width <= 390)
        expect(
          m.nameHeight! / m.lineHeight,
          `the 60-character name did not wrap at ${vp.name}`,
        ).toBeGreaterThan(1.5);
    });

    test('the header holds the control beside the title where it fits and below it where it does not', async ({
      page,
    }) => {
      await openByModel(page);
      const h = await page.evaluate(() => {
        const t = document.getElementById('overview-chart-title')!.getBoundingClientRect();
        const c = document
          .querySelector('[role="group"][aria-label="Chart view"]')!
          .getBoundingClientRect();
        return {
          titleBottom: t.bottom,
          titleRight: t.right,
          controlTop: c.top,
          controlLeft: c.left,
        };
      });
      if (vp.width <= 390) {
        // The wrapping header row: the control drops beneath the title rather than shrinking it.
        expect(
          h.controlTop,
          `the control did not wrap below the title at ${vp.name}`,
        ).toBeGreaterThanOrEqual(h.titleBottom - 1);
      }
      if (vp.width >= 1025) {
        expect(h.controlTop, `the control wrapped at ${vp.name}`).toBeLessThan(h.titleBottom);
        expect(h.controlLeft, 'the control sits beside the title').toBeGreaterThanOrEqual(
          h.titleRight - 1,
        );
      }
    });

    test('the card keeps its 16px padding in the by-model view', async ({ page }) => {
      await openByModel(page);
      const pad = await page.evaluate(() => {
        const card = document.getElementById('overview-chart-title')!.closest('.panel.card')!;
        const first = card.firstElementChild!;
        const cr = card.getBoundingClientRect();
        const fr = first.getBoundingClientRect();
        const cs = getComputedStyle(card);
        return { decl: cs.paddingTop, inline: fr.left - cr.left - 1, block: fr.top - cr.top - 1 };
      });
      // The same declaration the requests view carries (the existing probe pins 16px at 1440),
      // and the first child sits exactly that far inside the border at every width.
      const want = parseFloat(pad.decl);
      expect(Math.abs(pad.inline - want), `inline padding ${String(pad.inline)}`).toBeLessThan(0.5);
      expect(Math.abs(pad.block - want), `block padding ${String(pad.block)}`).toBeLessThan(0.5);
      if (vp.width >= 1440) expect(want).toBe(16);
    });
  });
}

test.describe('non-admin at phone width', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('cannot reach the admin-only Users area', async ({ page }) => {
    await open(page, '', '?role=member');
    await page.locator('.rs-nav-toggle').click();
    const names = await page.locator('#sidebar-nav .nav-item').allTextContents();
    expect(names.join(' ')).not.toContain('Users');
  });
});

/** Hit-tests one switch: which of the given offsets from its track's edges still resolve to
 * it. `above`/`below` are measured from the drawn track's top and bottom edges, `side` from
 * its centre. Scrolled into view first: `elementFromPoint` is viewport-relative. */
async function switchHits(
  page: Page,
  sel: string,
  probes: { name: string; dx: number; dy: number; from: 'top' | 'bottom' | 'centre' }[],
): Promise<{ track: { w: number; h: number }; hits: Record<string, boolean> }> {
  return page.evaluate(
    ({ sel, probes }) => {
      const t = document.querySelector<HTMLElement>(sel);
      if (!t) throw new Error(`${sel} not rendered`);
      t.scrollIntoView({ block: 'center' });
      const r = t.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const hits: Record<string, boolean> = {};
      for (const p of probes) {
        const y =
          p.from === 'top'
            ? r.top + p.dy
            : p.from === 'bottom'
              ? r.bottom + p.dy
              : r.top + r.height / 2 + p.dy;
        const el = document.elementFromPoint(cx + p.dx, y);
        hits[p.name] = el === t || t.contains(el);
      }
      return { track: { w: r.width, h: r.height }, hits };
    },
    { sel, probes },
  );
}

test.describe('the switch reaches its floor by hit area (task 5.2, design.md D3)', () => {
  // The Layers cells' switches, on the Auto routing tab.
  const SWITCH = '[data-testid="auto-layers"] .toggle';

  test.describe('desktop width, fine pointer', () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test('a point 2px above or below the drawn track still activates it', async ({ page }) => {
      await open(page, '#/routing');
      await openRoutingSection(page, 'Auto routing');
      await page.locator(SWITCH).first().waitFor({ state: 'visible' });
      // The app renders the small size; the hit area is 24px tall at both sizes, so the
      // medium 20px track is measured too, on the same rendered switch.
      for (const size of ['toggle--sm', 'toggle--md'] as const) {
        await page.evaluate(
          ({ sel, size }) => {
            const t = document.querySelector(sel);
            t?.classList.remove('toggle--sm', 'toggle--md');
            t?.classList.add(size);
          },
          { sel: SWITCH, size },
        );
        const { track, hits } = await switchHits(page, SWITCH, [
          { name: '2px above', dx: 0, dy: -2, from: 'top' },
          // A half-open box: the last pixel row 2px below a 20px track is centred 1.5px out.
          { name: '2px below', dx: 0, dy: 1.5, from: 'bottom' },
          // Bounded: the desktop hit area is the 24px floor, not the 44px comfort target.
          { name: '13px above centre', dx: 0, dy: -13, from: 'centre' },
          { name: '13px below centre', dx: 0, dy: 13, from: 'centre' },
        ]);
        // EXACT: a fixed size (geometry-contract.ts).
        expect(track, `${size} drawn track`).toEqual(
          size === 'toggle--md' ? { w: 36, h: 20 } : { w: 32, h: 18 },
        );
        expect(hits['2px above'], `${size}: 2px above the track`).toBe(true);
        expect(hits['2px below'], `${size}: 2px below the track`).toBe(true);
        expect(hits['13px above centre'], `${size}: beyond the 24px hit area`).toBe(false);
        expect(hits['13px below centre'], `${size}: beyond the 24px hit area`).toBe(false);
      }
    });
  });

  test.describe('coarse pointer above narrow', () => {
    test.use({ viewport: { width: 1440, height: 900 }, hasTouch: true });

    test('the hit area is 44 x 44 while the drawn track stays 32 x 18', async ({ page }) => {
      await open(page, '#/routing');
      await openRoutingSection(page, 'Auto routing');
      await page.locator(SWITCH).first().waitFor({ state: 'visible' });
      const corners = [-21.5, 21.5].flatMap((dx) =>
        [-21.5, 21.5].map((dy) => ({
          name: `${String(dx)},${String(dy)}`,
          dx,
          dy,
          from: 'centre' as const,
        })),
      );
      const { track, hits } = await switchHits(page, SWITCH, [
        ...corners,
        { name: 'outside', dx: 0, dy: 22.5, from: 'centre' },
      ]);
      expect(track).toEqual({ w: 32, h: 18 });
      for (const c of corners)
        expect(hits[c.name], `corner ${c.name} of the 44x44 area`).toBe(true);
      expect(hits['outside'], 'the hit area stops at 44px').toBe(false);
    });
  });
});

test.describe('desktop width, fine pointer', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the docked inspector’s Previous / Next are 24px in both axes (add-docked-inspector 4.3)', async ({
    page,
  }) => {
    // The height family's small member with a fine pointer above `narrow` — at 1440×900 the
    // Requests inspector is the docked panel.
    const steps = await inspectorStepBoxes(page);
    await expect(page.locator('#inspector-drawer')).toHaveClass(/rs-inspector-docked/);
    expect(steps.map((b) => b.label)).toEqual(['Previous request', 'Next request']);
    for (const b of steps) {
      expect(Math.round(b.width), `${b.label ?? '?'} width`).toBe(24);
      expect(Math.round(b.height), `${b.label ?? '?'} height`).toBe(24);
    }
  });

  test('every control meets the 24px floor at desktop width', async ({ page }) => {
    // Added with narrow-geometry-tolerances, and it closes a PRE-EXISTING gap rather than
    // only replacing what left the parity set.
    //
    // STYLESEED.md locks `target-base` at 24px in BOTH axes as the "minimum hit target at
    // EVERY width (WCAG 2.5.8 AA)" — but every comprehensive floor assertion above runs
    // inside `phone width` at 390x844, and the only other one runs at 1024x768 with
    // `hasTouch` against `.btn-ghost` alone. At 1440x900 with a fine pointer, nothing
    // enforced the floor at all. `.endpoint-chip`'s entry in the v0.11.0 parity set was
    // incidentally its only height assertion here, so removing it without this would have
    // deleted coverage.
    //
    // 24, not the 44px comfort target: 44 is `target-comfort`, which the lock scopes to
    // below `narrow` and to coarse pointers. Desktop with a mouse is held to the base floor.
    //
    // Every rendered state, as the phone sweep does: Routing lands on Tiers & headers, so
    // a plain `goto` would never measure the pipeline, its stage details or the Targets
    // matrix's pickers at desktop width.
    for (const name of PAGES) {
      for await (const state of pageStates(page, name)) {
        const small = await page.evaluate(() => {
          const out: string[] = [];
          // Semantic, matching the phone-width test — a class list only ever covers controls
          // somebody remembered to class.
          for (const el of document.querySelectorAll<HTMLElement>(
            'button, a[href], input, select, textarea, [role="menuitem"]',
          )) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue; // not rendered in this state
            // The same locked exceptions the phone-width assertion carries.
            if (el.classList.contains('toggle')) continue;
            if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio'))
              continue;
            if (r.height < 24 || r.width < 24) {
              out.push(
                `${el.tagName}.${el.className.toString().split(/\s+/)[0] ?? ''}` +
                  ` ${String(Math.round(r.width))}x${String(Math.round(r.height))}`,
              );
            }
          }
          return out;
        });
        expect(small, `controls under the 24px base floor on ${state} at desktop width`).toEqual(
          [],
        );
      }
    }
  });

  test('controls stay under a ceiling as well as over the floor', async ({ page }) => {
    // The hole this closes: `.endpoint-chip` LEFT the exact parity set in
    // narrow-geometry-tolerances (correctly — the glyph change deliberately
    // altered it), and its 24px floor above was added to replace the coverage.
    // But a floor only catches a collapse. A height BLOW-OUT — a stray line-height,
    // a wrapped label, a padding regression — passes both the floor and the
    // parity set's silence, which is no coverage at all in that direction.
    //
    // STRUCTURAL, not a restored number (geometry-contract.ts): the chip's height
    // is text-driven, and re-pinning it is exactly what caused the v0.12.0 CI
    // failure. The ceiling is a "this is still one line of chrome" bound, wide
    // enough that no legitimate rasteriser difference reaches it — macOS renders
    // 28 and Linux 27 — and narrow enough that a second line (~50+) cannot hide.
    const CEILING = 40;
    // `.btn-primary` is here for the same reason and was in the same state: the
    // semantic floor test covers it from below, nothing covered it from above,
    // and it was the OTHER value collected across the bridge and discarded.
    const SELECTORS = ['.endpoint-chip', '.btn-primary'] as const;
    const seen = new Map<string, number>();

    for (const name of PAGES) {
      await page.goto(`/browser-harness.html#/${name}`);
      await page.waitForSelector('html[data-harness-ready="true"]');
      for (const sel of SELECTORS) {
        const heights = await page.evaluate(
          (s) =>
            [...document.querySelectorAll(s)]
              .map((e) => e.getBoundingClientRect().height)
              .filter((h) => h > 0)
              .map((h) => Math.round(h)),
          sel,
        );
        for (const h of heights) {
          assertBetween(h, 24, CEILING, `${sel} height on ${name}`);
        }
        seen.set(sel, (seen.get(sel) ?? 0) + heights.length);
      }
    }

    // Not vacuous: a selector that never rendered anywhere would otherwise let
    // this test pass while asserting nothing, which is the exact failure mode
    // that left these two controls uncovered in the first place.
    for (const sel of SELECTORS) {
      expect(
        seen.get(sel) ?? 0,
        `${sel} never rendered on any page — nothing was asserted`,
      ).toBeGreaterThan(0);
    }

    // The chip also stays inside the bar that contains it — a relationship, so
    // it holds whatever the rasteriser does to the text inside it.
    await page.goto('/browser-harness.html#/requests');
    await page.waitForSelector('html[data-harness-ready="true"]');
    await assertWithin(page, '.endpoint-chip', '.rs-topbar');
  });

  test('every batches row lines up with the head, cell edge for cell edge', async ({ page }) => {
    // What D17's `minmax(0, …)` tracks exist for, measured rather than declared. A bare
    // `fr` track takes an implicit `auto` minimum, so ONE unshrinkable cell — the stacked
    // "up to $184.2500 / reserved, not spent", or a 12,500-item count — widens its own
    // track and shifts every column after it. The row then no longer aligns with the head
    // or with its neighbours, which is exactly what the mockup did.
    await open(page, '#/batches');
    const drift = await page.evaluate(() => {
      const table = document.querySelector('.rs-table-batches');
      if (!table) return ['no batches table'];
      // `.rs-cell` is `display: contents` at desktop — it carries no box, so the real grid
      // items are its children, and measuring the wrapper reads 0 for every column. The
      // priority wrappers (add-docked-inspector D11) are `display: contents` too, so the walk
      // goes through every level of them. The DOM order is priority-one first while each cell
      // takes its track by explicit placement, so the items are compared left to right.
      const items = (el: Element): Element[] =>
        [...el.children]
          .flatMap((c): Element[] => (getComputedStyle(c).display === 'contents' ? items(c) : [c]))
          .filter((c) => getComputedStyle(c).display !== 'none')
          .sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
      const head = table.querySelector('.table-head');
      const rows = [...table.querySelectorAll('.rs-batch-row')];
      if (!head || rows.length === 0) return ['no head or no rows'];
      const want = items(head).map((c) => Math.round(c.getBoundingClientRect().left));
      const out: string[] = [];
      for (const row of rows) {
        const cells = items(row);
        const id = (row as HTMLElement).dataset['batchJob'] ?? '?';
        // A finished job offers no Cancel, so its last cell contributes no item and the
        // row is legitimately short. That is safe only because the gap is TRAILING:
        // auto-placement fills tracks in order, so a gap anywhere earlier would land
        // every later item one track early — which the per-index edge check below
        // catches. A row with MORE items than headers has no such excuse.
        if (cells.length > want.length) {
          out.push(`${id}: ${String(cells.length)} cells vs ${String(want.length)} headers`);
          continue;
        }
        cells.forEach((c, i) => {
          const x = Math.round(c.getBoundingClientRect().left);
          if (Math.abs(x - (want[i] ?? 0)) > 1)
            out.push(`${id} col ${String(i)}: ${String(x)} vs head ${String(want[i] ?? 0)}`);
        });
      }
      return out.slice(0, 8);
    });
    expect(drift, 'batches columns drift between the head and a row').toEqual([]);
  });

  test('a batches cell can shrink inside its column, never widen it', async ({ page }) => {
    // The other half of D17. `minmax(0, …)` pins the TRACK, which is why the edges above
    // line up — but a grid item keeps `min-width: auto` unless told otherwise, and an
    // item wider than its track paints over the next column instead of shrinking. Seven
    // of the ten items read `min-width: auto` until the rule was pointed at the real
    // items rather than at the boxless `.rs-cell` wrapper.
    await open(page, '#/batches');
    const bad = await page.evaluate(() => {
      const out: string[] = [];
      // Every cell of the row, the ones inside the priority wrappers too (add-docked-inspector
      // D11): a direct-child selector would skip them and pass on the cells it never read.
      for (const cell of document.querySelectorAll<HTMLElement>('.rs-batch-row .rs-cell > *')) {
        const s = getComputedStyle(cell);
        if (s.display === 'none') continue;
        if (s.minWidth !== '0px') {
          const text = (cell.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
          out.push(`min-width:${s.minWidth} text="${text}"`);
        }
      }
      return out.slice(0, 8);
    });
    expect(bad, 'a batches grid item can still widen its own column').toEqual([]);
  });
});

/** The desktop shell spaces on the 4px scale (dashboard-core "Spacing comes from the 4px
 * scale", scenario "The desktop shell spaces on the scale"; adopt-design-tokens-v2 task 3.2,
 * design.md D6). Each value is read twice: as the computed declaration, and as the distance
 * between two rendered edges, so a declaration that something else overrides, or a box that
 * adds its own padding, still fails.
 *
 * EXACT, under `geometry-contract.ts`: every distance here is a padding or a gap — the
 * stylesheet decides it, not text layout — so it is font-invariant. The 0.5px allowance is
 * sub-pixel layout rounding, not slack. */
test.describe('the desktop shell spaces on the 4px scale (1440x900)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  /** `b` edge minus `a` edge for the first match of each selector. */
  async function spacing(page: Page): Promise<Record<string, number | string | null>> {
    return page.evaluate(() => {
      const q = (s: string): Element | null => document.querySelector(s);
      const r = (e: Element | null): DOMRect | null => e?.getBoundingClientRect() ?? null;
      const page = q('.rs-page');
      const first = page?.firstElementChild ?? null;
      // The first two in-flow page sections (the page root's children that render a box).
      const sections = [...(page?.children ?? [])].filter(
        (c) => (c as HTMLElement).offsetParent !== null && c.getBoundingClientRect().height > 0,
      );
      // Overview's main/side row: its chart card and the breakdown panel beside it. (The
      // four stat tiles this used to read became the readout strip, task 12.1.)
      const card = q('.rs-grid-main-side > .panel.card');
      const cardChild = card?.firstElementChild ?? null;
      const tiles = [...document.querySelectorAll('.rs-grid-main-side > .panel')];
      const navLabel = q('#sidebar-nav .nav-item-label');
      const navIcon = navLabel?.firstElementChild ?? null;
      const navText = navLabel?.querySelector('.rs-nav-label') ?? null;
      const cs = (e: Element | null, p: string): string | null =>
        e ? getComputedStyle(e).getPropertyValue(p) : null;
      const pr = r(page);
      const fr = r(first);
      const cr = r(card);
      const ccr = r(cardChild);
      return {
        gutterDecl: cs(page, 'padding'),
        gutterInline: pr && fr ? fr.left - pr.left : null,
        gutterBlock: pr && fr ? fr.top - pr.top : null,
        sectionGapDecl: cs(page, 'row-gap'),
        sectionGap:
          sections.length >= 2
            ? sections[1]!.getBoundingClientRect().top - sections[0]!.getBoundingClientRect().bottom
            : null,
        cardDecl: cs(card, 'padding'),
        // The card's border is 1px; its content starts 1px + padding inside the border box.
        cardInline: cr && ccr ? ccr.left - cr.left - 1 : null,
        cardBlock: cr && ccr ? ccr.top - cr.top - 1 : null,
        panelGapDecl: cs(q('.rs-grid-main-side'), 'column-gap'),
        panelGap:
          tiles.length >= 2
            ? tiles[1]!.getBoundingClientRect().left - tiles[0]!.getBoundingClientRect().right
            : null,
        navGapDecl: cs(navLabel, 'column-gap'),
        navGap: navIcon && navText ? r(navText)!.left - r(navIcon)!.right : null,
      };
    });
  }

  test('a 24px gutter, 16px card padding, panels 16px and sections 24px apart, an 8px nav icon gap', async ({
    page,
  }) => {
    await open(page, '#/overview');
    const s = await spacing(page);
    expect(s.gutterDecl, 'the page gutter declaration').toBe('24px');
    expect(s.cardDecl, 'the card padding declaration').toBe('16px');
    expect(s.panelGapDecl, 'the gap between panels').toBe('16px');
    expect(s.sectionGapDecl, 'the gap between page sections').toBe('24px');
    expect(s.navGapDecl, "a nav item's icon-to-label gap").toBe('8px');
    for (const [name, want] of [
      ['gutterInline', 24],
      ['gutterBlock', 24],
      ['cardInline', 16],
      ['cardBlock', 16],
      ['panelGap', 16],
      ['sectionGap', 24],
      ['navGap', 8],
    ] as const) {
      const got = s[name];
      expect(typeof got, `${name} was not measured`).toBe('number');
      expect(
        Math.abs((got as number) - want),
        `${name} is ${String(got)}, not ${String(want)}`,
      ).toBeLessThan(0.5);
    }
  });

  test('every rendered switch track is a 10px capsule (task 3.4)', async ({ page }) => {
    // The Auto routing tab's Setup panel carries the app's switches. A radius of at least
    // half the track's rendered height draws semicircular ends; less leaves a flat. EXACT:
    // the track's size is inline and its radius is the stylesheet's, neither text-driven.
    // Only the small size renders on any page, so `radii.view.test.tsx` covers both sizes.
    await open(page, '#/routing');
    await openRoutingSection(page, 'Auto routing');
    await page.getByRole('button', { name: 'Layers', exact: true }).click();
    await page.waitForSelector('[data-testid="auto-setup"] [role="switch"]');
    const tracks = await page.evaluate(() =>
      [...document.querySelectorAll('[role="switch"]')]
        .filter((e) => e.getBoundingClientRect().height > 0)
        .map((e) => ({
          radius: getComputedStyle(e).borderTopLeftRadius,
          height: e.getBoundingClientRect().height,
        })),
    );
    expect(tracks.length, 'switches were measured').toBeGreaterThan(1);
    for (const t of tracks) {
      expect(t.radius).toBe('10px');
      expect(parseFloat(t.radius), `a ${String(t.height)}px track`).toBeGreaterThanOrEqual(
        t.height / 2,
      );
    }
  });

  test('table cells sit 16px in from the row edge, with 16px between columns', async ({ page }) => {
    await open(page, '#/requests');
    const cells = await page.evaluate(() => {
      const out: Record<string, string> = {};
      for (const sel of ['.rs-table-requests .table-head', '.rs-table-requests .req-row']) {
        const e = document.querySelector(sel);
        if (!e) continue;
        const cs = getComputedStyle(e);
        out[sel] = `${cs.paddingLeft} ${cs.paddingRight} gap ${cs.columnGap}`;
      }
      return out;
    });
    expect(cells).toEqual({
      '.rs-table-requests .table-head': '16px 16px gap 16px',
      '.rs-table-requests .req-row': '16px 16px gap 16px',
    });
  });
});

/** Below narrow only the gutter and the card padding change (dashboard-core "Spacing comes
 * from the 4px scale", scenario "Narrow width changes only the gutter and the card padding";
 * STYLESEED.md `density-narrow`, "gaps unchanged"). Each page's section gap, Overview's panel
 * gap and the Limits intro's gap are read as declarations and as rendered distances at
 * 390 × 844, and must equal the desktop values the test above pins. EXACT, for the reason
 * given there: these are gaps, which no face moves. */
test.describe('narrow width keeps every page and section gap (390x844)', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('sections stay 24px apart on every page, panels 16px, and the Limits intro 16px', async ({
    page,
  }) => {
    for (const name of [
      'overview',
      'requests',
      'batches',
      'costs',
      'agents',
      'providers',
      'routing',
      'limits',
      'settings',
      'users',
    ]) {
      // Setup is a centred column, not a `.rs-page`; its gaps are inline, and an inline style
      // cannot change with the width. Every gap a narrow query re-declares is held statically
      // by styles.scale.test.ts ("gaps unchanged").
      await open(page, `#/${name}`);
      const gap = await page.evaluate(() => {
        const root = document.querySelector('.rs-page');
        return root ? getComputedStyle(root).rowGap : null;
      });
      expect(gap, `the gap between ${name}'s page sections below narrow`).toBe('24px');
    }

    await open(page, '#/overview');
    const panels = await page.evaluate(() => {
      const grid = document.querySelector('.rs-grid-main-side');
      const kids = [...(grid?.children ?? [])].filter((c) => c.getBoundingClientRect().height > 0);
      const [a, b] = kids.map((c) => c.getBoundingClientRect());
      return {
        decl: grid ? getComputedStyle(grid).rowGap : null,
        // Stacked below narrow, so the panels are 16px apart in the block axis.
        apart: a && b ? b.top - a.bottom : null,
      };
    });
    expect(panels.decl, 'the gap between Overview panels below narrow').toBe('16px');
    expect(
      Math.abs((panels.apart ?? 0) - 16),
      `panels ${String(panels.apart)}px apart`,
    ).toBeLessThan(0.5);

    await open(page, '#/limits', '?budget=progress');
    const intro = await page.evaluate(() => {
      const box = document.querySelector('.limits-intro');
      const text = box?.querySelector(':scope > div')?.getBoundingClientRect();
      const action = box?.querySelector(':scope > button')?.getBoundingClientRect();
      return {
        decl: box ? getComputedStyle(box).rowGap : null,
        apart: text && action ? action.top - text.bottom : null,
      };
    });
    expect(intro.decl, 'the Limits intro gap below narrow (16px at desktop)').toBe('16px');
    expect(Math.abs((intro.apart ?? 0) - 16), `intro ${String(intro.apart)}px apart`).toBeLessThan(
      0.5,
    );
  });
});

test.describe('desktop parity against the recorded geometry (task 8.8; re-pinned by adopt-design-tokens-v2)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  /** Measured by building v0.11.0 in a git worktree, serving it beside this build, and
   * diffing landmark geometry and control heights across all nine pages at 1440x900.
   * Provenance and the full diff are in the change's `measurements.md`.
   *
   * The comparison is pinned as NUMBERS rather than run against the tag on every CI run:
   * a worktree build per run is slow, and the tag is a fixed point — re-deriving it would
   * produce the same values or mean someone rewrote history.
   *
   * RE-PINNED 2026-11-02 against adopt-design-tokens-v2's tree, not v0.27.1 (its design.md
   * Risks: "Desktop parity is then pinned against this change's tree"). That change is a
   * RECORDED desktop change (STYLESEED.md "Desktop geometry changes only through a recorded
   * change"): its height family moved `.nav-item` 31 → 32, and its type, spacing and
   * record-table treatment moved `.req-row` 35 → 37. Both are identical under forced Verdana, Georgia and Courier New on
   * macOS; the CI runner's values (`geometryCapture.spec.ts`) are pending the first push. */
  const BASELINE = {
    // Landmark geometry that must NOT move. [x, y, width, height]
    sidebar: [0, 0, 208, 900],
    // Controls already at or above the 24px floor. These values were read from BOTH
    // builds and are identical — measured in the real app, not from a control probe in
    // isolation, since a class renders at a different height depending on its content.
    // Since 2026-11-02 they are adopt-design-tokens-v2's recorded values (above).
    //
    // `.endpoint-chip` LEFT this set in narrow-geometry-tolerances. It was 28 here and is 27
    // now, because it contained `⧉` — a character no bundled font provides, drawn from a
    // platform symbol face — and replace-fallback-symbol-glyphs deliberately swapped it for an
    // SVG icon. 28 is NOT stale: it is a correct record of what v0.11.0 rendered, which is the
    // whole point of this set. Rewriting it to 27 would destroy that fact while leaving the
    // v0.11.0 provenance above it, and would assert nothing anyway — ±2 passes at either value.
    // A control we intentionally changed simply does not belong in a list of controls asserted
    // NOT to have changed. Its minimum size is covered by "every control meets the 24px floor
    // at desktop width" below, which was added with this removal because nothing else asserted
    // it above the narrow threshold.
    unchangedControls: {
      '.nav-item': 32,
      '.req-row': 37,
    },
  } as const;

  test('the sidebar and the untouched controls match the recorded geometry', async ({ page }) => {
    await open(page, '#/requests');
    const now = await page.evaluate(() => {
      const box = (sel: string): number[] | null => {
        const e = document.querySelector(sel);
        if (!e) return null;
        const r = e.getBoundingClientRect();
        return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)];
      };
      const h = (sel: string): number | null => {
        const e = document.querySelector(sel);
        return e ? Math.round(e.getBoundingClientRect().height) : null;
      };
      return {
        sidebar: box('[data-pane="sidebar"]'),
        // ONLY what `unchangedControls` asserts. `.btn-primary` and
        // `.endpoint-chip` were collected here and never read — the loop below
        // iterates the BASELINE, not this object — so two values crossed the
        // bridge each run and were discarded, reading as coverage that did not
        // exist. Both are now asserted under the geometry contract in
        // "controls stay under a ceiling as well as over the floor".
        controls: {
          '.nav-item': h('.nav-item'),
          '.req-row': h('.req-row'),
        } as Record<string, number | null>,
      };
    });

    // The sidebar's box is font-invariant — fixed width, full viewport height — so it stays
    // an exact assertion.
    expect(now.sidebar, 'the sidebar moved at desktop width').toEqual([...BASELINE.sidebar]);
    for (const [sel, expected] of Object.entries(BASELINE.unchangedControls)) {
      if (now.controls[sel] === null) continue; // not present on this page
      // ±2. The earlier note here said the app "bundles no `@font-face`" so each platform
      // falls back differently — that is false: Geist is vendored and loaded (see
      // `overlayBaseline.spec.ts`'s header for the full correction). The ±2 was sized against
      // forced face swaps, which do not occur.
      //
      // It is kept, and the reason has CHANGED. It used to be that CI had never disclosed
      // these values — it reports only assertions that FAIL — so narrowing would have been
      // inference. `geometryCapture.spec.ts` now logs them on every CI run, and on 2026-09-18
      // ubuntu-latest printed exactly 31 and 35, matching macOS: the cross-platform spread is
      // ZERO. The ±2 is therefore no longer a stand-in for missing data. It is the
      // unseen-environment margin, the same convention `overlayBaseline.spec.ts` uses (spread +
      // margin), scaled to a 31px control rather than a 700px dialog — and it has a concrete
      // job, because ubuntu-latest moves to Ubuntu 26 from 2026-10-19.
      //
      // The 2026-11-02 re-pin (32 and 37) keeps the ±2. Both values are identical under every
      // forced face on macOS, so a zero spread is expected, but the runner's capture of the new
      // values is pending the first push; read its "requests:.nav-item" / ".req-row" lines.
      expect(
        Math.abs(now.controls[sel]! - expected),
        `${sel} changed height at desktop (${expected} → ${now.controls[sel]})`,
      ).toBeLessThanOrEqual(2);
    }
  });

  test('.req-row did not grow — the cell wrapper must contribute no box at desktop', async ({
    page,
  }) => {
    // Regression guard for a defect this baseline actually caught: wrapping each cell to
    // carry its stacked-view label added a layout box, taking every request row from 35px
    // to 51px. `display: contents` removes the wrapper's box at desktop; if that is ever
    // dropped, this fails.
    await open(page, '#/requests');
    const display = await page.evaluate(() => {
      const cell = document.querySelector('.rs-cell');
      return cell ? getComputedStyle(cell).display : null;
    });
    expect(display).toBe('contents');
  });
});

test.describe('overlay paint order follows the layer registry', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('z-index is derived from the registry, not hand-assigned', async ({ page }) => {
    // Only a real browser can check this. The element carrying z-index is usually NOT the
    // registered dialog root — the modal's is its PARENT backdrop, the drawer's a SIBLING —
    // and an ancestor stacking context can trap a child's z-index entirely.
    await open(page, '#/requests');
    await page.locator('button.req-row').first().click();
    await expect(page.locator('.drawer')).toBeVisible();

    const z = await page.evaluate(() => {
      const of = (s: string): number | null => {
        const el = document.querySelector(s);
        return el ? Number(getComputedStyle(el).zIndex) : null;
      };
      return { backdrop: of('.overlay'), surface: of('.drawer') };
    });
    // One open layer → the first slot of the band, backdrop then surface.
    expect(z.backdrop).toBe(40);
    expect(z.surface).toBe(41);
    expect(z.surface! - z.backdrop!, 'a layer is a backdrop AND a surface').toBe(1);
  });

  test('an open drawer isolates the page beneath it, including the nav', async ({ page }) => {
    // Consequence of deriving paint order rather than hand-assigning it: the drawer is a
    // modal layer, so its backdrop covers the sidebar and the rail toggle cannot be
    // clicked through it. That is correct isolation — and it means the expanded nav and an
    // open drawer can no longer be reached together through the UI at all, which bears on
    // the phase-2 coexistence question recorded in the change's design.
    await open(page, '#/requests');
    await page.locator('button.req-row').first().click();
    await expect(page.locator('.drawer')).toBeVisible();

    const covered = await page.evaluate(() => {
      const t = document.querySelector('.rs-nav-toggle');
      if (!t) return null;
      const r = t.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit !== null && !t.contains(hit) && hit !== t;
    });
    expect(covered, 'the drawer backdrop does not cover the sidebar').toBe(true);
  });

  test('a popover opened inside a dialog paints above it', async ({ page }) => {
    // Task 4.3's other half. The combobox lives inside the Routing tier editor; its panel
    // used to carry a hardcoded z-index 55 chosen to sit above modals. It now derives from
    // the registry, so this asserts the DERIVATION produces the same outcome — by
    // hit-testing, because an ancestor stacking context can trap a child's z-index and a
    // declaration check would not notice.
    test.setTimeout(30_000);
    await open(page, '#/routing');
    const input = page.locator('.mp-input').first();
    if ((await input.count()) === 0) test.skip(true, 'no tier editor on this fixture');
    await input.click();
    const panel = page.locator('.mp-panel').first();
    await expect(panel).toBeVisible();

    const result = await page.evaluate(() => {
      const p = document.querySelector('.mp-panel');
      if (!p) return null;
      const r = p.getBoundingClientRect();
      const hit = document.elementFromPoint(
        Math.round(r.left + r.width / 2),
        Math.round(r.top + 10),
      );
      return {
        panelOnTop: hit !== null && (p.contains(hit) || hit === p),
        z: Number(getComputedStyle(p).zIndex),
      };
    });
    expect(result, 'picker panel missing').not.toBeNull();
    expect(result?.panelOnTop, 'the popover is not hit-testing on top').toBe(true);
    // Derived, not the old hardcoded 55.
    expect(result?.z).toBeLessThan(60);
  });

  test('no layer can overtake the toast', async ({ page }) => {
    // The band is bounded on purpose: the toast is not a dismissible layer and must stay
    // above everything, so a dynamically-ordered layer must never reach it.
    await open(page);
    await page.locator('.rs-nav-toggle').click();
    await page.waitForTimeout(200);
    const zs = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.overlay, .drawer, .modal-backdrop')]
        .map((el) => Number(getComputedStyle(el).zIndex))
        .filter((n) => Number.isFinite(n)),
    );
    for (const z of zs) expect(z, 'a layer reached the toast band').toBeLessThan(60);
  });
});

/** The Auto-performance Workload-mix rows (fix-workload-mix-phone-overflow).
 *
 * The whole-page "in-flow content stays inside its pane" assertion above catches the
 * shipped 320px overflow on the DEFAULT fixture; these tests add the parts an
 * element-box page sweep cannot: they assert the actual text GLYPHS (via Range rects,
 * not only element boxes) stay inside the pane, that no required figure is clipped or
 * ellipsised to fit, and that every honesty state the view-model can emit — routed
 * counts, the bare `unknown` (no dash; adopt-figure-states 4.2), free `$0`, priced,
 * `N unknown`, and attempt-only `0%` — is present at phone width. The default fixture carries only some of those states, so the
 * `?workload=boundary` / `?workload=attempt-only` variants supply the rest. A companion
 * block pins that desktop rendering does NOT reflow. */

/** Geometry + visibility state of everything under `selector`, measured against the
 * content pane. Reports content that ESCAPES the pane (element boxes AND text-node Range
 * rects, so glyphs spilling a container whose own box fits are caught), content that is
 * CLIPPED (overflow hidden/clip or text-overflow ellipsis), and content that is HIDDEN
 * while still carrying text (display:none / visibility:hidden|collapse, or a non-empty
 * text node with a zero-area range). The hidden check matters because a required figure
 * removed from layout still lives in `textContent`: without it a "satisfy the box check
 * by hiding the value" fix would pass, which the workload-mix honesty contract forbids. */
async function paneOverflow(
  page: Page,
  selector: string,
): Promise<{ count: number; escapes: string[]; clipped: string[]; hidden: string[] }> {
  return page.evaluate((sel) => {
    const pane = document.querySelector('[data-pane="content"]');
    if (!pane) return { count: 0, escapes: ['no content pane'], clipped: [], hidden: [] };
    const bound = pane.getBoundingClientRect();
    const roots = [...document.querySelectorAll(sel)];
    const escapes: string[] = [];
    const clipped: string[] = [];
    const hidden: string[] = [];
    const over = (right: number): boolean => right > bound.right + 1;
    const short = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 30);
    for (const root of roots) {
      for (const el of [root, ...root.querySelectorAll('*')]) {
        const s = getComputedStyle(el);
        if (s.position === 'fixed' || s.position === 'absolute') continue;
        const text = (el.textContent ?? '').trim();
        // Hidden-but-present: removed from layout yet still in textContent.
        if (
          text.length > 0 &&
          (s.display === 'none' || s.visibility === 'hidden' || s.visibility === 'collapse')
        ) {
          hidden.push(
            `${el.tagName} display=${s.display} visibility=${s.visibility} "${short(el.textContent ?? '')}"`,
          );
          continue;
        }
        const r = el.getBoundingClientRect();
        if (r.width > 0 && over(r.right)) {
          escapes.push(
            `${el.tagName} over=${String(Math.round(r.right - bound.right))}px "${short(el.textContent ?? '')}"`,
          );
        }
        const hides = s.overflowX === 'hidden' || s.overflowX === 'clip';
        if ((hides || s.textOverflow === 'ellipsis') && text.length > 0) {
          clipped.push(
            `${el.tagName} overflowX=${s.overflowX} textOverflow=${s.textOverflow} "${short(el.textContent ?? '')}"`,
          );
        }
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const text = (n.textContent ?? '').trim();
        if (!text) continue;
        const range = document.createRange();
        range.selectNodeContents(n);
        const r = range.getBoundingClientRect();
        // A non-empty text node with a zero-area range is collapsed / hidden.
        if (r.width === 0 && r.height === 0) {
          hidden.push(`TEXT zero-area "${short(n.textContent ?? '')}"`);
          continue;
        }
        if (over(r.right)) {
          escapes.push(
            `TEXT over=${String(Math.round(r.right - bound.right))}px "${short(n.textContent ?? '')}"`,
          );
        }
      }
    }
    return {
      count: roots.length,
      escapes: escapes.slice(0, 10),
      clipped: clipped.slice(0, 10),
      hidden: hidden.slice(0, 10),
    };
  }, selector);
}

/* ---- request figure states (adopt-figure-states task 2.2; design Risks 1 and 2) ----
 *
 * `?requests=states` (browserHarness.tsx) heads the list with one row per cost-cell state the
 * vocabulary adds and a usage-estimated row at adversarial counts. Each state is wider than the
 * `$0.0000` it replaces, and `· est. usage` can push the tokens cell onto a second line, so
 * each row is measured: inside the pane, its tokens and cost figures inside their own cells
 * (and, while the table is a grid, inside their own columns), `· est. usage` on one line, and
 * no cost string clipped, ellipsized or hidden.
 *
 * The recorded desktop delta (design Risk 1, measured 2026-11-03 at 1440×900): each
 * usage-estimated row here (`912.3k↑ 45.7k↓ · est. usage`, `state-usage` and `state-free-est`)
 * wraps its tokens cell to two lines and stands 49px tall, against the 37px default-row pin
 * (`requests:.req-row` and `overview:.req-row` in the geometry capture), which does not move;
 * every other state row stays 37px. The marker wraps whole, so the row grows by one line and
 * the marker never splits. */
const STATE_ROWS = [
  { id: 'state-usage', cost: '$0.0123', usage: true },
  { id: 'state-free', cost: '$0 free', usage: false },
  { id: 'state-free-est', cost: '$0 free · est.', usage: true },
  { id: 'state-included', cost: 'included', usage: false },
  { id: 'state-unknown', cost: 'unknown', usage: false },
  { id: 'state-speck', cost: '<$0.0001', usage: false },
  { id: 'state-not-billed', cost: '$0 · not billed', usage: true },
] as const;

interface StateRowGeometry {
  cost: string;
  marker: boolean;
  markerLines: number;
  tokensLines: number;
  grid: boolean;
  problems: string[];
}

async function figureStateRows(page: Page): Promise<StateRowGeometry[]> {
  return page.evaluate((n) => {
    const pane = document.querySelector('[data-pane="content"]')!.getBoundingClientRect();
    const rows = [
      ...document.querySelectorAll<HTMLElement>('.rs-table-requests button.req-row'),
    ].slice(0, n);
    const value = (row: Element, label: string): HTMLElement => {
      const cell = [...row.querySelectorAll('.rs-cell')].find(
        (c) => c.querySelector('.rs-cell-label')?.textContent === label,
      );
      const v = cell?.querySelector<HTMLElement>(':scope > :not(.rs-cell-label)');
      if (!v) throw new Error(`no ${label} cell`);
      return v;
    };
    const r1 = (v: number): number => Math.round(v * 10) / 10;
    return rows.map((row) => {
      const problems: string[] = [];
      const inside = (what: string, r: DOMRect, b: DOMRect): void => {
        if (r.left < b.left - 1 || r.right > b.right + 1) {
          problems.push(
            `${what} [${String(r1(r.left))}, ${String(r1(r.right))}] outside [${String(r1(b.left))}, ${String(r1(b.right))}]`,
          );
        }
      };
      const grid = getComputedStyle(row).display === 'grid';
      inside('row', row.getBoundingClientRect(), pane);
      const tokens = value(row, 'Tokens');
      const cost = value(row, 'Cost');
      for (const [name, el] of [
        ['tokens', tokens],
        ['cost', cost],
      ] as const) {
        const box = el.getBoundingClientRect();
        inside(name, box, pane);
        const s = getComputedStyle(el);
        if (s.display === 'none' || s.visibility !== 'visible') problems.push(`${name} hidden`);
        if (s.textOverflow === 'ellipsis') problems.push(`${name} ellipsized`);
        if (s.overflowX === 'hidden' || s.overflowX === 'clip') problems.push(`${name} clips`);
        if (el.scrollWidth > el.clientWidth + 1) {
          problems.push(
            `${name} content ${String(el.scrollWidth)} > box ${String(el.clientWidth)}`,
          );
        }
        for (const part of el.querySelectorAll<HTMLElement>('span:not(.sr-only)')) {
          if (part.closest('.sr-only')) continue;
          inside(`${name} part "${part.textContent ?? ''}"`, part.getBoundingClientRect(), box);
        }
      }
      if (grid) {
        // A figure wider than its 0.9fr / 0.7fr track would paint into the next column.
        const latency = value(row, 'Latency').getBoundingClientRect();
        const c = cost.getBoundingClientRect();
        const t = tokens.getBoundingClientRect();
        if (t.right > c.left + 1) problems.push('tokens bleeds into the cost column');
        if (c.right > latency.left + 1) problems.push('cost bleeds into the latency column');
      }
      const marker =
        [...tokens.querySelectorAll<HTMLElement>('span')].find(
          (sp) => sp.textContent === '· est. usage' && sp.children.length === 0,
        ) ?? null;
      const visible = tokens.querySelector<HTMLElement>('[aria-hidden="true"]');
      const lineHeight = visible ? parseFloat(getComputedStyle(visible).lineHeight) : 0;
      return {
        cost: (cost.textContent ?? '').replace(/\s+/g, ' ').trim(),
        marker: marker !== null,
        markerLines: marker ? marker.getClientRects().length : 0,
        tokensLines:
          visible && lineHeight > 0
            ? Math.round(visible.getBoundingClientRect().height / lineHeight)
            : 0,
        grid,
        problems,
      };
    });
  }, STATE_ROWS.length);
}

for (const vp of [MATRIX[0], MATRIX[3], MATRIX[4]]) {
  test.describe(`request figure states stay whole inside the pane @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('each state row keeps its words whole: no escape, no clip, `· est. usage` on one line', async ({
      page,
    }) => {
      await open(page, '#/requests', '?requests=states');
      await page.waitForSelector('.rs-table-requests button.req-row');
      const rows = await figureStateRows(page);
      expect(rows.map((r) => r.cost)).toEqual(STATE_ROWS.map((r) => r.cost));
      expect(rows.map((r) => r.marker)).toEqual(STATE_ROWS.map((r) => r.usage));
      for (const [i, r] of rows.entries()) {
        const id = STATE_ROWS[i]!.id;
        expect(r.problems, `${id} @ ${vp.name}`).toEqual([]);
        if (r.marker) expect(r.markerLines, `${id}: · est. usage split across lines`).toBe(1);
      }
      // The table is a grid wherever its container is at least the stack width, 640px: the
      // one-line form at 1440, a priority-narrowed form at 1025 (add-docked-inspector 6.2), and
      // stacked records only at 320×568. Both figures stay on line one in both grid forms, so
      // the column-bleed checks above apply to each.
      expect(rows.every((r) => r.grid)).toBe(vp.width !== 320);
    });

    // stop-pricing-subscriptions 6.6 (dashboard-analytics "Requests table cost cell reads
    // included"; design D6): plan traffic is the bare word in Ink 2, one word of eight characters
    // in the cost track, never `$0`, never green (green is `free`'s), never Ink 3 (`unknown`'s),
    // never `· est.`. The `state-included` row is a subscription row recorded at zero.
    test('the `included` cost cell is the bare word in Ink 2, whole, with no `$0`, green or estimate', async ({
      page,
    }) => {
      await open(page, '#/requests', '?requests=states');
      await page.waitForSelector('.rs-table-requests button.req-row');
      const index = STATE_ROWS.findIndex((r) => r.id === 'state-included');
      expect(index, 'the state-included row is in the expected list').toBeGreaterThanOrEqual(0);
      const cell = await page.evaluate((i) => {
        const row = document.querySelectorAll<HTMLElement>('.rs-table-requests button.req-row')[i]!;
        const value = [...row.querySelectorAll('.rs-cell')]
          .find((c) => c.querySelector('.rs-cell-label')?.textContent === 'Cost')
          ?.querySelector<HTMLElement>(':scope > :not(.rs-cell-label)');
        if (!value) throw new Error('no Cost cell');
        const colour = (token: string): string => {
          const probe = document.createElement('span');
          probe.style.color = `var(${token})`;
          document.body.append(probe);
          const got = getComputedStyle(probe).color;
          probe.remove();
          return got;
        };
        const words = [...value.querySelectorAll<HTMLElement>('span')].filter(
          (sp) => sp.children.length === 0 && !sp.closest('.sr-only'),
        );
        return {
          text: (value.textContent ?? '').replace(/\s+/g, ' ').trim(),
          words: words.map((w) => w.textContent ?? ''),
          colour: words[0] ? getComputedStyle(words[0]).color : null,
          ink2: colour('--text2'),
          ink3: colour('--text3'),
          green: colour('--green-text'),
        };
      }, index);
      expect(cell.text).toBe('included');
      expect(cell.words, 'one part: no `$0`, no `free`, no `· est.`').toEqual(['included']);
      expect(cell.colour, 'Ink 2').toBe(cell.ink2);
      expect(cell.colour, 'never the unknown word’s Ink 3').not.toBe(cell.ink3);
      expect(cell.colour, 'never free’s green').not.toBe(cell.green);
    });
  });
}

/* ---- batch figure states (adopt-figure-states task 5.3; design Risk "Wider strings in fixed
 * tracks") ----
 *
 * `?batches=states` (browserHarness.tsx) heads the list with an active job's `≤ $3.00` ceiling
 * above `reserved, not spent`, and a terminal job whose null settled cost reads `unknown`.
 * Each Cost cell is measured: inside the pane, every line inside its cell (and, while the table
 * is a grid, inside its own column), and nothing clipped, ellipsized or hidden. */
for (const vp of [MATRIX[0], MATRIX[3], MATRIX[4]]) {
  test.describe(`batch figure states stay whole inside the pane @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('the `≤ $3.00` ceiling and the `unknown` settled cost keep their words whole', async ({
      page,
    }) => {
      await open(page, '#/batches', '?batches=states');
      await page.waitForSelector('[data-batch-job="bj-unknown"]');
      const cells = await page.evaluate(() => {
        const pane = document.querySelector('[data-pane="content"]')!.getBoundingClientRect();
        return ['bj-ceiling', 'bj-unknown'].map((id) => {
          const row = document.querySelector<HTMLElement>(`[data-batch-job="${id}"]`)!;
          const cell = [...row.querySelectorAll<HTMLElement>('.rs-cell')].find(
            (c) => c.querySelector('.rs-cell-label')?.textContent === 'Cost',
          )!;
          const value = cell.querySelector<HTMLElement>('.cell-figure')!;
          const problems: string[] = [];
          // In the grid the cell wrapper is `display: contents`, so the value is the grid item
          // and its box is the column's.
          const box = value.getBoundingClientRect();
          const grid = getComputedStyle(row).display === 'grid';
          const lines = [...value.querySelectorAll<HTMLElement>('span')].filter(
            (sp) => sp.children.length === 0,
          );
          for (const el of [value, ...lines]) {
            const r = el.getBoundingClientRect();
            const what = `"${el.textContent ?? ''}"`;
            if (r.left < pane.left - 1 || r.right > pane.right + 1)
              problems.push(`${what} escapes the pane`);
            if (grid && el !== value && (r.left < box.left - 1 || r.right > box.right + 1))
              problems.push(`${what} leaves its column`);
            const s = getComputedStyle(el);
            if (s.display === 'none' || s.visibility !== 'visible') problems.push(`${what} hidden`);
            if (s.textOverflow === 'ellipsis') problems.push(`${what} ellipsized`);
            if (s.overflowX === 'hidden' || s.overflowX === 'clip') problems.push(`${what} clips`);
            if (el.scrollWidth > el.clientWidth + 1) problems.push(`${what} overflows its box`);
          }
          return { id, texts: lines.map((l) => l.textContent ?? ''), problems };
        });
      });
      expect(cells[0]!.texts).toEqual(['≤ $3.00', 'reserved, not spent']);
      expect(cells[1]!.texts).toEqual(['unknown']);
      for (const c of cells) expect(c.problems, `${c.id} @ ${vp.name}`).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, 'the document overflows').toBeLessThanOrEqual(1);
    });
  });
}

/* ---- the agent strip's failure notice (adopt-figure-states task 3.2, flag F9) ----
 *
 * A failed agent-strip read is the shared Info notice with its own Retry, in the strip's
 * Agents row beside the overline. No default fixture fails that read, so the pinned geometry
 * cannot see it: the failure is set on the harness store, and the strip is measured where the
 * notice is widest against its row (a phone, the coarse-pointer laptop, the desktop pin). The
 * notice stays inside the pane and the strip's panel, nothing in it is clipped or hidden, its
 * Retry meets its floor, and at desktop it shares the overline's line. */
for (const vp of [MATRIX[0], MATRIX[3], MATRIX[4]]) {
  test.describe(`the agent strip's failure notice fits the strip @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('the notice and its Retry stay inside the strip, whole, at their floor', async ({
      page,
    }) => {
      await open(page, '#/overview');
      await page.waitForSelector('[data-testid="agent-strip"]');
      await page.evaluate(() => {
        const s = (
          globalThis as unknown as {
            __harnessStore: { setState: (v: Record<string, unknown>) => void };
          }
        ).__harnessStore;
        s.setState({ agentStripLoaded: false, agentStripError: 'agent activity down' });
      });
      await page.waitForSelector('[data-testid="agent-strip"] .notice');
      const overflow = await paneOverflow(page, '[data-testid="agent-strip"]');
      expect(overflow.count).toBe(1);
      expect(overflow.escapes, `escapes @ ${vp.name}`).toEqual([]);
      expect(overflow.clipped, `clipped @ ${vp.name}`).toEqual([]);
      expect(overflow.hidden, `hidden @ ${vp.name}`).toEqual([]);
      const g = await page.evaluate(() => {
        const box = (el: Element) => el.getBoundingClientRect();
        const panel = document.querySelector('[data-testid="agent-strip"]')!;
        const notice = panel.querySelector('.notice')!;
        const label = panel.querySelector('.upper-label')!;
        const retry = notice.querySelector('button')!;
        const p = box(panel);
        const pad = parseFloat(getComputedStyle(panel).paddingRight);
        const n = box(notice);
        const l = box(label);
        const r = box(retry);
        return {
          body: notice.querySelector('.notice-body')?.textContent ?? '',
          inside: n.left >= p.left + pad - 1 && n.right <= p.right - pad + 1,
          sameLine: l.top + l.height / 2 > n.top && l.top + l.height / 2 < n.bottom,
          retry: { width: r.width, height: r.height, inside: r.right <= n.right + 1 },
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(g.body).toBe('Agent activity couldn’t be loaded. Routing is unaffected.');
      expect(g.inside, 'the notice leaves the strip panel').toBe(true);
      expect(g.retry.inside, 'Retry leaves the notice').toBe(true);
      expect(g.retry.height).toBeGreaterThanOrEqual(vp.width <= 768 ? 44 : 24);
      expect(g.retry.width).toBeGreaterThanOrEqual(24);
      if (vp.width === 1440) expect(g.sameLine, 'the notice wrapped under the overline').toBe(true);
      expect(g.docOverflow, 'the document overflows').toBeLessThanOrEqual(1);
    });
  });
}

/** The normalized text of every workload-mix row, in DOM order, for row-specific
 * assertions (a state must be present ON ITS OWN row, not merely somewhere on the page). */
async function workloadRowTexts(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('[data-testid="workload-row"]')].map((r) =>
      (r.textContent ?? '').replace(/\s+/g, ' ').trim(),
    ),
  );
}

const ROW = '[data-testid="workload-row"]';

/** The workload mix lives in the Workload claim stage's detail on the Auto routing tab
 * (redesign-auto-routing-pipeline D8): open the tab, then that stage. */
async function openWorkloadMix(page: Page): Promise<void> {
  await openRoutingSection(page, 'Auto routing');
  await expandStage(page, 'Workload claim');
}

test.describe('Workload-mix rows at phone width', () => {
  test.use({ viewport: { width: 320, height: 568 } });

  test('the default fixture rows stay inside the pane, whole and unclipped', async ({ page }) => {
    await open(page, '#/routing');
    await openWorkloadMix(page);
    await page.waitForSelector(ROW);
    const geom = await paneOverflow(page, ROW);
    const texts = await workloadRowTexts(page);
    // The default fixture is none / code / structured (see DEFAULT_AUTO_PERF): the
    // long none label, and `code` carrying the "$1.3100 · 1 unknown" qualifier.
    expect(geom.count).toBe(3);
    const noneRow = texts.find((t) => t.includes('no specialist workload'));
    const codeRow = texts.find((t) => t.startsWith('code'));
    expect(noneRow, 'the long none-label row is present').toBeTruthy();
    expect(codeRow ?? '', 'the code row keeps its partial-unknown qualifier').toContain(
      '1 unknown',
    );
    expect(geom.hidden, 'no required workload figure may be hidden').toEqual([]);
    expect(geom.clipped, 'no required workload figure may be clipped or ellipsised').toEqual([]);
    expect(geom.escapes, 'workload rows escape the pane at 320px').toEqual([]);
  });

  test('every pricing / routing state stays inside the pane', async ({ page }) => {
    await open(page, '#/routing', '?workload=boundary');
    await openWorkloadMix(page);
    await page.waitForSelector(ROW);
    const geom = await paneOverflow(page, ROW);
    const texts = await workloadRowTexts(page);
    expect(geom.count).toBe(5);
    const codeRow = texts.find((t) => t.startsWith('code')) ?? '';
    const visionRow = texts.find((t) => t.startsWith('vision')) ?? '';
    const structuredRow = texts.find((t) => t.startsWith('structured')) ?? '';
    const noneRow = texts.find((t) => t.includes('no specialist workload')) ?? '';
    const writingRow = texts.find((t) => t.startsWith('writing')) ?? '';
    // Each honesty state is present ON ITS OWN row — not merely somewhere on the page.
    expect(codeRow, 'routed count on the code row').toContain('7 routed');
    expect(codeRow, 'ordinary priced spend on the code row').toContain('$12.3400');
    // Null spend is the bare word `unknown`: no dash and no dollar figure (adopt-figure-states
    // 4.2; dashboard-analytics "Workload-mix analytics remain complete at narrow width").
    expect(visionRow, 'null spend renders "unknown" on the vision row').toContain('unknown');
    expect(visionRow, 'null spend takes no dash on the vision row').not.toContain('—');
    expect(visionRow, 'null spend shows no dollar figure').not.toContain('$');
    expect(structuredRow, 'partial-pricing qualifier on the structured row').toContain('1 unknown');
    expect(noneRow, 'free spend renders $0 on the none row').toContain('$0.0000');
    expect(noneRow, 'a free $0 carries NO unknown qualifier').not.toContain('unknown');
    expect(writingRow, 'a request-zero attempt-only class shows a 0% share').toContain('0%');
    expect(geom.hidden, 'no required workload figure may be hidden').toEqual([]);
    expect(geom.clipped, 'no required workload figure may be clipped or ellipsised').toEqual([]);
    expect(geom.escapes, 'a workload state escapes the pane at 320px').toEqual([]);
  });

  test('the attempt-only state renders its row and note inside the pane', async ({ page }) => {
    await open(page, '#/routing', '?workload=attempt-only');
    await openWorkloadMix(page);
    await page.waitForSelector('[data-testid="workload-mix"]');
    const note = await page.locator('[data-testid="workload-mix-attempt-only"]').textContent();
    expect(note, 'the attempt-only disclosure must render, not the empty affordance').toContain(
      'attempt spend but no classified parent requests',
    );
    const rowGeom = await paneOverflow(page, ROW);
    const noteGeom = await paneOverflow(page, '[data-testid="workload-mix-attempt-only"]');
    const texts = await workloadRowTexts(page);
    expect(rowGeom.count).toBe(1);
    expect(texts[0] ?? '', 'the attempt-only row shows a 0% share').toContain('0%');
    expect(rowGeom.hidden, 'the attempt-only row hides a figure').toEqual([]);
    expect(rowGeom.clipped, 'the attempt-only row clips a figure').toEqual([]);
    expect(rowGeom.escapes, 'the attempt-only row escapes the pane at 320px').toEqual([]);
    expect(
      noteGeom.hidden.concat(noteGeom.escapes),
      'the attempt-only note escapes the pane',
    ).toEqual([]);
  });
});

for (const vp of [
  { name: '1025x768', width: 1025, height: 768 },
  { name: '1440x900', width: 1440, height: 900 },
] as const) {
  test.describe(`Workload-mix rows keep their one-line desktop layout @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    // Direct Routing-page parity: the existing v0.11.0 baseline suite only opens Requests,
    // so nothing else proves the fix stays narrow-only here. Holds before AND after the
    // `rs-wrap` addition, since that class contributes nothing above 768px.
    test('rows stay a single non-wrapping flex line with unchanged typography', async ({
      page,
    }) => {
      await open(page, '#/routing');
      await openWorkloadMix(page);
      await page.waitForSelector('[data-testid="workload-row"]');
      const rows = await page.evaluate(() =>
        [...document.querySelectorAll('[data-testid="workload-row"]')].map((row) => {
          const s = getComputedStyle(row);
          const kids = [...row.children];
          const rowH = row.getBoundingClientRect().height;
          const maxKidH = Math.max(...kids.map((k) => k.getBoundingClientRect().height));
          const first = kids[0];
          const second = kids[1];
          return {
            display: s.display,
            flexWrap: s.flexWrap,
            gap: s.gap,
            fontSize: s.fontSize,
            lineHeight: s.lineHeight,
            childCount: kids.length,
            // One flex line: the row is no taller than its tallest child. A wrapped
            // container would stack a second line and exceed it. (align-items:center
            // means child TOPS legitimately differ, so height — not top — is the test.)
            oneFlexLine: rowH <= maxKidH + 1,
            firstIsLabel: !!first && !first.classList.contains('figure'),
            secondIsFigure: !!second && second.classList.contains('figure'),
          };
        }),
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.display).toBe('flex');
        expect(r.flexWrap, 'desktop workload rows must not reflow').toBe('nowrap');
        // On the 4px spacing scale (adopt-design-tokens-v2 D6), a recorded spacing-scale
        // change: it was an off-scale 10px.
        expect(r.gap).toBe('8px');
        expect(r.fontSize).toBe('11px');
        // The Caption role's 16px line (adopt-design-tokens-v2 D5), a recorded type-scale
        // change: it was an off-grid unitless 1.7 (18.7px).
        expect(r.lineHeight).toBe('16px');
        expect(r.childCount).toBe(4);
        expect(r.oneFlexLine, 'the row stays a single flex line at desktop').toBe(true);
        expect(r.firstIsLabel, 'the class label leads the row').toBe(true);
        // The share and counts are figures: tabular Geist, never Mono (adopt-design-tokens-v2
        // task 9.1, a recorded type change: this span was `.mono`).
        expect(r.secondIsFigure, 'the figure stat span follows the label').toBe(true);
      }
    });

    test('null spend reads the bare word `unknown`, with no dash, on its one line', async ({
      page,
    }) => {
      // adopt-figure-states 4.2: the desktop half of the narrow-width honesty check, on the
      // fixture that carries the null-spend row.
      await open(page, '#/routing', '?workload=boundary');
      await openWorkloadMix(page);
      await page.waitForSelector(ROW);
      const texts = await workloadRowTexts(page);
      const visionRow = texts.find((t) => t.startsWith('vision')) ?? '';
      expect(visionRow, 'null spend renders "unknown" on the vision row').toContain('unknown');
      expect(visionRow, 'null spend takes no dash on the vision row').not.toContain('—');
      expect(visionRow, 'null spend shows no dollar figure').not.toContain('$');
      const vision = await page.evaluate(() => {
        const row = [...document.querySelectorAll('[data-testid="workload-row"]')].find((r) =>
          (r.textContent ?? '').trim().startsWith('vision'),
        )!;
        const kids = [...row.children];
        return {
          flexWrap: getComputedStyle(row).flexWrap,
          oneFlexLine:
            row.getBoundingClientRect().height <=
            Math.max(...kids.map((k) => k.getBoundingClientRect().height)) + 1,
        };
      });
      expect(vision.flexWrap).toBe('nowrap');
      expect(vision.oneFlexLine, 'the unknown row stays a single flex line').toBe(true);
      const geom = await paneOverflow(page, ROW);
      expect(geom.hidden.concat(geom.clipped, geom.escapes)).toEqual([]);
    });
  });
}

/** The Targets matrix (redesign-auto-routing-pipeline D9, task 7.2), measured on its
 * worst case: `?targets=1` puts every cell state on screen at once — the long model id
 * and provider label, a tier with fallbacks, shadowed and unresolved rules, an empty-tier
 * claim — over a catalog whose labels push every picker to its 220px cap. Below
 * `table-fit-targets` each row must become a stacked record; these prove it does at the
 * WCAG reflow width, and that its field labels are real text rather than paint. */
const MATRIX_COLUMNS = ['claim', 'strong', 'cheap'] as const;
const MATRIX_ROWS = 6; // "Any request" + code, vision, structured, research, writing

async function openTargetsMatrix(page: Page, query = '?targets=1'): Promise<void> {
  await open(page, '#/routing', query);
  await openRoutingSection(page, 'Auto routing');
  await page
    .getByRole('group', { name: 'Auto routing views' })
    .getByRole('button', { name: 'Targets', exact: true })
    .click();
  await page.locator('[data-testid="targets-matrix"]').waitFor({ state: 'visible' });
  await expect(page.locator('[data-testid="targets-row"]')).toHaveCount(MATRIX_ROWS);
}

test.describe('Targets matrix at the reflow width (?targets=1)', () => {
  test.use({ viewport: { width: 320, height: 568 } });

  test('the worst-case matrix does not overflow the document or its pane', async ({ page }) => {
    await openTargetsMatrix(page);
    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(
      overflow.scrollWidth,
      `the Targets matrix overflows at 320x568 (${String(overflow.scrollWidth)} > ${String(overflow.clientWidth)})`,
    ).toBeLessThanOrEqual(overflow.clientWidth + 1);
    // Glyphs as well as boxes: a long model id spilling a cell whose own box fits would
    // pass the document check above.
    const geom = await paneOverflow(page, '[data-testid="targets-matrix"]');
    expect(geom.count).toBe(1);
    expect(geom.escapes, 'Targets matrix content escapes the pane at 320px').toEqual([]);
  });

  test('every stacked field carries a real, visible label element', async ({ page }) => {
    await openTargetsMatrix(page);
    const shape = await page.evaluate(() => {
      const head = document.querySelector('.tm-head');
      const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="targets-row"]')];
      const problems: string[] = [];
      const fields: { row: string; column: string; label: string }[] = [];
      const generated = (el: Element): boolean =>
        ['::before', '::after'].some((p) => {
          const c = getComputedStyle(el, p).content;
          return c !== 'none' && c !== 'normal' && c !== '""';
        });
      for (const row of rows) {
        const id = row.dataset['row'] ?? '?';
        const grid = row.querySelector(':scope > .rs-grid-targets');
        const display = grid ? getComputedStyle(grid).display : 'missing';
        if (display !== 'block') problems.push(`${id}: expected stacked layout, got ${display}`);
        const cells = row.querySelectorAll<HTMLElement>('.tm-summary[data-column]');
        for (const cell of cells) {
          const column = cell.dataset['column'] ?? '?';
          const label = cell.querySelector(':scope > .tm-summary-label');
          if (!label) {
            problems.push(`${id}/${column}: no label element`);
            continue;
          }
          const text = (label.textContent ?? '').replace(/\s+/g, ' ').trim();
          const s = getComputedStyle(label);
          const r = label.getBoundingClientRect();
          const c = cell.getBoundingClientRect();
          // Real: a DOM element with its own text — not a pseudo-element, not an
          // aria-label — laid out in flow at a readable size, inside its own cell.
          if (text.length === 0) problems.push(`${id}/${column}: empty label`);
          if (generated(label) || generated(cell))
            problems.push(`${id}/${column}: label text is generated content`);
          if (s.position !== 'static') problems.push(`${id}/${column}: label is ${s.position}`);
          if (s.display === 'none' || s.visibility !== 'visible')
            problems.push(`${id}/${column}: label is hidden`);
          const clip = s.getPropertyValue('clip');
          if (clip !== 'auto' || s.overflow !== 'visible')
            problems.push(
              `${id}/${column}: label is clipped (clip=${clip}, overflow=${s.overflow})`,
            );
          if (r.width < 20 || r.height < 8)
            problems.push(`${id}/${column}: label is ${String(r.width)}x${String(r.height)}`);
          if (r.left < c.left - 0.5 || r.right > c.right + 0.5 || r.top < c.top - 0.5)
            problems.push(`${id}/${column}: label sits outside its cell`);
          fields.push({ row: id, column, label: text });
        }
      }
      return {
        head: head ? getComputedStyle(head).display : null,
        rows: rows.length,
        fields,
        problems: problems.slice(0, 12),
      };
    });
    // Stacked: the column header goes, so the per-field labels are the only names left.
    expect(shape.head, 'the column header still shows in the stacked layout').toBe('none');
    expect(shape.rows).toBe(MATRIX_ROWS);
    expect(shape.problems, 'stacked matrix labels').toEqual([]);
    // Every field of every row is labelled — the three targets; no Detected column
    // (split-auto-routing-readout-setup D9) — and each label names its own column.
    expect(shape.fields).toHaveLength(MATRIX_ROWS * MATRIX_COLUMNS.length);
    const want: Record<string, RegExp> = {
      claim: /^Claim$/,
      strong: /^Strong$/,
      cheap: /^Cheap$/,
    };
    for (const f of shape.fields) {
      expect(f.label, `${f.row}/${f.column} label`).toMatch(want[f.column] ?? /^$/);
    }
  });
});

/** A batch-only tier in the matrix (clarify-batch-reserved-tier-refusal task 6.5). `?targets=batch`
 * holds every entry of the nightly tier for batch, so a generic band, a claim and a class-scoped
 * band all target a tier that serves no synchronous request. Each cell's warning opens "Every
 * model in this tier is reserved for batch" — longer than the empty tier's — and must wrap inside
 * its cell rather than widen the row or the document at any locked width. */
for (const vp of [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
  { name: '320x568', width: 320, height: 568 },
]) {
  test.describe(`Targets matrix with a batch-only tier @${vp.name} (?targets=batch)`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('its three warnings state the reservation and stay inside the pane', async ({ page }) => {
      await openTargetsMatrix(page, '?targets=batch');
      const warnings = page.locator('[data-testid="cell-batch-only"]');
      const texts: string[] = [];
      for (const button of await page.getByRole('button', { name: /^Edit targets for / }).all()) {
        await button.click();
        for (const warning of await warnings.all()) {
          const copy = (await warning.innerText()).replace(/\s+/g, ' ').trim();
          expect(copy).toContain('Every model in this tier is reserved for batch');
          expect(copy).not.toContain('no models');
          texts.push(copy);
          const outside = await warning.evaluate((element) => {
            const cell = element.closest('[data-testid="targets-cell"]')!;
            const a = element.getBoundingClientRect();
            const b = cell.getBoundingClientRect();
            return a.left < b.left - 0.5 || a.right > b.right + 0.5;
          });
          expect(outside).toBe(false);
        }
        await expectNoSidewaysScroll(page, 'Targets editor');
        const back = page.getByRole('button', { name: 'Back to targets' });
        if (await back.isVisible()) await back.click();
      }
      await expectNoSidewaysScroll(page, 'Targets matrix');
      expect(texts).toHaveLength(3);
      // The three consequence endings, one each.
      expect(texts.filter((t) => t.includes('the band steers nothing'))).toHaveLength(1);
      expect(texts.filter((t) => t.includes('requests are not claimed'))).toHaveLength(1);
      expect(texts.filter((t) => t.includes('is unroutable for the class'))).toHaveLength(1);
    });
  });
}

test.describe('Targets matrix above table-fit-targets (?targets=1)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('stays a grid under its header, with the field labels read but not shown', async ({
    page,
  }) => {
    // The other side of the threshold: at 1440 the matrix's content box clears 900px, so
    // the query must NOT fire. The labels stay in the DOM — every picker keeps one
    // accessible name at every width — but are visually hidden behind the header.
    await openTargetsMatrix(page);
    const shape = await page.evaluate(() => {
      const head = document.querySelector('.tm-head');
      const row = document.querySelector('[data-testid="targets-row"] > .rs-grid-targets');
      const labels = [
        ...document.querySelectorAll('[data-testid="targets-row"] .tm-summary-label'),
      ];
      return {
        head: head ? getComputedStyle(head).display : null,
        row: row ? getComputedStyle(row).display : null,
        labels: labels.length,
        shown: labels.filter((l) => l.getBoundingClientRect().width > 1).length,
        empty: labels.filter((l) => (l.textContent ?? '').trim().length === 0).length,
      };
    });
    expect(shape.head).toBe('grid');
    expect(shape.row).toBe('grid');
    expect(shape.labels).toBe(MATRIX_ROWS * MATRIX_COLUMNS.length);
    expect(shape.empty, 'a field label lost its text').toBe(0);
    expect(shape.shown, 'field labels show beside the column header at desktop').toBe(0);
  });

  test('opens each workload in one dedicated editor with controls inside its bounds', async ({
    page,
  }) => {
    await openTargetsMatrix(page);
    const editor = page.locator('.rs-target-editor');
    const selectors = page.getByRole('button', { name: /^Edit targets for / });
    await expect(selectors).toHaveCount(MATRIX_ROWS);
    let measured = 0;
    for (const selector of await selectors.all()) {
      await selector.click();
      await expect(editor).toBeVisible();
      const panel = await boxOfSel(page, '.rs-target-editor');
      for (const picker of await boxesIn(page, '.rs-target-editor', '.tm-picker')) {
        expect(inside(picker, panel), 'the picker escapes the editor').toBe(true);
        measured += 1;
      }
    }
    expect(measured).toBeGreaterThanOrEqual(9);
  });
});

// ---------------------------------------------------------------------------------------
// Pipeline rows line up by construction (split-auto-routing-readout-setup D2). The list is
// one grid and every row a subgrid of its columns, so the assertions here are about EDGES:
// every action box at one position, every row's first line shared, and the phone records'
// one right edge. The geometry is read from the rendered rows, never from declarations.
// ---------------------------------------------------------------------------------------

type Box = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

/** Every Pipeline row's parts, as rendered boxes. The status and the name are read by their
 * FIRST line, so a status that wraps (or a savings block below) cannot hide a part that
 * left line one. */
async function pipelineRows(page: Page) {
  return page.evaluate(() => {
    const rect = (el: Element | null | undefined): Box | null => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return null;
      return {
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    };
    /** The first line box of an element's text. */
    const firstLine = (el: Element | null | undefined): Box | null => {
      if (!el) return null;
      const range = document.createRange();
      range.selectNodeContents(el);
      const lines = [...range.getClientRects()].filter((r) => r.width > 0);
      if (lines.length === 0) return null;
      const top = Math.min(...lines.map((r) => r.top));
      const first = lines.filter((r) => r.top < top + 2);
      return {
        left: Math.min(...first.map((r) => r.left)),
        right: Math.max(...first.map((r) => r.right)),
        top,
        bottom: Math.max(...first.map((r) => r.bottom)),
        width: 0,
        height: Math.max(...first.map((r) => r.bottom)) - top,
      };
    };
    return [...document.querySelectorAll<HTMLElement>('[data-testid="pipeline-stage"]')].map(
      (li) => ({
        stage: li.dataset['stage'] ?? '?',
        num: rect(li.querySelector('.ar-num')),
        name: firstLine(li.querySelector('.ar-name > div span')),
        status: firstLine(li.querySelector('.ar-status-line')),
        count: rect(li.querySelector('.ar-figcount')),
        action: rect(li.querySelector('.ar-action button')),
        dom: [...li.querySelectorAll('.ar-row > *')].map((e) => e.className.toString()),
      }),
    );
  });
}

type Rows = Awaited<ReturnType<typeof pipelineRows>>;

/** The action boxes' shared edges: one width, one height, one left and right edge. */
function actionEdgeProblems(rows: Rows, tolerance = 0.5): string[] {
  const boxes = rows.map((r) => r.action).filter((b): b is Box => b !== null);
  if (boxes.length !== rows.length)
    return [`${String(rows.length - boxes.length)} rows have no action box`];
  const out: string[] = [];
  for (const k of ['width', 'height', 'left', 'right'] as const) {
    const vals = boxes.map((b) => b[k]);
    if (Math.max(...vals) - Math.min(...vals) > tolerance)
      out.push(`action ${k} differs: ${vals.map((v) => v.toFixed(1)).join(', ')}`);
  }
  return out;
}

/** Two boxes share a line when they overlap vertically. */
const sameLine = (a: Box, b: Box): boolean => a.top < b.bottom - 1 && b.top < a.bottom - 1;

/** How many column tracks the Pipeline grid has — each `pipeline-fit` mode restates them
 * (one-line 7, two-line 6, phone 3), which only works when the container is the wrapper. */
async function pipelineTracks(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      getComputedStyle(document.querySelector('.ar-stages')!)
        .gridTemplateColumns.split(' ')
        .filter(Boolean).length,
  );
}

async function openPipeline(page: Page, query = ''): Promise<void> {
  await open(page, '#/routing', query);
  await openRoutingSection(page, 'Auto routing');
  await page.locator('[data-testid="pipeline-stage"] [data-testid="stage-bar"]').first().waitFor();
}

test.describe('Pipeline rows at wide desktop width', () => {
  test.use({ viewport: { width: 1680, height: 900 } });

  test('the six action boxes share their edges, and every first line holds its row', async ({
    page,
  }) => {
    await openPipeline(page);
    expect(await pipelineTracks(page), 'the one-line tracks').toBe(7);
    const rows = await pipelineRows(page);
    expect(rows).toHaveLength(6);
    expect(actionEdgeProblems(rows), 'action boxes').toEqual([]);
    for (const r of rows) {
      const at = `stage ${r.stage}`;
      for (const part of ['num', 'name', 'status', 'count', 'action'] as const)
        expect(r[part], `${at}: no ${part}`).not.toBeNull();
      // One line: number, name, first status line, count and action all overlap it — even
      // where the row's status wraps or Cascade's savings block follows below.
      const line = r.action!;
      for (const part of ['num', 'name', 'status', 'count'] as const)
        expect(sameLine(r[part]!, line), `${at}: ${part} left the row's first line`).toBe(true);
      expect(line.height, `${at}: the action is under the base target`).toBeGreaterThanOrEqual(24);
      expect(line.width, `${at}: the action box is not its track`).toBeGreaterThanOrEqual(95.5);
    }
    // The Cascade row really does carry a later line here (its savings block), so the
    // first-line assertion above covered the case it exists for.
    expect(await page.locator('[data-stage="cascade"] [data-testid="auto-savings"]').count()).toBe(
      1,
    );
  });

  test('a mutation back to the 88px right-aligned slot is caught', async ({ page }) => {
    // The defect this change fixed: a right-aligned flex slot whose buttons were as wide as
    // their labels, so Details and Targets ended at one edge and started at two.
    await openPipeline(page);
    await page.addStyleTag({
      content:
        '.ar-action{display:flex !important;justify-content:flex-end !important}.ar-act{width:auto !important}',
    });
    expect(actionEdgeProblems(await pipelineRows(page)).length).toBeGreaterThan(0);
  });
});

for (const vp of [
  { name: '1025x768', width: 1025, height: 768, comfort: false },
  { name: '768x1024', width: 768, height: 1024, comfort: true },
] as const) {
  test.describe(`Pipeline rows in two-line mode @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('the status takes line two; number, name, count and action keep line one', async ({
      page,
    }) => {
      await openPipeline(page);
      expect(await pipelineTracks(page), 'the two-line tracks were not restated').toBe(6);
      const rows = await pipelineRows(page);
      expect(rows).toHaveLength(6);
      expect(actionEdgeProblems(rows), 'action boxes').toEqual([]);
      for (const r of rows) {
        const at = `stage ${r.stage} at ${vp.name}`;
        const line = r.action!;
        for (const part of ['num', 'name', 'count'] as const)
          expect(sameLine(r[part]!, line), `${at}: ${part} left line one`).toBe(true);
        expect(r.status!.top, `${at}: the status did not move to line two`).toBeGreaterThanOrEqual(
          Math.max(r.name!.bottom, r.num!.bottom) - 0.5,
        );
        expect(line.height, `${at}: action height`).toBeGreaterThanOrEqual(vp.comfort ? 44 : 24);
      }
    });

    test('a container moved onto the grid itself is caught', async ({ page }) => {
      // The container must be the WRAPPER: a container query styles only descendants, so
      // on the grid it could never restate the grid's own tracks, and the rows would stay
      // one-line here.
      await openPipeline(page);
      await page.addStyleTag({
        content:
          '.ar-pipeline{container-type:normal !important;container-name:none !important}.ar-stages{container-type:inline-size;container-name:rs-pipeline}',
      });
      // The child placements still fire (they are the container's descendants), but the
      // grid's own tracks cannot be restated from a query on itself.
      expect(await pipelineTracks(page), 'the mutation went unnoticed').not.toBe(6);
    });
  });
}

test.describe('Pipeline rows under a coarse pointer above narrow', () => {
  test.use({ viewport: { width: 1440, height: 900 }, hasTouch: true, isMobile: false });

  test('the action boxes grow to the comfort target and keep their edges', async ({ page }) => {
    await openPipeline(page);
    const rows = await pipelineRows(page);
    expect(actionEdgeProblems(rows)).toEqual([]);
    for (const r of rows) {
      expect(r.action!.height, `stage ${r.stage}`).toBeGreaterThanOrEqual(44);
      expect(r.action!.width, `stage ${r.stage}`).toBeGreaterThanOrEqual(95.5);
    }
  });
});

for (const vp of [
  { name: '320x568', width: 320, height: 568 },
  { name: '390x844', width: 390, height: 844 },
] as const) {
  test.describe(`Pipeline rows as phone records @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('one 44x44 disclosure per row on one right edge, in DOM order', async ({ page }) => {
      await openPipeline(page);
      expect(await pipelineTracks(page), 'the phone tracks were not restated').toBe(3);
      const rows = await pipelineRows(page);
      expect(rows).toHaveLength(6);
      const actions = rows.map((r) => r.action!);
      for (const [i, a] of actions.entries()) {
        const at = `stage ${rows[i]!.stage} at ${vp.name}`;
        expect(a.width, `${at}: width`).toBeGreaterThanOrEqual(44);
        expect(a.height, `${at}: height`).toBeGreaterThanOrEqual(44);
        expect(Math.abs(a.right - actions[0]!.right), `${at}: right edge`).toBeLessThanOrEqual(0.5);
      }
      for (const r of rows) {
        const at = `stage ${r.stage} at ${vp.name}`;
        // Line one: number, name, action. Then the status; then the figure.
        expect(sameLine(r.num!, r.action!), `${at}: action left line one`).toBe(true);
        expect(sameLine(r.name!, r.action!), `${at}: name left line one`).toBe(true);
        expect(r.status!.top, `${at}: status above line one`).toBeGreaterThanOrEqual(r.action!.top);
        if (r.count)
          expect(r.count.top, `${at}: figure above the status`).toBeGreaterThanOrEqual(
            r.status!.top,
          );
        // Visual order equals DOM order: number, name, action, status, figure.
        expect(r.dom.slice(0, 4), `${at}: DOM order`).toEqual([
          'ar-num',
          'ar-name',
          'ar-action',
          'ar-status',
        ]);
      }
      // Each action is named — on a phone it is icon-only.
      const names = await page
        .locator('[data-testid="pipeline-stage"] .ar-action button')
        .evaluateAll((els) => els.map((e) => e.getAttribute('aria-label')));
      expect(names).toEqual([
        'Classify details',
        'Workload claim details',
        'Go to Targets, Strong column',
        'Semantic details',
        'Cascade details',
        'Default details',
      ]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, 'the document overflows').toBeLessThanOrEqual(1);
    });

    test('the Layer-0 note keeps an even line rhythm around its link', async ({ page }) => {
      // Its "Tiers & headers" button keeps the 44px comfort floor on its box; before the
      // fix that box also set its LINE's height, so the sentence read with one ragged gap.
      await open(page, '#/routing');
      await openRoutingSection(page, 'Auto routing');
      const m = await page.evaluate(() => {
        const note = document.querySelector('[data-testid="layer0-note"]');
        if (!note) return null;
        const tops = new Set<number>();
        const walker = document.createTreeWalker(note, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (!(n.textContent ?? '').trim()) continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const r of range.getClientRects()) tops.add(Math.round(r.top));
        }
        // Fragments of one line can differ by a pixel (mono vs sans); fold them.
        const lines = [...tops]
          .sort((a, b) => a - b)
          .filter((t, i, a) => i === 0 || t - a[i - 1]! > 3);
        const btn = note.querySelector('button');
        return {
          gaps: lines.slice(1).map((t, i) => t - lines[i]!),
          btn: btn ? btn.getBoundingClientRect().height : 0,
        };
      });
      expect(m, 'no Layer-0 note').not.toBeNull();
      expect(m!.gaps.length, 'the note should wrap at phone width').toBeGreaterThan(0);
      expect(m!.btn, 'the link lost its comfort target').toBeGreaterThanOrEqual(44);
      const spread = Math.max(...m!.gaps) - Math.min(...m!.gaps);
      expect(spread, `uneven note lines: ${m!.gaps.join(', ')}`).toBeLessThanOrEqual(1);
    });
  });
}

/* ---- the Pipeline's designed states (adopt-figure-states task 4.3; design Risk "Wider
 * strings in fixed tracks") ----
 *
 * `?auto=zero` (browserHarness.tsx) is a range with nothing evaluated: the `No requests`
 * notice, and every stage share reading the words `not applicable` — wider than the 40px
 * share track, so they take the share and bar tracks (a zero range draws no bar). `?auto=legacy`
 * is an older server with no stage breakdown: the `Unavailable` notice, and no per-stage figure
 * on stages 2–6. Each is measured at the phone, two-line and one-line widths: the notice and the
 * words inside the pane, the words on one line beside their count, and nothing clipped. */
async function openPipelineState(page: Page, query: string, notice: string): Promise<void> {
  await open(page, '#/routing', query);
  await openRoutingSection(page, 'Auto routing');
  await page.waitForSelector(`[data-testid="${notice}"]`);
}

for (const vp of [MATRIX[0], MATRIX[3], MATRIX[4]]) {
  test.describe(`the Pipeline's zero and unavailable states stay whole @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('a zero range: the `No requests` notice, and `not applicable` on one line beside each count', async ({
      page,
    }) => {
      await openPipelineState(page, '?auto=zero', 'auto-zero');
      const notice = page.locator('[data-testid="auto-zero"]');
      await expect(notice.locator('.notice-title')).toHaveText('No requests');
      const geom = await paneOverflow(page, '[data-testid="auto-zero"]');
      expect(geom.hidden.concat(geom.clipped, geom.escapes), 'the notice escapes').toEqual([]);
      const rows = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('[data-testid="pipeline-stage"]')].map((li) => {
          const share = li.querySelector<HTMLElement>('.ar-figshare');
          const count = li.querySelector<HTMLElement>('.ar-figcount');
          const action = li.querySelector<HTMLElement>('.ar-action');
          const pane = document.querySelector('[data-pane="content"]')!.getBoundingClientRect();
          const lines = (el: HTMLElement | null): number => {
            if (!el) return 0;
            const range = document.createRange();
            range.selectNodeContents(el);
            const tops = [...range.getClientRects()].filter((r) => r.width > 0).map((r) => r.top);
            return new Set(tops.map((t) => Math.round(t))).size;
          };
          const s = share?.getBoundingClientRect();
          const c = count?.getBoundingClientRect();
          const a = action?.getBoundingClientRect();
          return {
            stage: li.dataset['stage'] ?? '?',
            share: share?.textContent ?? null,
            shareLines: lines(share),
            shareInk: share ? getComputedStyle(share).color : null,
            inPane: s ? s.left >= pane.left - 1 && s.right <= pane.right + 1 : true,
            clips: share ? share.scrollWidth > share.clientWidth + 1 : false,
            besideCount: s && c ? s.top < c.bottom && c.top < s.bottom : true,
            // In the grid layouts the action keeps its own track to the right of the figure.
            clearOfAction:
              s && a && getComputedStyle(li.querySelector('.ar-fig')!).display !== 'flex'
                ? s.right <= a.left + 1
                : true,
          };
        }),
      );
      expect(rows).toHaveLength(6);
      const later = rows.slice(1);
      expect(later.map((r) => r.share)).toEqual(Array<string>(5).fill('not applicable'));
      for (const r of later) {
        const at = `stage ${r.stage} @ ${vp.name}`;
        expect(r.shareLines, `${at}: not applicable wraps`).toBe(1);
        expect(r.inPane, `${at}: the share escapes the pane`).toBe(true);
        expect(r.clips, `${at}: the share is clipped`).toBe(false);
        expect(r.besideCount, `${at}: the share left its count's line`).toBe(true);
        expect(r.clearOfAction, `${at}: the share runs into the action track`).toBe(true);
      }
      // The words are Ink 3, not the share's Ink 2: compared as resolved colours.
      const ink = await page.evaluate(() => {
        const resolve = (v: string): string => {
          const probe = document.createElement('span');
          probe.style.color = `var(${v})`;
          document.body.append(probe);
          const c = getComputedStyle(probe).color;
          probe.remove();
          return c;
        };
        return { ink2: resolve('--text2'), ink3: resolve('--text3') };
      });
      expect(ink.ink3).not.toBe(ink.ink2);
      for (const r of later) expect(r.shareInk, `stage ${r.stage}: share ink`).toBe(ink.ink3);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, 'the document overflows').toBeLessThanOrEqual(1);
    });

    test('no stage breakdown: the `Unavailable` notice, and no figure on stages 2–6', async ({
      page,
    }) => {
      await openPipelineState(page, '?auto=legacy', 'auto-unavailable');
      const notice = page.locator('[data-testid="auto-unavailable"]');
      await expect(notice.locator('.notice-title')).toHaveText('Unavailable');
      await expect(notice.locator('button')).toHaveCount(0);
      const geom = await paneOverflow(page, '[data-testid="auto-unavailable"]');
      expect(geom.hidden.concat(geom.clipped, geom.escapes), 'the notice escapes').toEqual([]);
      const figures = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('[data-testid="pipeline-stage"]')].map(
          (li) =>
            li.querySelector('[data-testid="stage-figure"] .ar-figcount')?.textContent?.trim() ??
            null,
        ),
      );
      expect(figures).toHaveLength(6);
      expect(figures[0], 'Classify still counts the range').toBe('40');
      expect(figures.slice(1), 'stages 2–6 carry no figure').toEqual(Array<null>(5).fill(null));
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, 'the document overflows').toBeLessThanOrEqual(1);
    });
  });
}

for (const vp of MATRIX) {
  test.describe(`the Pipeline keeps its list semantics @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('one list of exactly six items, the column header excluded', async ({ page }) => {
      // Computed role semantics (not a DOM count): the `ol` carries an explicit `role="list"`
      // because WebKit drops list semantics from a marker-less list. This rig runs Chromium
      // only, so WebKit is covered by that role, not by this test.
      await openPipeline(page);
      const pipeline = page.locator('[data-testid="auto-pipeline"]');
      await expect(pipeline.getByRole('list')).toHaveCount(1);
      await expect(pipeline.getByRole('list').getByRole('listitem')).toHaveCount(6);
    });
  });
}

// ---------------------------------------------------------------------------------------
// Settings layout (compact-settings-layout). The Settings page was a 760px column of four
// stacked panels with a near-full-width <select> per agent; it now uses the standard 1200px
// container and, above the narrow threshold, two columns under a full-width Instance strip.
// Everything here runs against `?bodies=1`: capture on and eight agents, so the override grid
// has rows and columns to measure. With the default fixture (one agent, capture off) most of
// these assertions would pass for the wrong reason.
// ---------------------------------------------------------------------------------------

async function openSettings(page: Page): Promise<void> {
  await open(page, '#/settings', '?bodies=1');
  await page.waitForSelector('[data-testid="instance-strip"]');
  await page.waitForSelector('select[aria-label^="Capture override for"]');
}

/** Rendered box of the Settings panel carrying exactly this title. */
async function settingsPanel(page: Page, title: string) {
  const panel = page
    .locator('.rs-page .panel')
    .filter({ has: page.locator('.section-title', { hasText: new RegExp(`^\\s*${title}\\s*$`) }) })
    .first();
  const box = await panel.boundingBox();
  expect(box, `the "${title}" panel did not render`).not.toBeNull();
  return box!;
}

async function overrideSelectBoxes(page: Page) {
  const boxes = await page
    .locator('select[aria-label^="Capture override for"]')
    .evaluateAll((els) =>
      els.map((e) => {
        const r = e.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      }),
    );
  expect(boxes, 'the fixture must render all eight agents').toHaveLength(8);
  return boxes;
}

for (const vp of MATRIX) {
  test.describe(`Settings layout @ ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('does not overflow the document or its pane, and every control meets its floor', async ({
      page,
    }) => {
      await openSettings(page);
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      expect(overflow.scrollWidth, `Settings overflows at ${vp.name}`).toBeLessThanOrEqual(
        overflow.clientWidth + 1,
      );
      const escapes = await page.evaluate(() => {
        const pane = document.querySelector('[data-pane="content"]');
        if (!pane) return ['no content pane'];
        const right = pane.getBoundingClientRect().right;
        const out: string[] = [];
        for (const el of pane.querySelectorAll('*')) {
          const s = getComputedStyle(el);
          if (s.position === 'fixed' || s.position === 'absolute') continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0) continue;
          if (r.right > right + 1)
            out.push(`${el.tagName} over=${String(Math.round(r.right - right))}`);
        }
        return out;
      });
      expect(escapes, `in-flow Settings content escapes its pane at ${vp.name}`).toEqual([]);
      // 24px at every width; 44px in the block axis at or below the narrow threshold.
      const floor = vp.width <= 768 ? 44 : 24;
      const small = await page.evaluate((min) => {
        const out: string[] = [];
        for (const el of document.querySelectorAll<HTMLElement>(
          '[data-pane="content"] button, [data-pane="content"] select, [data-pane="content"] a[href]',
        )) {
          if (el.classList.contains('toggle')) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.height + 0.5 < min) out.push(`${el.tagName} ${String(Math.round(r.height))}px`);
        }
        return out;
      }, floor);
      expect(small, `Settings controls under ${String(floor)}px at ${vp.name}`).toEqual([]);

      // The sweeps skip bare radios (a locked exception), so the mode options carry their own
      // 24px floor on the LABEL; nothing else would notice it shrinking back to ~16px.
      const labelHeights = await page
        .locator('[role="radiogroup"][aria-label="Capture mode"] label')
        .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
      expect(labelHeights, 'the three mode options must render').toHaveLength(3);
      for (const h of labelHeights) {
        expect(
          h + 0.5,
          `a mode option label is ${String(h)}px tall at ${vp.name}`,
        ).toBeGreaterThanOrEqual(24);
      }
    });
  });
}

test.describe('Settings layout: wide', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('uses the standard page width, as wide as another page, and wider than 760px', async ({
    page,
  }) => {
    await openSettings(page);
    const settings = await page.locator('.rs-page').first().boundingBox();
    await page.goto('/browser-harness.html#/agents');
    await page.waitForSelector('html[data-harness-ready="true"]');
    const agents = await page.locator('.rs-page').first().boundingBox();
    expect(settings!.width, 'Settings kept its 760px cap').toBeGreaterThan(760);
    expect(Math.abs(settings!.width - agents!.width)).toBeLessThanOrEqual(1);
  });

  test('two columns under a full-width Instance strip: Bodies left; Notifications over Pricing right', async ({
    page,
  }) => {
    await openSettings(page);
    const instance = await settingsPanel(page, 'Instance');
    const bodies = await settingsPanel(page, 'Prompt & response bodies');
    const notify = await settingsPanel(page, 'Notifications');
    const pricing = await settingsPanel(page, 'Pricing catalog');

    // Instance spans both columns and sits above them.
    expect(instance.width).toBeGreaterThanOrEqual(bodies.width + notify.width);
    expect(bodies.y).toBeGreaterThanOrEqual(instance.y + instance.height - 1);
    expect(notify.y).toBeGreaterThanOrEqual(instance.y + instance.height - 1);
    // Bodies is a column to the LEFT of the right-hand panels, and they share a top edge.
    expect(bodies.x + bodies.width).toBeLessThanOrEqual(notify.x + 1);
    expect(Math.abs(bodies.y - notify.y)).toBeLessThanOrEqual(1);
    // Notifications and Pricing stack in the right column, same left edge and width.
    expect(pricing.y).toBeGreaterThanOrEqual(notify.y + notify.height - 1);
    expect(Math.abs(pricing.x - notify.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(pricing.width - notify.width)).toBeLessThanOrEqual(1);
  });

  test('the page is shorter than one tall bar per agent would make it', async ({ page }) => {
    await openSettings(page);
    const bodies = await settingsPanel(page, 'Prompt & response bodies');
    const selects = await overrideSelectBoxes(page);
    // Eight agents in 2+ columns: strictly fewer rows than agents.
    const rows = new Set(selects.map((s) => Math.round(s.y))).size;
    expect(rows, 'overrides still occupy a row per agent').toBeLessThan(selects.length);
    expect(bodies.height).toBeLessThan(560);
  });

  test('override selects take their content width and flow in more than one column', async ({
    page,
  }) => {
    await openSettings(page);
    const selects = await overrideSelectBoxes(page);
    for (const s of selects) expect(s.width).toBeLessThanOrEqual(160);
    const columns = new Set(selects.map((s) => Math.round(s.x))).size;
    expect(columns, 'overrides sit in one column').toBeGreaterThanOrEqual(2);
    const retention = await page.locator('select[aria-label="Retention"]').boundingBox();
    expect(retention!.width).toBeLessThanOrEqual(160);
  });

  test('the mode options sit in one row', async ({ page }) => {
    await openSettings(page);
    const ys = await page
      .locator('[role="radiogroup"][aria-label="Capture mode"] label')
      .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().y)));
    expect(ys).toHaveLength(3);
    expect(new Set(ys).size, 'the three mode options wrapped onto separate rows').toBe(1);
  });

  test('no second "30 days" beside the retention select', async ({ page }) => {
    await openSettings(page);
    const text = await page
      .locator('select[aria-label="Retention"]')
      .evaluate((el) => (el.parentElement?.textContent ?? '').replace(/\s+/g, ' ').trim());
    // The select's own options are its only text; nothing trails it.
    expect(await page.locator('select[aria-label="Retention"] ~ span').count()).toBe(0);
    expect(text).toContain('30 days');
  });
});

test.describe('Settings layout: at the threshold and below', () => {
  test('at 1025px the panels are still two columns and nothing is clipped', async ({ page }) => {
    await page.setViewportSize({ width: 1025, height: 768 });
    await openSettings(page);
    const bodies = await settingsPanel(page, 'Prompt & response bodies');
    const notify = await settingsPanel(page, 'Notifications');
    expect(bodies.x + bodies.width).toBeLessThanOrEqual(notify.x + 1);
    expect(notify.x + notify.width).toBeLessThanOrEqual(1025);
  });

  test('at 390px the panels stack in one column in the order Instance, Bodies, Notifications, Pricing', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openSettings(page);
    const boxes = [
      await settingsPanel(page, 'Instance'),
      await settingsPanel(page, 'Prompt & response bodies'),
      await settingsPanel(page, 'Notifications'),
      await settingsPanel(page, 'Pricing catalog'),
    ];
    for (let i = 1; i < boxes.length; i += 1) {
      expect(
        boxes[i]!.y,
        `panel ${String(i)} is not below panel ${String(i - 1)}`,
      ).toBeGreaterThanOrEqual(boxes[i - 1]!.y + boxes[i - 1]!.height - 1);
      expect(Math.abs(boxes[i]!.x - boxes[0]!.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(boxes[i]!.width - boxes[0]!.width)).toBeLessThanOrEqual(1);
    }
  });
});

/** The request inspector's Route Trace, laid out (add-route-trace-inspector task 4.6; design
 * D6 "Layout" and Risks "Narrow sheet"; DESIGN.md Route Trace › Anatomy).
 *
 * `?trace=cascade` puts the longest route the trace can draw at the head of the list: a cascade
 * walk with a failed cheap-leg member and its markers, a skipped member, the superseded call, a
 * failed escalation member and the served outcome, on long Mono ids and on agent and provider
 * names at their 80-character limit with no break opportunity. At 320×568 the sheet leaves a
 * label 248px (320 − 2 × 20px body padding − the 32px gutter), the 440px drawer 368px and the
 * 480px docked panel 408px, so the labels wrap and the ids and names break; nothing may leave
 * the sheet, the drawer or the panel. Since add-docked-inspector (task 7.2, design D13) the
 * inspector docks at 1440x900, so each check runs in all three presentations: the 480px docked
 * panel at 1440x900, the 440px modal drawer at 1025x768 and the 320px sheet at 320x568.
 *
 * EXACT: the 32px gutter is the node row's own `padding-left`, and a row's 32px floor its
 * `min-height` — the stylesheet decides both. SOFT: how many lines a label wraps to is text
 * layout, so the wrap is held as a relationship (at least one label takes two lines), never a
 * pixel height. */
async function openTraceInspector(page: Page): Promise<void> {
  await open(page, '#/requests', '?trace=cascade');
  await page.locator('button.req-row').first().click();
  await page.waitForSelector('.drawer ol.rt > li[data-kind="outcome"]');
  // Past the drawer's 0.18s entrance (or the sheet's), so every box is at rest.
  await page.waitForTimeout(250);
}

interface TraceRow {
  kind: string;
  li: { left: number; right: number; height: number };
  textLeft: number;
  textHeight: number;
}

async function traceRows(page: Page): Promise<TraceRow[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.drawer ol.rt > li.rt-node')].map((li) => {
      const text = [...li.children].find((c) => c.getAttribute('aria-hidden') !== 'true');
      if (!text) throw new Error('a trace node has no text block');
      const l = li.getBoundingClientRect();
      const t = text.getBoundingClientRect();
      return {
        kind: li.dataset['kind'] ?? '',
        li: { left: l.left, right: l.right, height: l.height },
        textLeft: t.left,
        textHeight: t.height,
      };
    }),
  );
}

test.describe('the route trace in the inspector (add-route-trace-inspector 4.6)', () => {
  for (const vp of MATRIX) {
    test(`thinking trace fits the inspector at ${vp.name}`, async ({ page }) => {
      await page.setViewportSize(vp);
      await open(page, '#/requests', '?trace=cascade&thinking=1');
      await page.locator('button.req-row').first().click();
      const drawer = page.locator('#inspector-drawer');
      const outcome = drawer.locator('li[data-kind="outcome"]');
      await expect(drawer.getByTestId('inspector-thinking-requested')).toContainText('high effort');
      await expect(outcome.getByTestId('rt-thinking')).toHaveText(
        'Thinking sent · medium effort · clamped',
      );
      await expect(outcome).toContainText('0 reasoning tokens');
      await expect(
        drawer.locator('li[data-kind="superseded"]').getByTestId('rt-thinking'),
      ).toHaveText('Thinking sent · Provider default');
      const overflow = await drawer.evaluate((element) =>
        [element, ...element.querySelectorAll('.rt-text, [data-testid="inspector-decision"]')].some(
          (e) => e.scrollWidth > e.clientWidth + 1,
        ),
      );
      expect(overflow).toBe(false);
    });
  }
  for (const vp of [
    { name: 'the 480px docked panel at 1440x900', width: 1440, height: 900, drawer: 480 },
    { name: 'the 440px drawer at 1025x768', width: 1025, height: 768, drawer: 440 },
    { name: 'the sheet at 320x568', width: 320, height: 568, drawer: 320 },
  ] as const) {
    test(`every node's text starts 32px from its row's left edge, in ${vp.name}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await openTraceInspector(page);
      // The presentation under test: docked only at 1440 (add-docked-inspector D13).
      await expect(page.locator('#inspector-drawer')).toHaveAttribute(
        'role',
        vp.width >= 1440 ? 'complementary' : 'dialog',
      );
      const drawer = await page.locator('.drawer').boundingBox();
      expect(drawer?.width, 'the inspector box is unchanged').toBe(vp.drawer);
      const rows = await traceRows(page);
      // Not vacuous: every node kind the fixture records is drawn, the cascade's two leg rows
      // included (add-route-trace-cascade-legs task 4.1).
      expect(rows.map((r) => r.kind)).toEqual([
        'source',
        'decision',
        'leg',
        'attempt',
        'attempt',
        'superseded',
        'leg',
        'attempt',
        'outcome',
      ]);
      for (const [i, r] of rows.entries()) {
        // EXACT: the gutter is the row's own padding (design D6).
        expect(r.textLeft - r.li.left, `node ${String(i)} (${r.kind}): text offset`).toBe(32);
        // EXACT floor: a row is at least 32px tall, whatever its label wraps to.
        expect(r.li.height, `node ${String(i)} (${r.kind}): row height`).toBeGreaterThanOrEqual(32);
      }
    });
  }

  // Nothing in the open inspector leaves its box, on the `?trace=cascade` fixture whose agent
  // and provider names are 80-character runs with no break opportunity (DESIGN.md Long content:
  // they wrap with `overflow-wrap: anywhere` in the inspector), and the labels really wrapped.
  for (const vp of [
    { name: 'the open inspector sheet does not overflow at 320x568', width: 320, height: 568 },
    { name: 'the open 440px drawer does not overflow at 1025x768', width: 1025, height: 768 },
    {
      name: 'the open 480px docked panel does not overflow at 1440x900',
      width: 1440,
      height: 900,
    },
  ] as const) {
    test(`${vp.name}, with the cascade labels wrapped`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await openTraceInspector(page);
      await expect(page.locator('#inspector-drawer')).toHaveAttribute(
        'role',
        vp.width >= 1440 ? 'complementary' : 'dialog',
      );
      const result = await page.evaluate(() => {
        const drawer = document.querySelector<HTMLElement>('.drawer');
        const body = document.querySelector<HTMLElement>('.drawer-body');
        if (!drawer || !body) return null;
        const box = drawer.getBoundingClientRect();
        const escapes: string[] = [];
        for (const el of drawer.querySelectorAll<HTMLElement>('*')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.left < box.left - 0.5 || r.right > box.right + 0.5) {
            const cls = (el.getAttribute('class') ?? '').trim().split(/\s+/).join('.');
            const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
            escapes.push(`${el.tagName.toLowerCase()}${cls ? '.' + cls : ''} "${text}"`);
          }
        }
        return {
          scroll: body.scrollWidth,
          client: body.clientWidth,
          escapes: escapes.slice(0, 6),
          docScroll: document.documentElement.scrollWidth,
          docClient: document.documentElement.clientWidth,
        };
      });
      expect(result, 'the sheet is open').not.toBeNull();
      expect(result!.escapes, 'content escaping the inspector sheet').toEqual([]);
      expect(result!.scroll, 'the sheet body scrolls sideways').toBeLessThanOrEqual(
        result!.client + 1,
      );
      expect(result!.docScroll, 'the document overflows').toBeLessThanOrEqual(
        result!.docClient + 1,
      );
      // SOFT, as a relationship: the labels did wrap (a 16px line is one line), so the
      // containment above was measured on wrapped labels, not on a fixture that happened to fit:
      // the source (the agent name) and the outcome (the provider name) both break.
      const rows = await traceRows(page);
      const wrapped = rows.filter((r) => r.textHeight > 16 + 1).map((r) => r.kind);
      expect(wrapped.length, `no trace label wrapped at ${String(vp.width)}px`).toBeGreaterThan(0);
      expect(wrapped).toContain('source');
      expect(wrapped).toContain('outcome');
    });
  }

  // add-route-trace-cascade-legs (task 4.1): the `?trace=cascade` fixture's second row is an
  // escalation whose cheap leg did not serve and left no record. Its two leg-row details are
  // contract strings short enough to sit on ONE line of the sheet's 248px label column, so the
  // rows read at a glance even at the narrowest presentation. EXACT: a line is 16px.
  test('the leg rows of an unrecorded escalation fit one line of the 320px sheet', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await open(page, '#/requests', '?trace=cascade');
    await page.locator('button.req-row').nth(1).click();
    await page.waitForSelector('.drawer ol.rt > li[data-kind="leg"]');
    await page.waitForTimeout(250);
    const rows = await traceRows(page);
    expect(rows.map((r) => r.kind)).toEqual(['source', 'decision', 'leg', 'leg', 'outcome']);
    const legs = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('.drawer ol.rt > li[data-kind="leg"]')].map(
        (li) => {
          const text = [...li.children].find((c) => c.getAttribute('aria-hidden') !== 'true');
          if (!text) throw new Error('a leg row has no text block');
          // The block is as wide as its column whatever it holds; a Range over its contents
          // measures the words themselves.
          const range = document.createRange();
          range.selectNodeContents(text);
          return {
            text: (text.textContent ?? '').replace(/\s+/g, ' ').trim(),
            height: text.getBoundingClientRect().height,
            column: text.getBoundingClientRect().width,
            words: range.getBoundingClientRect().width,
          };
        },
      ),
    );
    expect(legs.map((l) => l.text)).toEqual([
      'cheap leg · attempts not recorded',
      'escalation · cheap leg did not serve',
    ]);
    for (const l of legs) {
      expect(l.column, 'the sheet leaves a 248px label column').toBeCloseTo(248, 0);
      expect(l.height, `"${l.text}" takes one 16px line`).toBeLessThanOrEqual(16 + 0.5);
      expect(l.words, `"${l.text}" fits the label column`).toBeLessThanOrEqual(l.column + 0.5);
    }
    for (const [i, r] of rows.entries()) {
      expect(r.textLeft - r.li.left, `node ${String(i)} (${r.kind}): text offset`).toBe(32);
      expect(r.li.height, `node ${String(i)} (${r.kind}): row height`).toBeGreaterThanOrEqual(32);
    }
  });

  // keep-cheap-leg-attempt-trail (task 5.3): the fixture's fourth row keeps the cheap call the
  // deadline cut off, on a long model id. Its node reads the cause in words, which wrap to at
  // most two 16px lines in every presentation, and nothing leaves the inspector box.
  for (const vp of [
    { name: 'the 480px docked panel at 1440x900', width: 1440, height: 900 },
    { name: 'the 440px drawer at 1025x768', width: 1025, height: 768 },
    { name: 'the sheet at 320x568', width: 320, height: 568 },
  ] as const) {
    test(`a cheap call cut off by the deadline reads in at most two lines, in ${vp.name}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await open(page, '#/requests', '?trace=cascade');
      await page.locator('button.req-row').nth(3).click();
      await page.waitForSelector('.drawer ol.rt > li[data-kind="attempt"]');
      await page.waitForTimeout(250);
      const m = await page.evaluate(() => {
        const drawer = document.querySelector<HTMLElement>('.drawer')!.getBoundingClientRect();
        const li = document.querySelector<HTMLElement>('.drawer ol.rt > li[data-kind="attempt"]')!;
        const failure = li.querySelector<HTMLElement>('.rt-failure')!;
        // The failure words' own line boxes: a wrapped inline span reports one rect per line.
        const lines = new Set(
          [...failure.getClientRects()].map((r) => Math.round(r.top)).filter((t) => t > 0),
        ).size;
        const escapes = [...document.querySelectorAll<HTMLElement>('.drawer *')].filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return false;
          return r.left < drawer.left - 0.5 || r.right > drawer.right + 0.5;
        }).length;
        return {
          text: (failure.textContent ?? '').trim(),
          mono: failure.classList.contains('mono'),
          lines,
          textHeight: li.querySelector<HTMLElement>('.rt-text')!.getBoundingClientRect().height,
          escapes,
        };
      });
      expect(m.text).toBe('no reply by the cheap deadline');
      expect(m.mono, 'the cause is words, not a Mono token').toBe(false);
      expect(m.lines, 'the cause wraps to at most two lines').toBeLessThanOrEqual(2);
      // The model id and the cause together: at most two 16px lines each.
      expect(m.textHeight).toBeLessThanOrEqual(4 * 16 + 0.5);
      expect(m.escapes, 'content escaping the inspector').toBe(0);
    });
  }

  // add-route-trace-cascade-legs (design D7): the fixture's third row is a kept cheap answer.
  // Its verdict is the served node's second line: one 16px line, 4px below the label, inside
  // the label column and the node's padding, in every presentation. The node's mark stays on
  // its first line, and nothing leaves the inspector box.
  for (const vp of [
    { name: 'the 480px docked panel at 1440x900', width: 1440, height: 900 },
    { name: 'the 440px drawer at 1025x768', width: 1025, height: 768 },
    { name: 'the sheet at 320x568', width: 320, height: 568 },
  ] as const) {
    test(`a kept cheap answer's verdict is one line under the served label, in ${vp.name}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await open(page, '#/requests', '?trace=cascade');
      await page.locator('button.req-row').nth(2).click();
      await page.waitForSelector('.drawer [data-testid="rt-kept"]');
      await page.waitForTimeout(250);
      const m = await page.evaluate(() => {
        const drawer = document.querySelector<HTMLElement>('.drawer')!.getBoundingClientRect();
        const li = document.querySelector<HTMLElement>('.drawer ol.rt > li[data-kind="outcome"]')!;
        const kept = li.querySelector<HTMLElement>('[data-testid="rt-kept"]')!;
        const dot = li.querySelector<HTMLElement>('.rt-dot')!;
        const text = kept.parentElement!.getBoundingClientRect();
        const l = li.getBoundingClientRect();
        const k = kept.getBoundingClientRect();
        const escapes = [...document.querySelectorAll<HTMLElement>('.drawer *')].filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return false;
          return r.left < drawer.left - 0.5 || r.right > drawer.right + 0.5;
        }).length;
        return {
          text: (kept.textContent ?? '').trim(),
          keptHeight: k.height,
          keptLeft: k.left - text.left,
          // The text block is the label's whole 16px lines, the 4px gap, then the verdict: so
          // what is above the verdict, less the gap, is a whole number of lines.
          labelLines: (text.height - k.height - 4) / 16,
          keptAtBottom: text.bottom - k.bottom,
          bottomPad: l.bottom - k.bottom,
          dotTop: dot.getBoundingClientRect().top - l.top,
          liHeight: l.height,
          escapes,
        };
      });
      expect(m.text).toBe('quality gate passed · q=0.87');
      expect(m.keptHeight, 'the verdict is one 16px line').toBeCloseTo(16, 0);
      expect(m.keptLeft, 'the verdict starts at the label column').toBeCloseTo(0, 0);
      expect(
        m.labelLines,
        'the label is whole lines, 4px above the verdict',
      ).toBeGreaterThanOrEqual(1);
      expect(Math.abs(m.labelLines - Math.round(m.labelLines))).toBeLessThan(0.05);
      expect(m.keptAtBottom, 'the verdict is the last line of the text block').toBeCloseTo(0, 0);
      expect(m.bottomPad, "the node's bottom padding").toBeCloseTo(8, 0);
      expect(m.dotTop, 'the mark stays on the first line').toBeCloseTo(12, 0);
      expect(m.liHeight).toBeGreaterThanOrEqual(52);
      expect(m.escapes, 'content escaping the inspector').toBe(0);
    });
  }

  // record-route-legs (task 7.4; design Risks "Trace length"): the fixture's fifth to eighth rows
  // carry a route record: an escalation with a deferral on each leg and two clamps, a cascade
  // whose cheap leg a `policy_block` stopped, and an escalation cancelled while its member was in
  // flight. In every presentation, each node's label wraps to at most two 16px lines, a clamp line
  // under the served label is one line, the escalation row's `at <time>` is one line, every text
  // block keeps its 32px gutter, and nothing leaves the inspector box. EXACT: a line is 16px.
  const RECORD_ROWS = [
    {
      nth: 4,
      texts: [
        'Lobechat',
        'router · cascade',
        'cheap leg',
        'deferred · gemma2-9b-it · lacks tools · output cap 8,192 < 100,000 asked',
        'llama-3.1-8b-instant · no reply by the cheap deadline · output capped at 4,096',
        'escalation · cheap deadline · at 30.02s',
        'deferred · gpt-4o-mini · lacks vision',
        'XiaomiMiMo · claude-sonnet-4-5-20250929 · served · 38.89s · output capped at 16,384 of 100,000 asked · committed at 38.09s',
      ],
      time: 'at 30.02s',
    },
    {
      nth: 5,
      texts: [
        'Lobechat',
        'router · cascade',
        'cheap leg',
        'llama-3.1-8b-instant · rate_limit · HTTP 429',
        'claude-3-5-haiku-latest · policy_block · HTTP 451',
        'failed · 1.90s',
      ],
      time: null,
    },
    {
      nth: 6,
      texts: [
        'Lobechat',
        'router · cascade',
        'cheap leg',
        'llama-3.1-8b-instant · server_error · HTTP 503',
        'escalation · cheap leg exhausted · at 2.45s',
        'claude-3-5-sonnet-latest · in flight · output capped at 8,192',
        'cancelled by client · 4.20s',
      ],
      time: 'at 2.45s',
    },
    // record-commit-time (task 7.5): a stream that committed and then failed — the unlit
    // outcome's commit line is one 16px line too.
    {
      nth: 7,
      texts: [
        'Lobechat',
        'router · explicit',
        'XiaomiMiMo · claude-sonnet-4-5-20250929 · failed · 1.20s · committed at 412ms',
      ],
      time: null,
    },
  ] as const;
  for (const vp of [
    { name: 'the 480px docked panel at 1440x900', width: 1440, height: 900 },
    { name: 'the 440px drawer at 1025x768', width: 1025, height: 768 },
    { name: 'the sheet at 320x568', width: 320, height: 568 },
  ] as const) {
    for (const row of RECORD_ROWS) {
      test(`route-record row ${String(row.nth + 1)} reads in at most two lines a node, in ${vp.name}`, async ({
        page,
      }) => {
        await page.setViewportSize({ width: vp.width, height: vp.height });
        await open(page, '#/requests', '?trace=cascade');
        await page.locator('button.req-row').nth(row.nth).click();
        await page.waitForSelector('.drawer ol.rt > li[data-kind="outcome"]');
        await page.waitForTimeout(250);
        const m = await page.evaluate(() => {
          const drawer = document.querySelector<HTMLElement>('.drawer')!.getBoundingClientRect();
          const nodes = [
            ...document.querySelectorAll<HTMLElement>('.drawer ol.rt > li.rt-node'),
          ].map((li) => {
            const text = li.querySelector<HTMLElement>('.rt-text')!;
            const subs = [...text.querySelectorAll<HTMLElement>('.rt-sub')].map(
              (s) => s.getBoundingClientRect().height,
            );
            // The label's own lines: the text block less each second line and its 4px gap.
            const label = text.getBoundingClientRect().height - subs.reduce((a, h) => a + h + 4, 0);
            const nowrap = [...text.querySelectorAll<HTMLElement>('.rt-nowrap')].map((n) => ({
              text: (n.textContent ?? '').trim(),
              lines: new Set([...n.getClientRects()].map((r) => Math.round(r.top))).size,
            }));
            return {
              text: (li.textContent ?? '').replace(/\s+/g, ' ').trim(),
              label,
              subs,
              nowrap,
              offset: text.getBoundingClientRect().left - li.getBoundingClientRect().left,
            };
          });
          const escapes = [...document.querySelectorAll<HTMLElement>('.drawer *')]
            .filter((el) => {
              const r = el.getBoundingClientRect();
              if (r.width === 0 && r.height === 0) return false;
              return r.left < drawer.left - 0.5 || r.right > drawer.right + 0.5;
            })
            .map((el) => `${el.className} "${(el.textContent ?? '').trim().slice(0, 40)}"`);
          return { nodes, escapes };
        });
        expect(m.nodes.map((n) => n.text)).toEqual(row.texts);
        for (const n of m.nodes) {
          expect(n.label, `"${n.text}" wraps to at most two lines`).toBeLessThanOrEqual(
            2 * 16 + 0.5,
          );
          for (const h of n.subs)
            expect(h, `a second line of "${n.text}" is one line`).toBeCloseTo(16, 0);
          expect(n.offset, `"${n.text}": text offset`).toBe(32);
        }
        // Not vacuous: at the sheet's 248px label column, a node of each row really wraps.
        if (vp.width === 320)
          expect(
            m.nodes.some((n) => n.label > 16 + 1),
            'a label wrapped at 320px',
          ).toBe(true);
        const times = m.nodes.flatMap((n) => n.nowrap);
        expect(times.map((t) => t.text)).toEqual(row.time === null ? [] : [row.time]);
        for (const t of times) expect(t.lines, `"${t.text}" is one line`).toBe(1);
        expect(m.escapes, 'content escaping the inspector').toEqual([]);
      });
    }
  }
});

/* ---- column priorities (add-docked-inspector tasks 6.2, 6.3; design D11, D12) ----
 *
 * The Requests and Batches tables shed columns by priority before they stack: below the
 * one-line fit the P3 fields move to a second line under the model (form one), below the
 * two-line fit the P2 fields join them (form two), and only below the 640px stack width do the
 * rows become stacked records. The thresholds are read from `styles.css`, never restated, and
 * every case reaches its container width by deriving the viewport from the measured container
 * (design D12): the estimate is container = viewport − 258 above `narrow` and viewport − 90 at
 * it, corrected by whatever a scrollbar takes, and the container is asserted before the form
 * is. Overriding an element's width would not relayout its container query.
 *
 * Line one is read from the layout: a cell is on line one when its value is a grid item of the
 * row (every element between them is `display: contents`) on grid row 1. Its label is the
 * cell's `rs-cell-label` text (`aria-hidden`, shown only on line two and in stacked records),
 * so a template that swapped two columns — Status and Cost included — fails the order. */
const CSS_SRC = readFileSync(join(import.meta.dirname, '../src/styles.css'), 'utf8');
/** A table's thresholds, from its `@container` preludes, in source order: the one-line fit, the
 * two-line fit, and the stack width. */
function tableFits(query: 'rs-requests' | 'rs-batches'): {
  one: number;
  two: number;
  stack: number;
} {
  const fits = [
    ...CSS_SRC.matchAll(new RegExp(`@container ${query} \\(max-width: (\\d+)px\\)`, 'g')),
  ].map((m) => Number(m[1]));
  const stack = Number(new RegExp(`@container ${query} \\(width < (\\d+)px\\)`).exec(CSS_SRC)?.[1]);
  expect(fits, `${query}: the two narrowed forms`).toHaveLength(2);
  return { one: fits[0]!, two: fits[1]!, stack };
}

interface PriorityTable {
  name: 'requests' | 'batches';
  /** Set for a re-run of a table on a richer fixture (add-bridge-dashboard task 12.1): the
   * harness query that selects it and the words that tell its cases apart in a title. */
  variant?: { harness: string; label: string };
  hash: string;
  container: string;
  query: 'rs-requests' | 'rs-batches';
  /** The completed rows (Requests) or the job rows (Batches). */
  rows: string;
  /** Design D11's line one, left to right, per form; '' is the Batches row action. */
  forms: { one: string[]; formOne: string[]; formTwo: string[] };
}
const PRIORITY_TABLES: readonly PriorityTable[] = [
  {
    name: 'requests',
    hash: '#/requests',
    container: '.rs-table-requests',
    query: 'rs-requests',
    rows: '.rs-table-requests button.req-row',
    forms: {
      one: [
        'Time',
        'Model',
        'Provider',
        'Tier',
        'Decided by',
        'Tokens',
        'Cost',
        'Latency',
        'Status',
      ],
      formOne: ['Time', 'Model', 'Tokens', 'Cost', 'Latency', 'Status'],
      formTwo: ['Time', 'Model', 'Cost', 'Status'],
    },
  },
  {
    name: 'batches',
    hash: '#/batches',
    container: '.rs-table-batches',
    query: 'rs-batches',
    // An active job: its row action (Cancel) is rendered, so line one ends with it.
    rows: '.rs-table-batches .rs-batch-row:has(button)',
    forms: {
      one: [
        'Status',
        'Model',
        'Provider',
        'Tier',
        'Submitted',
        'Progress',
        'Wall time',
        'Cost',
        'Results until',
        '',
      ],
      formOne: ['Status', 'Model', 'Submitted', 'Progress', 'Wall time', 'Cost', ''],
      formTwo: ['Status', 'Model', 'Submitted', 'Cost', ''],
    },
  },
];

/** The same two tables on the `?operating=1` fixture (add-bridge-dashboard task 12.1,
 * `dashboard-core` "The table's fit locks are untouched" and `dashboard-analytics` "The marker
 * moves no column"): the Batches table with an active bridged job whose Status cell carries the
 * `Bridged` marker, and the Requests table with bridged requests among its rows. The measured
 * one-line (1000px) and two-line (700px) fits of the first, and the fits of the second, must hold
 * with the markers present, so each case below is run on both fixtures. */
const OPERATING_VARIANT = { harness: '?operating=1', label: 'with bridged rows' } as const;
const PRIORITY_TABLES_OPERATING: readonly PriorityTable[] = PRIORITY_TABLES.map((t) => ({
  ...t,
  variant: OPERATING_VARIANT,
}));
/** A table's name in a test title and in a message: its variant's label after it. */
const titled = (t: PriorityTable): string =>
  t.variant === undefined ? t.name : `${t.name} ${t.variant.label}`;

/** The container's content box, as `@container` compares it (`clientWidth` less padding). */
async function priorityContainer(page: Page, sel: string): Promise<number> {
  return page
    .locator(sel)
    .first()
    .evaluate((el) => {
      const cs = getComputedStyle(el);
      return el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    });
}

/** Set the viewport so the table's container is exactly `target` px (design D12): start from
 * the scrollbar-free estimate, read the container, correct by the difference, and read it
 * again. `narrow` picks the side of the 768px threshold. */
async function containerAt(
  page: Page,
  sel: string,
  target: number,
  narrow: boolean,
): Promise<number> {
  const estimate = target + (narrow ? 90 : 258);
  await page.setViewportSize({ width: estimate, height: 900 });
  await page.waitForTimeout(50);
  const first = await priorityContainer(page, sel);
  const viewport = estimate + (target - first);
  await page.setViewportSize({ width: viewport, height: 900 });
  await page.waitForTimeout(50);
  expect(await priorityContainer(page, sel), `container at viewport ${String(viewport)}`).toBe(
    target,
  );
  if (narrow) expect(viewport, 'left the narrow side').toBeLessThanOrEqual(768);
  else expect(viewport, 'left the wide side').toBeGreaterThanOrEqual(769);
  return viewport;
}

interface LineOneRead {
  /** The visible head labels, left to right, with their boxes. */
  head: { text: string; left: number; right: number }[];
  rows: {
    display: string;
    tracks: number;
    /** Line one's cells, left to right. */
    cells: {
      label: string;
      left: number;
      right: number;
      centre: number;
      painted: [number, number];
      figureCut: boolean;
    }[];
    /** The fields on a second line, in DOM order. */
    line2: string[];
  }[];
  overflow: number;
}

async function readLineOne(page: Page, t: PriorityTable): Promise<LineOneRead> {
  return page.evaluate(
    ({ container, rowSel }) => {
      const panel = document.querySelector<HTMLElement>(container)!;
      const head = [...panel.querySelectorAll<HTMLElement>('.table-head > *')]
        .filter((h) => getComputedStyle(h).display !== 'none')
        .map((h) => {
          const r = h.getBoundingClientRect();
          return { text: (h.textContent ?? '').trim(), left: r.left, right: r.right };
        })
        .sort((a, b) => a.left - b.left);
      /** The value's painted horizontal extent: its text, clipped by any element between it and
       * the value that hides overflow (a cut identifier paints only its own box). */
      const painted = (value: HTMLElement): [number, number] => {
        let lo = Infinity;
        let hi = -Infinity;
        const walker = document.createTreeWalker(value, NodeFilter.SHOW_TEXT);
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          if (!(n.textContent ?? '').trim()) continue;
          const host = n.parentElement;
          if (host === null || host.closest('.sr-only, .rs-cell-label')) continue;
          if (getComputedStyle(host).display === 'none') continue;
          const range = document.createRange();
          range.selectNodeContents(n);
          for (const rr of range.getClientRects()) {
            if (rr.width === 0) continue;
            let l = rr.left;
            let r = rr.right;
            for (
              let a: HTMLElement | null = host;
              a && a !== value.parentElement;
              a = a.parentElement
            ) {
              const ox = getComputedStyle(a).overflowX;
              if (ox === 'hidden' || ox === 'clip') {
                const b = a.getBoundingClientRect();
                l = Math.max(l, b.left);
                r = Math.min(r, b.right);
              }
            }
            lo = Math.min(lo, l);
            hi = Math.max(hi, r);
          }
        }
        for (const svg of value.querySelectorAll('svg')) {
          const b = svg.getBoundingClientRect();
          if (b.width === 0) continue;
          lo = Math.min(lo, b.left);
          hi = Math.max(hi, b.right);
        }
        // The progress bar: a box with no text.
        for (const bar of value.querySelectorAll<HTMLElement>('.rs-batch-bar')) {
          const b = bar.getBoundingClientRect();
          lo = Math.min(lo, b.left);
          hi = Math.max(hi, b.right);
        }
        return [lo, hi];
      };
      // The first ten rows: every fixture shape (each layer, status and cost state of the
      // default rows) is among them, and a full page of style reads is slow under load.
      const rows = [...document.querySelectorAll<HTMLElement>(rowSel)]
        .filter((r) => r.getBoundingClientRect().height > 0)
        .slice(0, 10)
        .map((row) => {
          const rcs = getComputedStyle(row);
          const cells: LineOneRead['rows'][number]['cells'] = [];
          const line2: string[] = [];
          for (const cell of row.querySelectorAll<HTMLElement>('.rs-cell')) {
            const label = cell.querySelector(':scope > .rs-cell-label')?.textContent?.trim() ?? '';
            const value = cell.querySelector<HTMLElement>(':scope > :not(.rs-cell-label)');
            if (value === null || getComputedStyle(value).display === 'none') continue;
            let gridItem = rcs.display === 'grid';
            for (let a = value.parentElement; a && a !== row; a = a.parentElement) {
              if (getComputedStyle(a).display !== 'contents') gridItem = false;
            }
            const hidden = (() => {
              for (let a: HTMLElement | null = value; a && a !== row; a = a.parentElement) {
                if (getComputedStyle(a).display === 'none') return true;
              }
              return false;
            })();
            if (hidden) continue;
            if (!gridItem || getComputedStyle(value).gridRowStart !== '1') {
              line2.push(label);
              continue;
            }
            const b = value.getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(value);
            const c = range.getBoundingClientRect();
            const p = painted(value);
            const figure = value.classList.contains('cell-figure');
            cells.push({
              label,
              left: b.left,
              right: b.right,
              centre: (Math.max(c.left, b.left) + Math.min(c.right, b.right)) / 2,
              painted: p,
              figureCut: figure && value.scrollWidth > value.clientWidth + 1,
            });
          }
          cells.sort((a, b) => a.left - b.left);
          return {
            display: rcs.display,
            tracks: rcs.gridTemplateColumns.split(' ').filter((x) => x.trim() !== '').length,
            cells,
            line2,
          };
        });
      return {
        head,
        rows,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    },
    { container: t.container, rowSel: t.rows },
  );
}

/** A narrowed or one-line form, held to design D11: the head and line one name the same
 * columns in the same order, each line-one cell's content centred inside its head cell, and no
 * line-one cell painting into its neighbour or cutting a figure. */
function expectLineOne(
  read: LineOneRead,
  want: readonly string[],
  why: string,
  /** A terminal batch job renders no row action: line one is the form's labels without the
   * trailing action cell, while the head and the grid keep every track. */
  opts: { noAction?: boolean } = {},
): void {
  expect(read.overflow, `${why}: the document overflows`).toBeLessThanOrEqual(1);
  expect(
    read.head.map((h) => h.text),
    `${why}: the visible head`,
  ).toEqual(want);
  expect(read.rows.length, `${why}: no rows`).toBeGreaterThan(0);
  for (const [i, r] of read.rows.entries()) {
    const at = `${why} row ${String(i + 1)}`;
    expect(r.display, `${at} is not a grid`).toBe('grid');
    expect(r.tracks, `${at}: tracks`).toBe(want.length);
    // A terminal batch job renders no action, so only an active one is read (its selector),
    // unless the caller says the rows read are terminal ones.
    expect(
      r.cells.map((c) => c.label),
      `${at}: line one`,
    ).toEqual(opts.noAction === true ? want.filter((l) => l !== '') : want);
    for (const [j, c] of r.cells.entries()) {
      const h = read.head[j]!;
      expect(
        c.centre >= h.left - 0.5 && c.centre <= h.right + 0.5,
        `${at}: "${c.label}" is not under its head label`,
      ).toBe(true);
      expect(c.figureCut, `${at}: "${c.label}" is cut`).toBe(false);
      expect(c.painted[0], `${at}: "${c.label}" paints left of its column`).toBeGreaterThanOrEqual(
        c.left - 1,
      );
      expect(c.painted[1], `${at}: "${c.label}" paints into its neighbour`).toBeLessThanOrEqual(
        c.right + 1,
      );
      const next = r.cells[j + 1];
      if (next)
        expect(c.right, `${at}: "${c.label}" overlaps "${next.label}"`).toBeLessThanOrEqual(
          next.left + 0.5,
        );
    }
  }
}

/** The request table's agent group boundaries are laid out and labelled in this form
 * (dashboard-analytics "Request rows are attributed to their agent without a new column": the
 * boundary survives every form). Each sits before a row and has text and a height. */
async function expectBoundaries(page: Page, why: string): Promise<void> {
  const b = await page.locator('.rs-table-requests .rs-agent-boundary').evaluateAll((els) =>
    els.map((el) => ({
      h: el.getBoundingClientRect().height,
      text: (el.textContent ?? '').trim(),
      beforeRow: el.nextElementSibling?.classList.contains('req-row') ?? false,
    })),
  );
  expect(b.length, `${why}: no agent boundary`).toBeGreaterThan(0);
  for (const x of b) {
    expect(x.h, `${why}: a boundary collapsed`).toBeGreaterThan(0);
    expect(x.text.length, `${why}: an unlabelled boundary`).toBeGreaterThan(0);
    expect(x.beforeRow, `${why}: a boundary not before its row`).toBe(true);
  }
}

async function expectStacked(page: Page, t: PriorityTable, why: string): Promise<void> {
  const shape = await page.evaluate(
    ({ container, rowSel }) => {
      const head = document.querySelector(`${container} .table-head`);
      const row = document.querySelector(rowSel);
      return {
        head: head ? getComputedStyle(head).display : null,
        row: row ? getComputedStyle(row).display : null,
      };
    },
    { container: t.container, rowSel: t.rows },
  );
  expect(shape, `${why}: not stacked records`).toEqual({ head: 'none', row: 'block' });
}

test.describe('column priorities: each table sheds columns before it stacks (add-docked-inspector 6.2, 6.3)', () => {
  // Each case resizes the viewport several times and reads the layout of ten rows per form.
  test.describe.configure({ timeout: 120_000 });
  for (const t of [...PRIORITY_TABLES, ...PRIORITY_TABLES_OPERATING]) {
    test(`${titled(t)}: the one-line form at 1440, form one at 1025×768, and the form its fits select at 768×1024 — head and line one agree`, async ({
      page,
    }) => {
      const fits = tableFits(t.query);
      await page.setViewportSize({ width: 1440, height: 900 });
      await open(page, t.hash, t.variant?.harness);
      await page.waitForSelector(t.rows);
      expectLineOne(await readLineOne(page, t), t.forms.one, `${titled(t)} @ 1440×900`);
      if (t.name === 'requests') await expectBoundaries(page, 'one-line');

      await page.setViewportSize({ width: 1025, height: 768 });
      await page.waitForTimeout(50);
      const c1025 = await priorityContainer(page, t.container);
      expect(c1025, '1025: the container is no longer above the one-line fit').toBeLessThanOrEqual(
        fits.one,
      );
      expect(c1025 > fits.two, '1025 is form one').toBe(true);
      expectLineOne(await readLineOne(page, t), t.forms.formOne, `${titled(t)} @ 1025×768`);
      if (t.name === 'requests') await expectBoundaries(page, 'form one');

      // 768×1024 is a 678px container (design D12). Which narrowed form it shows is the
      // measured two-line fit's call: Batches' (700px) puts it in form two; Requests' (640px,
      // the stack width) leaves it in form one (notes/flags.md F4).
      await page.setViewportSize({ width: 768, height: 1024 });
      await page.waitForTimeout(50);
      const c768 = await priorityContainer(page, t.container);
      expect(c768, '768×1024: the container').toBe(678);
      expectLineOne(
        await readLineOne(page, t),
        c768 <= fits.two ? t.forms.formTwo : t.forms.formOne,
        `${titled(t)} @ 768×1024`,
      );
      expect(t.name === 'batches' ? c768 <= fits.two : c768 > fits.two).toBe(true);

      for (const vp of [
        { width: 390, height: 844 },
        { width: 320, height: 568 },
      ]) {
        await page.setViewportSize(vp);
        await page.waitForTimeout(50);
        await expectStacked(page, t, `${titled(t)} @ ${String(vp.width)}×${String(vp.height)}`);
        if (t.name === 'requests') await expectBoundaries(page, `stacked @ ${String(vp.width)}`);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
        );
        expect(overflow, `${titled(t)} @ ${String(vp.width)}: overflows`).toBeLessThanOrEqual(1);
      }
    });

    test(`${titled(t)}: form two's line one in D11's order, at a container its two-line fit selects`, async ({
      page,
    }) => {
      const fits = tableFits(t.query);
      await open(page, t.hash, t.variant?.harness);
      await page.waitForSelector(t.rows);
      // The widest container form two takes (the two-line fit itself), above narrow.
      await containerAt(page, t.container, fits.two, false);
      expectLineOne(
        await readLineOne(page, t),
        t.forms.formTwo,
        `${titled(t)} @ ${String(fits.two)}`,
      );
      if (t.name === 'requests') await expectBoundaries(page, 'form two');
    });

    test(`${titled(t)}: at each recorded fit and one pixel below it, no line-one cell overlaps or clips its neighbour (6.3)`, async ({
      page,
    }) => {
      const fits = tableFits(t.query);
      await open(page, t.hash, t.variant?.harness);
      await page.waitForSelector(t.rows);
      const cases: { width: number; form: string[] | 'stacked' }[] = [
        { width: fits.one + 1, form: t.forms.one },
        { width: fits.one, form: t.forms.formOne },
        { width: fits.one - 1, form: t.forms.formOne },
        { width: fits.two + 1, form: t.forms.formOne },
        { width: fits.two, form: t.forms.formTwo },
        // One pixel below the two-line fit is form two — or, where the two-line fit IS the
        // stack width (Requests), the stacked records.
        { width: fits.two - 1, form: fits.two - 1 < fits.stack ? 'stacked' : t.forms.formTwo },
      ];
      for (const c of cases) {
        await containerAt(page, t.container, c.width, false);
        if (c.form === 'stacked') await expectStacked(page, t, `${titled(t)} @ ${String(c.width)}`);
        else expectLineOne(await readLineOne(page, t), c.form, `${titled(t)} @ ${String(c.width)}`);
      }
    });

    for (const narrow of [true, false]) {
      test(`${titled(t)}: the stack edge ${narrow ? 'at' : 'above'} narrow — 640 keeps line one, 639 stacks (6.3)`, async ({
        page,
      }) => {
        const fits = tableFits(t.query);
        expect(fits.stack, 'the stack width').toBe(640);
        await open(page, t.hash, t.variant?.harness);
        await page.waitForSelector(t.rows);
        await containerAt(page, t.container, fits.stack, narrow);
        expectLineOne(
          await readLineOne(page, t),
          fits.stack <= fits.two ? t.forms.formTwo : t.forms.formOne,
          `${titled(t)} @ 640 (${narrow ? 'narrow' : 'wide'})`,
        );
        await containerAt(page, t.container, fits.stack - 1, narrow);
        await expectStacked(page, t, `${titled(t)} @ 639 (${narrow ? 'narrow' : 'wide'})`);
      });
    }
  }

  test('batches with bridged rows: a terminal bridged job keeps Bridged and Never delivered inside its Status cell at each fit, with line one in its order', async ({
    page,
  }) => {
    const t = PRIORITY_TABLES_OPERATING[1]!;
    const fits = tableFits(t.query);
    await open(page, t.hash, t.variant?.harness);
    await page.waitForSelector(t.rows);
    // Not vacuous: the active rows the cases above measure include a bridged one, so its marker
    // was among the rows read there.
    await expect(page.locator(`${t.rows} [data-testid="batch-bridged"]`).first()).toBeAttached();
    // The job that was never delivered is terminal: no action cell, and the words under its chip.
    const terminal: PriorityTable = {
      ...t,
      rows: '.rs-table-batches .rs-batch-row:has([data-testid="batch-marker"])',
    };
    const cases: { width: number; form: string[] | 'stacked' }[] = [
      { width: fits.one + 1, form: t.forms.one },
      { width: fits.one, form: t.forms.formOne },
      { width: fits.two + 1, form: t.forms.formOne },
      { width: fits.two, form: t.forms.formTwo },
      { width: fits.stack - 1, form: 'stacked' },
    ];
    for (const c of cases) {
      await containerAt(page, t.container, c.width, false);
      const why = `batches never delivered @ ${String(c.width)}`;
      if (c.form === 'stacked') await expectStacked(page, terminal, why);
      else expectLineOne(await readLineOne(page, terminal), c.form, why, { noAction: true });
      // The chip and the words sit in the Status cell, in that order under the status line, and
      // inside the row: a marker wider than its track would paint into its neighbour.
      const m = await page.evaluate(() => {
        const row = document.querySelector<HTMLElement>(
          '[data-batch-job="bj-op-never-delivered"]',
        )!;
        const cell = [...row.querySelectorAll<HTMLElement>('.rs-cell')].find(
          (el) => el.querySelector(':scope > .rs-cell-label')?.textContent?.trim() === 'Status',
        )!;
        const value = cell.querySelector<HTMLElement>(':scope > :not(.rs-cell-label)')!;
        const box = (el: Element): { left: number; right: number; top: number; bottom: number } => {
          const r = el.getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        };
        return {
          value: box(value),
          row: box(row),
          chip: box(row.querySelector('[data-testid="batch-bridged"]')!),
          words: box(row.querySelector('[data-testid="batch-marker"]')!),
        };
      });
      const within = (a: typeof m.chip, b: typeof m.chip): boolean =>
        a.left >= b.left - 1 &&
        a.right <= b.right + 1 &&
        a.top >= b.top - 1 &&
        a.bottom <= b.bottom + 1;
      expect(within(m.chip, m.value), `${why}: the chip leaves its Status cell`).toBe(true);
      expect(within(m.words, m.value), `${why}: the words leave their Status cell`).toBe(true);
      expect(within(m.chip, m.row), `${why}: the chip leaves its row`).toBe(true);
      expect(m.words.top, `${why}: the words sit under the chip`).toBeGreaterThanOrEqual(
        m.chip.bottom - 1,
      );
    }
  });

  test('requests at 1440×900 docked: the list keeps a container of at least 640px, every completed row is one line of four P1 cells, and a live row keeps its other fields on line two', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, '#/requests');
    await page.waitForSelector('.rs-table-requests button.req-row');
    // A running request in the band: a row that cannot open.
    await page.evaluate(() => {
      const g = globalThis as unknown as {
        __harnessStore: { setState: (k: string, v: unknown) => void };
      };
      g.__harnessStore.setState('inflightRows', [
        {
          phase: 'live',
          id: 'live-dock',
          startedAt: Date.now(),
          decisionLayer: 'explicit',
          tierAssigned: 'default',
          modelLabel: 'model-live-dock',
          providerLabel: 'ProvLive',
          protocol: 'openai',
          status: 'running',
        },
      ]);
    });
    await page.locator('.rs-table-requests button.req-row').first().click();
    await page.waitForSelector('#inspector-drawer.rs-inspector-docked');
    await expect(page.locator('.rs-table-requests')).toHaveClass(/(?:^|\s)rs-docked-list(?:\s|$)/);
    const t = PRIORITY_TABLES[0]!;
    expect(
      await priorityContainer(page, t.container),
      'the docked list container',
    ).toBeGreaterThanOrEqual(tableFits(t.query).stack);
    const read = await readLineOne(page, t);
    expectLineOne(read, t.forms.formTwo, 'requests docked @ 1440×900');
    for (const r of read.rows) expect(r.line2, 'a completed row has a second line').toEqual([]);
    await expectBoundaries(page, 'docked list');
    const live = await readLineOne(page, {
      ...t,
      rows: '.rs-table-requests div.req-row:not([data-batch-row])',
    });
    expect(live.rows, 'the live row').toHaveLength(1);
    expect(live.rows[0]!.cells.map((c) => c.label)).toEqual(t.forms.formTwo);
    expect(live.rows[0]!.line2).toEqual(['Provider', 'Tier', 'Decided by', 'Tokens', 'Latency']);
    // Completed rows are one line: as tall as a one-line row (32px floor, 8px padding).
    const heights = await page
      .locator('.rs-table-requests button.req-row')
      .evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height));
    for (const h of heights) expect(h, 'a completed row grew a second line').toBeLessThan(40);
  });
});

/* ── The batch bridge surfaces (add-batch-bridge task 14.6) ─────────────────────────────────────
 *
 * The Agents row's bridge-ready switch and recipes action, the Routing tier header's bridge
 * control in each of its four states (with the notes under it), and a bridged Batches row's
 * marker, at the locked desktop, phone and reflow widths. Structural bounds throughout
 * (geometry-contract.ts): the control sits INSIDE its row or card, nothing overlaps its
 * neighbours, and the document never scrolls sideways. The Agents row and the tier header are
 * the two places a new control joined a measured layout, so a control that wrapped out of its
 * block, or pushed the header wider than its card, is what these catch.
 */
const BRIDGE_WIDTHS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
  { name: '320x568', width: 320, height: 568 },
] as const;

interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** The boxes of every element matching `sel` inside the nth `scope` match. */
async function boxesIn(page: Page, scope: string, sel: string): Promise<Edges[]> {
  return page.evaluate(
    ([sc, s]) => {
      const root = document.querySelector(sc as string);
      if (!root) return [];
      return [...root.querySelectorAll(s as string)]
        .map((el) => el.getBoundingClientRect())
        .filter((r) => r.width > 0 && r.height > 0)
        .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
    },
    [scope, sel] as const,
  );
}

const boxOfSel = async (page: Page, sel: string): Promise<Edges> => {
  const all = await boxesIn(page, 'body', sel);
  expect(all.length, `${sel} is not rendered`).toBeGreaterThan(0);
  return all[0]!;
};

const inside = (inner: Edges, outer: Edges, slack = 1): boolean =>
  inner.left >= outer.left - slack &&
  inner.top >= outer.top - slack &&
  inner.right <= outer.right + slack &&
  inner.bottom <= outer.bottom + slack;

const overlaps = (a: Edges, b: Edges): boolean =>
  a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;

async function expectNoSidewaysScroll(page: Page, what: string): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    overflow.scrollWidth,
    `${what} overflows the document (${String(overflow.scrollWidth)} > ${String(overflow.clientWidth)})`,
  ).toBeLessThanOrEqual(overflow.clientWidth + 1);
}

for (const vp of BRIDGE_WIDTHS) {
  test.describe(`the batch bridge surfaces at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('Bridge-ready and Client recipes fit in the selected agent settings', async ({ page }) => {
      await open(page, '#/agents');
      await page.getByRole('button', { name: 'Settings for nightly-batch' }).click();
      const groups = page.locator('.rs-selection-card');
      await expect(groups.first()).toBeVisible();
      const count = await groups.count();
      expect(count, 'the fixture lists agents').toBeGreaterThan(0);
      for (let i = 0; i < count; i += 1) {
        const group = await groups.nth(i).evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        });
        const sw = await groups.nth(i).locator('[role="switch"]').boundingBox();
        const action = await groups
          .nth(i)
          .locator('button[aria-label^="Client recipes for "]')
          .boundingBox();
        expect(sw, `agent ${String(i)}: the switch is rendered`).not.toBeNull();
        expect(action, `agent ${String(i)}: the recipes action is rendered`).not.toBeNull();
        const box = (b: { x: number; y: number; width: number; height: number }): Edges => ({
          left: b.x,
          top: b.y,
          right: b.x + b.width,
          bottom: b.y + b.height,
        });
        expect(inside(box(sw!), group), `agent ${String(i)}: the switch escapes its block`).toBe(
          true,
        );
        expect(
          inside(box(action!), group),
          `agent ${String(i)}: the action escapes its block`,
        ).toBe(true);
        expect(
          overlaps(box(sw!), box(action!)),
          `agent ${String(i)}: the switch and the action overlap`,
        ).toBe(false);
        // The action keeps the 24px floor on both axes.
        expect(action!.height, `agent ${String(i)}: the action's height`).toBeGreaterThanOrEqual(
          24,
        );
      }
      await expectNoSidewaysScroll(page, 'Agents');

      // Opened, the recipes panel stays inside the same agent's block, and nothing scrolls sideways.
      await page.locator('button[aria-label^="Client recipes for "]').first().click();
      await page.waitForSelector('.br-panel');
      const first = await boxesIn(page, '.rs-selection-card', '.br-panel');
      const block = await boxOfSel(page, '.rs-selection-card');
      expect(inside(first[0]!, block), 'the recipes panel escapes its agent’s block').toBe(true);
      await expectNoSidewaysScroll(page, 'Agents with a recipes panel open');
    });

    // add-agent-rate-and-concurrency-caps: the limits line and its editor, opened.
    test('request limits fit inside the selected agent settings', async ({ page }) => {
      await open(page, '#/agents');
      await page.getByRole('button', { name: 'Settings for nightly-batch' }).click();
      const trigger = page.locator('button[aria-label^="Request limits for "]').first();
      await trigger.click();
      await page.waitForSelector('.rs-agent-limits-form');
      const block = await boxOfSel(page, '.rs-selection-card');
      const parts = await boxesIn(
        page,
        '.rs-selection-card',
        '.rs-agent-limits-value, .rs-agent-limits-action, .rs-agent-limits input, .rs-agent-limits-buttons button',
      );
      // Two values, the trigger, two fields, Save and Cancel.
      expect(parts).toHaveLength(7);
      for (const [i, part] of parts.entries()) {
        expect(inside(part, block), `part ${String(i)} escapes its agent’s block`).toBe(true);
        for (const other of parts.slice(i + 1))
          expect(overlaps(part, other), `part ${String(i)} overlaps another`).toBe(false);
      }
      await expectNoSidewaysScroll(page, 'Agents with the limits editor open');
      // Keyboard alone: Escape closes the editor and returns focus to its trigger.
      await page.locator('.rs-agent-limits input').first().press('Escape');
      await expect(page.locator('.rs-agent-limits-form')).toHaveCount(0);
      await expect(trigger).toBeFocused();
    });

    // add-agent-health-alerts: the silence select on the bridge line, preset and custom.
    test('the selected agent’s silence alert sits inside its agent’s block beside the other controls', async ({
      page,
    }) => {
      await open(page, '#/agents');
      await page.getByRole('button', { name: 'Settings for nightly-batch' }).click();
      const groups = page.locator('.rs-selection-card');
      await expect(groups.first()).toBeVisible();
      const count = await groups.count();
      for (let i = 0; i < count; i += 1) {
        const block = await groups.nth(i).evaluate((el) => {
          const r = el.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
        });
        const select = await groups
          .nth(i)
          .locator('select[aria-label^="Silence alert for "]')
          .boundingBox();
        expect(select, `agent ${String(i)}: the select is rendered`).not.toBeNull();
        const own: Edges = {
          left: select!.x,
          top: select!.y,
          right: select!.x + select!.width,
          bottom: select!.y + select!.height,
        };
        expect(inside(own, block), `agent ${String(i)}: the select escapes its block`).toBe(true);
        expect(select!.height, `agent ${String(i)}: the select's height`).toBeGreaterThanOrEqual(
          24,
        );
        const neighbours = await page.evaluate((index) => {
          const group = document.querySelectorAll('.rs-selection-card')[index]!;
          return [...group.querySelectorAll('button, [role="switch"]')]
            .map((el) => el.getBoundingClientRect())
            .filter((r) => r.width > 0 && r.height > 0)
            .map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom }));
        }, i);
        for (const other of neighbours)
          expect(overlaps(own, other), `agent ${String(i)}: the select overlaps a control`).toBe(
            false,
          );
      }
      // The fixture's second agent stores 90 minutes, which no preset is.
      await expect(
        page.locator('select[aria-label="Silence alert for nightly-batch"] option:checked'),
      ).toHaveText('90 minutes');
      await expectNoSidewaysScroll(page, 'Agents with silence alerts');
    });

    // add-agent-default-tier: the tier select and the missing-tier note on the bridge line.
    test('the selected agent’s default tier and its missing note sit inside their agent’s block', async ({
      page,
    }) => {
      await open(page, '#/agents');
      await page.getByRole('button', { name: 'Settings for nightly-batch' }).click();
      const groups = page.locator('.rs-selection-card');
      await expect(groups.first()).toBeVisible();
      await expect(page.locator('.rs-agent-tier-note')).toHaveText(
        'Tier overnight-summaries-retired is missing. This agent is using the routing defaults.',
      );
      const count = await groups.count();
      for (let i = 0; i < count; i += 1) {
        const boxes = await groups.nth(i).evaluate((group) => {
          const box = (el: Element) => {
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
          };
          const select = group.querySelector('select[aria-label^="Default tier for "]')!;
          return {
            block: box(group),
            // Every setting on the line, not only the new one: a long tier key must not push
            // its neighbours past the card either.
            settings: [...group.querySelectorAll('.rs-agent-bridge > *, select')].map(box),
            own: [select, ...group.querySelectorAll('.rs-agent-tier-note')].map(box),
            others: [...group.querySelectorAll('button, [role="switch"], select')]
              .filter((el) => el !== select)
              .map(box)
              .filter((r) => r.right > r.left && r.bottom > r.top),
          };
        });
        for (const own of boxes.own) {
          expect(inside(own, boxes.block), `agent ${String(i)}: escapes its block`).toBe(true);
          for (const other of boxes.others)
            expect(overlaps(own, other), `agent ${String(i)}: overlaps a control`).toBe(false);
        }
        for (const setting of boxes.settings)
          expect(inside(setting, boxes.block), `agent ${String(i)}: a setting is clipped`).toBe(
            true,
          );
        const select = boxes.own[0]!;
        expect(select.bottom - select.top).toBeGreaterThanOrEqual(24);
      }
      await expectNoSidewaysScroll(page, 'Agents with default tiers');
    });

    test('the Routing tier header’s bridge control sits inside its card in every state', async ({
      page,
    }) => {
      await open(page, '#/routing', '?bridge=1');
      await page.waitForSelector('[data-tier-id="t-queue"]');
      // Off, active, inactive, unavailable: the four states the control can be in.
      const states = [
        ['t-queue', 'off', 'false'],
        ['t-overnight', 'active', 'true'],
        ['t-staging', 'inactive', 'true'],
        ['t-legacy', 'unavailable', 'false'],
      ] as const;
      for (const [tier, state, checked] of states) {
        const card = `[data-tier-id="${tier}"]`;
        const cardBox = await boxOfSel(page, card);
        const control = await boxOfSel(page, `${card} [data-testid="tier-bridge-control"]`);
        const sw = page.locator(`${card} [data-testid="tier-bridge-control"] [role="switch"]`);
        await expect(sw, `${state}: the switch state`).toHaveAttribute('aria-checked', checked);
        expect(inside(control, cardBox), `${state}: the control escapes its card`).toBe(true);
        const head = await boxOfSel(page, `${card} .chain-head`);
        expect(inside(control, head), `${state}: the control escapes the card header`).toBe(true);
        // It shares the header's line with the tier name, chip and Delete: none overlaps it.
        for (const neighbour of ['.chain-batch-chip', '.icon-x']) {
          const others = await boxesIn(page, card, neighbour);
          for (const o of others)
            expect(overlaps(control, o), `${state}: the control overlaps ${neighbour}`).toBe(false);
        }
        // Every note under it stays inside the card, and wraps instead of widening it.
        for (const note of await boxesIn(page, card, '[data-testid="tier-bridge-note"]'))
          expect(inside(note, cardBox), `${state}: a note escapes its card`).toBe(true);
      }
      // The default tier is wholly reserved and carries no control, as it never can.
      await expect(
        page.locator('[data-tier-id="tier-default"] [data-testid="tier-bridge-control"]'),
      ).toHaveCount(0);
      await expectNoSidewaysScroll(page, 'Routing (the bridge states)');
    });

    // add-bridge-cache-policy: the cache lifetime beside the deadline, and its confirmation, at
    // every width and with the keyboard alone.
    test('a stored bridge’s settings stay in the card, the cache lifetime shows its whole value, and its 1-hour confirmation fits', async ({
      page,
    }) => {
      await open(page, '#/routing', '?bridge=1');
      for (const tier of ['t-overnight', 't-staging']) {
        const card = `[data-tier-id="${tier}"]`;
        await page.waitForSelector(`${card} .bridge-cache-select`);
        const cardBox = await boxOfSel(page, card);
        for (const part of await boxesIn(page, card, '.chain-bridge-settings > *'))
          expect(inside(part, cardBox), `${tier}: a setting escapes its card`).toBe(true);
        // The width the select wants for its longest choice, against the width it is given.
        const fit = await page.locator(`${card} .bridge-cache-select`).evaluate((el) => {
          const probe = el.cloneNode(true) as HTMLSelectElement;
          probe.style.cssText =
            'position:absolute;visibility:hidden;width:max-content;max-width:none';
          el.parentElement!.appendChild(probe);
          const wanted = probe.getBoundingClientRect().width;
          probe.remove();
          const r = el.getBoundingClientRect();
          return { wanted, given: r.width, height: r.height };
        });
        expect(fit.given, `${tier}: the select cuts its value short`).toBeGreaterThanOrEqual(
          fit.wanted - 0.5,
        );
        expect(fit.height, `${tier}: the select's target`).toBeGreaterThanOrEqual(
          vp.width <= 768 ? 43.5 : 31.5,
        );
      }
      await expectNoSidewaysScroll(page, 'Routing (the bridge settings)');

      // Keyboard alone: type-ahead chooses "1 hour", the confirmation takes focus on its commit,
      // and Escape gives focus back with nothing changed.
      const select = page.locator('[data-tier-id="t-overnight"] .bridge-cache-select');
      await select.focus();
      await page.keyboard.press('1');
      const sel = '[role="dialog"][aria-label="Use a 1-hour cache for overnight-agents?"]';
      const dialog = page.locator(sel);
      await expect(dialog.getByRole('button', { name: 'Use 1 hour' })).toBeFocused();
      await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      const box = await boxOfSel(page, sel);
      expect(
        inside(box, { left: 0, top: 0, right: vp.width, bottom: vp.height }),
        `the confirmation leaves the window: ${JSON.stringify(box)}`,
      ).toBe(true);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(select).toBeFocused();
      await expect(select).toHaveValue('keep');
    });

    test('a bridged Batches row keeps its marker inside the row, and the table its ten columns', async ({
      page,
    }) => {
      await open(page, '#/batches', '?bridge=1');
      await page.waitForSelector('[data-batch-job="bj-bridged-held"]');
      for (const job of ['bj-bridged-held', 'bj-bridged-released']) {
        const row = `[data-batch-job="${job}"]`;
        const rowBox = await boxOfSel(page, row);
        const marker = await boxOfSel(page, `${row} [data-testid="batch-bridged"]`);
        expect(inside(marker, rowBox), `${job}: the marker escapes its row`).toBe(true);
        // It is a marker beside the status, not over it: clear of the Cancel action.
        for (const b of await boxesIn(page, row, 'button'))
          expect(overlaps(marker, b), `${job}: the marker overlaps a button`).toBe(false);
      }
      // A marker on a bridged row adds no column: the head still has ten cells.
      await expect(page.locator('.rs-table-batches .table-head > *')).toHaveCount(10);
      await expectNoSidewaysScroll(page, 'Batches (bridged rows)');
    });
  });
}

/* ── The Batches page's operating view (add-bridge-dashboard task 12.1) ─────────────────────────
 *
 * The controls row (origin, range), the held band, the Wait by entry and cost cards and the table
 * under them, driven by the harness's `?operating=1` fixture: bridged jobs in each state the view
 * tells apart, a held read of two entries with long model ids, and a summary whose second entry
 * is too short a sample for percentiles. Measured at the three locked widths and at the two the
 * wide and phone forms meet (1025x768 and 768x1024), because the cards stack at `narrow` (768) and
 * the wait rows become records only below the shared stack width, which is read from the stylesheet
 * (`table-stack`), never restated. STRUCTURAL bounds throughout (geometry-contract.ts): ordering,
 * containment and floors, never a pinned size, because a figure's width follows its text. The
 * dashboard-core scenarios "The wide layout orders its surfaces" and "The narrow layout stacks and
 * keeps every value under its label" are the rendered half of what `src/batches*.view.test.tsx`
 * assert as structure.
 */
const OPERATING_WIDTHS = [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '1025x768', width: 1025, height: 768 },
  { name: '768x1024', width: 768, height: 1024 },
  { name: '390x844', width: 390, height: 844 },
  { name: '320x568', width: 320, height: 568 },
] as const;

/** `narrow` (STYLESEED.md § Responsive): the shipped `max-width: 768px` query, where the cards
 * stack and the comfort target (44px) takes over from the base floor (24px). */
const NARROW_MAX = 768;

async function openOperating(page: Page): Promise<void> {
  await open(page, '#/batches', '?operating=1');
  await waitForOperatingView(page);
}

/** The in-flow elements under `scope` that reach past its box, named. Absolutely positioned
 * elements (the wait label's visually hidden form) are outside the flow and skipped, as the
 * page sweeps skip them. */
async function escapesFrom(page: Page, scope: string): Promise<string[]> {
  return page.evaluate((sc) => {
    const out: string[] = [];
    for (const root of document.querySelectorAll<HTMLElement>(sc)) {
      const box = root.getBoundingClientRect();
      for (const el of root.querySelectorAll<HTMLElement>('*')) {
        const s = getComputedStyle(el);
        if (s.position === 'absolute' || s.position === 'fixed') continue;
        const r = el.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (r.left < box.left - 1 || r.right > box.right + 1) {
          const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 30);
          out.push(
            `${el.tagName}.${el.className.toString().split(/\s+/)[0] ?? ''} ` +
              `[${String(Math.round(r.left))}, ${String(Math.round(r.right))}] outside ` +
              `[${String(Math.round(box.left))}, ${String(Math.round(box.right))}] "${text}"`,
          );
        }
      }
    }
    return out.slice(0, 6);
  }, scope);
}

/** Every rendered control under `scope` below its target floor. The floor is the one the page
 * sweeps hold every control to: 24px in BOTH axes at every width, and below that, at and under
 * `narrow`, the 44px comfort target in the block axis (a text control's width follows its label,
 * and the sweeps above assert the same height-only form for the shared Segmented control). */
async function belowFloor(page: Page, scope: string, comfort: boolean): Promise<string[]> {
  return page.evaluate(
    ([sc, c]) => {
      const out: string[] = [];
      for (const root of document.querySelectorAll<HTMLElement>(sc as string)) {
        for (const el of root.querySelectorAll<HTMLElement>(
          'button, a[href], input, select, textarea, summary',
        )) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio'))
            continue;
          if (r.height < (c ? 43.5 : 23.5) || r.width < 23.5)
            out.push(
              `${el.tagName}.${el.className.toString().split(/\s+/)[0] ?? ''} ` +
                `${String(Math.round(r.width))}x${String(Math.round(r.height))}`,
            );
        }
      }
      return out;
    },
    [scope, comfort] as const,
  );
}

/** The width the wait rows turn into records below: the `rs-bridge` container's own prelude. */
const WAIT_RECORD_BELOW = ((): number => {
  const m = /@container rs-bridge \(width < (\d+)px\)/.exec(CSS_SRC);
  if (!m?.[1]) throw new Error('no @container rs-bridge prelude in styles.css');
  return Number(m[1]);
})();

for (const vp of OPERATING_WIDTHS) {
  const narrow = vp.width <= NARROW_MAX;
  test.describe(`the Batches operating view at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('orders its surfaces, keeps each inside its container, uses no display-size figure and never scrolls the document sideways', async ({
      page,
    }) => {
      await openOperating(page);
      const controls = await boxOfSel(page, '[data-testid="batch-controls"]');
      const held = await boxOfSel(page, '[data-testid="bridge-held"]');
      const wait = await boxOfSel(page, '[data-testid="bridge-wait"]');
      const cost = await boxOfSel(page, '[data-testid="bridge-cost"]');
      const table = await boxOfSel(page, '.rs-table-batches');
      const pane = await boxOfSel(page, '[data-pane="content"]');

      // The order of the page: controls row, held band, the two cards, the table.
      expect(controls.bottom, 'the controls row sits above the held band').toBeLessThanOrEqual(
        held.top + 1,
      );
      expect(held.bottom, 'the held band sits above the Wait card').toBeLessThanOrEqual(
        wait.top + 1,
      );
      expect(held.bottom, 'the held band sits above the cost card').toBeLessThanOrEqual(
        cost.top + 1,
      );
      expect(
        Math.max(wait.bottom, cost.bottom),
        'the table sits under both cards',
      ).toBeLessThanOrEqual(table.top + 1);
      for (const [name, b] of [
        ['controls', controls],
        ['held band', held],
        ['Wait card', wait],
        ['cost card', cost],
        ['table', table],
      ] as const)
        // Sideways only: the pane scrolls vertically, so a surface below the fold is in it.
        expect(
          b.left >= pane.left - 1 && b.right <= pane.right + 1,
          `the ${name} escapes the content pane sideways`,
        ).toBe(true);

      if (narrow) {
        // One column: the cards are stacked, equal in width and left edge.
        expect(cost.top, 'the cost card is under the Wait card').toBeGreaterThanOrEqual(
          wait.bottom - 1,
        );
        expect(Math.abs(cost.left - wait.left), 'the cards share a left edge').toBeLessThanOrEqual(
          1,
        );
        expect(
          Math.abs(cost.right - wait.right),
          'the cards share a right edge',
        ).toBeLessThanOrEqual(1);
      } else {
        // Side by side at wide: one row, the Wait card on the left.
        expect(Math.abs(cost.top - wait.top), 'the cards start on one row').toBeLessThanOrEqual(1);
        expect(wait.right, 'the Wait card is left of the cost card').toBeLessThanOrEqual(
          cost.left + 1,
        );
      }

      // The origin control and the range selector: one row at wide, stacked at narrow.
      const origin = await boxOfSel(page, '.rs-batch-origin');
      const range = await boxOfSel(page, '[data-testid="bridge-range"]');
      expect(inside(origin, controls), 'the origin control escapes the controls row').toBe(true);
      expect(inside(range, controls), 'the range selector escapes the controls row').toBe(true);
      if (narrow)
        expect(
          range.top,
          'the range selector stacks under the origin control',
        ).toBeGreaterThanOrEqual(origin.bottom - 1);
      else
        expect(
          Math.abs(
            origin.top +
              (origin.bottom - origin.top) / 2 -
              (range.top + (range.bottom - range.top) / 2),
          ),
          'the origin control and the range selector share a row',
        ).toBeLessThanOrEqual(8);

      for (const scope of [
        '[data-testid="batch-controls"]',
        '[data-testid="bridge-held"]',
        '[data-testid="bridge-wait"]',
        '[data-testid="bridge-cost"]',
        '.rs-table-batches',
      ])
        expect(await escapesFrom(page, scope), `content escaping ${scope}`).toEqual([]);

      // No figure takes the 26px display size here: this page's numbers are 11 to 15px tabular
      // figures, and the count of them proves the check read something.
      const sizes = await page.evaluate(() => {
        const scopes = [
          '[data-testid="batch-controls"]',
          '[data-testid="bridge-surfaces"]',
          '.rs-table-batches',
        ];
        const display: string[] = [];
        let figures = 0;
        for (const sc of scopes)
          for (const el of document.querySelectorAll<HTMLElement>(`${sc}, ${sc} *`)) {
            if (el.classList.contains('bridge-figure') || el.classList.contains('figure'))
              figures += 1;
            if (getComputedStyle(el).fontSize === '26px')
              display.push(`${el.tagName}.${el.className.toString().split(/\s+/)[0] ?? ''}`);
          }
        return { display, figures };
      });
      expect(sizes.figures, 'no figure was read').toBeGreaterThan(8);
      expect(sizes.display, 'a figure uses the 26px display size').toEqual([]);

      await expectNoSidewaysScroll(page, `Batches (the operating view) at ${vp.name}`);
    });

    test('the held band lists its entries, wrapping their counts under the name where the band is narrow', async ({
      page,
    }) => {
      await openOperating(page);
      const band = await boxOfSel(page, '[data-testid="bridge-held"]');
      const entries = await boxesIn(page, '[data-testid="bridge-held"]', '.rs-bridge-entry');
      expect(entries, 'the fixture holds two entries').toHaveLength(2);
      for (const [i, e] of entries.entries()) {
        expect(inside(e, band), `entry ${String(i)} escapes the band`).toBe(true);
        const parts = await boxesIn(
          page,
          `[data-testid="bridge-held"] .rs-bridge-entry:nth-child(${String(i + 1)})`,
          '*',
        );
        for (const p of parts)
          expect(inside(p, e), `entry ${String(i)}: a part escapes its line`).toBe(true);
        // Twelve-pixel text on a 16px line: one line is 16px, a wrapped one 32px or more.
        if (vp.width <= 390)
          expect(
            e.bottom - e.top,
            `entry ${String(i)} did not wrap at ${vp.name}`,
          ).toBeGreaterThanOrEqual(28);
      }
      // The first entry's line is long enough to wrap only where the band is narrow; at the
      // widest viewport every line of it is one line.
      if (vp.width === 1440)
        expect(entries[0]!.bottom - entries[0]!.top, 'an entry wrapped at 1440').toBeLessThan(24);
    });

    test('Wait by entry is a table of figures where it fits and a record per entry, every value under its visible label, where it does not', async ({
      page,
    }) => {
      await openOperating(page);
      const rows = page.locator('[data-testid="bridge-wait-row"]');
      await expect(rows).toHaveCount(2);
      // The record form is the `rs-bridge` container's, which is the content width: read it, and
      // say which form this width is in rather than assuming it.
      const container = await page
        .locator('.rs-bridge')
        .evaluate(
          (el) =>
            el.clientWidth -
            parseFloat(getComputedStyle(el).paddingLeft) -
            parseFloat(getComputedStyle(el).paddingRight),
        );
      const records = container < WAIT_RECORD_BELOW;
      expect(
        records,
        `${vp.name}: a ${String(container)}px container is ${records ? 'under' : 'over'} the ${String(WAIT_RECORD_BELOW)}px stack width`,
      ).toBe(vp.width <= 390);

      const m = await page.evaluate(() => {
        const grid = document.querySelector<HTMLElement>('.rs-wait-grid')!;
        const head = grid.querySelector<HTMLElement>('.rs-wait-head')!;
        const headCells = [...head.children].map((c) => {
          const r = c.getBoundingClientRect();
          return { text: (c.textContent ?? '').trim(), left: r.left, right: r.right, w: r.width };
        });
        const rows = [...grid.querySelectorAll<HTMLElement>('[data-testid="bridge-wait-row"]')].map(
          (row) => {
            const rb = row.getBoundingClientRect();
            const entry = row.querySelector<HTMLElement>('.rs-wait-entry')!;
            const eb = entry.getBoundingClientRect();
            const values = [...row.querySelectorAll<HTMLElement>('.rs-wait-value')]
              .filter((v) => v.querySelector('.bridge-figure') !== null)
              .map((v) => {
                const vr = v.getBoundingClientRect();
                const label = v.querySelector<HTMLElement>('.rs-wait-label')!;
                const lr = label.getBoundingClientRect();
                const fig = v.querySelector<HTMLElement>('.bridge-figure')!;
                const fr = fig.getBoundingClientRect();
                return {
                  label: (label.textContent ?? '').trim(),
                  figure: (fig.textContent ?? '').trim(),
                  labelBox: { left: lr.left, right: lr.right, w: lr.width, h: lr.height },
                  figureBox: { left: fr.left, right: fr.right },
                  value: { left: vr.left, right: vr.right },
                  labelPosition: getComputedStyle(label).position,
                  cut: fig.scrollWidth > fig.clientWidth + 1,
                };
              });
            return {
              row: {
                left: rb.left,
                right: rb.right,
                w: rb.width,
                display: getComputedStyle(row).display,
              },
              entry: { left: eb.left, right: eb.right, w: eb.width },
              values,
            };
          },
        );
        return {
          headDisplay: getComputedStyle(head).display,
          headCells,
          rows,
        };
      });

      // A figure is never cut mid-value, in either form.
      for (const [i, r] of m.rows.entries())
        for (const v of r.values)
          expect(v.cut, `row ${String(i)}: "${v.label}" figure ${v.figure} is cut`).toBe(false);
      // The first entry has a sample large enough for percentiles: its four values are all there.
      expect(m.rows[0]!.values.map((v) => v.label)).toEqual(['Turns', 'p50', 'p90', 'Longest']);

      if (records) {
        expect(m.headDisplay, 'the column head is gone in the record form').toBe('none');
        for (const [i, r] of m.rows.entries()) {
          expect(r.row.display, `row ${String(i)} is a flex record`).toBe('flex');
          expect(
            r.entry.w,
            `row ${String(i)}: the entry takes its own line`,
          ).toBeGreaterThanOrEqual(r.row.w - 1);
          for (const v of r.values) {
            // The label is visible (a real box, in flow), left of its value, inside the record.
            expect(v.labelPosition, `${v.label} is in flow`).toBe('static');
            expect(v.labelBox.w, `the "${v.label}" label is visible`).toBeGreaterThan(8);
            expect(v.labelBox.h, `the "${v.label}" label is visible`).toBeGreaterThan(8);
            expect(
              v.labelBox.right,
              `"${v.label}" is labelled before its value`,
            ).toBeLessThanOrEqual(v.figureBox.left + 1);
            expect(
              v.value.left,
              `"${v.label}" escapes its record on the left`,
            ).toBeGreaterThanOrEqual(r.row.left - 1);
            expect(
              v.value.right,
              `"${v.label}" escapes its record on the right`,
            ).toBeLessThanOrEqual(r.row.right + 1);
          }
        }
      } else {
        expect(m.headDisplay, 'the column head is drawn where the rows are a table').toBe(
          'contents',
        );
        expect(
          m.headCells.map((h) => h.text),
          'the column head',
        ).toEqual(['Entry', 'Turns', 'p50', 'p90', 'Longest']);
        // Each figure is right-aligned under its head label, and its own label is visually hidden
        // (clipped to a pixel), not drawn twice.
        for (const [i, r] of m.rows.entries())
          for (const v of r.values) {
            const h = m.headCells.find((c) => c.text === v.label);
            expect(h, `no head cell for "${v.label}"`).toBeDefined();
            expect(
              Math.abs(v.value.right - h!.right),
              `row ${String(i)}: "${v.label}" is not under its head label`,
            ).toBeLessThanOrEqual(1);
            expect(
              v.labelBox.w,
              `the "${v.label}" label is drawn beside a head label`,
            ).toBeLessThanOrEqual(1);
          }
      }
      // The second entry is too few turns for percentiles: its p50 and p90 are absent, never a
      // dash or a zero, and the row says so in words.
      expect(m.rows[1]!.values.map((v) => v.label)).toEqual(['Turns', 'Longest']);
      await expect(
        page.locator('[data-testid="bridge-wait"]').getByText('too few turns for percentiles'),
      ).toHaveCount(1);
    });

    test('the cost card keeps each label beside or above its figure, the estimate carries its marker and no figure is cut', async ({
      page,
    }) => {
      await openOperating(page);
      const card = await boxOfSel(page, '[data-testid="bridge-cost"]');
      const lines = await page
        .locator('[data-testid="bridge-cost"] .rs-cost-line')
        .evaluateAll((els) =>
          els.map((el) => {
            const kids = [...el.children].map((c) => {
              const r = c.getBoundingClientRect();
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
            });
            const fig = el.querySelector<HTMLElement>('.bridge-figure')!;
            return {
              kids,
              cut: fig.scrollWidth > fig.clientWidth + 1,
              text: (fig.textContent ?? '').trim(),
            };
          }),
        );
      expect(
        lines.length,
        'the cost card draws its two figures and the undelivered lines',
      ).toBeGreaterThanOrEqual(4);
      for (const l of lines) {
        expect(l.cut, `the figure ${l.text} is cut`).toBe(false);
        for (const k of l.kids)
          expect(inside(k, card), `a part of "${l.text}" escapes the card`).toBe(true);
      }
      // The estimate is marked by its axis, in words, never a tilde.
      const estimate = page
        .locator('[data-testid="bridge-cost"]')
        .getByText('est.', { exact: false });
      await expect(estimate.first()).toBeVisible();
      expect(
        await page.locator('[data-testid="bridge-cost"]').evaluate((el) => el.textContent ?? ''),
        'the cost card never draws a tilde or "saved"',
      ).not.toMatch(/[~≈]|saved|saving|cheaper|discount/i);
    });

    test('every control the operating view adds meets its target floor', async ({ page }) => {
      await openOperating(page);
      let read = 0;
      for (const scope of [
        '[data-testid="batch-controls"]',
        '[data-testid="bridge-held"]',
        '[data-testid="bridge-wait"]',
        '[data-testid="bridge-cost"]',
      ]) {
        read += await page.locator(`${scope} :is(button, a[href], select, input, summary)`).count();
        expect(
          await belowFloor(page, scope, narrow),
          `controls under their ${narrow ? '44px comfort target' : '24px floor'} in ${scope}`,
        ).toEqual([]);
      }
      // Not vacuous: the origin control's three options and the range selector's three.
      expect(read, 'no control was read').toBeGreaterThanOrEqual(6);
    });

    test('a bridged row keeps its Bridged marker and its Never delivered words inside its row, and the table its ten columns', async ({
      page,
    }) => {
      await openOperating(page);
      for (const job of ['bj-op-running', 'bj-op-never-delivered', 'bj-op-delivered']) {
        const row = `[data-batch-job="${job}"]`;
        const rowBox = await boxOfSel(page, row);
        const marker = await boxOfSel(page, `${row} [data-testid="batch-bridged"]`);
        expect(inside(marker, rowBox), `${job}: the marker escapes its row`).toBe(true);
        for (const b of await boxesIn(page, row, 'button'))
          expect(overlaps(marker, b), `${job}: the marker overlaps a button`).toBe(false);
        expect(await escapesFrom(page, row), `${job}: content escapes its row`).toEqual([]);
      }
      // The words under the status exist for the job that was never delivered, and only for it.
      await expect(
        page.locator('[data-batch-job="bj-op-never-delivered"] [data-testid="batch-marker"]'),
      ).toHaveText('Never delivered');
      await expect(page.locator('[data-testid="batch-marker"]')).toHaveCount(1);
      await expect(page.locator('.rs-table-batches .table-head > *')).toHaveCount(10);
      await expectNoSidewaysScroll(page, 'Batches (bridged and never delivered rows)');
    });
  });
}

/** No declaration in the operating view's own rules pins a width a phone could not honour. The
 * source guard (`responsive.test.ts`) reads the components; this reads the stylesheet block the
 * rendered checks above measure, so the two cannot drift apart. */
test('the operating view’s rules pin no width of 100px or more', () => {
  const start = CSS_SRC.indexOf("the bridge's surfaces on the Batches page");
  const end = CSS_SRC.indexOf('@media (max-width: 768px)', start);
  expect(start, 'the operating view’s rule block is in the stylesheet').toBeGreaterThan(-1);
  expect(end, 'the block ends at the narrow prelude').toBeGreaterThan(start);
  const offenders = (
    CSS_SRC.slice(start, end).match(/(?<!max-)(?:min-)?width:\s*(\d{3,})px/g) ?? []
  ).filter((m) => Number(/(\d+)px/.exec(m)?.[1] ?? 0) >= 100);
  expect(offenders).toEqual([]);
});

/* ── The Bridged marker where a live batch row is drawn (add-bridge-dashboard task 12.1) ────────
 *
 * The live band on Requests and the Recent requests card on Overview draw a `/v1/batches` or
 * bridged job as one more row of the requests grid, and a bridged job's Status cell gains a
 * `Bridged` chip on its own line (`dashboard-analytics` › "A live batch row carries the Bridged
 * marker", "The marker moves no column"). Every row of that grid is its own grid container, so a
 * chip wider than its track would widen that one row's track and shift its columns: the resolved
 * track sizes are therefore read from EVERY row, and the marker moves no column exactly when they
 * are one template. The batch band is read once by hand (the harness mounts with `live={false}`,
 * so no poller does), as the docked-inspector suite does.
 */
async function openLiveBand(page: Page, hash: '#/requests' | '#/overview'): Promise<void> {
  await open(page, hash, '?operating=1');
  await page.waitForSelector('button.req-row');
  await page.evaluate(() =>
    (
      globalThis as unknown as { __harnessStore: { loadBatchBand: () => Promise<void> } }
    ).__harnessStore.loadBatchBand(),
  );
  // A bridged job and an API job, both active: the same state, one with the marker.
  await page.waitForSelector('[data-batch-row="bj-op-running"]');
  await page.waitForSelector('[data-batch-row="bj-active"]');
}

interface BandRow {
  id: string | null;
  display: string;
  template: string;
  row: Edges;
  chip: Edges | null;
  status: Edges | null;
}

async function readBandRows(page: Page): Promise<BandRow[]> {
  return page.evaluate(() => {
    const box = (el: Element): { left: number; right: number; top: number; bottom: number } => {
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    };
    return [...document.querySelectorAll<HTMLElement>('.req-row')]
      .filter((row) => row.getBoundingClientRect().height > 0)
      .map((row) => {
        const cs = getComputedStyle(row);
        const chip = row.querySelector('[data-testid="batch-bridged"]');
        const status = [...row.querySelectorAll<HTMLElement>('.rs-cell')].find(
          (c) => c.querySelector(':scope > .rs-cell-label')?.textContent?.trim() === 'Status',
        );
        const value = status?.querySelector(':scope > :not(.rs-cell-label)') ?? null;
        return {
          id: row.getAttribute('data-batch-row'),
          display: cs.display,
          template: cs.gridTemplateColumns,
          row: box(row),
          chip: chip === null ? null : box(chip),
          status: value === null ? null : box(value),
        };
      });
  });
}

function expectMarkerMovesNoColumn(rows: readonly BandRow[], why: string): void {
  const band = rows.filter((r) => r.id !== null);
  const bridged = band.filter((r) => r.chip !== null);
  expect(
    bridged.map((r) => r.id),
    `${why}: the bridged live row`,
  ).toEqual(['bj-op-running']);
  expect(
    band.filter((r) => r.chip === null).map((r) => r.id),
    `${why}: the API live rows carry no marker`,
  ).toContain('bj-active');
  // One template across every row of the grid: the marker widened no track in its own row.
  expect(
    [...new Set(rows.map((r) => `${r.display} ${r.template}`))],
    `${why}: the rows of the table do not share one template`,
  ).toHaveLength(1);
  for (const r of bridged) {
    expect(r.status, `${why}: the bridged row draws a Status cell`).not.toBeNull();
    const chip = r.chip!;
    const status = r.status!;
    expect(inside(chip, status, 1), `${why}: the Bridged chip leaves its Status cell`).toBe(true);
    expect(inside(chip, r.row, 1), `${why}: the Bridged chip leaves its row`).toBe(true);
  }
}

for (const vp of OPERATING_WIDTHS) {
  test.describe(`the Bridged marker on a live batch row at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('the Requests live band keeps its columns where they sit with the marker in the Status cell', async ({
      page,
    }) => {
      await openLiveBand(page, '#/requests');
      expectMarkerMovesNoColumn(await readBandRows(page), `Requests @ ${vp.name}`);
      await expectNoSidewaysScroll(page, `Requests (a bridged live row) at ${vp.name}`);
    });

    test('the Overview card keeps its columns where they sit with the marker in the Status cell', async ({
      page,
    }) => {
      await openLiveBand(page, '#/overview');
      expectMarkerMovesNoColumn(await readBandRows(page), `Overview @ ${vp.name}`);
      await expectNoSidewaysScroll(page, `Overview (a bridged live row) at ${vp.name}`);
    });
  });
}

test.describe('the Bridged marker beside the docked inspector (1440x900)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the docked list keeps one template with a bridged live row in it', async ({ page }) => {
    await openLiveBand(page, '#/requests');
    await page.locator('button.req-row').first().click();
    await page.waitForSelector('#inspector-drawer.rs-inspector-docked');
    expectMarkerMovesNoColumn(await readBandRows(page), 'Requests docked @ 1440x900');
  });
});

/* ── The connect-agent flow's snippet and recipe disclosure (add-bridge-dashboard task 12.1) ────
 *
 * A new agent's key is shown once, in the key-reveal modal (the bottom sheet below `narrow`) and
 * in onboarding step 1, and under it now sit a control that copies the snippet, the snippet, for
 * a Claude Code agent one line saying where it is saved, and a COLLAPSED disclosure holding the
 * agent's own bridge recipe (`dashboard-core` › "It is collapsed, and the key stays the focal
 * point"). The key has to stay the first thing read, the disclosure must be a real touch target
 * while it is closed, and the sheet has to scroll without ever moving sideways. The agent is
 * minted through the real UI against the fake client, which returns the real Claude Code snippet.
 */
async function mintClaudeCodeKeyInModal(page: Page): Promise<void> {
  await open(page, '#/agents');
  await page.evaluate(() =>
    (
      globalThis as unknown as { __harnessStore: { openModal: (k: string) => void } }
    ).__harnessStore.openModal('newAgent'),
  );
  await page.fill('#f-na-name', 'claude-code-desk');
  await page.selectOption('.modal-card select', 'claude_code');
  await page.getByRole('button', { name: 'Create & mint key' }).click();
  await page.waitForSelector('[data-testid="connect-snippet"]');
  // The sheet's entrance is a transform: measure once it has finished.
  await page.evaluate(() =>
    Promise.all(
      (document.querySelector('.modal-card')?.getAnimations() ?? []).map((a) => a.finished),
    ),
  );
}

/** Where the connect surface's parts sit: top to bottom, and whether each is a real target. */
async function readConnectSurface(
  page: Page,
  root: string,
): Promise<{
  order: string[];
  summary: { w: number; h: number };
  copy: { w: number; h: number };
  caption: string | null;
  disclosureOpen: boolean;
  /** The whole disclosure's height, and whether its body is rendered (a closed `<details>` skips
   * its content, so the body's own box is not the measure). */
  disclosure: { h: number; bodyRendered: boolean };
  snippet: string;
}> {
  return page.evaluate((sel) => {
    const scope = document.querySelector<HTMLElement>(sel)!;
    const top = (el: Element | null): number => el?.getBoundingClientRect().top ?? Infinity;
    const key = [...scope.querySelectorAll<HTMLElement>('.mono')].find((e) =>
      (e.textContent ?? '').startsWith('poly_'),
    )!;
    const parts: [string, number][] = [
      ['key', top(key)],
      ['copy snippet', top(scope.querySelector('[data-testid="connect-snippet-copy"]'))],
      ['snippet', top(scope.querySelector('[data-testid="connect-snippet"]'))],
      ['caption', top(scope.querySelector('[data-testid="connect-caption"]'))],
      ['disclosure', top(scope.querySelector('[data-testid="bridge-connect"]'))],
    ];
    const size = (el: Element | null): { w: number; h: number } => {
      const r = el?.getBoundingClientRect();
      return { w: r?.width ?? 0, h: r?.height ?? 0 };
    };
    const details = scope.querySelector<HTMLDetailsElement>('[data-testid="bridge-connect"]')!;
    return {
      order: parts
        .filter(([, t]) => t !== Infinity)
        .sort((a, b) => a[1] - b[1])
        .map(([n]) => n),
      summary: size(details.querySelector('summary')),
      copy: size(scope.querySelector('[data-testid="connect-snippet-copy"]')),
      caption: scope.querySelector('[data-testid="connect-caption"]')?.textContent ?? null,
      disclosureOpen: details.open,
      disclosure: {
        h: size(details).h,
        bodyRendered: details.querySelector<HTMLElement>('.br-connect-body')!.checkVisibility(),
      },
      snippet: scope.querySelector('[data-testid="connect-snippet"]')?.textContent ?? '',
    };
  }, root);
}

for (const vp of [
  { name: '1440x900', width: 1440, height: 900 },
  { name: '390x844', width: 390, height: 844 },
  { name: '320x568', width: 320, height: 568 },
] as const) {
  const comfort = vp.width <= NARROW_MAX;
  test.describe(`the connect flow at ${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('the key-reveal modal keeps the key first, a collapsed disclosure that is a real target, and a sheet that scrolls without moving sideways', async ({
      page,
    }) => {
      await mintClaudeCodeKeyInModal(page);
      const card = '.modal-card';
      const m = await readConnectSurface(page, card);
      // The key stays the focal point: first, then the snippet and its words, the disclosure last.
      expect(m.order, 'what the sheet shows, top to bottom').toEqual([
        'key',
        'copy snippet',
        'snippet',
        'caption',
        'disclosure',
      ]);
      // A Claude Code agent's snippet is connection-only JSON with no model line (UNVERIFIED
      // until the live probe), and its caption names where it is saved and where it must not go.
      const parsed = JSON.parse(m.snippet) as { env?: Record<string, string> };
      expect(Object.keys(parsed.env ?? {}), 'the snippet is the connection `env` block').toEqual([
        'ANTHROPIC_BASE_URL',
        'ANTHROPIC_AUTH_TOKEN',
      ]);
      expect(m.snippet, 'the snippet names no model').not.toContain('ANTHROPIC_MODEL');
      expect(m.caption).toContain('~/.claude/settings.json');
      expect(m.caption).toContain('.claude/settings.json');
      // Collapsed: the recipe is not on screen, and its summary is a real target.
      expect(m.disclosureOpen, 'the disclosure opened by itself').toBe(false);
      expect(m.disclosure.bodyRendered, 'the closed disclosure renders its recipe').toBe(false);
      expect(
        m.disclosure.h,
        'the closed disclosure is its summary and no more',
      ).toBeLessThanOrEqual(m.summary.h + 2);
      expect(m.summary.h, 'the summary target').toBeGreaterThanOrEqual(comfort ? 43.5 : 23.5);
      expect(m.copy.h, 'the Copy snippet target').toBeGreaterThanOrEqual(comfort ? 43.5 : 23.5);
      expect(m.copy.w, 'the Copy snippet target').toBeGreaterThanOrEqual(23.5);

      // The sheet is inside the window, scrolls by itself and never sideways.
      const fit = await page.evaluate((sel) => {
        const c = document.querySelector<HTMLElement>(sel)!;
        const r = c.getBoundingClientRect();
        const cs = getComputedStyle(c);
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          vw: window.innerWidth,
          vh: window.innerHeight,
          sideways: c.scrollWidth > c.clientWidth + 1,
          overflowY: cs.overflowY,
          overflows: c.scrollHeight > c.clientHeight + 1,
        };
      }, card);
      expect(fit.left, 'the card starts left of the window').toBeGreaterThanOrEqual(-0.5);
      expect(fit.right, 'the card ends right of the window').toBeLessThanOrEqual(fit.vw + 0.5);
      expect(fit.bottom, 'the card ends below the window').toBeLessThanOrEqual(fit.vh + 0.5);
      expect(fit.sideways, 'the card scrolls sideways').toBe(false);
      if (fit.overflows) expect(fit.overflowY, 'the overflow scrolls').toBe('auto');
      expect(await escapesFrom(page, card), 'content escaping the card').toEqual([]);
      await expectNoSidewaysScroll(page, `the key-reveal modal at ${vp.name}`);

      // Opened, the recipe and its link stay inside the card, the link is a real target that
      // opens a NEW tab (following it here would destroy the key shown once), and Done stays
      // reachable at the end of the scroll.
      await page.locator('[data-testid="bridge-connect"] > summary').click();
      await page.waitForSelector('[data-testid="bridge-connect-link"]');
      expect(
        await page
          .locator('[data-testid="bridge-connect"] .br-connect-body')
          .evaluate((el) => el.checkVisibility()),
        'the opened disclosure renders its recipe',
      ).toBe(true);
      const link = await page.locator('[data-testid="bridge-connect-link"]').evaluate((a) => {
        const r = a.getBoundingClientRect();
        return {
          w: r.width,
          h: r.height,
          target: a.getAttribute('target'),
          rel: a.getAttribute('rel'),
        };
      });
      expect(link.target).toBe('_blank');
      expect(link.rel).toContain('noopener');
      expect(link.h, 'the Agents link target').toBeGreaterThanOrEqual(comfort ? 43.5 : 23.5);
      expect(link.w, 'the Agents link target').toBeGreaterThanOrEqual(23.5);
      expect(await escapesFrom(page, card), 'content escaping the opened card').toEqual([]);
      await expectNoSidewaysScroll(page, `the key-reveal modal, disclosure open, at ${vp.name}`);
      const done = page.locator('.modal-card button', { hasText: /^Done$/ });
      await done.scrollIntoViewIfNeeded();
      await expect(done, 'Done is reachable').toBeInViewport();
      // The key is still there and was never changed by opening the disclosure.
      await expect(page.locator(`${card} .mono`).first()).toContainText('poly_');
    });

    test('onboarding step 1 offers the same collapsed disclosure under the key', async ({
      page,
    }) => {
      await open(page, '#/setup');
      await page.fill('#f-ob-name', 'claude-code-desk');
      await page.selectOption('#f-ob-harness', 'claude_code');
      await page.getByRole('button', { name: 'Create agent & mint key' }).click();
      await page.waitForSelector('[data-testid="connect-snippet"]');
      const m = await readConnectSurface(page, '[data-pane="content"]');
      expect(m.order, 'what step 1 shows, top to bottom').toEqual([
        'key',
        'copy snippet',
        'snippet',
        'caption',
        'disclosure',
      ]);
      expect(m.disclosureOpen).toBe(false);
      expect(m.disclosure.bodyRendered, 'the closed disclosure renders its recipe').toBe(false);
      expect(
        m.disclosure.h,
        'the closed disclosure is its summary and no more',
      ).toBeLessThanOrEqual(m.summary.h + 2);
      expect(m.summary.h, 'the summary target').toBeGreaterThanOrEqual(comfort ? 43.5 : 23.5);
      expect(m.copy.h, 'the Copy snippet target').toBeGreaterThanOrEqual(comfort ? 43.5 : 23.5);
      await expectNoSidewaysScroll(page, `onboarding step 1 at ${vp.name}`);
      await page.locator('[data-testid="bridge-connect"] > summary').click();
      await page.waitForSelector('[data-testid="bridge-connect-link"]');
      expect(
        await escapesFrom(page, '[data-testid="bridge-connect"]'),
        'content escaping the disclosure',
      ).toEqual([]);
      await expectNoSidewaysScroll(page, `onboarding step 1, disclosure open, at ${vp.name}`);
    });
  });
}
