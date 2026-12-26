// The home page is prerendered HTML; React/Astryx load lazily, only once the numbers/
// questions section (rendered into #root) nears the viewport, so the initial hero stays tiny.
import '../base-styles.js';
import '../styles/cyber.css';
import '../nav.js';
import '../cyber.js';
import {wireAsk, focusableCode} from '../ask';

focusableCode();

const root = document.getElementById('root');

let hydrated = false;
async function hydrate() {
  if (hydrated || !root) return;
  hydrated = true;
  const [React, {hydrateRoot}, {default: Shell}, {default: Home}] = await Promise.all([
    import('react'),
    import('react-dom/client'),
    import('../shell'),
    import('../Home'),
  ]);
  hydrateRoot(root, React.createElement(Shell, null, React.createElement(Home)));
  wireAsk(); // until then "Request a session" is a plain link to the issue form
}

if (root && !import.meta.env.DEV) {
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { io.disconnect(); hydrate(); }
    }, {rootMargin: '-40px'});
    io.observe(root);
  } else {
    hydrate();
  }
}

// The dev server has no prerendered markup, so render it there first.
if (import.meta.env.DEV) {
  await import('./home-dev');
  wireAsk();
}
