// Fails the build when the site drifts from the benchmarks and demo files on this branch,
// or uses wording the copy rules ban. Run after the build so it reads what visitors get.
import {readFileSync, readdirSync} from 'node:fs';
import assert from 'node:assert/strict';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8');
const own = JSON.parse(read('../docs/benchmarks/healing-postchange.json'));
const {pooledCounted: pooled} = JSON.parse(read('../docs/benchmarks/external-2026-12-21.json'));
const {moved} = own.metrics.byScenario;
const ratio = (m) => `${m.num}/${m.den}`;
const data = read('src/data.ts');
const home = read('dist/index.html');

for (const [cls, want] of [['s1', ratio(pooled.goneLookalike)], ['s2', ratio(moved)], ['s3', ratio(pooled.moved)]]) {
  assert.ok(home.includes(`<div class="st ${cls}"><b>${want}</b>`), `hero stat ${cls} should be ${want}`);
}
assert.ok(data.includes(`moved: {num: ${moved.num}, den: ${moved.den},`), 'data.ts moved');
assert.ok(data.includes(`movedHealed: ${pooled.moved.num}, moved: ${pooled.moved.den}, lookalikesAccepted: ${pooled.goneLookalike.num}, lookalikes: ${pooled.goneLookalike.den}`), 'data.ts external');

// The 8-row table groups the benchmark's categories.
const rows = {
  'Benign changes': ['benign changes'], 'Restructure': ['restructure'], 'Class or id change': ['class/id change'],
  'Hidden, disabled or hostile markup': ['hidden', 'disabled', 'hostile markup'], 'Near tie': ['near tie'],
  'Role or action contradiction': ['role/action contradiction'], 'Wrong destination or target': ['wrong destination', 'wrong target'],
  'Removal (no candidate)': ['removal'],
};
const cats = own.metrics.perCategory;
assert.deepEqual(Object.values(rows).flat().sort(), Object.keys(cats).sort(), 'every benchmark category is in the table');
for (const [label, keys] of Object.entries(rows)) {
  const sum = (f) => keys.reduce((t, k) => t + f(cats[k]), 0);
  const want = `['${label}', ${sum((c) => c.n)}, ${sum((c) => c.counts.correct_heal)}, ${sum((c) => c.counts.refused)}]`;
  assert.ok(data.includes(want), `table row should be ${want}`);
}

const {MIN_CONFIDENCE: minConfidence, WINNER_MARGIN: winnerMargin} = own.matcherConfig;
assert.ok(data.includes(`minConfidence: ${minConfidence}, margin: ${winnerMargin}`), 'data.ts thresholds');
assert.ok(read('src/Demo.tsx').includes(`Confidence ${minConfidence} or more, ${winnerMargin} ahead`), 'demo rule text');

// Demo run data against the recorded demo.
const patch = read('../docs/demo/ai-agency/03-test-hook-rename.patch');
const demo = read('../docs/demo/CUSTOMER-DEMO.md');
for (const s of ['[data-testid="news-category-agents"]', '#news-category-agents']) assert.ok(data.includes(s), `selector ${s}`);
assert.ok(demo.includes('[data-testid="news-category-agents"]') && patch.includes('data-testid={`news-filter-'), 'demo rename');
const categories = JSON.parse(patch.match(/const categories=(\[[^\]]*\])/)[1]);
assert.ok(data.includes(`'${categories.indexOf('Agents') + 1}th of ${categories.length} filters'`), 'demo position evidence');
assert.ok(demo.includes('seven steps'), 'demo doc step count');
assert.equal(data.match(/export const STEPS = \[([\s\S]*?)\];/)[1].match(/'[^']+'/g).length, 7, 'seven demo steps');

// Release facts against the published package.
const pkg = JSON.parse(read('../package.json'));
assert.equal(pkg.peerDependencies.playwright, '>=1.65.0 <1.67.0', 'update the Playwright line in Install.tsx');
for (const f of ['dist/index.html', 'dist/install.html']) assert.ok(read(f).includes(`v${pkg.version} on npm`), `${f} should show v${pkg.version}`);

const banned = [/production-ready/i, /impossible to miss/i, /AI-powered/i, /\bmagic/i, /seamless/i, /supercharge/i, /14\/29|48%|14\/16|0 false heals/i];
for (const f of readdirSync(new URL('dist/', import.meta.url)).filter((n) => n.endsWith('.html') && !n.startsWith('hairline'))) {
  const text = read(`dist/${f}`);
  for (const re of banned) assert.ok(!re.test(text), `banned wording ${re} in ${f}`);
}
console.log('claims match docs/benchmarks and docs/demo');
