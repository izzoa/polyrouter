/** The chain row and its touch reorder, in a real browser (phase3-touch-reorder).
 *
 * Two things here cannot be established anywhere else. The row's LAYOUT — happy-dom
 * performs none, and the row's defect was that its model id computed to zero width while
 * the price label was painted over it, neither of which is visible without layout. And the
 * DRAG SUPPRESSION — drag-and-drop selects the nearest draggable ancestor, which is native
 * behaviour no synthetic event can reproduce.
 */
import { expect, test, type Page } from '@playwright/test';

async function open(page: Page, query = '?chain=1'): Promise<void> {
  await page.goto(`/browser-harness.html${query}#/routing`);
  await page.waitForSelector('html[data-harness-ready="true"]');
  await page.waitForSelector('.chain-row');
  await page.waitForTimeout(300);
}

/** Geometry of one row's children, for containment and overlap. */
async function rowGeometry(page: Page, index = 0) {
  return page.evaluate((i) => {
    const row = document.querySelectorAll('.chain-row')[i as number];
    if (!row) return null;
    const rb = row.getBoundingClientRect();
    const kids: { cls: string; r: DOMRect }[] = [];
    const walk = (el: Element): void => {
      for (const c of el.children) {
        // `display: contents` wrappers contribute no box; measure what actually paints.
        if (getComputedStyle(c).display === 'contents') walk(c);
        else
          kids.push({
            cls: (c as HTMLElement).className || c.tagName,
            r: c.getBoundingClientRect(),
          });
      }
    };
    walk(row);
    const overlaps: string[] = [];
    for (let a = 0; a < kids.length; a++) {
      for (let b = a + 1; b < kids.length; b++) {
        const x = kids[a]!.r;
        const y = kids[b]!.r;
        if (!x.width || !y.width) continue;
        if (
          x.left < y.right - 0.5 &&
          y.left < x.right - 0.5 &&
          x.top < y.bottom - 0.5 &&
          y.top < x.bottom - 0.5
        )
          overlaps.push(`${kids[a]!.cls} / ${kids[b]!.cls}`);
      }
    }
    return {
      idWidth: Math.round(kids.find((k) => k.cls.includes('chain-id'))?.r.width ?? -1),
      overlaps,
      escaping: kids
        .filter((k) => k.r.width && (k.r.left < rb.left - 0.5 || k.r.right > rb.right + 0.5))
        .map((k) => k.cls),
      undersized: kids
        .filter((k) => k.cls.includes('chain-move') && (k.r.width < 43.5 || k.r.height < 43.5))
        .map((k) => `${k.cls} ${Math.round(k.r.width)}x${Math.round(k.r.height)}`),
    };
  }, index);
}

for (const vp of [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
]) {
  test.describe(`chain row @${vp.width}x${vp.height}`, () => {
    test.use({ viewport: vp });

    test('the model id is legible, nothing overlaps, nothing escapes', async ({ page }) => {
      // Before this change the id computed to 0px at 320 and 11px at 390, with the price
      // label painted over it — a naive containment check passed the whole time.
      await open(page);
      const g = await rowGeometry(page);
      expect(g, 'no chain row rendered').not.toBeNull();
      expect(g!.idWidth, 'the model id is collapsed').toBeGreaterThan(80);
      expect(g!.overlaps, 'row children overlap').toEqual([]);
      expect(g!.escaping, 'row children escape the row').toEqual([]);
    });

    test('the move controls are present and meet the comfort floor', async ({ page }) => {
      await open(page);
      const g = await rowGeometry(page);
      expect(await page.locator('.chain-row').first().locator('.chain-move').count()).toBe(2);
      expect(g!.undersized, 'move controls below the 44px floor').toEqual([]);
    });

    test('the row still wraps as LINES, not one cell per line', async ({ page }) => {
      // The narrow layer's whole arrangement is `flex-wrap` plus `flex: 1 1 100%` and
      // `order` — every one of which a grid container ignores. If it stops restating
      // `display: flex`, the row inherits the desktop grid, `subgrid` computes to `none`
      // for want of a grid parent, and every cell stacks into its own line. Containment
      // and overlap checks all still pass on that layout, so this is what catches it:
      // the grip and the position badge belong on ONE line, side by side
      // (fix-batch-capability-and-chain-alignment).
      await open(page);
      const out = await page.evaluate(() => {
        const row = document.querySelector('.chain-row');
        const h = row?.querySelector('.drag-handle')?.getBoundingClientRect();
        const b = row?.querySelector('.pos-badge')?.getBoundingClientRect();
        const id = row?.querySelector('.chain-id')?.getBoundingClientRect();
        if (!row || !h || !b || !id) return null;
        return {
          badgeBesideHandle: b.left >= h.right - 0.5 && b.top < h.bottom - 0.5,
          idOnItsOwnLine: id.top >= h.bottom - 0.5,
        };
      });
      expect(out, 'no chain row rendered').not.toBeNull();
      expect(out!.badgeBesideHandle, 'the row stacked one cell per line').toBe(true);
      expect(out!.idOnItsOwnLine, 'the model id must take its own line here').toBe(true);
    });

    test('a real tap reorders the chain', async ({ page }) => {
      await open(page);
      const first = () => page.locator('.chain-row').first().getAttribute('data-model-id');
      const before = await first();
      await page
        .locator('.chain-row')
        .first()
        .locator('.chain-move[data-dir="down"]')
        .tap({ timeout: 5000 })
        .catch(async () => {
          // Contexts without touch fall back to a click — the assertion is the reorder.
          await page.locator('.chain-row').first().locator('.chain-move[data-dir="down"]').click();
        });
      await page.waitForTimeout(300);
      expect(await first(), 'the tap did not reorder the chain').not.toBe(before);
    });

    test('the hint names the affordance that exists', async ({ page }) => {
      await open(page);
      const hint = await page.locator('.chain-hint').first().innerText();
      expect(hint, 'still tells a touch user to drag').not.toContain('drag to reorder');
      expect(hint).toContain('↑');
    });
  });
}

