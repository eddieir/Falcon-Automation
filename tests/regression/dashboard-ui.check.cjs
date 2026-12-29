const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { root } = require("./helpers.cjs");

/**
 * dashboardUI() loads the real, shipped <script> from src/dashboard/index.html
 * into a fresh V8 context with a minimal fake DOM, so this file exercises the
 * actual production JavaScript — not a reimplementation of it.
 *
 * `fetchImpl(url, options)` lets a test control what `/healing/*` calls
 * return; `fetchCalls` records every call made so tests can assert on the
 * method, URL, headers, and body the shipped code actually sent.
 */
function dashboardUI({ fetchImpl, search = "", promptAnswer = "wrong element" } = {}) {
  const handlers = {},
    nodes = new Map(),
    rows = [],
    fetchCalls = [],
    storageWrites = [],
    ioCalls = [],
    alerts = [];
  const makeNode = () => ({
    textContent: "",
    style: {},
    classList: { add() {}, remove() {} },
    dataset: {},
    disabled: false,
    innerHTML: "",
    children: [], // last payload this node received via replaceChildren()
    _listeners: {},
    remove() {},
    addEventListener(evt, fn) {
      (this._listeners[evt] ||= []).push(fn);
    },
    prepend(row) {
      rows.unshift(row);
    },
    replaceChildren(...kids) {
      rows.length = 0; // preserves the shared feed-clearing semantics other tests rely on
      this.children = kids;
    },
  });
  const document = {
    getElementById: (id) => {
      if (!nodes.has(id)) nodes.set(id, makeNode());
      return nodes.get(id);
    },
    createElement: () => makeNode(),
  };
  const html = fs.readFileSync(
    path.join(root, "src/dashboard/index.html"),
    "utf8",
  );
  const source = html.match(/<script>\s*([\s\S]*?)<\/script>/i)[1];
  const defaultFetch = async () => ({ ok: true, json: async () => [] });
  vm.runInNewContext(source, {
    document,
    io: (...args) => {
      ioCalls.push(args);
      return { on: (name, fn) => (handlers[name] = fn) };
    },
    setInterval() {},
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    location: { search, href: `http://localhost${search}` },
    localStorage: {
      getItem: () => null,
      setItem: (k, v) => storageWrites.push([k, v]),
      removeItem() {},
    },
    history: { replaceState() {} },
    fetch: async (url, options) => {
      fetchCalls.push({ url, options });
      return (fetchImpl || defaultFetch)(url, options);
    },
    alert: (msg) => alerts.push(msg),
    prompt: () => promptAnswer,
  });
  return { handlers, nodes, rows, fetchCalls, alerts, storageWrites, ioCalls };
}

/** Simulates clicking a data-action button inside #healing-pending-list. */
function clickHealingButton(nodes, { action, selector, suggested }) {
  const list = nodes.get("healing-pending-list");
  const handler = list._listeners.click[0];
  const button = {
    dataset: { action, selector, suggested },
    disabled: false,
    closest: (sel) => (sel === "button[data-action]" ? button : null),
  };
  return handler({ target: button }).then(() => button);
}

function pendingEvent(overrides = {}) {
  return {
    name: "healingPending",
    payload: {
      original: "#old",
      suggested: "#new",
      description: "Save",
      occurrences: 1,
      lastSeen: new Date().toISOString(),
      ...overrides,
    },
    timestamp: Date.now(),
  };
}

/** Simulates clicking a data-action button inside #flaky-list. */
function clickFlakyButton(nodes, { action, key }) {
  const list = nodes.get("flaky-list");
  const handler = list._listeners.click[0];
  const button = {
    dataset: { action, key },
    disabled: false,
    closest: (sel) => (sel === "button[data-action]" ? button : null),
  };
  return handler({ target: button }).then(() => button);
}

function flakyScenario(overrides = {}) {
  return {
    key: "https://x.com::click::#flaky",
    url: "https://x.com",
    action: "click",
    locator: "#flaky",
    description: "Flaky button",
    classification: "flaky",
    flakeRate: 0.5,
    sampleSize: 4,
    quarantined: false,
    history: [
      { status: "passed" }, { status: "failed" }, { status: "passed" }, { status: "failed" },
    ],
    ...overrides,
  };
}
function flakyDetectedEvent(overrides = {}) {
  return { name: "flakyDetected", payload: flakyScenario(overrides), timestamp: Date.now() };
}

