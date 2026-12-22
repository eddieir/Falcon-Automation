// These cases cover the legacy single-token routes; RBAC is enforced by default, so opt out explicitly.
process.env.DASHBOARD_RBAC_MODE = "off";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { io } = require("socket.io-client");
const { once } = require("node:events");
const Dashboard = require("../../src/core/Dashboard");
const Middleware = require("../../src/core/Middleware");
const HealingTrust = require("../../src/core/AIHealer/HealingTrust");
const HealingReport = require("../../src/core/AIHealer/HealingReport");
const FlakinessTracker = require("../../src/core/FlakinessTracker");
const { root } = require("./helpers.cjs");
// Logger.info/.warning write straight to console.log/console.warn (see
// utils/Logger.js) — useful for a human running a file directly, but
// node:test's own TAP-like reporter is also reading this process's stdout
// concurrently, and every Dashboard.start()/emit() call in this file prints
// at least one raw line. This file spins up far more Dashboard instances
// than any other regression file, and under load a raw line can land right
// as the reporter is mid-parse, corrupting it (the exact same class of bug
// already documented and fixed the same way in reporting.check.cjs — "mock
// the noisy side channel" rather than fight the reporter's stdout parsing).
console.log = () => {};
console.warn = () => {};
function setup(t, token) {
  const old = process.env.DASHBOARD_TOKEN;
  if (token === undefined) delete process.env.DASHBOARD_TOKEN;
  else process.env.DASHBOARD_TOKEN = token;
  const d = new Dashboard({ port: 0 });
  t.after(async () => {
    Middleware.setEmitter(null);
    await d.stop();
    if (old === undefined) delete process.env.DASHBOARD_TOKEN;
    else process.env.DASHBOARD_TOKEN = old;
  });
  return d;
}
/**
 * These tests exercise the same process-wide HealingTrust/HealingReport
 * singletons Dashboard.js itself imports (this file, unlike healing.check.cjs,
 * requires the real modules rather than the isolated `load()` helper), so
 * each test that touches them repoints their storage to a fresh temp
 * directory and reloads, then restores the original paths afterward —
 * otherwise a test here could read or write the real project's
 * data/healing_pending.json, or leak state into a later test in this file.
 */