test.describe('touch context above the narrow threshold', () => {
  // The device the `any-pointer: coarse` rule exists for: a touch laptop, which reports
  // `pointer: fine` because its PRIMARY pointer is a mouse, and cannot drag with a finger.
  test.use({ viewport: { width: 1400, height: 900 }, hasTouch: true });

  test('the move controls are present', async ({ page }) => {
    await open(page);
    expect(
      await page.locator('.chain-row').first().locator('.chain-move:visible').count(),
      'a touch device at desktop width has no way to reorder',
    ).toBe(2);
  });
});

test.describe('desktop with a fine pointer', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('the row is unchanged: one line, no move controls', async ({ page }) => {
    await open(page);
    expect(await page.locator('.chain-row').first().locator('.chain-move:visible').count()).toBe(0);
    const h = await page
      .locator('.chain-row')
      .first()
      .evaluate((el) => Math.round(el.getBoundingClientRect().height));
    // EXACT on purpose (geometry-contract.ts). A row's height can be text-driven
    // when its content wraps, but this is a single-line row, and the exact value
    // is MEASURED identical on both platforms: this assertion has passed on
    // ubuntu-latest in every green CI run since 2026-09-07, and on macOS. Unlike
    // a pass inside a slack window, a pass of an exact equality IS a measurement.
    // A bound would give up 1px sensitivity for no cross-platform benefit. If copy
    // ever grows enough to wrap on one platform first, this fails there — and the
    // row really has become two lines for those users, so that failure is real.
    //
    // RE-PINNED 2026-11-02 (was 43) by adopt-design-tokens-v2, a recorded desktop change
    // (task 14.3): the row's 8px block padding (the 4px spacing scale) and its 24px controls.
    // Still exact: 41 under Geist and under forced Verdana, Georgia and Courier New, because
    // the row's height is set by its fixed-height controls, not its text. The CI runner's
    // value is printed by `geometryCapture.spec.ts` ("routing:.chain-row"); its read is
    // pending the first push.
    expect(h, 'the desktop row changed height').toBe(41);
  });

  test('the hint still says drag', async ({ page }) => {
    await open(page);
    expect(await page.locator('.chain-hint').first().innerText()).toContain('drag to reorder');
  });
});

test.describe('a press on a move control does not drag the row', () => {
  // Native ancestor-drag selection: the ROW is draggable, so a gesture starting on a
  // nested button would start the row's drag. Neither `draggable={false}` on the button
  // nor a listener attached to it can prevent that — only cancelling the row's own
  // `dragstart` does. No unit test can establish this.
  test.use({ viewport: { width: 390, height: 844 } });

  test('no drag starts, and the chain does not reorder unexpectedly', async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      const w = window as unknown as { __drags: number; __live: number };
      w.__drags = 0;
      w.__live = 0;
      // BUBBLE phase, registered after Solid's delegated handler, so `defaultPrevented`
      // reflects whether the row cancelled it. A capture listener would run first and
      // always see `false` — and counting `dragstart` events alone proves nothing, since
      // `preventDefault()` cancels the drag without stopping the event from firing.
      document.addEventListener('dragstart', (e) => {
        w.__drags++;
        if (!e.defaultPrevented) w.__live++;
      });
    });

    const btn = page.locator('.chain-row').first().locator('.chain-move[data-dir="down"]');
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    const cx = box!.x + box!.width / 2;
    const cy = box!.y + box!.height / 2;

    // Press, move well past Chromium's drag threshold while staying over the control,
    // then release — the exact gesture that would otherwise drag the row.
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx + 12, cy + 14, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(250);

    const seen = await page.evaluate(() => {
      const w = window as unknown as { __drags: number; __live: number };
      return { drags: w.__drags, live: w.__live };
    });
    expect(seen.live, 'pressing a move control started a LIVE row drag').toBe(0);
    expect(
      await page.locator('.chain-row[data-dragging="true"]').count(),
      'a row entered the dragging state',
    ).toBe(0);
  });
});