test("dashboard renders pass/fail/skip/healing counters and lifecycle rows", () => {
  const { handlers, nodes, rows } = dashboardUI();
  handlers.connect();
  assert.equal(nodes.get("status-label").textContent, "Live");
  for (const name of [
    "testStart",
    "testPass",
    "testFail",
    "testSkip",
    "healingEvent",
    "explorerPage",
    "testEnd",
  ])
    handlers.event({
      name,
      payload: {
        name: "fixture",
        testName: "fixture",
        original: "#old",
        resolved: "#new",
      },
      timestamp: Date.now(),
    });
  for (const id of ["t-pass", "t-fail", "t-skip", "t-heal"])
    assert.equal(Number(nodes.get(id).textContent), 1);
  assert.equal(Number(nodes.get("t-total").textContent), 3);
  assert.equal(rows.length, 7);
  handlers.disconnect();
  assert.equal(nodes.get("status-label").textContent, "Disconnected");
  handlers.connect_error(Error("Unauthorized"));
  assert.match(nodes.get("status-label").textContent, /Unauthorized/);
});
test("dashboard shows the release decision as sent, and unavailable otherwise", () => {
  const { handlers, nodes } = dashboardUI();
  const counts = { required: 1, pass: 0, fail: 1, inconclusive: 0, refused: 0, notTested: 0 };
  handlers.event({ name: "releaseDecision", payload: { decision: "BLOCK", level: "FAILED", reasons: ["ASSERTION_FAILED"], counts }, timestamp: Date.now() });
  assert.match(nodes.get("release-decision").textContent, /^Release decision: BLOCK \(ASSERTION_FAILED\)/);
  handlers.event({ name: "releaseDecision", payload: { decision: "ALLOW" }, timestamp: Date.now() });
  assert.equal(nodes.get("release-decision").textContent, "Release decision: unavailable (treat as not allowed and run the check again)");
  handlers.replay([]);
  assert.equal(nodes.get("release-decision").textContent, "");
});
test("dashboard treats event names and error details as text", () => {
  const { handlers, rows } = dashboardUI();
  handlers.event({
    name: "testFail",
    payload: {
      name: "<img src=x onerror=alert(1)>",
      error: "<script>alert(1)</script>",
    },
    timestamp: Date.now(),
  });
  assert.ok(!rows[0].innerHTML.includes("<img"));
  assert.ok(!rows[0].innerHTML.includes("<script>"));
  assert.match(rows[0].innerHTML, /&lt;img/);
});
test("reconnect replay replaces counters and feed instead of duplicating history", () => {
  const { handlers, nodes, rows } = dashboardUI();
  const events = [
    { name: "testPass", payload: { name: "fixture" }, timestamp: Date.now() },
  ];
  handlers.replay(events);
  handlers.replay(events);
  assert.equal(Number(nodes.get("t-pass").textContent), 1);
  assert.equal(rows.length, 1);
});

// ── Phase 8: healing trust panel ──

test("Phase 8: dashboard handles healing-trust pending/approved/rejected events without crashing", () => {
  const { handlers } = dashboardUI();
  assert.doesNotThrow(() => {
    handlers.event(pendingEvent());
    handlers.event({ name: "healingApproved", payload: { original: "#old", suggested: "#new" }, timestamp: Date.now() });
    handlers.event({ name: "healingRejected", payload: { original: "#other", suggested: "#x" }, timestamp: Date.now() });
  });
});

test("Phase 8: a pending event renders the entry into the healing panel", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pendingEvent({ original: "#save-btn", suggested: "[data-testid=save]" }));
  const list = nodes.get("healing-pending-list");
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /#save-btn/);
  assert.match(list.children[0].innerHTML, /data-testid=save/);
});

test("Phase 8: approving removes the entry from the panel; rejecting a different one does not affect it", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pendingEvent({ original: "#a" }));
  handlers.event(pendingEvent({ original: "#b" }));
  assert.equal(nodes.get("healing-pending-list").children.length, 2);

  handlers.event({ name: "healingApproved", payload: { original: "#a", suggested: "#new" }, timestamp: Date.now() });
  const remaining = nodes.get("healing-pending-list").children;
  assert.equal(remaining.length, 1);
  assert.match(remaining[0].innerHTML, /#b/);

  handlers.event({ name: "healingRejected", payload: { original: "#b", suggested: "#x" }, timestamp: Date.now() });
  const empty = nodes.get("healing-pending-list").children;
  assert.equal(empty.length, 1);
  assert.equal(empty[0], nodes.get("healing-empty"));
});

test("Phase 8: repeat pending events for the same selector update in place, not duplicate", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pendingEvent({ original: "#a", occurrences: 1 }));
  handlers.event(pendingEvent({ original: "#a", occurrences: 2 }));
  const list = nodes.get("healing-pending-list");
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /seen 2/);
});

test("Phase 8: approving/rejecting an original selector with no pending entry is a harmless no-op in the UI", () => {
  const { handlers, nodes } = dashboardUI();
  assert.doesNotThrow(() => {
    handlers.event({ name: "healingApproved", payload: { original: "#never-existed", suggested: "#x" }, timestamp: Date.now() });
  });
  const list = nodes.get("healing-pending-list");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0], nodes.get("healing-empty"));
});

test("Phase 8: pending selector/suggestion/description are HTML-escaped, not injected raw", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pendingEvent({
    original: '<img src=x onerror=alert(1)>',
    suggested: '<script>alert(2)</script>',
    description: '"><b>bold</b>',
  }));
  const html = nodes.get("healing-pending-list").children[0].innerHTML;
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>"));
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;script&gt;/);
});

test("Phase 8: replay resets the healing panel instead of accumulating stale entries", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pendingEvent({ original: "#stale" }));
  assert.equal(nodes.get("healing-pending-list").children.length, 1);

  // A fresh replay (e.g. the dashboard process restarted) carries only what
  // actually happened in the new event history — "#stale" must not survive.
  handlers.replay([]);
  const list = nodes.get("healing-pending-list");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0], nodes.get("healing-empty"));
});

test("Phase 8: replay reconstructs the pending panel from a pending/approved sequence", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.replay([
    pendingEvent({ original: "#a" }),
    pendingEvent({ original: "#b" }),
    { name: "healingApproved", payload: { original: "#a", suggested: "#x" }, timestamp: Date.now() },
  ]);
  const list = nodes.get("healing-pending-list");
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /#b/);
});

test("Phase 8: connecting fetches the current pending list and trend from the server", async () => {
  const pending = [{ original: "#server-side", suggested: "#fix", description: "", occurrences: 1, lastSeen: new Date().toISOString() }];
  const trend = [{ original: "#server-side", occurrences: 3, tiers: { LLM: 3 }, lastTier: "LLM", lastResolved: "#fix" }];
  const { handlers, nodes, fetchCalls } = dashboardUI({
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => (url.includes("trend") ? trend : pending),
    }),
  });
  handlers.connect();
  await new Promise(setImmediate);

  const pendingCall = fetchCalls.find((c) => c.url === "/healing/pending");
  const trendCall = fetchCalls.find((c) => c.url === "/healing/trend");
  assert.ok(pendingCall, "expected a GET /healing/pending call on connect");
  assert.ok(trendCall, "expected a GET /healing/trend call on connect");
  assert.equal(nodes.get("healing-pending-list").children.length, 1);
  assert.match(nodes.get("healing-pending-list").children[0].innerHTML, /#server-side/);

  const trendRows = nodes.get("healing-trend-body").children;
  assert.equal(trendRows.length, 1);
  assert.match(trendRows[0].innerHTML, /#server-side/);
  assert.match(trendRows[0].innerHTML, /LLM: 3/);
});

