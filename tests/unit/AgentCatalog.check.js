'use strict';
// Static validation of the agent catalog, CLAUDE.md model table and organization docs.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', '..');
const agentsDir = path.join(root, '.claude', 'agents');
const allowedKeys = new Set(['name', 'description', 'tools', 'model', 'effort', 'maxTurns']);
const allowedTools = new Set(['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'Write', 'WebSearch', 'WebFetch', 'Agent', 'Skill']);
// Active allowlist (CTO brief 2026-12-10): Sonnet 4.5 (retired 2026-11-30) and legacy Haiku 4.5 are no longer routable.
const modelIds = new Set(['claude-haiku-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
const RETIRED = /claude-(sonnet-4-5|haiku-4-5)\b/;
const efforts = new Set(['low', 'medium', 'high']);
// Exact per-role routing: [model, effort, maxTurns upper bound == fixed value].
const EXPECTED = {
  'production-director': ['claude-sonnet-5-5', 'medium', 12], 'chief-architect': ['claude-sonnet-5-5', 'low', 8],
  'solution-architect': ['claude-sonnet-5-5', 'medium', 15], 'qa-engineer': ['claude-sonnet-5-5', 'medium', 25],
  'devops-engineer': ['claude-sonnet-5-5', 'medium', 20], 'developer-experience-engineer': ['claude-sonnet-5-5', 'low', 8],
  'performance-reliability-engineer': ['claude-sonnet-5-5', 'low', 8], 'site-reliability-engineer': ['claude-sonnet-5-5', 'low', 8],
  'ai-agentic-systems-engineer': ['claude-sonnet-5-5', 'low', 8], 'benchmark-evaluation-engineer': ['claude-sonnet-5-5', 'low', 8],
  'chief-of-staff': ['claude-sonnet-5-5', 'low', 8], 'product-director': ['claude-sonnet-5-5', 'low', 8],
  'project-manager': ['claude-sonnet-5-5', 'low', 8], 'release-manager': ['claude-sonnet-5-5', 'medium', 8],
  'solution-designer': ['claude-sonnet-5-5', 'low', 8],
  'product-manager': ['claude-haiku-5-5', 'low', 8], 'product-owner': ['claude-haiku-5-5', 'low', 8],
  'ux-product-designer': ['claude-haiku-5-5', 'low', 8], 'data-analytics-engineer': ['claude-haiku-5-5', 'low', 8],
  'privacy-compliance-specialist': ['claude-haiku-5-5', 'low', 8], 'customer-validation-strategist': ['claude-haiku-5-5', 'low', 8],
  'market-competitive-intelligence': ['claude-haiku-5-5', 'low', 8], 'technical-product-marketing': ['claude-haiku-5-5', 'low', 8],
  'technical-writer': ['claude-haiku-5-5', 'low', 12],
  'developer': ['claude-sonnet-5', 'medium', 30], 'code-reviewer': ['claude-sonnet-4-6', 'medium', 10],
  'security-engineer': ['claude-opus-5-5', 'medium', 15]
};

// Pure routing validator over in-memory rows so deterministic negative controls can mutate copies.
// agents: name -> {model, effort, maxTurns, tools}; claudeRows/catalogRows: name -> {model, effort, turns, tools?}
function checkRouting(agents, claudeRows, catalogRows, settings) {
  const names = Object.keys(EXPECTED);
  assert.deepStrictEqual(Object.keys(agents).sort(), [...names].sort(), 'agent set must be the 27 expected roles');
  for (const n of names) {
    const [model, effort, turns] = EXPECTED[n];
    const a = agents[n];
    assert(modelIds.has(a.model), `${n}: model ${a.model} not in the active allowlist`);
    assert(!RETIRED.test(a.model), `${n}: retired model ${a.model}`);
    assert(!/^(sonnet|opus|haiku|inherit|default|best|opusplan)$/i.test(a.model) && !/\[1m\]|fable/i.test(a.model), `${n}: alias or prohibited model`);
    assert(efforts.has(a.effort), `${n}: explicit effort required`);
    assert.strictEqual(a.model, model, `${n}: model must be ${model}`);
    assert.strictEqual(a.effort, effort, `${n}: effort must be ${effort}`);
    assert(Number(a.maxTurns) >= 1 && Number(a.maxTurns) <= turns, `${n}: maxTurns exceeds role bound ${turns}`);
    assert.strictEqual(Number(a.maxTurns), turns, `${n}: maxTurns must be ${turns}`);
    for (const [src, row] of [['CLAUDE.md', claudeRows[n]], ['catalog', catalogRows[n]]]) {
      assert(row, `${n}: missing from ${src}`);
      assert.strictEqual(row.model, a.model, `${n}: ${src} model disagrees with front matter`);
      assert.strictEqual(row.effort, a.effort, `${n}: ${src} effort disagrees with front matter`);
      assert.strictEqual(Number(row.turns), Number(a.maxTurns), `${n}: ${src} turns disagree with front matter`);
    }
    assert.strictEqual(catalogRows[n].tools, a.tools, `${n}: catalog tools disagree with front matter`);
    assert(!a.tools.split(',').map(x => x.trim()).includes('Agent') || n === 'production-director', `${n}: nested Agent tool`);
    if (a.model === 'claude-opus-5-5') assert.strictEqual(n, 'security-engineer', 'Opus is reserved for security-engineer');
  }
  const trio = ['developer', 'qa-engineer', 'code-reviewer'].map(n => agents[n].model);
  assert.strictEqual(new Set(trio).size, 3, 'Developer, QA and Code Reviewer must use distinct models');
  assert.strictEqual(settings.model, 'claude-sonnet-5-5', 'main session must be pinned to claude-sonnet-5-5 (no alias)');
  assert.strictEqual(settings.effortLevel, 'medium', 'main session effort must be medium');
}

function parse(file) {
  const text = fs.readFileSync(file, 'utf8');
  const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  assert(m, `${file}: missing front matter`);
  const meta = {};
  for (const line of m[1].split('\n')) {
    if (!line.trim()) continue;
    const k = line.match(/^([A-Za-z-]+): ?(.*)$/);
    assert(k, `${file}: bad front-matter line "${line}"`);
    meta[k[1]] = k[2].replace(/^"(.*)"$/, '$1');
  }
  return { meta, body: m[2] };
}

const files = fs.readdirSync(agentsDir).filter(f => f.endsWith('.md')).sort();
assert.strictEqual(files.length, 27, `expected 27 agents, found ${files.length}`);

const names = new Set();
const agents = {};
for (const f of files) {
  const { meta, body } = parse(path.join(agentsDir, f));
  for (const k of Object.keys(meta)) assert(allowedKeys.has(k), `${f}: unsupported key ${k}`);
  assert(meta.name && meta.description, `${f}: name and description required`);
  assert.strictEqual(meta.name + '.md', f, `${f}: name must match filename`);
  assert(!names.has(meta.name), `${f}: duplicate name`);
  names.add(meta.name);
  assert(modelIds.has(meta.model), `${f}: model ${meta.model} not in the approved ID set`);
  assert(!/fable|inherit|\[1m\]/i.test(meta.model), `${f}: prohibited model`);
  assert(efforts.has(meta.effort), `${f}: explicit effort required`);
  assert(Number(meta.maxTurns) >= 1 && Number(meta.maxTurns) <= 30, `${f}: maxTurns out of range`);
  assert(meta.tools, `${f}: tools allowlist required`);
  for (const t of meta.tools.split(',').map(x => x.trim())) assert(allowedTools.has(t), `${f}: unknown tool ${t}`);
  assert(/nested agents|nested subagents/i.test(body), `${f}: no-nested-agent rule missing`);
  assert(body.includes('docs/governance/organization/ADVISOR-POLICY.md'), `${f}: Advisor policy reference missing`);
  assert(body.includes('Handoff deadline:'), `${f}: handoff deadline rule missing`);
  assert(body.includes('docs/governance/organization/AGENT-SKILL-MATRIX.md'), `${f}: Skill profile reference missing`);
  agents[meta.name] = meta;
}

// Only the Production Director may spawn agents; no AI CTO; one director.
for (const [n, m] of Object.entries(agents)) {
  if (n !== 'production-director') assert(!m.tools.split(',').map(x => x.trim()).includes('Agent'), `${n}: must not have Agent tool`);
}
assert(!names.has('cto') && !names.has('chief-technology-officer') && ![...names].some(n => /(^|-)cto(-|$)/.test(n)), 'AI CTO must not exist');
assert.strictEqual([...names].filter(n => /director/.test(n) && /production/.test(n)).length, 1);

assert(agents['code-reviewer'].tools.split(',').every(t => !/Edit|Write/.test(t)), 'Code Reviewer must stay read-only');

// CLAUDE.md table rows (model, effort, turns) and catalog rows (model, tools, turns, effort).
const claude = fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8');
const display = {
  'Production Director (main session)': 'production-director',
  'Product Manager': 'product-manager', 'Product Owner': 'product-owner', 'Project Manager': 'project-manager',
  'Solution Architect': 'solution-architect', 'Developer': 'developer', 'QA Engineer': 'qa-engineer',
  'Code Reviewer': 'code-reviewer', 'Security Engineer': 'security-engineer', 'DevOps Engineer': 'devops-engineer',
  'Technical Writer': 'technical-writer', 'Release Manager': 'release-manager',
  'Market Competitive Intelligence': 'market-competitive-intelligence', 'Chief of Staff': 'chief-of-staff',
  'Product Director': 'product-director', 'Chief Architect': 'chief-architect', 'Solution Designer': 'solution-designer',
  'UX / Product Designer': 'ux-product-designer', 'AI / Agentic Systems Engineer': 'ai-agentic-systems-engineer',
  'Developer Experience Engineer': 'developer-experience-engineer', 'Data & Analytics Engineer': 'data-analytics-engineer',
  'Benchmark & Evaluation Engineer': 'benchmark-evaluation-engineer', 'Privacy & Compliance Specialist': 'privacy-compliance-specialist',
  'Performance & Reliability Engineer': 'performance-reliability-engineer', 'Site Reliability Engineer': 'site-reliability-engineer',
  'Customer Validation Strategist': 'customer-validation-strategist', 'Technical Product Marketing': 'technical-product-marketing'
};
const claudeRows = {};
for (const m of claude.matchAll(/^\| ([^|]+) \| `([^`]+)` \| (\w+) \| (\d+) \|$/gm)) {
  const n = display[m[1].trim()];
  if (n) claudeRows[n] = { model: m[2], effort: m[3], turns: m[4] };
}
assert.strictEqual(Object.keys(claudeRows).length, 27, 'CLAUDE.md table must list all 27 roles');
const catalogText = fs.readFileSync(path.join(root, 'docs/governance/organization/AGENT-CATALOG.md'), 'utf8');
const catalogRows = {};
for (const m of catalogText.matchAll(/^\| [^|]+ \| `([a-z-]+)\.md` \| \w+ \| `([^`]+)` \| ([^|]+) \| (\d+) \| (\w+) \|/gm)) {
  catalogRows[m[1]] = { model: m[2], tools: m[3].trim(), turns: m[4], effort: m[5] };
}
assert.strictEqual(Object.keys(catalogRows).length, 27, 'catalog must list all 27 roles with model, tools, turns and effort');
const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.json'), 'utf8'));
checkRouting(agents, claudeRows, catalogRows, settings);
for (const [n, m] of Object.entries(agents)) assert(!RETIRED.test(m.model));

// Deterministic negative controls: each mutation of a valid copy must be rejected by the validator.
const clone = (o) => JSON.parse(JSON.stringify(o));
const negatives = {
  'retired model': (a) => { a['developer'].model = 'claude-sonnet-4-5'; },
  'wrong role row (claude.md)': (a, c) => { c['qa-engineer'].model = 'claude-sonnet-4-6'; },
  'wrong role row (catalog)': (a, c, k) => { k['technical-writer'].model = 'claude-haiku-4-5'; },
  'generic alias': (a) => { a['product-owner'].model = 'sonnet'; },
  'same-model trio': (a, c, k) => { a['qa-engineer'].model = 'claude-sonnet-4-6'; c['qa-engineer'].model = 'claude-sonnet-4-6'; k['qa-engineer'].model = 'claude-sonnet-4-6'; },
  'excessive turns': (a) => { a['project-manager'].maxTurns = '9'; },
  'missing effort': (a) => { delete a['release-manager'].effort; },
  'tool drift': (a) => { a['code-reviewer'].tools += ', Edit'; },
  'opus outside security': (a) => { a['chief-architect'].model = 'claude-opus-5-5'; },
  'nested agent tool': (a) => { a['developer'].tools += ', Agent'; },
  'settings alias': (a, c, k, s) => { s.model = 'sonnet'; },
  'settings effort': (a, c, k, s) => { s.effortLevel = 'high'; }
};
for (const [label, mutate] of Object.entries(negatives)) {
  const a = clone(agents), c = clone(claudeRows), k = clone(catalogRows), s = clone(settings);
  mutate(a, c, k, s);
  assert.throws(() => checkRouting(a, c, k, s), `negative control not rejected: ${label}`);
}
// Attribution settings must stay empty for commits and PRs.
assert.deepStrictEqual(settings.attribution, { commit: '', pr: '', sessionUrl: false }, 'attribution settings');

// Docs and skills exist; catalog covers every agent.
const docs = ['AGENT-ORGANIZATION', 'AGENT-CATALOG', 'DECISION-RIGHTS', 'AGENT-ROUTING', 'ADVISOR-POLICY', 'AGENT-SKILL-MATRIX',
  'SKILLS-RESEARCH', 'SKILLS-REGISTRY', 'SKILL-SECURITY-AUDIT', 'SKILL-MAINTENANCE', 'CLAUDE-PRO-EFFICIENCY', 'IMPLEMENTATION-CHECKPOINT'];
for (const d of docs) assert(fs.existsSync(path.join(root, 'docs', 'governance', 'organization', d + '.md')), `missing docs/governance/organization/${d}.md`);
const catalog = catalogText;
const matrix = fs.readFileSync(path.join(root, 'docs/governance/organization/AGENT-SKILL-MATRIX.md'), 'utf8');
for (const n of names) {
  assert(catalog.includes('`' + n + '.md`'), `${n}: missing from catalog`);
}
assert.strictEqual((matrix.match(/^\| (?!Agent|---)/gm) || []).length, 27, 'skill matrix must have 27 rows');

const skillsDir = path.join(root, '.claude', 'skills');
for (const s of fs.readdirSync(skillsDir)) {
  const { meta } = parse(path.join(skillsDir, s, 'SKILL.md'));
  assert.strictEqual(meta.name, s, `skill ${s}: name must match directory`);
  assert(meta.description, `skill ${s}: description required`);
  assert(!fs.existsSync(path.join(skillsDir, s, 'scripts')), `skill ${s}: scripts need security review`);
  assert(!('allowed-tools' in meta) && !('hooks' in meta), `skill ${s}: tool pre-approvals and hooks are not allowed`);
  if (/^(playwright-|differential-review)/.test(s)) {
    assert(fs.existsSync(path.join(skillsDir, s, 'UPSTREAM.md')), `skill ${s}: UPSTREAM.md (source, pin, patch, rollback) required`);
    assert(fs.readFileSync(path.join(skillsDir, s, 'SKILL.md'), 'utf8').includes('Falcon governance overlay'), `skill ${s}: Falcon governance overlay missing`);
    assert(fs.existsSync(path.join(skillsDir, s, 'LICENSE')), `skill ${s}: LICENSE required`);
  }
  if (/^playwright-/.test(s)) {
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages['node_modules/playwright-core'];
    const up = fs.readFileSync(path.join(skillsDir, s, 'UPSTREAM.md'), 'utf8');
    assert(up.includes('playwright-core@' + lock.version), `skill ${s}: pinned Playwright skill does not match lockfile playwright-core ${lock.version}`);
  }
}

// Only the roles that need installed skills may hold the Skill tool (lazy loading; no preload via `skills:`).
const skillHolders = Object.keys(agents).filter(n => agents[n].tools.split(',').map(x => x.trim()).includes('Skill')).sort();
assert.deepStrictEqual(skillHolders, ['code-reviewer', 'developer', 'developer-experience-engineer', 'performance-reliability-engineer', 'qa-engineer', 'security-engineer']);
for (const n of names) assert(!('skills' in agents[n]), `${n}: do not preload skills`);
// Skill wording must match the real grant: roles without the Skill tool receive guidance via the coordinator.
for (const n of names) {
  const body = parse(path.join(agentsDir, n + '.md')).body;
  if (!skillHolders.includes(n)) assert(!/Load skills lazily|lazy-loaded/.test(body), `${n}: claims lazy skill loading without the Skill tool`);
}

// Privilege allowlists: changing who can run shell or write files needs a deliberate edit here (and CTO sign-off).
const holders = (tool) => Object.keys(agents).filter(n => agents[n].tools.split(',').map(x => x.trim()).includes(tool)).sort();
assert.deepStrictEqual(holders('Edit'), ['developer', 'devops-engineer', 'qa-engineer', 'technical-writer']);
assert.deepStrictEqual(holders('Write'), ['developer', 'devops-engineer', 'qa-engineer', 'technical-writer']);
assert.deepStrictEqual(holders('Bash'), ['benchmark-evaluation-engineer', 'code-reviewer', 'developer', 'developer-experience-engineer', 'devops-engineer',
  'performance-reliability-engineer', 'production-director', 'qa-engineer', 'release-manager', 'security-engineer', 'solution-architect', 'technical-writer']);
// The three new Bash roles must be exactly the roles the enforced hook allowlist covers, and say so in their body.
const { PROFILES } = require('../../.claude/hooks/subagent-guard.js');
assert.deepStrictEqual(Object.keys(PROFILES).sort(), ['benchmark-evaluation-engineer', 'developer-experience-engineer', 'performance-reliability-engineer']);
for (const n of Object.keys(PROFILES)) {
  assert(holders('Bash').includes(n), `${n}: allowlist profile without Bash tool`);
  assert(parse(path.join(agentsDir, n + '.md')).body.includes('.claude/hooks/subagent-guard.js'), `${n}: body must state the shell allowlist`);
}
for (const n of ['chief-of-staff', 'chief-architect', 'product-director', 'solution-designer', 'ux-product-designer', 'ai-agentic-systems-engineer',
  'data-analytics-engineer', 'privacy-compliance-specialist', 'site-reliability-engineer', 'customer-validation-strategist', 'technical-product-marketing']) {
  assert(!/Bash|Edit|Write/.test(agents[n].tools), `${n}: must stay without shell or write tools`);
}
const notices = fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
for (const needle of ['differential-review', 'CC BY-SA 4.0', 'MIT', 'Trail of Bits', 'Apache-2.0', 'Open point for the human CTO']) assert(notices.includes(needle), `THIRD_PARTY_NOTICES.md: missing ${needle}`);
const registry = fs.readFileSync(path.join(root, 'docs/governance/organization/SKILLS-REGISTRY.md'), 'utf8');
for (const s of fs.readdirSync(skillsDir)) assert(registry.includes('`' + s + '`'), `skill ${s}: not in registry`);

// Router keeps the single-coordinator and gate language.
const cycle = fs.readFileSync(path.join(skillsDir, 'production-cycle', 'SKILL.md'), 'utf8');
assert(cycle.includes('sole coordinator') && cycle.includes('Decision router'));
for (const n of names) assert(fs.existsSync(path.join(agentsDir, n + '.md')));
console.log('AgentCatalog.check: OK (27 agents)');
