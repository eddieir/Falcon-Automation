import '../base-styles.js';
import '../report.js';
import '../styles/cyber.css';
import '../nav.js';

// The page is prerendered, so React can wait until the browser has painted and is idle.
async function start() {
  const [React, {hydrateRoot, createRoot}, {default: Shell}, {default: Page}] = await Promise.all([
    import('react'), import('react-dom/client'), import('../shell'), import('../RequestDemo'),
  ]);
  const root = document.getElementById('root')!;
  const app = React.createElement(Shell, null, React.createElement(Page));
  // The dev server serves an empty root; the build prerenders it.
  if (root.hasChildNodes()) hydrateRoot(root, app, {onRecoverableError: (e) => console.error(e)});
  else createRoot(root).render(app);
}

const idle = () => ('requestIdleCallback' in window ? requestIdleCallback(() => start(), {timeout: 2000}) : setTimeout(start, 200));
if (document.readyState === 'complete') idle();
else addEventListener('load', idle, {once: true});