function isolateHealingSingletons(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-dashboard-healing-"));
  const prevPendingPath = HealingTrust.pendingPath;
  const prevDecisionsPath = HealingTrust.decisionsPath;
  const prevReportPath = HealingReport._instance.filePath;
  const prevLogs = HealingReport._instance.logs;
  HealingTrust.pendingPath = path.join(dir, "pending.json");
  HealingTrust.decisionsPath = path.join(dir, "decisions.json");
  HealingTrust._reload();
  HealingReport._instance.filePath = path.join(dir, "healing_logs.json");
  HealingReport._instance.logs = [];
  t.after(async () => {
    await HealingTrust._queue;
    await HealingReport._instance._queue;
    HealingTrust.pendingPath = prevPendingPath;
    HealingTrust.decisionsPath = prevDecisionsPath;
    HealingTrust._reload();
    HealingReport._instance.filePath = prevReportPath;
    HealingReport._instance.logs = prevLogs;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
/** Same rationale as isolateHealingSingletons(), for the Phase 9 FlakinessTracker singleton. */
function isolateFlakinessSingleton(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-dashboard-flakiness-"));
  const prevHistoryPath = FlakinessTracker.historyPath;
  const prevDecisionsPath = FlakinessTracker.decisionsPath;
  FlakinessTracker.historyPath = path.join(dir, "history.json");
  FlakinessTracker.decisionsPath = path.join(dir, "decisions.json");
  FlakinessTracker._reload();
  t.after(async () => {
    await FlakinessTracker._queue;
    FlakinessTracker.historyPath = prevHistoryPath;
    FlakinessTracker.decisionsPath = prevDecisionsPath;
    FlakinessTracker._reload();
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
function httpJSON(port, method, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "localhost", port, path: urlPath, method, headers, timeout: 3000 },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          let parsed;
          try {
            parsed = raw ? JSON.parse(raw) : undefined;
          } catch {
            parsed = raw;
          }
          resolve({ statusCode: res.statusCode, body: parsed });
        });
      },
    );
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    if (body !== undefined) {
      const payload = typeof body === "string" ? body : JSON.stringify(body);
      req.setHeader("Content-Type", "application/json");
      req.setHeader("Content-Length", Buffer.byteLength(payload));
      req.end(payload);
    } else {
      req.end();
    }
  });
}
test("authorization rejects equal character length but unequal UTF-8 byte length", (t) => {
  const d = setup(t, "aa");
  assert.equal(d._isAuthorized("éé"), false);
  assert.equal(d._isAuthorized({}), false);
  assert.equal(d._isAuthorized("aa"), true);
});
test("dashboard URL round-trips reserved token characters", (t) => {
  const d = setup(t, "a&b#c +");
  assert.equal(new URL(d.url).searchParams.get("token"), "a&b#c +");
});
test("real websocket replays history and streams subsequent events", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();
  d.emit("testPass", { name: "first" });
  const socket = io(`http://localhost:${d.port}`, {
    autoConnect: false,
    auth: { token: "fixture-token" },
    reconnection: false,
  });
  t.after(() => socket.close());
  const replay = once(socket, "replay");
  socket.connect();
  assert.equal((await replay)[0][0].payload.name, "first");
  const event = once(socket, "event");
  d.emit("testFail", { name: "second" });
  assert.equal((await event)[0].name, "testFail");
  socket.close();
});
test("dashboard stop disconnects active websocket clients and detaches emitter", async (t) => {
  const d = setup(t);
  await d.start();
  const socket = io(`http://localhost:${d.port}`, {
    transports: ["websocket"],
    reconnection: false,
  });
  t.after(() => socket.close());
  await once(socket, "connect");
  let timer;
  try {
    await Promise.race([
      d.stop(),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(Error("stop did not close connected socket")),
          1000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    socket.close();
  }
  assert.equal(Middleware._emitter, null);
});
test("socket rate limiter resets after window and isolates IP addresses", (t) => {
  const d = setup(t);
  for (let i = 0; i < 120; i++)
    assert.equal(d._isSocketRateLimited("one"), false);
  assert.equal(d._isSocketRateLimited("one"), true);
  assert.equal(d._isSocketRateLimited("two"), false);
  d._socketConnectAttempts.set("one", [Date.now() - 61000]);
  assert.equal(d._isSocketRateLimited("one"), false);
});
test("middleware lifecycle emits typed payloads", async () => {
  const events = [];
  Middleware.setEmitter((...args) => events.push(args));
  try {
    await Middleware.beforeTest("fixture");
    await Middleware.afterTest("fixture");
    assert.deepEqual(
      events.map((e) => e[0]),
      ["testStart", "testEnd"],
    );
    assert.equal(events[0][1].testName, "fixture");
  } finally {
    Middleware.setEmitter(null);
  }
});
test("middleware sends remote events with authentication", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();
  Middleware.setEmitter(null);
  const old = process.env.DASHBOARD_URL;
  process.env.DASHBOARD_URL = `http://localhost:${d.port}`;
  t.after(() => {
    if (old === undefined) delete process.env.DASHBOARD_URL;
    else process.env.DASHBOARD_URL = old;
  });
  Middleware.emit("testPass", { name: "remote" });
  const deadline = Date.now() + 2000;
  while (!d._events.length && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(d._events[0]?.payload.name, "remote");
});

// ── Phase 8: healing trust HTTP surface (real Dashboard, real HealingTrust) ──

test("healing trust: full HTTP round trip — pending, approve, and it disappears from pending", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  HealingTrust.recordPending({ original: "#old", suggested: "#new", description: "Save" });

  const before = await httpJSON(d.port, "GET", "/healing/pending", auth);
  assert.equal(before.statusCode, 200);
  assert.equal(before.body.length, 1);
  assert.equal(before.body[0].original, "#old");

  const approve = await httpJSON(d.port, "POST", "/healing/approve", auth, { reason: "test", original: "#old", suggested: "#new" });
  assert.equal(approve.statusCode, 200);
  assert.equal(approve.body.decision, "approved");

  const after = await httpJSON(d.port, "GET", "/healing/pending", auth);
  assert.equal(after.statusCode, 200);
  assert.deepEqual(after.body, []);
});

test("healing trust: rejecting over HTTP discards the fix and it never reaches LocatorStore", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };
  const LocatorStore = require("../../src/core/AIHealer/LocatorStore");
  const before = LocatorStore.getAlternatives("#reject-me").length;

  HealingTrust.recordPending({ original: "#reject-me", suggested: "#nope" });
  const reject = await httpJSON(d.port, "POST", "/healing/reject", auth, { original: "#reject-me", reason: "wrong element" });
  assert.equal(reject.statusCode, 200);
  assert.equal(reject.body.decision, "rejected");
  assert.equal(LocatorStore.getAlternatives("#reject-me").length, before);
});

test("healing trust: GET /healing/trend reflects HealingReport.summary() over HTTP", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  HealingReport.log({ original: "#x", resolved: "#x2", tier: "LLM", trust: "pending" });
  HealingReport.log({ original: "#x", resolved: "#x3", tier: "LLM", trust: "pending" });
  await HealingReport._instance._queue;

  const trend = await httpJSON(d.port, "GET", "/healing/trend", auth);
  assert.equal(trend.statusCode, 200);
  assert.equal(trend.body.length, 1);
  assert.equal(trend.body[0].original, "#x");
  assert.equal(trend.body[0].occurrences, 2);
});

test("healing trust: approving/rejecting a selector with no pending entry returns 404, not a silent success", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  const approve = await httpJSON(d.port, "POST", "/healing/approve", auth, { reason: "test", original: "#never-existed" });
  assert.equal(approve.statusCode, 404);
  const reject = await httpJSON(d.port, "POST", "/healing/reject", auth, { original: "#never-existed", reason: "wrong element" });
  assert.equal(reject.statusCode, 404);
});