test("Phase 8: a failed /healing/pending fetch on connect never throws and leaves the panel empty", async () => {
  const { handlers, nodes } = dashboardUI({
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.doesNotThrow(() => handlers.connect());
  await new Promise(setImmediate);
  assert.equal(nodes.get("healing-pending-list").children.length, 0);
});

test("Phase 8: approve button POSTs the selector without a token header (cookie auth) and disables itself", async () => {
  const { handlers, nodes, fetchCalls, storageWrites } = dashboardUI({ search: "?token=secret-token" });
  handlers.event(pendingEvent({ original: "#old", suggested: "#new" }));

  const button = await clickHealingButton(nodes, { action: "approve", selector: "#old", suggested: "#new" });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "/healing/approve");
  assert.equal(fetchCalls[0].options.method, "POST");
  assert.equal(fetchCalls[0].options.headers["X-Dashboard-Token"], undefined);
  assert.deepEqual(storageWrites, [], "the token is never persisted to localStorage");
  assert.deepEqual(JSON.parse(fetchCalls[0].options.body), { original: "#old", suggested: "#new", reason: "wrong element" });
  assert.equal(button.disabled, true);
});

test("Phase 8: reject button POSTs to /healing/reject with the selector", async () => {
  const { nodes, fetchCalls } = dashboardUI();
  const button = await clickHealingButton(nodes, { action: "reject", selector: "#broken" });
  assert.equal(fetchCalls[0].url, "/healing/reject");
  assert.deepEqual(JSON.parse(fetchCalls[0].options.body), { original: "#broken", reason: "wrong element" });
  assert.equal(button.disabled, true);
});

test("Phase 8: rejecting without a reason sends nothing and leaves the button enabled", async () => {
  const { nodes, fetchCalls } = dashboardUI({ promptAnswer: null });
  const button = await clickHealingButton(nodes, { action: "reject", selector: "#broken" });
  assert.equal(fetchCalls.filter((c) => c.url === "/healing/reject").length, 0);
  assert.notEqual(button.disabled, true);
});

test("Phase 8: without a token, no auth header is sent", async () => {
  const { nodes, fetchCalls } = dashboardUI({ search: "" });
  await clickHealingButton(nodes, { action: "approve", selector: "#old", suggested: "#new" });
  assert.equal(fetchCalls[0].options.headers["X-Dashboard-Token"], undefined);
});

test("Phase 8: a failed approve/reject request re-enables the button and alerts the user", async () => {
  const { nodes, alerts } = dashboardUI({
    fetchImpl: async () => ({ ok: false, statusText: "Not Found", json: async () => ({ error: "No pending healing entry for that selector." }) }),
  });
  const button = await clickHealingButton(nodes, { action: "approve", selector: "#missing" });
  assert.equal(button.disabled, false);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0], /Failed to approve/);
  assert.match(alerts[0], /No pending healing entry/);
});

test("Phase 8: a network-level failure (fetch rejects) also re-enables the button and alerts", async () => {
  const { nodes, alerts } = dashboardUI({
    fetchImpl: async () => {
      throw new Error("Failed to fetch");
    },
  });
  const button = await clickHealingButton(nodes, { action: "approve", selector: "#old", suggested: "#new" });
  assert.equal(button.disabled, false);
  assert.match(alerts[0], /Failed to fetch/);
});

test("Phase 8: clicking inside the panel but not on a button is a no-op", async () => {
  const { nodes, fetchCalls } = dashboardUI();
  const list = nodes.get("healing-pending-list");
  const handler = list._listeners.click[0];
  const nonButtonTarget = { closest: () => null };
  await handler({ target: nonButtonTarget });
  assert.equal(fetchCalls.length, 0);
});

test("Phase 8: an ok:false trend/pending response body that isn't valid JSON does not crash refreshHealing", async () => {
  const { handlers, nodes } = dashboardUI({
    fetchImpl: async () => ({ ok: false, json: async () => { throw new Error("not json"); } }),
  });
  assert.doesNotThrow(() => handlers.connect());
  await new Promise(setImmediate);
  assert.equal(nodes.get("healing-pending-list").children.length, 0);
});

test("Phase 8: an empty trend array hides the trend table instead of rendering an empty one", async () => {
  const { handlers, nodes, fetchCalls } = dashboardUI({
    fetchImpl: async (url) => ({ ok: true, json: async () => [] }),
  });
  handlers.connect();
  await new Promise(setImmediate);
  assert.ok(fetchCalls.some((c) => c.url === "/healing/trend"));
  assert.equal(nodes.get("healing-trend-table").style.display, "none");
});

// ── Phase 9: flaky tests panel ──

test("Phase 9: a flakyDetected event renders the scenario into the flaky panel", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent());
  const list = nodes.get("flaky-list");
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /Flaky button/);
  assert.match(list.children[0].innerHTML, /50% fail rate/);
});

