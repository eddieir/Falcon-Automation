const { test } = require("node:test");
const assert = require("node:assert/strict");
const Policy = require("../../src/core/InteractionPolicy");

const btn = (text, extra = {}) => ({ kind: "button", text, ...extra });

test("default mode is safe and unrestricted must be asked for", () => {
  assert.deepEqual(Policy.resolve([], {}), { ok: true, mode: "safe", allow: [] });
  assert.equal(Policy.resolve(["--interaction=unrestricted"], {}).mode, "unrestricted");
  assert.equal(Policy.resolve([], { FALCON_INTERACTION: "read-only" }).mode, "read-only");
});

test("invalid, duplicate and contradictory options are refused", () => {
  assert.equal(Policy.resolve(["--interaction=yolo"], {}).ok, false);
  assert.equal(Policy.resolve(["--interaction=safe", "--interaction=read-only"], {}).ok, false);
  assert.equal(Policy.resolve(["--interaction=allowlist"], {}).ok, false);
  assert.equal(Policy.resolve(["--interaction=read-only", "--allow-action=delete"], {}).ok, false);
  assert.equal(Policy.resolve(["--allow-action="], {}).ok, false);
});

test("safe mode skips destructive-looking buttons and links", () => {
  for (const text of ["Delete account", "Remove item", "Pay now", "Purchase", "Submit", "Log out", "Logout", "Sign out", "Place order", "Confirm", "Cancel subscription", "Transfer funds", "Send message", "Reset password", "btnDelete"]) {
    const v = Policy.evaluate(btn(text), { mode: "safe", allow: [] });
    assert.equal(v.allowed, false, `${text} should be skipped`);
    assert.match(v.reason, /^safe:/);
  }
  assert.equal(Policy.evaluate({ kind: "link", text: "Account", href: "/logout" }, { mode: "safe", allow: [] }).allowed, false);
  assert.equal(Policy.evaluate({ kind: "link", text: "Go", href: "/api/delete-account" }, { mode: "safe", allow: [] }).allowed, false);
});

test("safe mode still presses ordinary controls and form submits are never pressed", () => {
  for (const text of ["Products", "Refresh list", "Next", "Open details", "Filters"]) {
    assert.equal(Policy.evaluate(btn(text), { mode: "safe", allow: [] }).allowed, true, text);
  }
  const submit = Policy.evaluate(btn("Continue", { submit: true }), { mode: "safe", allow: [] });
  assert.equal(submit.allowed, false);
  assert.match(submit.reason, /form submit/);
});

test("--allow-action opts a specific control back in", () => {
  assert.equal(Policy.evaluate(btn("Delete draft"), { mode: "safe", allow: ["delete draft"] }).allowed, true);
  assert.equal(Policy.evaluate(btn("Delete account"), { mode: "safe", allow: ["delete draft"] }).allowed, false);
  assert.equal(Policy.evaluate(btn("Continue", { submit: true }), { mode: "safe", allow: ["continue"] }).allowed, true);
});

test("read-only only follows plain links and cannot be widened", () => {
  assert.equal(Policy.evaluate({ kind: "link", text: "Products", href: "/products" }, { mode: "read-only", allow: [] }).allowed, true);
  assert.equal(Policy.evaluate(btn("Refresh list"), { mode: "read-only", allow: [] }).allowed, false);
  assert.equal(Policy.evaluate({ kind: "type", text: "email" }, { mode: "read-only", allow: [] }).allowed, false);
  assert.equal(Policy.evaluate({ kind: "select", text: "country" }, { mode: "read-only", allow: [] }).allowed, false);
  assert.equal(Policy.evaluate({ kind: "link", text: "Sign out", href: "/logout" }, { mode: "read-only", allow: [] }).allowed, false);
});

test("allowlist allows only what it names", () => {
  const o = { mode: "allowlist", allow: ["refresh"] };
  assert.equal(Policy.evaluate(btn("Refresh list"), o).allowed, true);
  assert.equal(Policy.evaluate(btn("Products"), o).allowed, false);
  assert.equal(Policy.evaluate(btn("Delete account"), o).allowed, false);
});

test("unrestricted restores the previous click-everything behaviour", () => {
  assert.equal(Policy.evaluate(btn("Delete account"), { mode: "unrestricted", allow: [] }).allowed, true);
});

test("configure sets the process default and rejects unknown modes", () => {
  try {
    assert.equal(Policy.configure({ mode: "read-only" }).mode, "read-only");
    assert.equal(Policy.evaluate(btn("Refresh list")).allowed, false);
    assert.throws(() => Policy.configure({ mode: "nope" }));
  } finally {
    Policy.configure({ mode: "safe" });
  }
  assert.equal(Policy.current().mode, "safe");
});

test("generated test steps: destructive clicks are skipped and reported, never executed", async () => {
  const TestRunner = require("../../src/core/TestRunner");
  const calls = [];
  const healer = { healAndClick: async (loc) => { calls.push(["click", loc]); }, healAndType: async () => {}, healAndSelect: async () => {} };
  const plan = (extra = {}) => ({ url: "http://127.0.0.1:1/", test_scenarios: [], ...extra });
  const scenarios = [
    { action: "click", locator: "#delete", description: "Click Delete account" },
    { action: "click", locator: "#pay", description: "Click Pay now" },
    { action: "click", locator: "button[type=\"submit\"]", description: "Click Continue" },
    { action: "click", locator: "#refresh", description: "Click Refresh list" },
  ];
  const run = async (testPlan, options = {}) => {
    calls.length = 0;
    const runner = new TestRunner({}, testPlan, options);
    runner.healer = healer;
    for (const s of scenarios) await runner.runScenario(s);
    return runner.results;
  };
  const results = await run(plan());
  assert.deepEqual(calls, [["click", "#refresh"]]);
  const skipped = results.filter((r) => r.status === "skipped");
  assert.equal(skipped.length, 3);
  assert.ok(skipped.every((r) => /^Interaction policy: safe:/.test(r.reason)));
  assert.equal(results.filter((r) => r.status === "passed").length, 1);

  // Operator-authored journey plans and contract-bound runs keep their explicit steps.
  await run(plan({ journey: true }));
  assert.equal(calls.length, 4);
  await run(plan(), { contractBinding: { ok: true } });
  assert.equal(calls.length, 4);

  // The opt-in restores the previous behaviour for generated steps.
  Policy.configure({ mode: "unrestricted" });
  try { await run(plan()); assert.equal(calls.length, 4); } finally { Policy.configure({ mode: "safe" }); }
});
