// Prerenders the React pages, then writes the security headers with a hash per inline script.
import {createHash} from 'node:crypto';
import {readFile, readdir, writeFile, rm} from 'node:fs/promises';

const {pages} = await import('./dist-ssr/ssr.js');
for (const [name, render] of Object.entries(pages)) {
  const path = `dist/${name}.html`;
  const html = await readFile(path, 'utf8');
  if (!html.includes('<div id="root"></div>')) throw new Error(`no empty root in ${path}`);
  await writeFile(path, html.replace('<div id="root"></div>', () => `<div id="root">${render()}</div>`));
}
await rm('dist-ssr', {recursive: true});

// Netlify sets URL to the site's address; absolute links are required by social previews and sitemaps.
const site = (process.env.URL || 'http://localhost:4173').replace(/\/$/, '');
for (const f of (await readdir('dist')).filter((n) => n.endsWith('.html'))) {
  await writeFile(`dist/${f}`, (await readFile(`dist/${f}`, 'utf8')).replaceAll('%SITE%', site));
}
const urls = ['/', '/how-it-works', '/install', '/demo', '/request-demo'].map((p) => `<url><loc>${site}${p}</loc></url>`).join('');
await writeFile('dist/sitemap.xml', `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls}</urlset>\n`);
await writeFile('dist/robots.txt', `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n`);

const hashes = new Set();
for (const f of (await readdir('dist')).filter((n) => n.endsWith('.html'))) {
  for (const [, attrs, body] of (await readFile(`dist/${f}`, 'utf8')).matchAll(/<script([^>]*)>([\s\S]*?)<\/script[^>]*>/gi)) {
    if (!/\ssrc=/i.test(attrs) && body) hashes.add(`'sha256-${createHash('sha256').update(body).digest('base64')}'`);
  }
}
const csp = [
  "default-src 'none'",
  `script-src 'self' ${[...hashes].join(' ')}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');
await writeFile('dist/_headers', `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  X-Frame-Options: SAMEORIGIN
  Referrer-Policy: strict-origin-when-cross-origin
  Strict-Transport-Security: max-age=31536000
  Cross-Origin-Opener-Policy: same-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=()
`);