test("healing trust: POST /healing/approve with a non-string or missing `original` is rejected, not crashed on", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  for (const body of [{}, { original: 42 }, { original: null }, { original: ["#a"] }, { original: { nested: true } }]) {
    const res = await httpJSON(d.port, "POST", "/healing/approve", auth, body);
    assert.equal(res.statusCode, 404, `expected 404 for body ${JSON.stringify(body)}, got ${res.statusCode}`);
  }
});

test("healing trust: malformed JSON body on POST /healing/approve does not crash the server", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();

  const res = await httpJSON(d.port, "POST", "/healing/approve", { "X-Dashboard-Token": "fixture-token" }, "{not valid json");
  assert.equal(res.statusCode, 400);

  // The server must still be alive and answering correctly afterward.
  const stillAlive = await httpJSON(d.port, "GET", "/healing/pending", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(stillAlive.statusCode, 200);
});

test("healing trust: approving a selector whose name collides with Object.prototype keys works over HTTP too", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  HealingTrust.recordPending({ original: "__proto__", suggested: "#fix" });
  HealingTrust.recordPending({ original: "constructor", suggested: "#fix2" });

  const pending = await httpJSON(d.port, "GET", "/healing/pending", auth);
  assert.equal(pending.body.length, 2);

  const approve = await httpJSON(d.port, "POST", "/healing/approve", auth, { reason: "test", original: "__proto__", suggested: "#fix" });
  assert.equal(approve.statusCode, 200);
  assert.equal(approve.body.decision, "approved");

  const after = await httpJSON(d.port, "GET", "/healing/pending", auth);
  assert.equal(after.body.length, 1);
  assert.equal(after.body[0].original, "constructor");
});

test("healing trust: an approve/reject/pending/trend event over HTTP is broadcast live to a connected socket", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };
  const socket = io(`http://localhost:${d.port}`, {
    autoConnect: false,
    auth: { token: "fixture-token" },
    reconnection: false,
  });
  t.after(() => socket.close());
  // Register both listeners before connecting — on localhost, "connect" and
  // the server's "replay" push can arrive in the same read event, so
  // awaiting them sequentially risks missing "replay" if it's dispatched
  // before the second once() call gets registered (same race the
  // pre-existing "real websocket replays history" test above avoids the
  // same way).
  const connected = once(socket, "connect");
  const replayed = once(socket, "replay");
  socket.connect();
  await connected;
  await replayed;

  const pending = once(socket, "event");
  HealingTrust.recordPending({ original: "#live", suggested: "#live-fix" });
  const [pendingEvt] = await pending;
  assert.equal(pendingEvt.name, "healingPending");
  assert.equal(pendingEvt.payload.original, "#live");

  const approved = once(socket, "event");
  const approve = await httpJSON(d.port, "POST", "/healing/approve", auth, { reason: "test", original: "#live", suggested: "#live-fix" });
  assert.equal(approve.statusCode, 200);
  const [approvedEvt] = await approved;
  assert.equal(approvedEvt.name, "healingApproved");
  assert.equal(approvedEvt.payload.original, "#live");
});

test("healing trust: unauthenticated requests never reach HealingTrust (no side effects on 401)", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();

  HealingTrust.recordPending({ original: "#protected", suggested: "#fix" });
  const res = await httpJSON(d.port, "POST", "/healing/approve", {}, { reason: "test", original: "#protected" });
  assert.equal(res.statusCode, 401);
  // Still pending — the unauthenticated request must not have been processed.
  assert.equal(HealingTrust.list().length, 1);
  assert.equal(HealingTrust.list()[0].original, "#protected");
});

// ── Phase 9: flakiness HTTP surface (real Dashboard, real FlakinessTracker) ──

test("flakiness: GET /flakiness/scenarios reflects real tracked scenarios, with classification filtering", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#stable", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#stable", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#stable", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "failed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });

  const all = await httpJSON(d.port, "GET", "/flakiness/scenarios", auth);
  assert.equal(all.statusCode, 200);
  assert.equal(all.body.length, 2);

  const flakyOnly = await httpJSON(d.port, "GET", "/flakiness/scenarios?classification=flaky", auth);
  assert.equal(flakyOnly.body.length, 1);
  assert.equal(flakyOnly.body[0].locator, "#flaky");
});

test("flakiness: full HTTP round trip — quarantine, then unquarantine, over real HTTP", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };
  const key = FlakinessTracker.keyFor({ url: "https://x.com", action: "click", locator: "#flaky" });

  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "failed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });

  const quarantine = await httpJSON(d.port, "POST", "/flakiness/quarantine", auth, { key });
  assert.equal(quarantine.statusCode, 200);
  assert.equal(quarantine.body.quarantined, true);
  assert.equal(FlakinessTracker.isQuarantined(key), true);

  const unquarantine = await httpJSON(d.port, "POST", "/flakiness/unquarantine", auth, { key });
  assert.equal(unquarantine.statusCode, 200);
  assert.equal(unquarantine.body.quarantined, false);
  assert.equal(FlakinessTracker.isQuarantined(key), false);
});

