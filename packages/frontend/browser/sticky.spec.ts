/** The sticky hold's UI (add-sticky-auto-routing), measured at the locked viewports: the
 * Routing page's switch and a held row in the Requests table and the inspector. */
import { expect, test, type Page } from '@playwright/test';

const MATRIX = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1025, height: 768 },
  { width: 1440, height: 900 },
] as const;

async function open(page: Page, query: string, hash: string): Promise<void> {
  await page.goto(`/browser-harness.html${query}${hash}`);
  await page.waitForSelector('html[data-harness-ready="true"]');
}

/** No element of `selector` is clipped by its own box or runs past the viewport. */
async function assertUnclipped(page: Page, selector: string, width: number): Promise<void> {
  const boxes = await page.locator(selector).evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { right: r.right, left: r.left, over: el.scrollWidth - el.clientWidth };
    }),
  );
  expect(boxes.length, selector).toBeGreaterThan(0);
  for (const b of boxes) {
    expect(b.left, selector).toBeGreaterThanOrEqual(0);
    expect(b.right, selector).toBeLessThanOrEqual(width + 0.5);
    expect(b.over, selector).toBeLessThanOrEqual(1);
  }
}

for (const vp of MATRIX) {
  const at = `${String(vp.width)}x${String(vp.height)}`;

  for (const query of ['?semantic=1', '?held=off']) {
    test(`the sticky switch fits its panel at ${at} (${query})`, async ({ page }) => {
      await page.setViewportSize(vp);
      await open(page, query, '#/routing');
      await page
        .locator('[data-testid="routing-sections"] .rs-seg')
        .filter({ hasText: /^Auto routing$/ })
        .click();
      await page.getByRole('button', { name: 'Layers', exact: true }).click();
      const cell = page.locator('[data-testid="sticky-cell"]');
      await cell.scrollIntoViewIfNeeded();
      await assertUnclipped(page, '[data-testid="sticky-cell"]', vp.width);
      const toggle = cell.locator('[role="switch"]');
      const box = await toggle.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(18);
      await expect(cell.locator('[data-testid="sticky-state"]')).toHaveText(
        query === '?held=off' ? 'Unavailable' : 'Off',
      );
      if (query !== '?held=off') {
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-checked', 'true');
      }
    });
  }

  test(`a held row fits the Requests table and the inspector at ${at}`, async ({ page }) => {
    await page.setViewportSize(vp);
    await open(page, '?held=1', '#/requests');
    const row = page.locator('button.req-row').first();
    const chip = row.locator('.chip', { hasText: 'sticky' });
    await expect(chip).toHaveCount(1);
    await expect(chip.locator('[data-icon="pin"]')).toHaveCount(1);
    await expect(chip).toHaveAttribute('title', 'sticky: held tier:heavy (set by structural)');
    // Below the table's full form a priority column can be hidden; measure what is drawn.
    if (await chip.isVisible()) {
      await assertUnclipped(page, 'button.req-row .chip:has([data-icon="pin"])', vp.width);
    }
    await row.click();
    const layer = page.locator('#inspector-drawer [data-testid="inspector-held"]');
    await expect(layer).toHaveText('sticky');
    await layer.scrollIntoViewIfNeeded();
    await assertUnclipped(page, '#inspector-drawer [data-testid="inspector-decision"]', vp.width);
    await expect(page.locator('#inspector-drawer [data-testid="workload-chip"]')).toHaveCount(0);
  });
}
