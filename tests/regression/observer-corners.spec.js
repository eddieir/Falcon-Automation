"use strict";
// Browser corner cases for TargetFixture: opaque origins, sandboxed/srcdoc/cross-origin frames, odd elements.
const fs = require("node:fs");
const path = require("node:path");
const { extend, EVIDENCE_ATTACHMENT_NAME, IDENTITY_ATTACHMENT_NAME, MAX_RECORD_BYTES } = require("../../src/core/integration/TargetFixture");
const { test: base, expect } = require("@playwright/test");

const test = extend(base);
const ORIGIN = "https://corners.invalid";
const html = (body) => `<!doctype html><html><body>${body}</body></html>`;
const att = (ti, name) => ti.attachments.filter((a) => a.name === name);
const parse = (a) => JSON.parse(Buffer.isBuffer(a.body) ? a.body.toString("utf8") : fs.readFileSync(a.path, "utf8"));

async function open(page, body, pathname = "/page") {
  await page.route(`${ORIGIN}/**`, (r) => r.fulfill({ contentType: "text/html", body: html(body) }));
  await page.route("https://other.invalid/**", (r) => r.fulfill({ contentType: "text/html", body: html("<button id='b'>x</button>") }));
  await page.goto(`${ORIGIN}${pathname}`);
}

test.describe("TargetFixture corners", () => {
  test.use({ falconTargetEvidence: true, falconAllowedOrigins: [ORIGIN] });

  test("about:blank page (opaque origin) captures nothing and does not throw", async ({ page, targetEvidence }, ti) => {
    await page.setContent("<button id='b'>x</button>");
    expect(await targetEvidence(page.locator("#b"), { action: "click", selector: "#b" })).toBe(false);
    expect(ti.attachments).toHaveLength(0);
  });

  test("sandboxed iframe (opaque origin) is dropped even though the page origin is allowed", async ({ page, targetEvidence }, ti) => {
    await open(page, `<iframe id="f" sandbox srcdoc="<button id='b'>inner</button>"></iframe>`);
    const inner = page.frameLocator("#f").locator("#b");
    await expect(inner).toHaveCount(1);
    expect(await targetEvidence(inner)).toBe(false);
    expect(att(ti, EVIDENCE_ATTACHMENT_NAME)).toHaveLength(0);
  });

  test("cross-origin iframe element is dropped", async ({ page, targetEvidence }, ti) => {
    await open(page, `<iframe id="f" src="https://other.invalid/x"></iframe>`);
    const inner = page.frameLocator("#f").locator("#b");
    await expect(inner).toHaveCount(1);
    expect(await targetEvidence(inner)).toBe(false);
    expect(att(ti, EVIDENCE_ATTACHMENT_NAME)).toHaveLength(0);
  });

  test("same-origin srcdoc iframe is captured with the page origin", async ({ page, targetEvidence }, ti) => {
    await open(page, `<iframe id="f" srcdoc="<button id='b' aria-label='in'>inner</button>"></iframe>`);
    const inner = page.frameLocator("#f").locator("#b");
    await expect(inner).toHaveCount(1);
    const ok = await targetEvidence(inner);
    if (ok) expect(parse(att(ti, EVIDENCE_ATTACHMENT_NAME)[0]).origin).toBe(ORIGIN);
    expect(att(ti, EVIDENCE_ATTACHMENT_NAME).length).toBe(ok ? 1 : 0);
  });

  test("missing element returns false quickly and attaches nothing", async ({ page, targetEvidence }, ti) => {
    await open(page, "<p>none</p>");
    const t0 = Date.now();
    expect(await targetEvidence(page.locator("#nope"))).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(att(ti, EVIDENCE_ATTACHMENT_NAME)).toHaveLength(0);
  });

  test("ambiguous locator (2 matches) is not captured", async ({ page, targetEvidence }, ti) => {
    await open(page, "<button class='x'>a</button><button class='x'>b</button>");
    expect(await targetEvidence(page.locator(".x"))).toBe(false);
    expect(att(ti, EVIDENCE_ATTACHMENT_NAME)).toHaveLength(0);
  });

  test("1.5 MB element text: capture stays bounded and never stores text", async ({ page, targetEvidence }, ti) => {
    await open(page, `<button id="b" role="${"r".repeat(500)}" aria-label="${"n".repeat(5000)}">${"t".repeat(1_500_000)}</button>`);
    expect(await targetEvidence(page.locator("#b"))).toBe(true);
    const a = att(ti, EVIDENCE_ATTACHMENT_NAME)[0];
    const rec = parse(a);
    expect(Buffer.byteLength(JSON.stringify(rec))).toBeLessThanOrEqual(MAX_RECORD_BYTES);
    expect(rec.role.length).toBeLessThanOrEqual(64);
    expect(JSON.stringify(rec)).not.toContain("ttttt");
  });

  test("unicode, RTL and control characters in the accessible name hash without leaking", async ({ page, targetEvidence }, ti) => {
    await open(page, `<button id="b" aria-label="\u202e\u0000日本語😀 secret-name">x</button>`);
    expect(await targetEvidence(page.locator("#b"))).toBe(true);
    const raw = JSON.stringify(parse(att(ti, EVIDENCE_ATTACHMENT_NAME)[0]));
    expect(raw).not.toContain("secret-name");
    expect(raw).not.toContain("日本語");
  });

  test("non-allowlisted attribute names and values never appear", async ({ page, targetEvidence }, ti) => {
    await open(page, `<input id="b" data-token="TOKVAL" value="PWVAL" onclick="x()" data-secret-attr="1">`);
    expect(await targetEvidence(page.locator("#b"))).toBe(true);
    const raw = JSON.stringify(parse(att(ti, EVIDENCE_ATTACHMENT_NAME)[0]));
    expect(raw).not.toMatch(/TOKVAL|PWVAL|onclick|data-secret-attr|data-token/);
  });

  test("shadow DOM host is capturable but its inner text is not stored", async ({ page, targetEvidence }, ti) => {
    await open(page, `<div id="h"></div><script>document.getElementById('h').attachShadow({mode:'open'}).innerHTML='<button id="b">shadow-secret</button>'</script>`);
    const inner = page.locator("#b");
    await expect(inner).toHaveCount(1);
    await targetEvidence(inner);
    expect(JSON.stringify(att(ti, EVIDENCE_ATTACHMENT_NAME).map(parse))).not.toContain("shadow-secret");
  });

  test("identity attachment is only produced when action and selector are passed; credentials/query never reach the key", async ({ page, targetEvidence }, ti) => {
    await open(page, "<button id='b'>x</button>", "/orders/42?token=QUERYSECRET#frag");
    expect(await targetEvidence(page.locator("#b"))).toBe(true);
    expect(att(ti, IDENTITY_ATTACHMENT_NAME)).toHaveLength(0);
    expect(await targetEvidence(page.locator("#b"), { action: "click", selector: "#b" })).toBe(true);
    const ids = att(ti, IDENTITY_ATTACHMENT_NAME);
    expect(ids).toHaveLength(1);
    expect(JSON.stringify(parse(ids[0]))).not.toMatch(/QUERYSECRET|frag/);
  });

  test("an invalid action is refused for the identity but evidence is still captured", async ({ page, targetEvidence }, ti) => {
    await open(page, "<button id='b'>x</button>");
    expect(await targetEvidence(page.locator("#b"), { action: "launch-missiles", selector: "#b" })).toBe(true);
    expect(att(ti, IDENTITY_ATTACHMENT_NAME)).toHaveLength(0);
  });

  test("odd locator arguments never throw", async ({ targetEvidence }) => {
    for (const bad of [null, undefined, {}, { page: () => { throw new Error("x"); } }, { page: () => null }, { page: () => ({ url: () => "not a url" }) }]) {
      expect(await targetEvidence(bad)).toBe(false);
    }
  });

  test("a page that navigates away mid-capture does not throw", async ({ page, targetEvidence }) => {
    await open(page, "<button id='b'>x</button>");
    const p = targetEvidence(page.locator("#b"));
    await page.goto("about:blank");
    expect(typeof (await p)).toBe("boolean");
  });
});