test("flakiness: quarantining/unquarantining an unknown key returns 404, not a silent success", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  const quarantine = await httpJSON(d.port, "POST", "/flakiness/quarantine", auth, { key: "https://never.example.com::click::#nope" });
  assert.equal(quarantine.statusCode, 404);

  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#never-quarantined", status: "passed" });
  const key = FlakinessTracker.keyFor({ url: "https://x.com", action: "click", locator: "#never-quarantined" });
  const unquarantine = await httpJSON(d.port, "POST", "/flakiness/unquarantine", auth, { key });
  assert.equal(unquarantine.statusCode, 404);
});

test("flakiness: quarantining a scenario that has never passed is refused with 409, and it stays red", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };
  const key = FlakinessTracker.keyFor({ url: "https://x.com", action: "click", locator: "#broken" });

  for (let i = 0; i < 3; i++) {
    FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#broken", status: "failed" });
  }

  const res = await httpJSON(d.port, "POST", "/flakiness/quarantine", auth, { key });
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /never passed/);
  assert.equal(res.body.classification, "broken");
  assert.equal(FlakinessTracker.isQuarantined(key), false);
});

test("flakiness: POST with a non-string or missing `key` is rejected, not crashed on", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  for (const body of [{}, { key: 42 }, { key: null }, { key: ["x"] }, { key: { nested: true } }]) {
    const res = await httpJSON(d.port, "POST", "/flakiness/quarantine", auth, body);
    assert.equal(res.statusCode, 404, `expected 404 for body ${JSON.stringify(body)}, got ${res.statusCode}`);
  }
});

test("flakiness: unauthenticated requests are rejected and never reach FlakinessTracker", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();

  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "failed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });
  const key = FlakinessTracker.keyFor({ url: "https://x.com", action: "click", locator: "#flaky" });

  const scenarios = await httpJSON(d.port, "GET", "/flakiness/scenarios");
  assert.equal(scenarios.statusCode, 401);
  const quarantine = await httpJSON(d.port, "POST", "/flakiness/quarantine", {}, { key });
  assert.equal(quarantine.statusCode, 401);
  assert.equal(FlakinessTracker.isQuarantined(key), false);
});

test("flakiness: a live end-to-end 'flakyDetected' broadcast reaches a connected socket", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const socket = io(`http://localhost:${d.port}`, {
    autoConnect: false,
    auth: { token: "fixture-token" },
    reconnection: false,
  });
  t.after(() => socket.close());
  const connected = once(socket, "connect");
  const replayed = once(socket, "replay");
  socket.connect();
  await connected;
  await replayed;

  const flaky = once(socket, "event");
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "failed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#flaky", status: "passed" });
  const [event] = await flaky;
  assert.equal(event.name, "flakyDetected");
  assert.equal(event.payload.locator, "#flaky");
});

// ── Phase 10: whole-app coverage HTTP surface (real Dashboard, real sweep events) ──

/** The pageComplete payload SiteSweep emits, as specified in docs/governance/PHASE-PLANS.md. */
function pageComplete(url, summary = {}) {
  return { url, summary: { status: "tested", scenariosGenerated: 3, scenariosDeduplicated: 1, durationMs: 120, ...summary } };
}

test("coverage: GET /coverage folds pageStart/pageComplete into a real aggregate over HTTP", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  d.emit("pageStart", { url: "https://x.com/", index: 1, total: 4 });
  d.emit("pageComplete", pageComplete("https://x.com/", {
    results: [{ status: "passed" }, { status: "passed" }, { status: "failed" }, { status: "deduped" }],
  }));
  d.emit("pageStart", { url: "https://x.com/about", index: 2, total: 4 });

  const res = await httpJSON(d.port, "GET", "/coverage", auth);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.entryUrl, "https://x.com/");
  assert.equal(res.body.currentUrl, "https://x.com/about");
  // pagesDiscovered comes from the sweep's announced total, not from how many
  // pages happen to have reported yet.
  assert.equal(res.body.coverage.pagesDiscovered, 4);
  assert.equal(res.body.coverage.pagesTested, 1);
  assert.equal(res.body.coverage.pagesInProgress, 1);
  assert.equal(res.body.coverage.scenariosGenerated, 3);
  assert.equal(res.body.coverage.scenariosDeduplicated, 1);

  const entry = res.body.pages.find((p) => p.url === "https://x.com/");
  assert.equal(entry.passed, 2);
  assert.equal(entry.failed, 1);
  assert.equal(entry.deduped, 1);
});

test("coverage: a page reporting start then complete updates in place rather than duplicating", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();

  d.emit("pageStart", { url: "https://x.com/dup", index: 1, total: 1 });
  d.emit("pageComplete", pageComplete("https://x.com/dup", { passed: 1, failed: 0 }));

  const res = await httpJSON(d.port, "GET", "/coverage", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(res.body.pages.length, 1);
  assert.equal(res.body.pages[0].status, "tested");
  assert.equal(res.body.pages[0].index, 1); // the pageStart field survived the merge
});