test.describe('the batch reservation control (add-batch-mode-routing task 5.5)', () => {
  // The harness reserves the MIDDLE entry, so a chain renders both states at once.
  for (const vp of [
    { name: '1440x900', width: 1440, height: 900 },
    { name: '390x844', width: 390, height: 844 },
    { name: '320x568', width: 320, height: 568 },
  ]) {
    test(`stays inside its row and meets its hit floor @ ${vp.name}`, async ({ page }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await open(page);
      const out = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.chain-row')];
        const switches = [...document.querySelectorAll('.chain-mode [role="switch"]')];
        const escapes: string[] = [];
        for (const sw of switches) {
          const row = sw.closest('.chain-row');
          if (!row) {
            escapes.push('switch outside any row');
            continue;
          }
          const r = sw.getBoundingClientRect();
          const b = row.getBoundingClientRect();
          if (r.right > b.right + 0.5 || r.left < b.left - 0.5)
            escapes.push('switch escapes its row');
          if (r.bottom > b.bottom + 0.5 || r.top < b.top - 0.5)
            escapes.push('switch escapes vertically');
        }
        return {
          rows: rows.length,
          switches: switches.length,
          checked: switches.filter((s) => s.getAttribute('aria-checked') === 'true').length,
          // A chain of five must not present five identically-named switches.
          names: new Set(switches.map((s) => s.getAttribute('aria-label'))).size,
          // Scrolled into view first: `elementFromPoint` is viewport-relative, so a
          // control below the fold answers null — which is a scroll position, not an
          // obstruction. The property under test is that nothing PAINTS OVER the
          // control, and the row's own 44px hit area is asserted by the responsive
          // suite (the lock lets `.toggle` keep its 32x18 box and reach the floor
          // through a `::before`).
          hits: switches.map((s) => {
            s.scrollIntoView({ block: 'center' });
            const r = s.getBoundingClientRect();
            const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return el !== null && (el === s || s.contains(el) || el.closest('.toggle') === s);
          }),
          escapes,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(out.rows).toBe(4);
      // Three of the four fixture models are batch-capable; the fourth's provider offers
      // no batch tier for it, so that row carries the empty cell and no switch
      // (fix-batch-capability-and-chain-alignment).
      expect(out.switches).toBe(3);
      expect(out.checked, 'exactly the reserved entry reads as on').toBe(1);
      expect(out.names, 'each switch names its own entry').toBe(3);
      expect(out.escapes).toEqual([]);
      // Reachable rather than merely non-empty: a clipped control is "visible" and untappable.
      expect(out.hits.every(Boolean), 'a switch is covered at its own centre').toBe(true);
      expect(
        out.docOverflow,
        'five controls must not push the page into horizontal scroll',
      ).toBeLessThanOrEqual(1);
    });
  }
});

test.describe('the reservation help escapes its tier card (add-batch-mode-help task 2.2)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('is fully visible on a tier with few rows, and closes when the page scrolls', async ({
    page,
  }) => {
    // The constraint that forces fixed positioning: every tier card is
    // `overflow: hidden`, so a card positioned inside the row is clipped at the
    // panel's edge — worst on a short tier, where there is nothing below to clip into.
    await open(page);
    const trigger = page.locator('.chain-help-trigger').first();
    await trigger.focus();
    await page.waitForTimeout(150);

    const out = await page.evaluate(() => {
      const card = document.querySelector('.chain-help-shown');
      if (!card) return { shown: false } as const;
      const c = card.getBoundingClientRect();
      const panel = card.closest('.panel')?.getBoundingClientRect() ?? null;
      // Reachable rather than merely non-empty: sample the card's own corners.
      const hit = (x: number, y: number): boolean => {
        const el = document.elementFromPoint(x, y);
        return el !== null && card.contains(el);
      };
      return {
        shown: true as const,
        inViewport:
          c.left >= -0.5 &&
          c.top >= -0.5 &&
          c.right <= window.innerWidth + 0.5 &&
          c.bottom <= window.innerHeight + 0.5,
        // If it were clipped by the panel it would be invisible where it overhangs.
        overhangsPanel:
          panel !== null && (c.bottom > panel.bottom + 0.5 || c.right > panel.right + 0.5),
        corners: [
          hit(c.left + 4, c.top + 4),
          hit(c.right - 4, c.top + 4),
          hit(c.left + 4, c.bottom - 4),
        ],
        position: getComputedStyle(card).position,
      };
    });

    expect(out.shown, 'focus alone must reveal it — no mouse').toBe(true);
    if (!out.shown) return; // narrows the union for the assertions below
    expect(out.position, 'absolute would be clipped by the tier card').toBe('fixed');
    expect(out.inViewport).toBe(true);
    expect(out.corners.every(Boolean), 'the card is painted over at its own corners').toBe(true);

    // A fixed card must not float away from an anchor that has moved.
    await page.evaluate(() => document.querySelector('main')?.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(100);
    expect(await page.locator('.chain-help-shown').count()).toBe(0);
  });

  // add-bridge-cache-policy: a computed 1-hour write rate adds a fourth line, which makes the
  // card taller than any fixed guess at its height. Both placements are checked: below the
  // anchor with a little less room than the card needs, and flipped above it.
  for (const room of [20, 165]) {
    test(`places the card with the computed-rate line by its real height, ${String(room)}px from the bottom edge`, async ({
      page,
    }) => {
      await open(page);
      await page.evaluate(() => {
        const { setState } = (
          globalThis as unknown as { __harnessStore: { setState: (...path: unknown[]) => void } }
        ).__harnessStore;
        setState('allModels', () => true, 'batchEffectivePrice', {
          inputPricePer1m: 1.5,
          outputPricePer1m: 7.5,
          cacheReadPricePer1m: null,
          cacheWritePricePer1m: null,
          cacheWrite1hPricePer1m: 3,
          cacheWrite1hBasis: 'documented_rule',
          isFree: false,
          source: 'bundled',
          estimated: false,
        });
      });
      const trigger = page.locator('.chain-help-trigger').first();
      const bottom = await trigger.evaluate(
        (t) => t.closest('.chain-help')!.getBoundingClientRect().bottom,
      );
      await page.setViewportSize({ width: 1440, height: Math.round(bottom) + room });
      await page.waitForTimeout(150);
      // Focus and measure inside ONE evaluation, so nothing the test does comes between them. Two
      // frames pass first: the reduced-motion guard gives every property a 0.01ms transition, so a
      // reading in the same task still shows where the card was first put.
      const out = await trigger.evaluate(async (t) => {
        (t as HTMLElement).focus();
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const card = document.querySelector('.chain-help-shown')!;
        const a = t.closest('.chain-help')!.getBoundingClientRect();
        const c = card.getBoundingClientRect();
        return {
          text: card.textContent ?? '',
          top: c.top,
          bottom: c.bottom,
          vh: window.innerHeight,
          coversAnchor: c.top < a.bottom - 0.5 && c.bottom > a.top + 0.5,
        };
      });
      expect(out.text).toContain('from Anthropic’s documented rule.');
      expect(out.top).toBeGreaterThanOrEqual(0);
      expect(out.bottom, 'the card runs off the bottom of the window').toBeLessThanOrEqual(
        out.vh + 0.5,
      );
      expect(out.coversAnchor, 'the card covers its own trigger').toBe(false);
    });
  }

  test('the switch keeps its own tap, and the help is not bound to it', async ({ page }) => {
    // A tap on a `role="switch"` belongs to that switch. Clicking it must toggle and
    // must NOT raise the help — otherwise every state change spawns a card.
    await open(page);
    const sw = page.locator('.chain-mode [role="switch"]').first();
    const before = await sw.getAttribute('aria-checked');
    await sw.click();
    await page.waitForTimeout(120);
    expect(await sw.getAttribute('aria-checked')).not.toBe(before);
    expect(await page.locator('.chain-help-shown').count()).toBe(0);
  });
});

