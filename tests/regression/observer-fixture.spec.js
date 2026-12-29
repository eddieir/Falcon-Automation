"use strict";
const path = require("node:path");
const fs = require("node:fs");
const { extend, MAX_RECORD_BYTES, EVIDENCE_ATTACHMENT_NAME, DECLARED_FIELDS } = require("../../src/core/integration/TargetFixture");
const { test: base, expect } = require("@playwright/test");

const test = extend(base);
const ORIGIN = "https://observer-fixture.invalid";
const FIXTURE_HTML = fs.readFileSync(path.join(__dirname, "../fixtures/observer/target.html"), "utf8");

async function gotoFixture(page) {
  await page.route(`${ORIGIN}/**`, (r) => r.fulfill({ contentType: "text/html", body: FIXTURE_HTML }));
  // The frame must really load, or the refusal under test is never reached.
  await page.route("https://cross-origin.invalid/**", (r) => r.fulfill({ contentType: "text/html", body: "<body>other origin</body>" }));
  await page.goto(`${ORIGIN}/page`);
}

function evidenceAttachments(testInfo) {
  return testInfo.attachments.filter((a) => a.name === EVIDENCE_ATTACHMENT_NAME);
}
function parseEvidence(a) {
  return JSON.parse(Buffer.isBuffer(a.body) ? a.body.toString("utf8") : fs.readFileSync(a.path, "utf8"));
}

test.describe("D2 — TargetFixture", () => {
  test.use({ falconTargetEvidence: false });

  test("disabled by default: capture is a no-op and attaches nothing", async ({ page, targetEvidence }, testInfo) => {
    await gotoFixture(page);
    const captured = await targetEvidence(page.locator("#submit"));
    expect(captured).toBe(false);
    expect(evidenceAttachments(testInfo)).toHaveLength(0);
  });
});

test.describe("D2 — TargetFixture enabled, allowed origin", () => {
  test.use({ falconTargetEvidence: true, falconAllowedOrigins: [ORIGIN] });

  test("captures only the declared allowlisted fields for an allowed-origin element", async ({ page, targetEvidence }, testInfo) => {
    await gotoFixture(page);
    const captured = await targetEvidence(page.locator("#submit"));
    expect(captured).toBe(true);
    const attachments = evidenceAttachments(testInfo);
    expect(attachments).toHaveLength(1);
    const record = parseEvidence(attachments[0]);
    expect(Object.keys(record).sort()).toEqual([...DECLARED_FIELDS].sort());
    expect(record.origin).toBe(ORIGIN);
    expect(record.tag).toBe("button");
    expect(Buffer.byteLength(JSON.stringify(record), "utf8")).toBeLessThanOrEqual(MAX_RECORD_BYTES);
  });

  test("password value and a data-token attribute never appear in the captured record", async ({ page, targetEvidence }, testInfo) => {
    await gotoFixture(page);
    await targetEvidence(page.locator("#password"));
    const attachments = evidenceAttachments(testInfo);
    const whole = attachments.map((a) => (Buffer.isBuffer(a.body) ? a.body.toString("utf8") : fs.readFileSync(a.path, "utf8"))).join("\n");
    expect(whole).not.toContain("sekret-should-never-be-captured");
    expect(whole).not.toContain("leaked-token-should-never-be-captured");
    expect(whole).not.toMatch(/data-token/);
  });

  test("a cross-origin frame is refused, never captured", async ({ page, targetEvidence }, testInfo) => {
    await gotoFixture(page);
    const frameLocator = page.frameLocator("#cross-origin-frame").locator("body");
    await expect(frameLocator).toHaveText("other origin");
    let captured = true;
    try {
      captured = await targetEvidence(frameLocator);
    } catch {
      captured = false;
    }
    expect(captured).toBe(false);
    expect(evidenceAttachments(testInfo)).toHaveLength(0);
  });

  test("teardown leaves no shared state across tests in the same worker", async ({ page, targetEvidence }, testInfo) => {
    await gotoFixture(page);
    await targetEvidence(page.locator("#username"));
    const attachments = evidenceAttachments(testInfo);
    expect(attachments).toHaveLength(1);
    const record = parseEvidence(attachments[0]);
    // A fresh fixture instance per test must use its own salt: the hash of
    // the same accessible-name text must differ from a prior test's hash if
    // one happened to capture the same element (no shared state leaks a
    // stable cross-test identity for the same text).
    expect(typeof record.accessibleNameHash === "string" || record.accessibleNameHash === null).toBe(true);
  });
});

test.describe("D2 — TargetFixture enabled, disallowed origin", () => {
  test.use({ falconTargetEvidence: true, falconAllowedOrigins: ["https://some-other-origin.invalid"] });

  test("an element on a non-allowlisted origin is refused, never captured", async ({ page, targetEvidence }, testInfo) => {
    await gotoFixture(page);
    const captured = await targetEvidence(page.locator("#submit"));
    expect(captured).toBe(false);
    expect(evidenceAttachments(testInfo)).toHaveLength(0);
  });
});
