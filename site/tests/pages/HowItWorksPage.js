import {SitePage} from './SitePage.js';

export class HowItWorksPage extends SitePage {
  // React hydrates when the browser is idle after load; clicks before that do nothing.
  async goto({hydrated = true} = {}) {
    const response = await super.goto();
    // React marks the DOM nodes it has taken over. Without JavaScript it never does.
    if (hydrated) await this.page.waitForFunction(() => Object.keys(document.querySelector('#root button') ?? {}).some((k) => k.startsWith('__react')));
    return response;
  }

  constructor(page) {
    super(page, '/how-it-works');
    this.approve = page.getByRole('button', {name: 'Approve', exact: true});
    this.approved = page.getByText('Approved for this step');
    this.figure = page.frameLocator('iframe');
  }
}
