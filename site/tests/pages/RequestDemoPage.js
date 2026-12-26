import {SitePage} from './SitePage.js';

export class RequestDemoPage extends SitePage {
  // React hydrates when the browser is idle after load; clicks before that do nothing.
  async goto({hydrated = true} = {}) {
    const response = await super.goto();
    // React marks the DOM nodes it has taken over. Without JavaScript it never does.
    if (hydrated) await this.page.waitForFunction(() => Object.keys(document.querySelector('#root button') ?? {}).some((k) => k.startsWith('__react')));
    return response;
  }

  constructor(page) {
    super(page, '/request-demo');
    this.form = page.getByRole('region', {name: 'Request a demo'});
    this.name = this.form.getByRole('textbox', {name: 'Name'});
    this.email = this.form.getByRole('textbox', {name: 'Email'});
    this.app = this.form.getByRole('textbox', {name: 'App or stack'});
    this.problem = this.form.getByRole('textbox', {name: 'What would you like help with?'});
    this.send = this.form.getByRole('button', {name: 'Send request'});
    this.sent = this.form.getByRole('status').filter({hasText: 'Your request is sent'});
  }
}
