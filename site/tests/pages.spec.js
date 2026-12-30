import {test, expect} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {HomePage} from './pages/HomePage.js';
import {HowItWorksPage} from './pages/HowItWorksPage.js';
import {InstallPage} from './pages/InstallPage.js';
import {DemoPage} from './pages/DemoPage.js';
import {RequestDemoPage} from './pages/RequestDemoPage.js';

const PAGES = [HomePage, HowItWorksPage, InstallPage, DemoPage, RequestDemoPage];

for (const Page of PAGES) {
  test(`${Page.name}: no errors under the security policy, no overflow at any width`, async ({page}) => {
    const view = new Page(page);
    const response = await view.goto();
    expect(response.headers()['content-security-policy']).toContain("default-src 'none'");
    for (const width of [360, 390, 768, 1024, 1280, 1440, 1920, 2560]) {
      await page.setViewportSize({width, height: 900});
      await expect.poll(() => view.overflow(), {message: `overflow at ${width}`}).toBeLessThanOrEqual(0);
    }
    expect(view.errors).toEqual([]);
  });

  test(`${Page.name}: no serious accessibility violations`, async ({page}) => {
    await new Page(page).goto();
    // Polls because WebKit can report stale colours for a moment after load.
    await expect.poll(async () => {
      const {violations} = await new AxeBuilder({page}).analyze();
      return violations.filter((v) => ['serious', 'critical'].includes(v.impact)).flatMap((v) => v.nodes.map((n) => `${v.id} ${n.target}: ${n.any.map((c) => c.message)}`));
    }, {timeout: 15_000}).toEqual([]);
  });
}

test('pages are readable with JavaScript off', async ({browser, baseURL}) => {
  const context = await browser.newContext({javaScriptEnabled: false, baseURL});
  const page = await context.newPage();
  const home = new HomePage(page);
  await home.goto();
  await expect(home.table.getByText('Near tie')).toBeVisible();
  const how = new HowItWorksPage(page);
  await how.goto({hydrated: false});
  await expect(how.heading).toBeVisible();
  const install = new InstallPage(page);
  await install.goto();
  await expect(install.quickstart).toContainText('npm install');
  await expect(install.report).toHaveAttribute('href', /\/issues\/new\/choose$/);
  const demo = new DemoPage(page);
  await demo.goto({hydrated: false});
  await expect(demo.back).toBeVisible();
  // Netlify reads the form from the served HTML.
  await new RequestDemoPage(page).goto({hydrated: false});
  await expect(page.locator('form[name="demo-request"][data-netlify="true"] input[name="form-name"]')).toHaveValue('demo-request');
  await context.close();
});

test('how it works stays interactive after prerendering', async ({page}) => {
  const how = new HowItWorksPage(page);
  await how.goto();
  await how.approve.click();
  await expect(how.approved).toBeVisible();
  await how.figure.locator('svg').first().scrollIntoViewIfNeeded();
  await expect(how.figure.locator('svg').first()).toBeVisible();
});

test('a report fills in a GitHub issue link on every page', async ({page, context}) => {
  // GitHub is never contacted from tests.
  await context.route('https://github.com/**', (r) => r.fulfill({body: 'stub'}));
  for (const Page of PAGES) {
    const view = new Page(page);
    await view.goto();
    await view.report.click();
    await expect(view.dialog).toBeVisible();
    await view.close.click();
    await expect(view.dialog).toBeHidden();
  }
  const view = new InstallPage(page);
  await view.goto();
  await view.report.click();
  await view.title.fill('Renamed ids & hooks');
  await view.details.fill('Breaks #checkout');
  const url = 'https://github.com/eddieir/Falcon-Automation/issues/new?template=bug_report.md&labels=bug&title=Renamed%20ids%20%26%20hooks&body=%23%23%20Problem%0ABreaks%20%23checkout';
  await expect(view.issueLink).toHaveAttribute('href', url);
  await view.suggestion.check();
  await expect(view.issueLink).toHaveAttribute('href', /template=feature_request\.md&labels=enhancement&/);
  await view.details.fill('\u0633'.repeat(1500));
  await expect(view.create).toBeDisabled();
  await view.details.fill('Breaks #checkout');
  await expect(view.create).toBeEnabled();
  // The popup comes last: Firefox can drop typing into this page while a popup has focus.
  const [popup] = await Promise.all([context.waitForEvent('page'), view.create.click()]);
  await expect(popup).toHaveURL(/feature_request\.md/);
});