test("coverage: skipped and unreachable pages are reported with their reasons, not silently dropped", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();

  d.emit("pageStart", { url: "https://x.com/", index: 1, total: 3 });
  d.emit("pageComplete", pageComplete("https://x.com/", { passed: 2 }));
  d.emit("pageComplete", { url: "https://x.com/dead", summary: { status: "unreachable", reason: "net::ERR_ABORTED" } });
  d.emit("sweepComplete", {
    entryUrl: "https://x.com/",
    pages: [{ url: "https://x.com/deep", status: "skipped", reason: "max-pages" }],
    coverage: { pagesDiscovered: 12, budgetExhausted: true },
  });

  const res = await httpJSON(d.port, "GET", "/coverage", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(res.body.coverage.pagesDiscovered, 12);
  assert.equal(res.body.coverage.pagesTested, 1);
  assert.equal(res.body.coverage.pagesSkipped, 1);
  assert.equal(res.body.coverage.pagesUnreachable, 1);
  assert.equal(res.body.coverage.budgetExhausted, true);
  assert.equal(res.body.pages.find((p) => p.url === "https://x.com/deep").reason, "max-pages");
  assert.equal(res.body.pages.find((p) => p.url === "https://x.com/dead").reason, "net::ERR_ABORTED");
});

test("coverage: a second sweep starting at index 1 replaces the previous run's pages", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();

  d.emit("pageStart", { url: "https://old.com/", index: 1, total: 1 });
  d.emit("pageComplete", pageComplete("https://old.com/", { passed: 1 }));
  d.emit("pageStart", { url: "https://new.com/", index: 1, total: 2 });

  const res = await httpJSON(d.port, "GET", "/coverage", { "X-Dashboard-Token": "fixture-token" });
  assert.deepEqual(res.body.pages.map((p) => p.url), ["https://new.com/"]);
  assert.equal(res.body.entryUrl, "https://new.com/");
  assert.equal(res.body.coverage.pagesTested, 0);
});

test("coverage: malformed sweep payloads never break the event stream they arrive on", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();

  for (const payload of [undefined, null, "nope", 42, { url: 7 }, { url: "https://x.com/", summary: "nope" }, { url: "https://x.com/", summary: { results: "nope" } }]) {
    assert.doesNotThrow(() => d.emit("pageComplete", payload));
    assert.doesNotThrow(() => d.emit("pageStart", payload));
    assert.doesNotThrow(() => d.emit("sweepComplete", payload));
  }
  // Every one of those still landed in the feed, and a normal event after them works.
  d.emit("testPass", { name: "after" });
  assert.equal(d._events.at(-1).payload.name, "after");
  const res = await httpJSON(d.port, "GET", "/coverage", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(res.statusCode, 200);
});

test("coverage: unauthenticated GET /coverage is rejected and leaks no discovered URLs", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();

  d.emit("pageStart", { url: "https://internal.example.com/admin", index: 1, total: 1 });
  const res = await httpJSON(d.port, "GET", "/coverage");
  assert.equal(res.statusCode, 401);
  assert.doesNotMatch(JSON.stringify(res.body), /internal\.example\.com/);

  const authed = await httpJSON(d.port, "GET", "/coverage", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(authed.statusCode, 200);
  assert.equal(authed.body.pages.length, 1);
});

test("coverage: POST /emit from a separate process feeds the coverage aggregate too", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  const emitted = await httpJSON(d.port, "POST", "/emit", auth, {
    name: "pageStart",
    payload: { url: "https://remote.example.com/", index: 1, total: 2 },
  });
  assert.equal(emitted.statusCode, 204);

  const res = await httpJSON(d.port, "GET", "/coverage", auth);
  assert.equal(res.body.coverage.pagesDiscovered, 2);
  assert.equal(res.body.currentUrl, "https://remote.example.com/");
});

test("coverage: pageStart/pageComplete are broadcast live to a connected socket", async (t) => {
  const d = setup(t, "fixture-token");
  await d.start();
  const socket = io(`http://localhost:${d.port}`, {
    autoConnect: false,
    auth: { token: "fixture-token" },
    reconnection: false,
  });
  t.after(() => socket.close());
  const connected = once(socket, "connect");
  const replayed = once(socket, "replay");
  socket.connect();
  await connected;
  await replayed;

  const started = once(socket, "event");
  d.emit("pageStart", { url: "https://x.com/live", index: 1, total: 3 });
  const [startEvt] = await started;
  assert.equal(startEvt.name, "pageStart");
  assert.equal(startEvt.payload.total, 3);

  const completed = once(socket, "event");
  d.emit("pageComplete", pageComplete("https://x.com/live", { passed: 1 }));
  const [completeEvt] = await completed;
  assert.equal(completeEvt.name, "pageComplete");
  assert.equal(completeEvt.payload.summary.status, "tested");
});

// ── Phase 13 — "decisions can't rot": the three new staleness/rehab routes ──
//
// Same auth gate and rate limiter as every other route above; the only new
// thing worth proving per route is: 401 with zero side effects, a correct
// authenticated payload, that nothing here can be reached with a mutating
// verb, and that an invalid setting answers 500 (naming the setting) rather
// than crashing the whole process.

