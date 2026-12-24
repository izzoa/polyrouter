/**
 * add-tier-path-prefix: a row on the `path` layer reads whole in the Requests table and the
 * inspector at the locked viewports.
 */
import { expect, test } from '@playwright/test';

const VIEWPORTS = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1025, height: 768 },
  { width: 1440, height: 900 },
];

for (const viewport of VIEWPORTS) {
  test(`a path row fits at ${String(viewport.width)}x${String(viewport.height)}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto('/browser-harness.html?path=1#/requests');
    const row = page.locator('button.req-row').first();
    const chip = row.locator('.chip', { hasText: /^path$/ });
    await expect(chip).toBeVisible();
    // The chip stays inside its column, so it neither clips nor runs into the next one. The
    // cell wrapper has no box at desktop (`display: contents`), so measure the value spans.
    const fit = await chip.evaluate((el) => {
      const value = el.parentElement!;
      const next = value
        .closest('.rs-cell')!
        .nextElementSibling?.querySelector(':scope > :not(.rs-cell-label)')
        ?.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const own = value.getBoundingClientRect();
      return {
        inside: box.left >= own.left - 0.5 && box.right <= own.right + 0.5,
        collides:
          next !== undefined &&
          next.top < box.bottom &&
          next.bottom > box.top &&
          next.left < box.right &&
          next.right > box.left,
        overflows: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      };
    });
    expect(fit).toEqual({ inside: true, collides: false, overflows: false });

    await row.click();
    const decision = page.getByTestId('inspector-decision');
    await expect(decision).toContainText('tier path: default');
    await expect(decision.getByText('header', { exact: true })).toHaveCount(0);
    await expect(page.locator('ol.rt .chip')).toHaveText('router · path');
  });
}
