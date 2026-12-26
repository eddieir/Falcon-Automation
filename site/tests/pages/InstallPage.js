import {SitePage} from './SitePage.js';

export class InstallPage extends SitePage {
  constructor(page) {
    super(page, '/install');
    this.quickstart = page.locator('#install pre');
    this.copy = page.getByRole('button', {name: 'Copy code'});
    this.request = page.getByRole('link', {name: 'Request a session'});
    this.dialog = page.getByRole('dialog', {name: 'Request a session'});
    this.app = this.dialog.getByLabel('App or stack');
    this.problem = this.dialog.getByLabel('What keeps breaking');
    this.issueLink = page.locator('#ask-url');
    this.create = this.dialog.getByRole('button', {name: 'Create issue on GitHub'});
    this.close = this.dialog.getByRole('button', {name: 'Close'});
  }
}
