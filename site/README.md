# Falcon website

Static pages built with Vite and React. Needs Node 22 or newer.

| Route | Source | JavaScript in the browser |
|---|---|---|
| `/` | `index.html`, `src/Home.tsx`: the opening screen, then how it works, numbers, install and questions, as in the design | header and animation at first; React and Astryx load on scroll |
| `/how-it-works` | `src/HowItWorks.tsx`, prerendered | React |
| `/install` | `src/Install.tsx`, prerendered | the request popup only; no React |
| `/demo` | `src/Demo.tsx`, prerendered | React |
| `/request-demo` | `src/RequestDemo.tsx`, prerendered | React, once the browser is idle |

The pages use Meta's Astryx components with the Falcon theme (`src/themes/falcon`). Because of that, how-it-works loads about 310 KB and the demo about 270 KB of gzipped JavaScript. Both pages load it only once the browser is idle, so their buttons respond a moment after the page appears.

The header and mobile menu are in `src/partials/`.

```bash
npm ci
npm run dev
```

```bash
npm run build
```

`build` prerenders the pages, writes `dist/_headers` (the security policy) and fails if a
number or demo fact differs from `docs/benchmarks` or `docs/demo`.

```bash
npx playwright install chromium firefox webkit
```

Firefox and WebKit do not install on macOS 13. Run `npx playwright install chromium` there. CI installs all three on Ubuntu.

```bash
npm test
```

Tests use page objects from `tests/pages/`. When CI fails, the `website-test-results` artifact (`site/test-results`) is uploaded and kept for 7 days.

## Deploy on Netlify

1. In Netlify, choose Add new site, then Import from Git, and pick this repository.
2. Leave the build settings as they are; `netlify.toml` sets them. Set the base directory to `site`.
3. Under Site configuration, change the site name. `falcon-automation` and `fa` were already
   taken on 26 Dec 2026.
4. Deploy previews are built for each pull request. Production follows `main`.
5. A custom domain can be added later under Domain management.

### Rollback

To roll back, open the site's Deploys page in Netlify, choose a previous deploy, and publish it. Production then serves that deploy again. Fix the problem on `main` afterwards.

## Feedback and demo requests

- "Report a bug or suggest" fills in a GitHub issue link. The visitor submits it on GitHub.
- The demo request form on `/request-demo` is a Netlify form named `demo-request`. In Netlify, enable
  form detection under Forms, redeploy, then add an email notification for the form. Submissions
  are stored in Netlify; delete them there when they are no longer needed.