function withEnv(t, vars) {
  const previous = {};
  for (const key of Object.keys(vars)) previous[key] = process.env[key];
  Object.assign(process.env, vars);
  t.after(() => {
    for (const key of Object.keys(vars)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
}

test("GET /healing/pending/stale: 401 unauthenticated, 200 with the staleness split when authenticated", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();

  const oldFirstSeen = new Date(Date.now() - 30 * 86400000).toISOString();
  HealingTrust.recordPending({ original: "#stale-h", suggested: "#fix" });
  HealingTrust.pending["#stale-h"].firstSeen = oldFirstSeen;

  const unauth = await httpJSON(d.port, "GET", "/healing/pending/stale");
  assert.equal(unauth.statusCode, 401);
  assert.equal(Object.keys(HealingTrust.pending).length, 1, "an unauthenticated read must not mutate anything");

  const auth = await httpJSON(d.port, "GET", "/healing/pending/stale", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(auth.statusCode, 200);
  assert.equal(auth.body.thresholdDays, 14);
  assert.equal(auth.body.stale.length, 1);
  assert.equal(auth.body.stale[0].original, "#stale-h");
});

test("GET /flakiness/unreviewed/stale: 401 unauthenticated, 200 with the staleness split when authenticated", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();

  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#stale-f", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#stale-f", status: "failed" });
  const entry = FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#stale-f", status: "passed" });
  assert.equal(entry.classification, "flaky");
  entry.flakySince = new Date(Date.now() - 30 * 86400000).toISOString();
  FlakinessTracker._setScenario(entry.key, entry);

  const unauth = await httpJSON(d.port, "GET", "/flakiness/unreviewed/stale");
  assert.equal(unauth.statusCode, 401);

  const auth = await httpJSON(d.port, "GET", "/flakiness/unreviewed/stale", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(auth.statusCode, 200);
  assert.equal(auth.body.thresholdDays, 14);
  assert.equal(auth.body.stale.length, 1);
  assert.equal(auth.body.stale[0].key, entry.key);
});

test("GET /flakiness/rehabilitation: 401 unauthenticated with zero side effects, 200 with candidates when authenticated, and a POST is refused without mutating state", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#rehab", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#rehab", status: "failed" });
  FlakinessTracker.quarantine("https://x.com::click::#rehab", { by: "test" });
  for (let i = 0; i < 5; i++) {
    FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#rehab", status: "passed" });
  }
  await FlakinessTracker._queue;
  const beforeState = fs.readFileSync(FlakinessTracker.historyPath, "utf8");

  const unauth = await httpJSON(d.port, "GET", "/flakiness/rehabilitation");
  assert.equal(unauth.statusCode, 401);

  const res = await httpJSON(d.port, "GET", "/flakiness/rehabilitation", auth);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].key, "https://x.com::click::#rehab");
  assert.equal(res.body[0].allPassedInWindow, true);

  // Express 404s an unregistered verb on a registered path — either way, the
  // point is that nothing about this route can mutate tracked state.
  const posted = await httpJSON(d.port, "POST", "/flakiness/rehabilitation", auth, { key: "https://x.com::click::#rehab" });
  assert.equal(posted.statusCode, 404);
  await FlakinessTracker._queue;
  assert.equal(fs.readFileSync(FlakinessTracker.historyPath, "utf8"), beforeState);
});

test("GET /healing/pending/stale with an invalid HEALING_PENDING_STALE_DAYS returns 500 naming the setting, not a crash", async (t) => {
  isolateHealingSingletons(t);
  withEnv(t, { HEALING_PENDING_STALE_DAYS: "not-a-number" });
  const d = setup(t, "fixture-token");
  await d.start();

  const res = await httpJSON(d.port, "GET", "/healing/pending/stale", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.setting, "HEALING_PENDING_STALE_DAYS");
  assert.match(res.body.error, /HEALING_PENDING_STALE_DAYS/);

  // The process/server itself must have survived — prove it by making a
  // normal, valid request right after.
  const stillUp = await httpJSON(d.port, "GET", "/coverage", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(stillUp.statusCode, 200);
});

test("GET /flakiness/scenarios: rehabilitationCandidate is an additive field, existing fields untouched", async (t) => {
  isolateFlakinessSingleton(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };

  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#plain", status: "passed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#plain", status: "failed" });
  FlakinessTracker.record({ url: "https://x.com", action: "click", locator: "#plain", status: "passed" });

  const res = await httpJSON(d.port, "GET", "/flakiness/scenarios", auth);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.length, 1);
  assert.equal(res.body[0].key, "https://x.com::click::#plain");
  assert.equal(res.body[0].rehabilitationCandidate, false);
  assert.equal(res.body[0].classification, "flaky");
});

test("GET /flakiness/scenarios with an invalid REHAB_CANDIDATE_WINDOW returns 500 naming the setting", async (t) => {
  isolateFlakinessSingleton(t);
  withEnv(t, { REHAB_CANDIDATE_WINDOW: "0" });
  const d = setup(t, "fixture-token");
  await d.start();

  const res = await httpJSON(d.port, "GET", "/flakiness/scenarios", { "X-Dashboard-Token": "fixture-token" });
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.setting, "REHAB_CANDIDATE_WINDOW");
});

