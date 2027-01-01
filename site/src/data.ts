// Facts for the prototype. Sources (Falcon main 5eb28d3):
// docs/demo/CUSTOMER-DEMO.md (sources rechecked at main a8f7b52, npm 1.3.1), docs/demo/ai-agency/03-test-hook-rename.patch,
// docs/benchmarks/healing-postchange.json, docs/npm/README.md.
// The published version; read from the package so a release cannot leave the site behind.
export {version as VERSION} from '../../package.json';
export const OLD_SELECTOR = '[data-testid="news-category-agents"]';
export const NEW_SELECTOR = '#news-category-agents';
export const INSTALL = 'npm install --save-dev falcon-automation';
export const QUICKSTART = [
  'npm install --save-dev falcon-automation',
  'npx playwright install chromium',
  'npx falcon-automation preflight',
  'npx falcon-automation --url=https://staging.example.com --max-pages=5',
].join('\n');

export const STEPS = [
  'Select the Agents category',
  'Search for a briefing',
  'Check the match',
  'Open the briefing',
  'Check the heading',
  'Check the source link',
  'Check the link rel',
];

export const EVIDENCE = [
  ['id', 'news-category-agents', 'kept'],
  ['Label', 'Agents', 'kept'],
  ['Accessible name', 'Agents', 'kept'],
  ['Position', '4th of 9 filters', 'kept'],
  ['data-testid', 'news-category-agents → news-filter-agents', 'changed'],
] as const;

export const BENCH = {
  cases: 29, healed: 14, refused: 14, noCandidate: 1, falseHeals: 0, healable: 16,
  minConfidence: 0.85, margin: 0.15,
  // docs/benchmarks/healing-postchange.json metrics.byScenario (main a8f7b52)
  moved: {num: 15, den: 17, ciLow: 66, ciHigh: 97},
  goneLookalike: {num: 0, den: 5},
  // docs/benchmarks/external-2026-12-21.md, pooled TodoMVC, SB Admin 2, PDF.js viewer
  external: {movedHealed: 0, moved: 30, lookalikesAccepted: 0, lookalikes: 30},
  perCategory: [
    ['Benign changes', 5, 5, 0],
    ['Restructure', 4, 4, 0],
    ['Class or id change', 3, 2, 1],
    ['Hidden, disabled or hostile markup', 3, 3, 0],
    ['Near tie', 7, 0, 7],
    ['Role or action contradiction', 3, 0, 3],
    ['Wrong destination or target', 3, 0, 3],
    ['Removal (no candidate)', 1, 0, 0],
  ] as const,
};

export const DIFF_BEFORE = `<button
  id="news-category-agents"
  data-testid="news-category-agents"
  type="button">
  Agents
</button>`;
export const DIFF_AFTER = `<button
  id="news-category-agents"
  data-testid="news-filter-agents"
  type="button">
  Agents
</button>`;