/** Every column's left edge, per row, plus the right edge of the action group. */
async function columnEdges(page: Page) {
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('.chain-row')];
    const edge = (sel: string, side: 'left' | 'right'): number[] =>
      rows.map((r) => {
        const el = r.querySelector(sel);
        return el === null ? Number.NaN : el.getBoundingClientRect()[side];
      });
    return {
      rows: rows.length,
      cols: {
        // `.chain-mode` matches the placeholder too — it carries the class so the empty
        // cell occupies exactly the box the real one would.
        handle: edge('.drag-handle', 'left'),
        badge: edge('.pos-badge', 'left'),
        id: edge('.chain-id', 'left'),
        price: edge('.chain-price', 'left'),
        mode: edge('.chain-mode', 'left'),
        actions: edge('.chain-actions', 'left'),
        // The × is the last thing in the group on every row; "Make primary" is absent on
        // the primary row, so only a contained group keeps this edge stable.
        actionsRight: edge('.chain-actions', 'right'),
      },
      // Anti-vacuity: if these ever became uniform the alignment assertion would pass
      // under a per-row grid too, and would be measuring nothing.
      modeCellsWithContent: rows.filter((r) => r.querySelector('.chain-mode')?.children.length)
        .length,
      priceLabels: new Set(rows.map((r) => r.querySelector('.chain-price')?.textContent ?? ''))
        .size,
      tallestOverShortest:
        Math.max(...rows.map((r) => r.getBoundingClientRect().height)) /
        Math.min(...rows.map((r) => r.getBoundingClientRect().height)),
      // How many rows' model id breaks onto a second line — one fragment top per line.
      wrappedIds: rows.filter((r) => {
        const id = r.querySelector('.chain-id');
        if (!id) return false;
        const range = document.createRange();
        range.selectNodeContents(id);
        return new Set([...range.getClientRects()].map((x) => Math.round(x.top))).size > 1;
      }).length,
    };
  });
}

/**
 * The columns (fix-batch-capability-and-chain-alignment). This is a DESKTOP concern:
 * below the narrow threshold the row deliberately reverts to a wrapping flex line, which
 * the describes above measure.
 *
 * Why it needs a real browser: the defect was that each row's trailing group packed
 * against its own width, and it survives any check that does not compare one row's
 * geometry to another's.
 */
