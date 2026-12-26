// The header every page shares, plus the checks every page must pass.
export class SitePage {
  constructor(page, path = '/') {
    this.page = page;
    this.path = path;
    this.nav = page.getByRole('navigation', {name: 'Main'});
    this.menu = page.locator('#menu');
    this.heading = page.getByRole('heading', {level: 1});
    this.report = page.locator('.report-strip [data-report]');
    this.dialog = page.getByRole('dialog', {name: 'Report a bug or suggest an improvement'});
    this.suggestion = this.dialog.getByRole('radio', {name: 'Suggestion'});
    this.title = this.dialog.getByLabel('Title');
    this.details = this.dialog.getByLabel('Details');
    this.issueLink = page.locator('#report-url');
    this.create = this.dialog.getByRole('button', {name: 'Create issue on GitHub'});
    this.close = this.dialog.getByRole('button', {name: 'Close'});
    this.errors = [];
    page.on('pageerror', (e) => this.errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') this.errors.push(m.text()); });
  }

  goto() { return this.page.goto(this.path); }
  navLink(name) { return this.nav.getByRole('link', {name, exact: true}); }
  installButton() { return this.page.locator('header a.btn-top'); }
  openResources() { return this.nav.getByRole('button', {name: 'Resources'}).click(); }
  openMenu() { return this.page.getByRole('button', {name: 'Open menu'}).click(); }
  menuLink(name) { return this.menu.getByRole('link', {name, exact: true}); }
  overflow() { return this.page.evaluate(() => document.documentElement.scrollWidth - innerWidth); }
}