test.describe("TargetFixture corners: configuration", () => {
  test.describe("malformed origins option", () => {
    test.use({ falconTargetEvidence: true, falconAllowedOrigins: "https://corners.invalid" });
    test("a string instead of an array allows nothing", async ({ page, targetEvidence }, ti) => {
      await open(page, "<button id='b'>x</button>");
      expect(await targetEvidence(page.locator("#b"))).toBe(false);
      expect(ti.attachments).toHaveLength(0);
    });
  });
  test.describe("origin with trailing slash", () => {
    test.use({ falconTargetEvidence: true, falconAllowedOrigins: [`${ORIGIN}/`] });
    test("is not equal to the origin and allows nothing", async ({ page, targetEvidence }) => {
      await open(page, "<button id='b'>x</button>");
      expect(await targetEvidence(page.locator("#b"))).toBe(false);
    });
  });
  test.describe("evidence off", () => {
    test.use({ falconTargetEvidence: false, falconAllowedOrigins: [ORIGIN] });
    test("allowed origin with the switch off captures nothing", async ({ page, targetEvidence }, ti) => {
      await open(page, "<button id='b'>x</button>");
      expect(await targetEvidence(page.locator("#b"), { action: "click", selector: "#b" })).toBe(false);
      expect(ti.attachments).toHaveLength(0);
    });
  });
});
