import { expect, test } from '@playwright/test';

const viewports = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 768, height: 1024 },
  { width: 1025, height: 768 },
  { width: 1440, height: 900 },
];

for (const viewport of viewports) {
  test.describe(`management panels at ${viewport.width} × ${viewport.height}`, () => {
    test.use({ viewport });

    test('selects an agent with the keyboard and edits its effort', async ({ page }) => {
      await page.goto('/browser-harness.html#/agents');
      const list = page.getByRole('list', { name: 'Agents', exact: true });
      const agent = page.getByRole('button', { name: 'Settings for nightly-batch' });
      await agent.focus();
      await agent.press('Enter');
      const heading = page.getByRole('heading', { name: 'nightly-batch' });
      await expect(heading).toBeFocused();
      const effort = page.getByRole('combobox', { name: 'Auto thinking effort for nightly-batch' });
      await effort.selectOption('medium');
      await expect(effort).toHaveValue('medium');
      if (viewport.width <= 1100) {
        await expect(list).toBeHidden();
        await page.getByRole('button', { name: 'All agents' }).click();
        await expect(agent).toBeFocused();
      } else {
        await expect(list).toBeVisible();
        await expect(page.getByRole('button', { name: 'All agents' })).toBeHidden();
      }
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        )
        .toBeLessThanOrEqual(1);
    });

    test('switches between Pipeline evidence, Layers and Targets', async ({ page }) => {
      await page.goto('/browser-harness.html#/routing');
      await page.getByRole('button', { name: 'Auto routing', exact: true }).click();
      const pipeline = page.getByTestId('auto-pipeline');
      await expect(pipeline.getByTestId('pipeline-stage')).toHaveCount(6);
      const evidence = page.getByRole('button', { name: 'Semantic details' });
      await evidence.focus();
      await evidence.press('Enter');
      await expect(
        page.getByTestId('stage-detail').getByRole('heading', { name: 'Semantic' }),
      ).toBeFocused();
      if (viewport.width <= 1100) {
        await expect(pipeline).toBeHidden();
        await page.getByRole('button', { name: 'Back to pipeline' }).click();
        await expect(evidence).toBeFocused();
      }
      await page.getByRole('button', { name: 'Layers', exact: true }).click();
      await expect(page.getByTestId('auto-layers').getByRole('switch')).toHaveCount(3);
      await page.getByRole('button', { name: 'Pipeline', exact: true }).click();
      await page.getByRole('button', { name: 'Go to Targets, Strong column' }).click();
      await expect(
        page.getByRole('combobox', { name: 'Strong target for any request' }),
      ).toBeVisible();
      if (viewport.width <= 1100) {
        await page.getByRole('button', { name: 'Back to targets' }).click();
      }
      await page.getByRole('button', { name: 'Edit targets for Code' }).click();
      await expect(page.getByRole('heading', { name: 'Code', exact: true })).toBeFocused();
      await expect
        .poll(() =>
          page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          ),
        )
        .toBeLessThanOrEqual(1);
    });
  });
}

test('creates an agent and rotates the key from its settings', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/browser-harness.html#/agents');
  await page.getByRole('button', { name: 'New agent', exact: true }).click();
  await page.getByRole('textbox', { name: 'Name', exact: true }).fill('pilot-agent');
  await page.getByRole('button', { name: 'Create & mint key' }).click();
  await expect(page.getByText('Key minted — pilot-agent', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Done', exact: true }).click();
  await page.getByRole('button', { name: 'Settings for pilot-agent' }).click();
  await expect(
    page.getByRole('combobox', { name: 'Auto thinking effort for pilot-agent' }),
  ).toHaveValue('');
  await page.getByRole('button', { name: 'Rotate key' }).click();
  await expect(page.getByText('New key — pilot-agent', { exact: true })).toBeVisible();
});