// ── Phase 13 — dashboard UI escaping for the new pending fields (XSS) ──
//
// Mirrors how tests/regression/dashboard-ui.check.cjs exercises the shipped
// client script in a minimal fake DOM: loads the real <script> from
// src/dashboard/index.html into a fresh V8 context so this proves the actual
// production JavaScript escapes untrusted text, not a reimplementation of it.

test("dashboard UI: a pending entry's previouslyRejected.lastRejectedBy renders escaped, never as markup", () => {
  const vm = require("node:vm");
  const html = fs.readFileSync(path.join(root, "src/dashboard/index.html"), "utf8");
  const source = html.match(/<script>\s*([\s\S]*?)<\/script>/i)[1];

  const nodes = new Map();
  const rows = [];
  const makeNode = () => ({
    textContent: "",
    style: {},
    classList: { add() {}, remove() {} },
    dataset: {},
    disabled: false,
    innerHTML: "",
    children: [],
    _listeners: {},
    remove() {},
    addEventListener(evt, fn) {
      (this._listeners[evt] ||= []).push(fn);
    },
    prepend(row) {
      rows.unshift(row);
    },
    replaceChildren(...kids) {
      rows.length = 0;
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

  const handlers = {};
  vm.runInNewContext(source, {
    document,
    io: () => ({ on: (name, fn) => (handlers[name] = fn) }),
    setInterval() {},
    URL,
    URLSearchParams,
    location: { search: "", href: "http://localhost/" },
    localStorage: { getItem: () => null, setItem() {} },
    history: { replaceState() {} },
    fetch: async () => ({ ok: true, json: async () => [] }),
    alert() {},
  });

  handlers.event({
    name: "healingPending",
    payload: {
      original: "#old",
      suggested: "#new",
      description: "Save",
      occurrences: 1,
      tier3Invocations: 1,
      lastSeen: new Date().toISOString(),
      previouslyRejected: {
        count: 1,
        lastRejectedAt: "2024-01-01T00:00:00.000Z",
        lastRejectedBy: "<img src=x onerror=alert(1)>",
      },
    },
    timestamp: Date.now(),
  });

  const html2 = nodes.get("healing-pending-list").children[0].innerHTML;
  assert.ok(!html2.includes("<img"));
  assert.match(html2, /&lt;img/);
  assert.match(html2, /previously rejected/);
});

test("healingStage: /emit accepts, sanitises and echoes only known fields; locatorDecision is not HTTP-emittable", async (t) => {
  const d = setup(t);
  await d.start();
  const post = (payload, name = "healingStage") => new Promise((resolve, reject) => {
    const body = JSON.stringify({ name, payload });
    const r = http.request({ host: "127.0.0.1", port: d.port, path: "/emit", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    r.on("error", reject); r.end(body);
  });
  const xss = "<img src=x onerror=alert(1)>\u0000\u001b[31m";
  assert.equal(await post({ stage: "candidate_selected", original: xss, resolved: "#b", score: 0.9, margin: 0.2, attempts: 2, timeoutMs: 500, reasons: ["a", "b"], evil: "x", __proto__x: 1 }), 204);
  const ev = d._events.filter((e) => e.name === "healingStage").pop();
  assert.equal(ev.payload.original, "<img src=x onerror=alert(1)>[31m");
  assert.equal(typeof ev.payload.original, "string");
  assert.equal(ev.payload.evil, undefined);
  assert.deepEqual(ev.payload.reasons, ["a", "b"]);
  const before = d._events.length;
  assert.equal(await post({ stage: "bogus" }), 400);
  assert.equal(await post({ original: "#a" }), 400);
  assert.equal(await post({ stage: "original_failed", original: "x".repeat(301) }), 400);
  assert.equal(await post({ stage: "original_failed", score: "1" }), 400);
  assert.equal(await post({ stage: "original_failed", score: null }), 400);
  assert.equal(await post({ stage: "original_failed", reasons: "nope" }), 400);
  assert.equal(await post({ stage: "original_failed", reasons: new Array(9).fill("r") }), 400);
  assert.equal(await post({ stage: "original_failed", reasons: ["x".repeat(121)] }), 400);
  assert.equal(await post([]), 400);
  assert.equal(await post({ kind: "approve" }, "locatorDecision"), 400);
  assert.equal(d._events.length, before);
  d.emit("healingStage", { stage: "nope" });
  d.emit("healingStage", { stage: "proposal_pending", via: "a\u0007b", extra: 1 });
  assert.equal(d._events.length, before + 1);
  assert.deepEqual(d._events.at(-1).payload, { stage: "proposal_pending", via: "ab" });
});

test("locatorDecision is emitted in-process after a real /locator/approve", async (t) => {
  const LocatorIdentity = require("../../src/core/locator/LocatorIdentity");
  const ElementSignature = require("../../src/core/locator/ElementSignature");
  const LocatorMemory = require("../../src/core/locator/LocatorMemory");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "falcon-dash-ld-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const locatorMemory = new LocatorMemory({ memoryPath: path.join(dir, "lm.json"), env: { FALCON_LOCATOR_SALT: "ld-salt" } });
  const old = process.env.DASHBOARD_TOKEN;
  delete process.env.DASHBOARD_TOKEN;
  const d = new Dashboard({ port: 0, locatorMemory });
  t.after(async () => { Middleware.setEmitter(null); await d.stop(); if (old !== undefined) process.env.DASHBOARD_TOKEN = old; });
  await d.start();
  const identity = LocatorIdentity.buildIdentity({ url: "https://example.com/checkout", action: "click", originalSelector: "#submit", env: {} });
  assert.equal(identity.status, "built");
  const identObj = identity.identity;
  locatorMemory.recordPendingCandidate(identObj, {
    selector: "[data-testid=submit-btn]",
    signature: ElementSignature.capture({ tagName: "button", role: "button", accessibleName: "Submit", attributes: { id: "Submit", "data-testid": "Submit-btn" }, structuralPath: ["form", "div", "button"], ownText: "Submit", boundingBoxBucket: "bottom-right:small" }, { salt: "ld-salt" }),
    contributions: { attribute: 0.4, accessibleName: 0.2, structural: 0.1, text: 0.05, boundingBox: 0.02, rawTotal: 0.77 },
    total: 0.77,
  });
  await locatorMemory._queue;
  const key = LocatorIdentity.serialiseIdentity(identObj);
  const entry = locatorMemory.getEntry(key);
  assert.ok(entry?.pendingCandidate, "fixture must seed a pending candidate");
  const body = JSON.stringify({ key, proposalId: entry.pendingCandidate.proposalId });
  const status = await new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: d.port, path: "/locator/approve", method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
    r.on("error", reject); r.end(body);
  });
  assert.equal(status, 200);
  const ev = d._events.filter((e) => e.name === "locatorDecision").pop();
  assert.ok(ev, "locatorDecision must be emitted");
  assert.deepEqual(ev.payload, {
    kind: "approve", original: "#submit", resolved: "[data-testid=submit-btn]", action: "click", pathname: "/checkout", status: "trusted",
    // Issue #92 — every locator decision now carries the resolved actor.
    // DASHBOARD_TOKEN is unset here (RBAC mode is "off" by default), so the
    // actor is the legacy literal "dashboard" with no role attached.
    actor: "dashboard", actorRole: null,
  });
});

test("healing trust: with FALCON_REVIEW_BULK_LIMIT=1/60 the second POST /healing/approve is 429 and the entry stays pending", async (t) => {
  isolateHealingSingletons(t);
  const prev = process.env.FALCON_REVIEW_BULK_LIMIT;
  process.env.FALCON_REVIEW_BULK_LIMIT = "1/60";
  t.after(() => { if (prev === undefined) delete process.env.FALCON_REVIEW_BULK_LIMIT; else process.env.FALCON_REVIEW_BULK_LIMIT = prev; });
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };
  HealingTrust.recordPending({ original: "#a", suggested: "#a2", description: "A" });
  HealingTrust.recordPending({ original: "#b", suggested: "#b2", description: "B" });

  const first = await httpJSON(d.port, "POST", "/healing/approve", auth, { reason: "test", original: "#a", suggested: "#a2" });
  assert.equal(first.statusCode, 200);
  const second = await httpJSON(d.port, "POST", "/healing/approve", auth, { reason: "test", original: "#b", suggested: "#b2" });
  assert.equal(second.statusCode, 429);
  const pending = await httpJSON(d.port, "GET", "/healing/pending", auth);
  assert.deepEqual(pending.body.map((p) => p.original), ["#b"]);
});

test("approving an expired Tier 3 proposal returns 409 and leaves it pending", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, undefined);
  await d.start();
  HealingTrust.recordPending({ original: "#a", suggested: "#b" }).firstSeen = "2000-01-01T00:00:00.000Z";
  const res = await httpJSON(d.port, "POST", "/healing/approve", {}, { reason: "test", original: "#a", suggested: "#b" });
  assert.equal(res.statusCode, 409);
  assert.equal(HealingTrust.list().length, 1);
});

test("reject without a reason gets 400, and opening evidence is recorded for a pending entry only", async (t) => {
  isolateHealingSingletons(t);
  const d = setup(t, "fixture-token");
  await d.start();
  const auth = { "X-Dashboard-Token": "fixture-token" };
  HealingTrust.recordPending({ original: "#why", suggested: "#because" });
  for (const route of ["/healing/reject", "/locator/reject"]) {
    const res = await httpJSON(d.port, "POST", route, auth, { original: "#why", key: "any", proposalId: "any" });
    assert.equal(res.statusCode, 400, route);
  }
  const open = (body, headers = auth) => httpJSON(d.port, "POST", "/review/open", headers, body);
  assert.equal((await open({ kind: "healing", original: "#why" })).statusCode, 200);
  assert.equal((await open({ kind: "healing", original: "#absent" })).statusCode, 404);
  assert.equal((await open({ kind: "other" })).statusCode, 400);
  assert.equal((await open({ kind: "healing", original: "#why" }, {})).statusCode, 401);
  await HealingTrust._queue;
});