test("Phase 9: a 'new' or 'stable' classified scenario is not shown in the panel", async () => {
  const stable = [{ key: "https://x.com::click::#stable", url: "https://x.com", action: "click", locator: "#stable", description: "Stable", classification: "stable", flakeRate: 0, sampleSize: 5, quarantined: false, history: [] }];
  const { handlers, nodes } = dashboardUI({
    fetchImpl: async (url) => (url.includes("trend") ? { ok: true, json: async () => [] } : { ok: true, json: async () => stable }),
  });
  handlers.connect();
  await new Promise(setImmediate);
  assert.equal(nodes.get("flaky-list").children.length, 1); // just the empty placeholder
  assert.equal(nodes.get("flaky-list").children[0], nodes.get("flaky-empty"));
});

test("Phase 9: a 'broken' scenario is shown with a distinct classification but no misleading fail rate label", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent({ classification: "broken", flakeRate: 1, key: "https://x.com::click::#broken", locator: "#broken", description: "Broken button" }));
  const list = nodes.get("flaky-list");
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /always fails/);
  assert.doesNotMatch(list.children[0].innerHTML, /100% fail rate/);
});

test("Phase 9: quarantining removes a scenario from the actionable list only if it's also no longer flaky/broken", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent());
  handlers.event({ name: "scenarioQuarantined", payload: flakyScenario({ quarantined: true, quarantinedBy: "dashboard" }), timestamp: Date.now() });
  // Still flaky AND quarantined — stays visible (with an Unquarantine control) rather than vanishing.
  const list = nodes.get("flaky-list");
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /quarantined/);
  assert.match(list.children[0].innerHTML, /Unquarantine/);
});

test("Phase 9: unquarantining a scenario whose classification has since recovered to stable removes it from the panel", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent({ quarantined: true }));
  handlers.event({ name: "scenarioUnquarantined", payload: flakyScenario({ classification: "stable", flakeRate: 0, quarantined: false }), timestamp: Date.now() });
  const list = nodes.get("flaky-list");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0], nodes.get("flaky-empty"));
});

test("Phase 9: scenario fields are HTML-escaped in the flaky panel, not injected raw", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent({
    description: '<img src=x onerror=alert(1)>',
    locator: '<script>alert(2)</script>',
    url: '"><b>bold</b>',
  }));
  const html = nodes.get("flaky-list").children[0].innerHTML;
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("<b>"));
  assert.match(html, /&lt;img/);
});

test("Phase 9: quarantine button POSTs the scenario key, without a token header, and disables itself", async () => {
  const { handlers, nodes, fetchCalls } = dashboardUI({ search: "?token=secret-token" });
  handlers.event(flakyDetectedEvent());

  const button = await clickFlakyButton(nodes, { action: "quarantine", key: "https://x.com::click::#flaky" });

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "/flakiness/quarantine");
  assert.equal(fetchCalls[0].options.method, "POST");
  assert.equal(fetchCalls[0].options.headers["X-Dashboard-Token"], undefined);
  assert.deepEqual(JSON.parse(fetchCalls[0].options.body), { key: "https://x.com::click::#flaky" });
  assert.equal(button.disabled, true);
});

test("a scenario that has never passed gets no Quarantine button, only the reason it can't have one", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent({
    classification: "broken",
    flakeRate: 1,
    sampleSize: 3,
    history: [{ status: "failed" }, { status: "failed" }, { status: "failed" }],
  }));
  const row = nodes.get("flaky-list").children[0].innerHTML;
  assert.doesNotMatch(row, /data-action="quarantine"/);
  assert.match(row, /Not quarantinable/);
});

test("a broken scenario that has passed at least once keeps its Quarantine button", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent({
    classification: "broken",
    history: [{ status: "passed" }, { status: "failed" }, { status: "failed" }],
  }));
  assert.match(nodes.get("flaky-list").children[0].innerHTML, /data-action="quarantine"/);
});

test("an already-quarantined scenario keeps its Unquarantine button even with no pass in history", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent({
    classification: "broken",
    quarantined: true,
    history: [{ status: "failed" }, { status: "failed" }],
  }));
  assert.match(nodes.get("flaky-list").children[0].innerHTML, /data-action="unquarantine"/);
});

test("Phase 9: unquarantine button POSTs to /flakiness/unquarantine", async () => {
  const { handlers, nodes, fetchCalls } = dashboardUI();
  handlers.event(flakyDetectedEvent({ quarantined: true }));
  await clickFlakyButton(nodes, { action: "unquarantine", key: "https://x.com::click::#flaky" });
  assert.equal(fetchCalls[0].url, "/flakiness/unquarantine");
  assert.deepEqual(JSON.parse(fetchCalls[0].options.body), { key: "https://x.com::click::#flaky" });
});

test("Phase 9: a failed quarantine request re-enables the button and alerts the user", async () => {
  const { handlers, nodes, alerts } = dashboardUI({
    fetchImpl: async () => ({ ok: false, statusText: "Not Found", json: async () => ({ error: "No tracked scenario for that key." }) }),
  });
  handlers.event(flakyDetectedEvent());
  const button = await clickFlakyButton(nodes, { action: "quarantine", key: "https://x.com::click::#flaky" });
  assert.equal(button.disabled, false);
  assert.match(alerts[0], /Failed to quarantine/);
  assert.match(alerts[0], /No tracked scenario/);
});

test("Phase 9: connecting fetches the current flaky scenario list from the server", async () => {
  const scenarios = [flakyScenario()];
  const { handlers, nodes, fetchCalls } = dashboardUI({
    fetchImpl: async (url) => ({
      ok: true,
      json: async () => (url.includes("/flakiness/scenarios") ? scenarios : []),
    }),
  });
  handlers.connect();
  await new Promise(setImmediate);
  assert.ok(fetchCalls.some((c) => c.url === "/flakiness/scenarios"));
  const list = nodes.get("flaky-list");
  assert.equal(list.children.length, 1);
  assert.match(list.children[0].innerHTML, /Flaky button/);
});