test('a demo request is validated, then posted to Netlify', async ({page}) => {
  const posts = [];
  let status = 500;
  await page.route('**/', (r) => {
    if (r.request().method() !== 'POST') return r.fallback();
    posts.push(new URLSearchParams(r.request().postData()));
    return r.fulfill({status, body: ''});
  });
  const demo = new RequestDemoPage(page);
  await demo.goto();
  await demo.send.click();
  await expect(demo.form.getByText('Enter a valid email address')).toBeVisible();
  expect(posts).toHaveLength(0);
  await demo.name.fill('a'.repeat(300));
  await expect(demo.name).toHaveValue('a'.repeat(100));
  await demo.name.fill('Ada');
  await demo.email.fill('ada@example.com');
  await demo.app.fill('React');
  await demo.problem.fill('Renamed ids & hooks');
  await demo.send.click();
  await expect(demo.form.getByRole('alert')).toBeVisible();
  status = 200;
  await demo.send.click();
  await expect(demo.sent).toBeVisible();
  expect(Object.fromEntries(posts.at(-1))).toEqual({'form-name': 'demo-request', 'bot-field': '', name: 'Ada', email: 'ada@example.com', app: 'React', problem: 'Renamed ids & hooks'});
});

test('site files: favicon, social image, sitemap and 404 page', async ({page, request}) => {
  for (const path of ['/favicon.svg', '/og.png', '/sitemap.xml', '/robots.txt']) expect((await request.get(path)).status(), path).toBe(200);
  await page.goto('/404.html');
  await expect(page.getByRole('heading', {level: 1})).toHaveText('Page not found');
});

test('how it works hydrates cleanly when loaded on a phone', async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  const how = new HowItWorksPage(page);
  await how.goto();
  await page.waitForLoadState('networkidle');
  expect(how.errors).toEqual([]);
});

test('home answers stay collapsed until opened', async ({page}) => {
  const home = new HomePage(page);
  await home.goto();
  await expect(home.table.getByText('Near tie')).toBeHidden();
  await home.tableTrigger.scrollIntoViewIfNeeded();
  await page.waitForLoadState('networkidle');
  await home.tableTrigger.click();
  await expect(home.table.getByText('Near tie')).toBeVisible();
});

test('the install code block copies the quickstart', async ({page, context, browserName}) => {
  test.skip(browserName !== 'chromium', 'clipboard permissions are Chromium-only');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const install = new InstallPage(page);
  await install.goto();
  await install.copy.click();
  await expect(page.getByRole('button', {name: 'Copied'})).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('npm install');
});

test('the home page follows the design order', async ({page}) => {
  const home = new HomePage(page);
  await home.goto();
  await expect(home.sectionHeadings).toHaveText([
    '1. A hook is renamed', '2. Match, or refuse', '3. A person decides', '4. The next run reuses it',
    'Measured two ways', 'Try it on staging', 'Questions',
  ]);
});

test('the home page links to the demo request page', async ({page}) => {
  const home = new HomePage(page);
  await home.goto();
  await expect(home.request).toHaveAttribute('href', '/request-demo');
});

for (const [width, height] of [[568, 320], [667, 375], [844, 390]]) {
  test(`opening screen text stays readable on a sideways phone ${width}x${height}`, async ({page}) => {
    await page.setViewportSize({width, height});
    const home = new HomePage(page);
    await home.goto();
    expect(await home.subline.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(11);
    expect(await home.overflow()).toBeLessThanOrEqual(0);
    const [foot, cue] = await Promise.all([home.footnote.boundingBox(), home.cue.boundingBox()]);
    // The link's text sits in the middle of its 44px box; beside the footnote is fine too.
    expect(cue.x >= foot.x + foot.width || cue.y + cue.height / 4 >= foot.y + foot.height).toBe(true);
  });
}
