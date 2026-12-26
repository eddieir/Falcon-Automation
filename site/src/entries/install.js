// The install page is prerendered HTML; React is not loaded here.
import '../base-styles.js';
import '../report.js';
import '../styles/cyber.css';
import '../nav.js';
import {focusableCode} from '../code-focus';
import {QUICKSTART} from '../data';

function wire() {
  focusableCode();
  const copy = document.querySelector('#install button[aria-label="Copy code"]');
  if (!copy) return;
  const icon = copy.innerHTML;
  copy.addEventListener('click', async () => {
    let said = 'Copied';
    try { await navigator.clipboard.writeText(QUICKSTART); } catch { said = 'Select and copy'; }
    copy.textContent = said;
    copy.setAttribute('aria-label', said);
    setTimeout(() => { copy.innerHTML = icon; copy.setAttribute('aria-label', 'Copy code'); }, 2000);
  });
}

// The dev server has no prerendered markup, so render it there first.
if (import.meta.env.DEV) await import('./install-dev');
wire();
