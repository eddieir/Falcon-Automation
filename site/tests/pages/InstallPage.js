import {SitePage} from './SitePage.js';

export class InstallPage extends SitePage {
  constructor(page) {
    super(page, '/install');
    this.quickstart = page.locator('#install pre');
    this.copy = page.getByRole('button', {name: 'Copy code'});
  }
}