test.describe('chain row columns @desktop', () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test('the fixture is not uniform, so the alignment assertion measures something', async ({
    page,
  }) => {
    await open(page);
    const g = await columnEdges(page);
    expect(g.rows, 'four rows, deliberately differing').toBe(4);
    // One row's provider offers no batch tier for it: its reservation cell is empty.
    expect(g.modeCellsWithContent, 'every row carries the control — nothing to expose').toBe(3);
    // Four price labels of four different widths.
    expect(g.priceLabels).toBe(4);
    // One model id is long enough to wrap, so the rows differ in height too. Asserted as
    // the wrap itself, then as a height difference: since redesign-auto-routing-pipeline
    // the chains span the whole Tiers & headers tab (1020px at 1280, not the 670px they
    // had beside the rail), so the long id breaks onto two lines rather than more and the
    // row grows 43 → 51px. A ratio pinned to the old, taller wrap measured the panel's
    // width, not the fixture's non-uniformity.
    expect(g.wrappedIds, 'no model id wraps — every row is one line tall').toBeGreaterThan(0);
    expect(g.tallestOverShortest).toBeGreaterThan(1.1);
  });

  test('every column edge is shared by every row of the tier', async ({ page }) => {
    await open(page);
    const g = await columnEdges(page);
    for (const [name, edges] of Object.entries(g.cols)) {
      expect(edges.some(Number.isNaN), `${name} is missing from a row`).toBe(false);
      const spread = Math.max(...edges) - Math.min(...edges);
      expect(spread, `${name} lands at ${edges.map((n) => n.toFixed(1)).join(' / ')}`).toBeLessThan(
        0.5,
      );
    }
  });

  test('no cell paints outside its own column', async ({ page }) => {
    // 1280 is the cramped case: the narrowest desktop panel this suite measures (1020px
    // since the chains took the full Tiers & headers tab; 670px beside the old rail), and
    // the long row's content still does not fit on one line. Something must wrap, and the
    // columns decide WHICH — so this pins the outcome that a cell
    // wraps INSIDE its column rather than painting past it, which is the failure mode a
    // containment check cannot see (the box stays inside the row either way).
    await open(page);
    // The TEXT cells only. The reservation and the action group both carry controls whose
    // hit area reaches the comfort floor through a `::before` larger than the control's
    // own box, so their scroll width legitimately exceeds their client width and says
    // nothing about the columns.
    const over = await page.evaluate(() =>
      [...document.querySelectorAll('.chain-row')].flatMap((row, i) =>
        ['.chain-id', '.chain-price']
          .map((sel) => ({ sel, el: row.querySelector(sel) }))
          .filter(({ el }) => el !== null && el.scrollWidth > el.clientWidth + 1)
          .map(({ sel }) => `row ${String(i)} ${sel}`),
      ),
    );
    expect(over, 'a cell overflows its column').toEqual([]);
  });

  test('a row warning takes its own line and does not claim a column', async ({ page }) => {
    // The reserved entry's model is batch-capable in the fixture, so the warning is
    // induced here rather than fixtured: it is the STATE that matters, not its cause.
    await open(page);
    await page.evaluate(() => {
      const row = document.querySelectorAll('.chain-row')[1];
      const notes = document.createElement('div');
      notes.className = 'chain-notes';
      notes.textContent = 'reserved for batch, but this provider has no batch API';
      row?.appendChild(notes);
    });
    await page.waitForTimeout(50);
    const g = await columnEdges(page);
    // The columns are unmoved...
    for (const [name, edges] of Object.entries(g.cols)) {
      const spread = Math.max(...edges) - Math.min(...edges);
      expect(spread, `${name} moved when a warning rendered`).toBeLessThan(0.5);
    }
    // ...and the note spans the row rather than sitting in the actions' track.
    const spans = await page.evaluate(() => {
      const row = document.querySelectorAll('.chain-row')[1];
      const notes = row?.querySelector('.chain-notes');
      if (!row || !notes) return null;
      const r = row.getBoundingClientRect();
      const n = notes.getBoundingClientRect();
      const id = row.querySelector('.chain-id')!.getBoundingClientRect();
      return { widthRatio: n.width / r.width, belowContent: n.top >= id.bottom - 0.5 };
    });
    expect(spans).not.toBeNull();
    expect(spans!.widthRatio, 'the note is confined to a column').toBeGreaterThan(0.8);
    expect(spans!.belowContent, 'the note shares the content line').toBe(true);
  });
});

/**
 * A wholly batch-reserved tier (clarify-batch-reserved-tier-refusal task 6.5).
 *
 * `?chain=batch` holds the default tier's four entries all reserved for batch, with an id
 * that has no break opportunity first (so the statement and every later row's "Not used" note
 * carry a token only `overflow-wrap` can wrap). No `default`-match rule is fixtured, so the
 * fall-through caution shows, and one header rule targets the tier, so a second caution line
 * and the Header rules row's "tier is batch only" note show too. The card then carries the
 * chip, the statement, two caution lines and three row notes — the most new text this change
 * puts on a card.
 *
 * Why a real browser: happy-dom lays nothing out, so no unit test can say that a chip wraps
 * into the tier-name group instead of overflowing it, that a model id wraps inside a
 * caption rather than widening the card (the card is `overflow: hidden`, so an overflow
 * would be CLIPPED, not scrolled), or that an empty live region really measures 0px.
 */
