import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';

const PAGES = ['index', 'how-it-works', 'install', 'demo', 'request-demo', '404'];
const file = (p) => resolve(__dirname, p);

const partials = {
  name: 'partials',
  transformIndexHtml: {order: 'pre', handler: (html) => html.replace(/<!--(header|menu|report)-->/g, (_, n) => readFileSync(file(`src/partials/${n}.html`), 'utf8'))},
};

// Netlify serves /install from install.html and applies dist/_headers; dev and preview do the same.
const likeNetlify = (server) => {
  server.middlewares.use((req, res, next) => {
    req.url = req.url.replace(/^\/(how-it-works|install|demo|request-demo)\/?(?=$|\?)/, '/$1.html');
    if (server.config.isProduction && existsSync(file('dist/_headers'))) {
      for (const [, k, v] of readFileSync(file('dist/_headers'), 'utf8').matchAll(/^ {2}([\w-]+): (.+)$/gm)) res.setHeader(k, v);
    }
    next();
  });
};

export default defineConfig({
  base: '/',
  appType: 'mpa',
  // Braces matter in the hooks: a returned value is treated as a post hook.
  plugins: [react(), partials, {name: 'like-netlify', configureServer: (s) => { likeNetlify(s); }, configurePreviewServer: (s) => { likeNetlify(s); }}],
  build: {assetsInlineLimit: 0, rollupOptions: {
    input: Object.fromEntries(PAGES.map((p) => [p, file(`${p}.html`)])),
    output: {manualChunks: (id) => (/node_modules\/(react|react-dom|scheduler)\//.test(id) ? 'react' : undefined)},
  }},
});
