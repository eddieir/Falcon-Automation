import {SitePage} from './SitePage.js';

export class DemoPage extends SitePage {
  // React hydrates when the browser is idle after load; clicks before that do nothing.
  async goto({hydrated = true} = {}) {
    const response = await super.goto();
    // React marks the DOM nodes it has taken over. Without JavaScript it never does.
    if (hydrated) await this.page.waitForFunction(() => Object.keys(document.querySelector('#root button') ?? {}).some((k) => k.startsWith('__react')));
    return response;
  }

  constructor(page) {
    super(page, '/demo');
    this.form = page.getByRole('region', {name: 'Request a demo'});
    this.name = this.form.getByRole('textbox', {name: 'Name'});
    this.email = this.form.getByRole('textbox', {name: 'Email'});
    this.app = this.form.getByRole('textbox', {name: 'App or stack'});
    this.problem = this.form.getByRole('textbox', {name: 'What keeps breaking'});
    this.send = this.form.getByRole('button', {name: 'Send request'});
    this.sent = this.form.getByRole('status').filter({hasText: 'Your request is sent'});
    this.back = page.getByRole('link', {name: 'Back to Falcon'});
    this.recoveryTab = page.getByRole('tab', {name: 'Recovery run'});
    this.refusalTab = page.getByRole('tab', {name: 'Refusal run'});
    this.approve = page.getByRole('button', {name: 'Approve replacement'});
    this.reject = page.getByRole('button', {name: 'Reject', exact: true});
    this.runAgain = page.getByRole('button', {name: 'Run the journey again'});
    this.replay = page.getByRole('button', {name: 'Replay from the start'});
    this.openStep1 = page.getByRole('button', {name: 'Open step 1'});
    this.stageBadge = page.getByTestId('stage-badge');
    this.trail = page.getByRole('complementary');
    this.refusalHeading = page.getByRole('heading', {name: 'A structural change with no stable hook'});
  }

  stepLink(name) {
    return this.page.getByRole('link', {name, exact: true});
  }
}