test("Phase 9: a failed /flakiness/scenarios fetch on connect never throws and leaves the panel empty", async () => {
  const { handlers, nodes } = dashboardUI({
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.doesNotThrow(() => handlers.connect());
  await new Promise(setImmediate);
  const list = nodes.get("flaky-list");
  assert.equal(list.children.length, 0); // renderFlaky() was never called — nothing to show or hide yet
});

test("Phase 9: replay resets the flaky panel instead of accumulating stale entries", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(flakyDetectedEvent());
  assert.equal(nodes.get("flaky-list").children.length, 1);
  handlers.replay([]);
  const list = nodes.get("flaky-list");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0], nodes.get("flaky-empty"));
});

// ── Phase 10: coverage panel ──

function pageStartEvent(overrides = {}) {
  return { name: "pageStart", payload: { url: "https://x.com/", index: 1, total: 4, ...overrides }, timestamp: Date.now() };
}

function pageCompleteEvent(url = "https://x.com/", summary = {}) {
  return {
    name: "pageComplete",
    payload: {
      url,
      summary: { status: "tested", scenariosGenerated: 6, scenariosDeduplicated: 2, durationMs: 1200, passed: 4, failed: 1, ...summary },
    },
    timestamp: Date.now(),
  };
}

test("Phase 10: a replay with no sweep events leaves the coverage panel empty, not half-rendered", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.replay([]);
  const list = nodes.get("coverage-list");
  assert.equal(list.children.length, 1);
  assert.equal(list.children[0], nodes.get("coverage-empty"));
  assert.equal(nodes.get("coverage-uncovered-header").style.display, "none");
  assert.equal(nodes.get("coverage-summary").textContent, "");
});

test("Phase 10: pageStart then pageComplete renders one page row with its pass/fail counts", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageStartEvent({ url: "https://x.com/login" }));
  handlers.event(pageCompleteEvent("https://x.com/login"));
  const list = nodes.get("coverage-list");
  assert.equal(list.children.length, 1); // updated in place, not duplicated
  assert.match(list.children[0].innerHTML, /https:\/\/x\.com\/login/);
  assert.match(list.children[0].innerHTML, /4 passed/);
  assert.match(list.children[0].innerHTML, /1 failed/);
  assert.match(list.children[0].innerHTML, /1200ms/);
});

test("Phase 10: the summary line reports pages tested against pages discovered", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageStartEvent({ url: "https://x.com/", index: 1, total: 11 }));
  handlers.event(pageCompleteEvent("https://x.com/"));
  handlers.event(pageStartEvent({ url: "https://x.com/two", index: 2, total: 11 }));
  const summary = nodes.get("coverage-summary").textContent;
  assert.match(summary, /1 of 11 discovered page\(s\) tested/);
  assert.match(summary, /1 in progress/);
  assert.match(summary, /6 scenario\(s\) generated/);
  assert.match(summary, /2 deduped/);
});

test("Phase 10: a page in progress is shown as testing until its pageComplete arrives", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageStartEvent({ url: "https://x.com/slow" }));
  const row = nodes.get("coverage-list").children[0];
  assert.match(row.className, /status-testing/);
  assert.match(row.innerHTML, /testing/);
});

test("Phase 10: skipped and unreachable pages get their own section with an explicit reason", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageStartEvent({ url: "https://x.com/" }));
  handlers.event(pageCompleteEvent("https://x.com/"));
  handlers.event(pageCompleteEvent("https://x.com/dead", { status: "unreachable", reason: "net::ERR_ABORTED" }));
  handlers.event({
    name: "sweepComplete",
    payload: {
      entryUrl: "https://x.com/",
      pages: [
        { url: "https://x.com/deep", status: "skipped", reason: "max-pages" },
        { url: "https://x.com/later", status: "skipped", reason: "budget-exhausted" },
      ],
      coverage: { pagesDiscovered: 9, budgetExhausted: true },
    },
    timestamp: Date.now(),
  });

  // The tested page stays in the covered list; the three uncovered ones are
  // listed separately so "what we didn't cover" can't be mistaken for coverage.
  assert.deepEqual(nodes.get("coverage-list").children.length, 1);
  const uncovered = nodes.get("coverage-uncovered-list").children;
  assert.equal(uncovered.length, 3);
  assert.equal(nodes.get("coverage-uncovered-header").style.display, "block");
  const html = uncovered.map((row) => row.innerHTML).join("");
  assert.match(html, /excluded by the --max-pages limit/);
  assert.match(html, /time budget ran out/);
  assert.match(html, /net::ERR_ABORTED/);
  assert.match(nodes.get("coverage-summary").textContent, /2 skipped/);
  assert.match(nodes.get("coverage-summary").textContent, /1 unreachable/);
  assert.match(nodes.get("coverage-summary").textContent, /1 of 9 discovered page\(s\) tested/);
});

test("Phase 10: page URLs and skip reasons are HTML-escaped, not injected raw", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageCompleteEvent('https://x.com/?q=<img src=x onerror=alert(1)>', {
    status: "skipped",
    reason: '"><b>bold</b><script>alert(2)</script>',
  }));
  const html = nodes.get("coverage-uncovered-list").children[0].innerHTML;
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<b>"));
  assert.ok(!html.includes("<script>"));
  assert.match(html, /&lt;img/);
  assert.match(html, /&lt;b&gt;bold/);
});

test("Phase 10: a new sweep starting at index 1 clears the previous run's pages", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageStartEvent({ url: "https://old.com/", index: 1, total: 1 }));
  handlers.event(pageCompleteEvent("https://old.com/"));
  handlers.event(pageStartEvent({ url: "https://new.com/", index: 1, total: 2 }));
  const urls = nodes.get("coverage-list").children.map((row) => row.innerHTML).join("");
  assert.doesNotMatch(urls, /old\.com/);
  assert.match(urls, /new\.com/);
});

