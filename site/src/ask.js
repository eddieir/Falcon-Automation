// GitHub cannot be embedded and an issue needs the visitor's sign-in, so the link is
// filled in here and GitHub opens in a small window for the final Submit.
import {issueUrl} from './issue';

export function wireAsk() {
  const dialog = document.getElementById('ask');
  const link = document.getElementById('ask-url');
  const value = (name) => dialog.querySelector(`[name="${name}"]`).value;
  const update = () => { link.href = link.textContent = issueUrl(value('app'), value('problem')); };
  document.querySelector('[data-ask]').addEventListener('click', (e) => { e.preventDefault(); update(); dialog.showModal(); });
  dialog.addEventListener('input', update);
  document.getElementById('ask-close').addEventListener('click', () => dialog.close());
  document.getElementById('ask-go').addEventListener('click', () => {
    const w = window.open(link.href, 'falcon-issue', 'popup,width=760,height=820');
    if (w) w.opener = null;
  });
}

export function focusableCode() {
  // Run again on load: WebKit can run this module before the stylesheets apply.
  if (document.readyState !== 'complete') addEventListener('load', focusableCode, {once: true});
  // A code block that scrolls sideways must be reachable by keyboard.
  for (const el of document.querySelectorAll('#install *')) {
    if (/auto|scroll/.test(getComputedStyle(el).overflowX)) el.tabIndex = 0;
  }
}
