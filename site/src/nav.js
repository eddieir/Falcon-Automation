// Header dropdown and mobile menu, shared by every page.
{
  // Desktop dropdown
  const dd = document.querySelector('.cl .dd'), ddb = dd.querySelector('button');
  ddb.addEventListener('click', (e) => { e.stopPropagation(); const o = dd.classList.toggle('open'); ddb.setAttribute('aria-expanded', o); });
  document.addEventListener('click', () => { dd.classList.remove('open'); ddb.setAttribute('aria-expanded', 'false'); });

  // Mobile menu
  const burger = document.querySelector('.cl .burger'), menu = document.getElementById('menu');
  const setMenu = (open) => { document.body.classList.toggle('nav-open', open); burger.setAttribute('aria-expanded', open); burger.setAttribute('aria-label', open ? 'Close menu' : 'Open menu'); menu.setAttribute('aria-hidden', !open); };
  burger.addEventListener('click', () => setMenu(!document.body.classList.contains('nav-open')));
  menu.querySelectorAll('.acc > button').forEach((b) => b.addEventListener('click', () => {
    const li = b.parentElement, open = !li.classList.contains('open');
    menu.querySelectorAll('.acc').forEach((x) => { x.classList.remove('open'); x.querySelector('button').setAttribute('aria-expanded', 'false'); });
    li.classList.toggle('open', open); b.setAttribute('aria-expanded', open);
  }));
  menu.querySelectorAll('a').forEach((a) => a.addEventListener('click', () => setMenu(false)));
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });
  window.addEventListener('resize', () => { if (innerWidth > 1023) setMenu(false); });

  // Mark the current page
  for (const a of document.querySelectorAll('.cl nav > a, #menu a.mrow')) if (a.getAttribute('href') === location.pathname) a.setAttribute('aria-current', 'page');
}