test("Phase 10: connecting fetches the current sweep from /coverage and renders it", async () => {
  const snapshot = {
    entryUrl: "https://x.com/",
    currentUrl: null,
    pages: [
      { url: "https://x.com/", status: "tested", passed: 3, failed: 0, scenariosGenerated: 3, durationMs: 900 },
      { url: "https://x.com/gone", status: "unreachable", reason: "Timeout 20000ms exceeded" },
    ],
    coverage: { pagesDiscovered: 7, pagesTested: 1, pagesSkipped: 0, pagesUnreachable: 1, budgetExhausted: false },
  };
  const { handlers, nodes, fetchCalls } = dashboardUI({
    fetchImpl: async (url) => ({ ok: true, json: async () => (url === "/coverage" ? snapshot : []) }),
  });
  handlers.connect();
  await new Promise(setImmediate);

  assert.ok(fetchCalls.some((c) => c.url === "/coverage"), "expected a GET /coverage call on connect");
  assert.equal(nodes.get("coverage-list").children.length, 1);
  assert.match(nodes.get("coverage-list").children[0].innerHTML, /3 passed/);
  assert.equal(nodes.get("coverage-uncovered-list").children.length, 1);
  assert.match(nodes.get("coverage-uncovered-list").children[0].innerHTML, /Timeout 20000ms exceeded/);
  assert.match(nodes.get("coverage-summary").textContent, /1 of 7 discovered page\(s\) tested/);
});

test("Phase 10: /coverage is fetched without a token header even when the URL carries one", async () => {
  const { handlers, fetchCalls, storageWrites } = dashboardUI({ search: "?token=secret-token" });
  handlers.connect();
  await new Promise(setImmediate);
  const call = fetchCalls.find((c) => c.url === "/coverage");
  assert.ok(call);
  assert.equal(call.options.headers["X-Dashboard-Token"], undefined);
  assert.deepEqual(storageWrites, []);
});

test("auth: the socket is opened with no token and the page never reads one from the URL", () => {
  const { ioCalls, storageWrites } = dashboardUI({ search: "?token=secret-token" });
  assert.equal(ioCalls.length, 1);
  assert.equal(JSON.stringify(ioCalls[0]).includes("secret-token"), false);
  assert.equal(ioCalls[0][0]?.auth, undefined);
  assert.deepEqual(storageWrites, []);
});

test("Phase 10: a failed /coverage fetch on connect never throws, and live events still render afterwards", async () => {
  const { handlers, nodes } = dashboardUI({
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.doesNotThrow(() => handlers.connect());
  await new Promise(setImmediate);
  // Nothing was rendered — the snapshot never arrived — but the socket stream
  // still populates the panel, which is the path that matters during a run.
  handlers.event(pageCompleteEvent("https://x.com/after"));
  assert.equal(nodes.get("coverage-list").children.length, 1);
  assert.match(nodes.get("coverage-list").children[0].innerHTML, /x\.com\/after/);
});

test("Phase 10: replay reconstructs the coverage panel from the sweep events alone", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageStartEvent({ url: "https://stale.com/" }));
  assert.equal(nodes.get("coverage-list").children.length, 1);

  handlers.replay([
    pageStartEvent({ url: "https://x.com/", index: 1, total: 2 }),
    pageCompleteEvent("https://x.com/"),
    pageStartEvent({ url: "https://x.com/two", index: 2, total: 2 }),
    pageCompleteEvent("https://x.com/two", { status: "skipped", reason: "max-pages" }),
  ]);
  const covered = nodes.get("coverage-list").children.map((row) => row.innerHTML).join("");
  assert.doesNotMatch(covered, /stale\.com/);
  assert.equal(nodes.get("coverage-uncovered-list").children.length, 1);
});

test("Phase 10: the coverage panel survives minimal and malformed sweep payloads", () => {
  const { handlers } = dashboardUI();
  assert.doesNotThrow(() => {
    handlers.event({ name: "pageStart", payload: {}, timestamp: Date.now() });
    handlers.event({ name: "pageComplete", payload: {}, timestamp: Date.now() });
    handlers.event({ name: "pageComplete", payload: { url: "https://x.com/", summary: { results: "not an array" } }, timestamp: Date.now() });
    handlers.event({ name: "sweepComplete", payload: {}, timestamp: Date.now() });
    handlers.event({ name: "sweepComplete", payload: { pages: [null, { status: "skipped" }], coverage: "nope" }, timestamp: Date.now() });
  });
});

test("Phase 10: per-page counts fall back to tallying raw results when the summary has no explicit totals", () => {
  const { handlers, nodes } = dashboardUI();
  handlers.event(pageCompleteEvent("https://x.com/tally", {
    passed: undefined,
    failed: undefined,
    results: [{ status: "passed" }, { status: "failed" }, { status: "failed" }, { status: "deduped" }, { status: "quarantined" }],
  }));
  const html = nodes.get("coverage-list").children[0].innerHTML;
  assert.match(html, /1 passed/);
  assert.match(html, /2 failed/);
  assert.match(html, /1 deduped/);
  assert.match(html, /1 quarantined/);
});

test("Phase 10: sweep events also appear in the event feed so the run stays narratable", () => {
  const { handlers, rows } = dashboardUI();
  handlers.event(pageStartEvent({ url: "https://x.com/", index: 2, total: 5 }));
  assert.match(rows[0].innerHTML, /Page 2\/5/);
  handlers.event(pageCompleteEvent("https://x.com/gone", { status: "unreachable", reason: "boom" }));
  assert.match(rows[0].innerHTML, /Unreachable/);
});

