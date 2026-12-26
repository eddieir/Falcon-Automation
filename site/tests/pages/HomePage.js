import {SitePage} from './SitePage.js';

export class HomePage extends SitePage {
  constructor(page) {
    super(page, '/');
    this.stats = page.locator('.cl .st b');
    this.cta = page.getByRole('link', {name: 'See a real run'});
    this.sectionHeadings = page.locator('#root main section h2:not(dialog h2)');
    this.request = page.getByRole('link', {name: 'Request a session'});
    this.dialog = page.getByRole('dialog', {name: 'Request a session'});
    this.subline = page.locator(".cl .sub");
    this.footnote = page.locator('.cl .foot');
    this.cue = page.locator('.cl .cue');
    this.tableTrigger = page.getByRole('button', {name: 'Own test set: all eight change types'});
    this.table = page.locator('.astryx-collapsible', {hasText: 'all eight change types'});
  }
}
