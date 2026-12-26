import {test, expect} from '@playwright/test';
import {DemoPage} from './pages/DemoPage.js';

test.describe('demo run', () => {
  test('approve then run the journey again shows reuse badge and trail', async ({page}) => {
    const demo = new DemoPage(page);
    await demo.goto();
    await demo.approve.click();
    await demo.runAgain.click();
    await expect(demo.stageBadge).toHaveText('Reused by a fresh run');
    await expect(demo.trail).toContainText('approved_reuse');
  });

  test('reject then replay returns to pending', async ({page}) => {
    const demo = new DemoPage(page);
    await demo.goto();
    await demo.reject.click();
    await expect(demo.stageBadge).toHaveText('Rejected');
    await expect(demo.trail).toContainText('rejected');
    await demo.replay.click();
    await expect(demo.stageBadge).toHaveText('Pending review');
    await expect(demo.approve).toBeVisible();
  });

  test('undo from reused run back to pending', async ({page}) => {
    const demo = new DemoPage(page);
    await demo.goto();
    await demo.approve.click();
    await demo.runAgain.click();
    await expect(demo.stageBadge).toHaveText('Reused by a fresh run');
    await demo.replay.click();
    await expect(demo.stageBadge).toHaveText('Pending review');
  });

  test('refusal run tab shows the refusal content', async ({page}) => {
    const demo = new DemoPage(page);
    await demo.goto();
    await demo.refusalTab.click();
    await expect(demo.refusalHeading).toBeVisible();
    await expect(demo.approve).not.toBeVisible();
    await expect(demo.trail).not.toBeVisible();
  });

  test('selecting a different step and returning to step 1', async ({page}) => {
    const demo = new DemoPage(page);
    await demo.goto();
    await demo.stepLink('Search for a briefing').click();
    await expect(page.getByText('Passed with its saved selector.')).toBeVisible();
    await demo.openStep1.click();
    await expect(demo.stageBadge).toHaveText('Pending review');
    await expect(demo.approve).toBeVisible();
  });
});