/** The `?chain=batch` fixture's first reserved model id — no hyphen or slash, so only
 * `overflow-wrap: anywhere` can break it. Mirrors `UNBROKEN_MODEL_ID` in
 * `src/browserHarness.tsx`. */
const UNBROKEN_MODEL_ID = 'claude_sonnet_4_5_20250929_enterprise_long_context_preview_edition';

const RESERVED_TIER_VIEWPORTS = [
  { name: '1440x900', width: 1440, height: 900, layout: 'columns' },
  { name: '390x844', width: 390, height: 844, layout: 'lines' },
  { name: '320x568', width: 320, height: 568, layout: 'lines' },
] as const;

/** The new text on the card, and whether each piece stays inside it. */
async function reservedCardGeometry(page: Page) {
  return page.evaluate(() => {
    const card = document.querySelector('.panel[data-tier-id]');
    if (!card) return null;
    const c = card.getBoundingClientRect();
    const inCard = (el: Element): boolean => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.left >= c.left - 0.5 && r.right <= c.right + 0.5;
    };
    // Each piece AND everything inside it (the Mono model id, tier key and header value are
    // inline spans that wrap or overflow on their own).
    const measure = (selector: string) => {
      const els = [...card.querySelectorAll(selector)];
      const all = els.flatMap((el) => [el, ...el.querySelectorAll('*')]);
      return {
        count: els.length,
        outside: all.filter((el) => !inCard(el)).map((el) => el.tagName),
        // A box whose content is wider than it is: the wrap failed and the card's own
        // `overflow: hidden` is hiding the rest.
        clipped: els.filter((el) => el.scrollWidth > el.clientWidth + 1).length,
        text: els.map((el) => el.textContent ?? ''),
      };
    };
    const chip = card.querySelector('[data-testid="tier-batch-only-chip"]');
    const head = card.querySelector('.chain-head');
    const headKids = head ? [...head.children] : [];
    const chipBox = chip?.getBoundingClientRect();
    return {
      chip: measure('[data-testid="tier-batch-only-chip"]'),
      statement: measure('[data-testid="tier-batch-statement"]'),
      caution: measure('[data-testid="tier-caution"]'),
      notes: measure('[data-mode-unused]'),
      cautionHeight: card.querySelector('[data-testid="tier-cautions"]')?.getBoundingClientRect()
        .height,
      // The chip sits on the header's own band and over nothing that is not its own group.
      chipInHead:
        chipBox !== undefined && head !== null
          ? chipBox.top >= head.getBoundingClientRect().top - 0.5 &&
            chipBox.bottom <= head.getBoundingClientRect().bottom + 0.5
          : false,
      chipOverlaps:
        chipBox === undefined
          ? []
          : headKids
              .filter((k) => !k.contains(chip as Node))
              .filter((k) => {
                const r = k.getBoundingClientRect();
                return (
                  r.width > 0 &&
                  chipBox.left < r.right - 0.5 &&
                  r.left < chipBox.right - 0.5 &&
                  chipBox.top < r.bottom - 0.5 &&
                  r.top < chipBox.bottom - 0.5
                );
              })
              .map((k) => (k as HTMLElement).className || k.tagName),
      // Lines the statement's Mono id is broken across (one fragment top per line).
      statementIdLines: (() => {
        const id = card.querySelector('[data-testid="tier-batch-statement"] .mono:last-of-type');
        if (!id) return 0;
        const range = document.createRange();
        range.selectNodeContents(id);
        return new Set([...range.getClientRects()].map((x) => Math.round(x.top))).size;
      })(),
      // The chip stays inside the tier-name group that owns it. The card is wide enough to hide
      // an overflow of the GROUP, so containment in the card alone would not see the chip
      // running past it.
      chipInGroup:
        chipBox !== undefined && chip?.parentElement
          ? chipBox.left >= chip.parentElement.getBoundingClientRect().left - 0.5 &&
            chipBox.right <= chip.parentElement.getBoundingClientRect().right + 0.5
          : false,
      // The chip has wrapped onto a line of its own beneath the tier key.
      chipWrapped:
        chipBox !== undefined && chip?.previousElementSibling
          ? chipBox.top >=
            chip.parentElement!.firstElementChild!.getBoundingClientRect().bottom - 0.5
          : false,
      // The card is `overflow: hidden`: anything it clips shows up here and nowhere else.
      cardClipped: card.scrollWidth - card.clientWidth,
      docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
}

for (const vp of RESERVED_TIER_VIEWPORTS) {
  test.describe(`a wholly batch-reserved tier @${vp.name}`, () => {
    test.use({ viewport: { width: vp.width, height: vp.height } });

    test('the chip, statement, caution and row notes stay inside the card', async ({ page }) => {
      await open(page, '?chain=batch');
      const g = await reservedCardGeometry(page);
      expect(g, 'no tier card rendered').not.toBeNull();
      // Anti-vacuity: every piece is really on the card, and the adversarial token really
      // is in the places it is meant to stress.
      expect(g!.chip.count, 'the Batch only chip is missing').toBe(1);
      expect(g!.chip.text[0]).toBe('Batch only');
      expect(g!.statement.count, 'the statement is missing').toBe(1);
      expect(g!.caution.count, 'the default-tier and header-rule cautions').toBe(2);
      expect(g!.caution.text[0]).toContain('This is the default tier');
      expect(g!.caution.text[1]).toContain('x-polyrouter-tier: nightly-reprocessing-batch-queue');
      // Rows 2-4 of four reserved entries; the first is the one a batch goes to.
      expect(g!.notes.count, 'every reserved row after the first carries the note').toBe(3);
      expect(g!.statement.text[0], 'the unbroken id must be in the statement').toContain(
        UNBROKEN_MODEL_ID,
      );
      for (const n of g!.notes.text)
        expect(n, 'the unbroken id must be in each note').toContain(UNBROKEN_MODEL_ID);
      // The statement and the caution are real blocks: a 0px live region here would make
      // the 0px measurement on a mixed tier (below) mean nothing.
      expect(
        g!.cautionHeight,
        'the caution region has no height while it holds a line',
      ).toBeGreaterThan(0);
      // Containment.
      expect(g!.chip.outside, 'the chip escapes the card').toEqual([]);
      expect(g!.statement.outside, 'the statement escapes the card').toEqual([]);
      expect(g!.caution.outside, 'the caution escapes the card').toEqual([]);
      expect(g!.notes.outside, 'a row note escapes the card').toEqual([]);
      // No box is wider than it is: the long id WRAPPED rather than being clipped.
      expect(g!.statement.clipped, 'the statement clips its own text').toBe(0);
      expect(g!.caution.clipped, 'the caution clips its own text').toBe(0);
      expect(g!.notes.clipped, 'a row note clips its own text').toBe(0);
      // The id is wider than the line below the desktop layout, so it must have been broken
      // INSIDE the token across lines. (Anti-vacuity: were it narrower than the line, none of
      // the containment checks above would be stressing `overflow-wrap`.)
      if (vp.layout === 'lines')
        expect(
          g!.statementIdLines,
          'the id was not broken across lines although it is wider than the card',
        ).toBeGreaterThan(1);
      // At the narrowest width the tier key, its display name and the chip cannot share a
      // line, so the chip must have wrapped (anti-vacuity for the group's `flex-wrap`)...
      if (vp.width === 320)
        expect(g!.chipWrapped, 'nothing is forcing the chip to wrap at 320').toBe(true);
      // ...and wherever it lands it stays inside the group.
      expect(g!.chipInGroup, 'the chip runs past its tier-name group').toBe(true);
      expect(g!.chipInHead, 'the chip leaves the header band').toBe(true);
      expect(g!.chipOverlaps, 'the chip paints over the header controls').toEqual([]);
      expect(g!.cardClipped, 'the card clips content it cannot show').toBeLessThanOrEqual(1);
      expect(g!.docOverflow, 'the page scrolls horizontally').toBeLessThanOrEqual(1);
    });

    test('the chain rows of that tier keep their geometry', async ({ page }) => {
      await open(page, '?chain=batch');
      if (vp.layout === 'columns') {
        // Desktop: the columns the chain owns are still shared by every row, with the long
        // id and the notes in play.
        const g = await columnEdges(page);
        expect(g.rows).toBe(4);
        for (const [name, edges] of Object.entries(g.cols)) {
          expect(edges.some(Number.isNaN), `${name} is missing from a row`).toBe(false);
          const spread = Math.max(...edges) - Math.min(...edges);
          expect(
            spread,
            `${name} lands at ${edges.map((n) => n.toFixed(1)).join(' / ')}`,
          ).toBeLessThan(0.5);
        }
        const over = await page.evaluate(() =>
          [...document.querySelectorAll('.chain-row')].flatMap((row, i) =>
            ['.chain-id', '.chain-price']
              .map((sel) => ({ sel, el: row.querySelector(sel) }))
              .filter(({ el }) => el !== null && el.scrollWidth > el.clientWidth + 1)
              .map(({ sel }) => `row ${String(i)} ${sel}`),
          ),
        );
        expect(over, 'a cell overflows its column').toEqual([]);
        // Each row note spans its row on its own line rather than claiming a column.
        const spans = await page.evaluate(() =>
          [...document.querySelectorAll('.chain-row')]
            .map((row, i) => {
              const notes = row.querySelector('.chain-notes');
              if (!notes) return null;
              const r = row.getBoundingClientRect();
              const n = notes.getBoundingClientRect();
              const id = row.querySelector('.chain-id')!.getBoundingClientRect();
              return { i, widthRatio: n.width / r.width, belowContent: n.top >= id.bottom - 0.5 };
            })
            .filter((x) => x !== null),
        );
        expect(spans.length, 'rows 2-4 carry a note').toBe(3);
        for (const sp of spans) {
          expect(
            sp.widthRatio,
            `row ${String(sp.i)}'s note is confined to a column`,
          ).toBeGreaterThan(0.8);
          expect(sp.belowContent, `row ${String(sp.i)}'s note shares the content line`).toBe(true);
        }
      } else {
        // Below the narrow threshold the row is a wrapping flex line; its own assertions
        // hold on every row of the reserved tier, notes included.
        for (let i = 0; i < 4; i++) {
          const g = await rowGeometry(page, i);
          expect(g, `row ${String(i)} did not render`).not.toBeNull();
          expect(g!.idWidth, `row ${String(i)}'s model id is collapsed`).toBeGreaterThan(80);
          expect(g!.overlaps, `row ${String(i)}'s children overlap`).toEqual([]);
          expect(g!.escaping, `row ${String(i)}'s children escape the row`).toEqual([]);
          expect(g!.undersized, `row ${String(i)}'s move controls`).toEqual([]);
        }
        const lines = await page.evaluate(() => {
          const row = document.querySelector('.chain-row');
          const h = row?.querySelector('.drag-handle')?.getBoundingClientRect();
          const b = row?.querySelector('.pos-badge')?.getBoundingClientRect();
          return h && b ? b.left >= h.right - 0.5 && b.top < h.bottom - 0.5 : null;
        });
        expect(lines, 'the row stacked one cell per line').toBe(true);
      }
    });

    test('the Header rules row carries its note without overflowing', async ({ page }) => {
      // The row is a flex line that wraps (`flex-wrap`), so the note drops under the rule
      // instead of widening the card past the viewport at 320.
      await open(page, '?chain=batch');
      const out = await page.evaluate(() => {
        const note = document.querySelector('[data-batch-only-rule]');
        const row = note?.parentElement;
        const panel = row?.closest('.panel');
        if (!note || !row || !panel) return null;
        const n = note.getBoundingClientRect();
        const r = row.getBoundingClientRect();
        const p = panel.getBoundingClientRect();
        const kids = [...row.children].map((k) => k.getBoundingClientRect());
        return {
          text: note.textContent,
          noteInRow: n.left >= r.left - 0.5 && n.right <= r.right + 0.5,
          rowInPanel: r.left >= p.left - 0.5 && r.right <= p.right + 0.5,
          rowClipped: row.scrollWidth - row.clientWidth,
          kidsInRow: kids.every((k) => k.left >= r.left - 0.5 && k.right <= r.right + 0.5),
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        };
      });
      expect(out, 'the Header rules row or its note is missing').not.toBeNull();
      expect(out!.text).toContain('tier is batch only');
      expect(out!.noteInRow, 'the note escapes its row').toBe(true);
      expect(out!.kidsInRow, 'a part of the rule row escapes it').toBe(true);
      expect(out!.rowInPanel, 'the rule row escapes the Header rules card').toBe(true);
      expect(out!.rowClipped, 'the rule row clips content').toBeLessThanOrEqual(1);
      expect(out!.docOverflow, 'the page scrolls horizontally').toBeLessThanOrEqual(1);
    });

    test('a tier card that is not batch only keeps an EMPTY, 0px, announced caution region', async ({
      page,
    }) => {
      // The default `?chain=1` tier is MIXED (one reserved entry among four), so the region
      // is empty. It must take no space, or every card without a caution gains a blank
      // strip; and it must stay in the accessibility tree, or a screen reader misses the
      // first announcement when a toggle fills it (design D8 item 3).
      await open(page);
      const region = page.getByTestId('tier-cautions');
      await expect(region).toHaveCount(1);
      const m = await region.evaluate((el) => {
        const cs = getComputedStyle(el);
        return {
          height: el.getBoundingClientRect().height,
          display: cs.display,
          visibility: cs.visibility,
          hiddenAttr: el.hasAttribute('hidden'),
          children: el.childElementCount,
          // The spacing belongs to the lines, so the region has none of its own.
          box: [
            cs.paddingTop,
            cs.paddingBottom,
            cs.marginTop,
            cs.marginBottom,
            cs.borderTopWidth,
            cs.borderBottomWidth,
            cs.minHeight,
          ],
        };
      });
      expect(m.children, 'the mixed tier must not carry a caution line').toBe(0);
      expect(m.height, 'an empty caution region takes space').toBe(0);
      expect(m.display, 'display:none drops the live region from the accessibility tree').not.toBe(
        'none',
      );
      expect(m.visibility).not.toBe('hidden');
      expect(m.hiddenAttr, 'the hidden attribute drops it from the accessibility tree').toBe(false);
      expect(m.box.map((v) => (v === 'normal' ? '0px' : v))).toEqual(Array(7).fill('0px'));
      // Playwright's role query excludes anything hidden for ARIA, so a match here is the
      // region being present in the accessibility tree while empty.
      await expect(page.getByRole('status').and(region)).toHaveCount(1);
      // And no chip or statement on a tier that still serves.
      await expect(page.getByTestId('tier-batch-only-chip')).toHaveCount(0);
      await expect(page.getByTestId('tier-batch-statement')).toHaveCount(0);
    });
  });
}
