import {test, expect} from '@playwright/test';
import {HomePage} from './pages/HomePage.js';
import {HowItWorksPage} from './pages/HowItWorksPage.js';
import {InstallPage} from './pages/InstallPage.js';
import {DemoPage} from './pages/DemoPage.js';

test('every nav item loads its own page', async ({page}) => {
  const home = new HomePage(page);
  const how = new HowItWorksPage(page);
  await home.goto();
  await home.navLink('How it works').click();
  await expect(page).toHaveURL('/how-it-works');
  await expect(how.heading).toHaveText('How it works');
  await expect(how.navLink('How it works')).toHaveAttribute('aria-current', 'page');
  await how.installButton().click();
  await expect(page).toHaveURL('/install');
  await expect(new InstallPage(page).heading).toHaveText('Try it on staging');
  await home.navLink('Home').click();
  await expect(page).toHaveURL('/');
  await home.navLink('Demo run').click();
  await expect(page).toHaveURL('/demo');
  await new DemoPage(page).back.click();
  await expect(page).toHaveURL('/');
  await page.goBack();
  await expect(page).toHaveURL('/demo');
  await home.goto();
  await home.navLink('Request a demo').click();
  await expect(page).toHaveURL('/request-demo');
  await expect(home.heading).toHaveText('Request a demo');
  await expect(home.navLink('Request a demo')).toHaveAttribute('aria-current', 'page');
});

test('Resources links point at the repository documents', async ({page}) => {
  const home = new HomePage(page);
  await home.goto();
  await home.openResources();
  const repo = 'https://github.com/eddieir/Falcon-Automation';
  for (const [name, href] of [['Documentation', `${repo}#readme`], ['Changelog', `${repo}/blob/main/CHANGELOG.md`], ['Security policy', `${repo}/blob/main/SECURITY.md`]]) {
    await expect(home.navLink(name)).toHaveAttribute('href', href);
  }
});

test('mobile menu routes from an inner page', async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  const how = new HowItWorksPage(page);
  await how.goto();
  await how.openMenu();
  await how.menuLink('Demo run').click();
  await expect(page).toHaveURL('/demo');
});

test('the header menu never runs into the install button', async ({page}) => {
  const home = new HomePage(page);
  await home.goto();
  for (const width of [1024, 1280, 1440, 1920, 2560]) {
    await page.setViewportSize({width, height: 900});
    await expect.poll(async () => {
      const [last, button] = await Promise.all([home.navLink('Request a demo').boundingBox(), home.installButton().boundingBox()]);
      return button.x - (last.x + last.width);
    }, {message: `gap at ${width}`}).toBeGreaterThanOrEqual(16);
  }
});