test("Phase 9: dashboard handles flaky/quarantine events without crashing, even with minimal payloads", () => {
  const { handlers } = dashboardUI();
  assert.doesNotThrow(() => {
    handlers.event({ name: "flakyDetected", payload: { key: "k", classification: "flaky", flakeRate: 0.5, sampleSize: 3, history: [] }, timestamp: Date.now() });
    handlers.event({ name: "scenarioQuarantined", payload: { key: "k", classification: "flaky", flakeRate: 0.5, sampleSize: 3, quarantined: true, history: [] }, timestamp: Date.now() });
    handlers.event({ name: "scenarioUnquarantined", payload: { key: "k", classification: "flaky", flakeRate: 0.5, sampleSize: 3, quarantined: false, history: [] }, timestamp: Date.now() });
  });
});

// ── Customer demo: recovery stage events, decisions, locator panel ──

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (h, name, payload) => h.event({ name, payload, timestamp: Date.now() });

test("healingEvent without a resolved selector adds one info row and does not count as healed", () => {
  for (const status of ["refused", "no_candidate", "failed"]) {
    const { handlers, nodes, rows } = dashboardUI();
    handlers.connect();
    send(handlers, "healingEvent", { original: "#old", resolved: null, tier: "LocatorMemory", status, reason: `why-${status}` });
    assert.equal(Number(nodes.get("t-heal")?.textContent || 0), 0);
    assert.equal(rows.length, 1);
    assert.match(rows[0].innerHTML, /Recovery not applied/);
    assert.match(rows[0].innerHTML, new RegExp(`why-${status}`));
    assert.doesNotMatch(rows[0].innerHTML, /Healed:/);
  }
});

test("healingEvent with a resolved selector still counts once and renders the healed row", () => {
  const { handlers, nodes, rows } = dashboardUI();
  handlers.connect();
  send(handlers, "healingEvent", { original: "#old", resolved: "#new", tier: "Tier 2" });
  assert.equal(Number(nodes.get("t-heal").textContent), 1);
  assert.equal(rows.length, 1);
  assert.match(rows[0].innerHTML, /Healed: #old/);
  assert.match(rows[0].innerHTML, /→ #new \[Tier 2\]/);
});

test("each healingStage renders its own row text", () => {
  const { handlers, rows } = dashboardUI();
  handlers.connect();
  const cases = [
    [{ stage: "original_failed", original: "#old", attempts: 3, timeoutMs: 500 }, [/Original locator failed/, /#old — 3 attempts, 500 ms each/]],
    [{ stage: "recovery_started" }, [/Local evidence match started/]],
    [{ stage: "candidate_selected", resolved: "#new", score: 0.87, reasons: ["same role", "same text"] }, [/Local evidence match found/, /#new · match score 87% · same role, same text/]],
    [{ stage: "action_completed", resolved: "#new", via: "approved" }, [/Action completed/, /#new/, /approved replacement reused/]],
    [{ stage: "proposal_pending" }, [/Approval required before reuse/]],
  ];
  for (const [payload, patterns] of cases) {
    send(handlers, "healingStage", payload);
    assert.equal(rows.length, 1);
    const html = rows.shift().innerHTML;
    for (const p of patterns) assert.match(html, p, payload.stage);
    assert.doesNotMatch(html, /\bAI\b|\bLLM\b/);
  }
});

test("hostile strings in stage and decision payloads render inert", () => {
  const evil = "<img src=x onerror=alert(1)>";
  const { handlers, rows } = dashboardUI();
  handlers.connect();
  const payloads = [
    ["healingStage", { stage: "original_failed", original: evil, attempts: 1, timeoutMs: 1 }],
    ["healingStage", { stage: "candidate_selected", resolved: evil, score: 0.5, reasons: [evil] }],
    ["healingStage", { stage: "action_completed", resolved: evil }],
    ["locatorDecision", { kind: "approve", original: evil, resolved: evil }],
    ["locatorDecision", { kind: "reject", original: evil, resolved: evil }],
    ["locatorDecision", { kind: "rollback", original: evil, resolved: evil }],
    ["healingEvent", { original: evil, resolved: null, status: evil }],
  ];
  for (const [name, payload] of payloads) {
    send(handlers, name, payload);
    const html = rows.shift().innerHTML;
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img/);
  }
});

test("locatorDecision rows describe approve, reject and rollback", () => {
  const { handlers, rows } = dashboardUI();
  handlers.connect();
  send(handlers, "locatorDecision", { kind: "approve", original: "#old", resolved: "#new", action: "click", pathname: "/", status: "ok" });
  const approve = rows.shift().innerHTML;
  assert.match(approve, /Approved for scoped reuse/);
  assert.match(approve, /#old → #new \(approved through the dashboard\)/);
  send(handlers, "locatorDecision", { kind: "reject", original: "#old", resolved: "#new" });
  assert.match(rows.shift().innerHTML, /Rejected/);
  send(handlers, "locatorDecision", { kind: "rollback", original: "#old", resolved: "#new" });
  assert.match(rows.shift().innerHTML, /Rolled back/);
});

test("proposal_pending, locatorDecision and LocatorMemory heals refresh the locator panel, debounced", async () => {
  const { handlers, fetchCalls } = dashboardUI();
  handlers.connect();
  await wait(20);
  const count = () => fetchCalls.filter((c) => c.url === "/locator/entries").length;
  const base = count();
  send(handlers, "healingStage", { stage: "proposal_pending" });
  send(handlers, "healingStage", { stage: "proposal_pending" });
  assert.equal(count(), base, "refresh must wait for the debounce");
  await wait(300);
  assert.equal(count(), base + 1, "burst collapses into one refresh");
  send(handlers, "locatorDecision", { kind: "approve", original: "a", resolved: "b" });
  await wait(300);
  assert.equal(count(), base + 2);
  send(handlers, "healingEvent", { original: "a", resolved: "b", tier: "LocatorMemory" });
  await wait(300);
  assert.equal(count(), base + 3);
  send(handlers, "healingEvent", { original: "a", resolved: "b", tier: "Tier 2" });
  send(handlers, "healingStage", { stage: "recovery_started" });
  await wait(300);
  assert.equal(count(), base + 3, "unrelated events must not refresh");
});

test("locatorRow shows Pending review vs Approved for scoped reuse with scope line", async () => {
  const identity = { origin: "https://app.test", pathname: "/login", action: "click", originalSelector: "#old" };
  const entries = {
    p: { key: "p", trust: "unproven", revision: 1, lastSeen: "now", identity,
      pendingCandidate: { selector: "#pend", proposalId: "pr1", occurrences: 1, lastSeen: new Date().toISOString() } },
    a: { key: "a", trust: "trusted", revision: 2, lastSeen: "now", identity, approvedAlternative: { selector: "#appr" } },
  };
  const { handlers, nodes } = dashboardUI({
    fetchImpl: async (url) => ({ ok: true, json: async () => (url === "/locator/entries" ? entries : []) }),
  });
  handlers.connect();
  await wait(50);
  const [pRow, aRow] = nodes.get("locator-entries-list").children;
  assert.match(pRow.innerHTML, /Pending review/);
  assert.doesNotMatch(pRow.innerHTML, /Approved for scoped reuse/);
  assert.match(pRow.innerHTML, /#old → #pend/);
  assert.match(pRow.innerHTML, /Scope: https:\/\/app\.test · \/login · click/);
  assert.match(pRow.innerHTML, /data-action="approve"/);
  assert.match(aRow.innerHTML, /Approved for scoped reuse/);
  assert.doesNotMatch(aRow.innerHTML, /Pending review/);
  assert.match(aRow.innerHTML, /#old → #appr/);
});

// ── Navigation, overview widgets, feed filters and theme ──

const emit = (handlers, name, payload = {}) => handlers.event({ name, payload, timestamp: Date.now() });

test("overview: the status donut and legend follow the pass, fail and skip counts", () => {
  const { handlers, nodes } = dashboardUI();
  assert.match(nodes.get("status-donut").innerHTML, /No results yet/);
  for (const n of ["a", "b", "c"]) emit(handlers, "testPass", { name: n });
  emit(handlers, "testFail", { name: "d", error: "boom" });
  const svg = nodes.get("status-donut").innerHTML;
  assert.match(svg, /role="img" aria-label="Status: 3 passed, 1 failed"/);
  assert.match(svg, />75%</);
  assert.match(svg, /seg-pass/);
  assert.match(svg, /seg-fail/);
  assert.doesNotMatch(svg, /seg-skip/, "a zero count draws no segment");
  assert.match(nodes.get("donut-legend").innerHTML, /Passed: 3 \(75%\)/);
  assert.match(nodes.get("donut-legend").innerHTML, /Failed: 1 \(25%\)/);
});

test("overview: pending reviews are counted in the nav badge and the attention list, and clear when decided", () => {
  const { handlers, nodes } = dashboardUI();
  assert.equal(nodes.get("nav-review-count").textContent, "");
  assert.match(nodes.get("attention-list").innerHTML, /Nothing needs attention/);
  handlers.event(pendingEvent({ original: "#a", suggested: "#b" }));
  assert.equal(nodes.get("nav-review-count").textContent, "1");
  assert.match(nodes.get("attention-list").innerHTML, /data-view="review">Awaiting review: 1</);
  emit(handlers, "testFail", { name: "x", error: "boom" });
  assert.match(nodes.get("attention-list").innerHTML, /data-view="tests">Failed tests: 1</);
  emit(handlers, "healingApproved", { original: "#a", suggested: "#b" });
  assert.equal(nodes.get("nav-review-count").textContent, "");
});

test("overview: attention rows hold only numbers and fixed words, never event text", () => {
  const { handlers, nodes } = dashboardUI();
  emit(handlers, "testFail", { name: '<img src=x onerror="alert(1)">', error: "<b>x</b>" });
  assert.doesNotMatch(nodes.get("attention-list").innerHTML, /<img|<b>|onerror/);
});

test("navigation: History opens its panel (which loads on toggle) and an attention row opens its view", async () => {
  const { nodes, fetchCalls } = dashboardUI();
  assert.equal(fetchCalls.filter((c) => c.url === "/history").length, 0, "nothing is requested on load");
  assert.notEqual(nodes.get("history-panel").open, true);
  nodes.get("nav-history")._listeners.click[0]();
  assert.equal(nodes.get("history-panel").open, true);
  nodes.get("history-panel").open = false;
  nodes.get("attention-list")._listeners.click[0]({ target: { dataset: { view: "history" } } });
  assert.equal(nodes.get("history-panel").open, true);
  nodes.get("attention-list")._listeners.click[0]({ target: { dataset: {} } });
});

test("feed filters set the filter on the feed", () => {
  const { nodes } = dashboardUI();
  nodes.get("chip-fail")._listeners.click[0]();
  assert.equal(nodes.get("feed").dataset.filter, "fail");
  nodes.get("chip-all")._listeners.click[0]();
  assert.equal(nodes.get("feed").dataset.filter, "all");
});

test("theme: nothing is stored on load; an explicit choice is stored and can be switched back", () => {
  const { nodes, storageWrites } = dashboardUI();
  assert.deepEqual(storageWrites, []);
  assert.equal(nodes.get("theme-toggle").textContent, "Theme: dark");
  nodes.get("theme-toggle")._listeners.click[0]();
  assert.deepEqual(storageWrites, [["falcon_dashboard_theme", "light"]]);
  assert.equal(nodes.get("theme-toggle").textContent, "Theme: light");
  nodes.get("theme-toggle")._listeners.click[0]();
  assert.deepEqual(storageWrites[1], ["falcon_dashboard_theme", "dark"]);
});
