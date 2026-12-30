"use strict";

/**
 * TargetFixture — opt-in Playwright fixture that captures an allowlisted,
 * redacted record of a *target* element for a consumer's own failing
 * assertion, for Reporter to fold into evidence[]. OFF by default; a suite
 * must explicitly opt in with:
 *
 *   test.use({ falconTargetEvidence: true, falconAllowedOrigins: ["https://example.test"] });
 *
 * Capture is scoped to the test lifecycle only (no page/rerun/model access
 * beyond reading already-attached element state), to approved origins only,
 * and to a fixed field set: { tag, role, accessibleNameHash, attrNames,
 * origin }. Never stores values, URLs (beyond origin, except the page path inside the
 * identity key), innerHTML, headers, storage, or screenshots. A cross-origin frame (the locator resolves
 * against a frame whose origin differs from the Page's own, or against an
 * origin not in the allowlist) is dropped, never captured.
 */

const { ATTRIBUTE_ALLOW_LIST, hashIdentityValue } = require("../locator/ElementSignature");

const MAX_RECORD_BYTES = 2048;
const EVIDENCE_ATTACHMENT_NAME = "falcon-target-evidence";
const IDENTITY_ATTACHMENT_NAME = "falcon-target-identity";

// Fixed text only: error detail can carry page content.
function _warn(step) {
  try { process.stderr.write(`TargetFixture: ${step} failed; no target evidence recorded.\n`); } catch { /* never throw into a test */ }
}

/** Ephemeral, process-local salt. This fixture never reads or writes the
 * persisted locator-memory salt (no LocatorMemory construction here, by
 * design) — the hash exists only to keep the accessible name out of the
 * stored record, not to match identities across runs. */
function _freshSalt() {
  return require("node:crypto").randomBytes(32).toString("hex");
}

/**
 * Extend a Playwright `test` with the `targetEvidence` fixture. Returns the
 * extended `test`; does not mutate the input.
 */
function extend(base) {
  return base.extend({
    falconTargetEvidence: [false, { option: true }],
    falconAllowedOrigins: [[], { option: true }],
    // eslint-disable-next-line no-empty-pattern
    targetEvidence: async ({ falconTargetEvidence, falconAllowedOrigins }, use, testInfo) => {
      const salt = _freshSalt();
      const allowed = Array.isArray(falconAllowedOrigins) ? falconAllowedOrigins : [];

      async function capture(locator, { action, selector } = {}) {
        if (!falconTargetEvidence || !locator) return false;
        let page = null;
        try { page = typeof locator.page === "function" ? locator.page() : null; } catch { page = null; }
        if (!page) return false;

        let origin;
        try { origin = new URL(page.url()).origin; } catch { return false; }
        if (!allowed.includes(origin)) return false;

        // Which element was meant, so an already recorded repair can be shown. Never acted on.
        const identity = require("../locator/LocatorIdentity").buildIdentity({ url: page.url(), action, originalSelector: selector });
        if (identity.status === "built") {
          try {
            await testInfo.attach(IDENTITY_ATTACHMENT_NAME, { body: Buffer.from(JSON.stringify({ key: identity.key })), contentType: "application/json" });
          } catch { /* evidence is best-effort */ }
        }

        let data;
        try {
          // A missing target must not make the test wait: evaluate() would auto-wait for it.
          if ((await locator.count()) !== 1) return false;
          data = await locator.evaluate((el) => ({
            origin: el.ownerDocument.defaultView.location.origin,
            tag: el && el.tagName ? String(el.tagName).toLowerCase() : "",
            role: el && typeof el.getAttribute === "function" ? el.getAttribute("role") : null,
            accessibleName: el && typeof el.getAttribute === "function"
              ? (el.getAttribute("aria-label") || (el.textContent || "").trim())
              : "",
            attrNames: el && el.attributes ? Array.from(el.attributes).map((a) => a.name) : [],
          }), undefined, { timeout: 1000 });
        } catch {
          _warn("capture");
          return false;
        }

        // The element's own document, not the page: a frame locator reaches other origins.
        if (data.origin !== origin) return false;

        const attrNames = Array.isArray(data.attrNames)
          ? [...new Set(data.attrNames.filter((n) => typeof n === "string" && ATTRIBUTE_ALLOW_LIST.includes(n)))].slice(0, ATTRIBUTE_ALLOW_LIST.length)
          : [];

        const record = {
          tag: typeof data.tag === "string" ? data.tag.slice(0, 32) : "",
          role: typeof data.role === "string" && data.role.length > 0 ? data.role.slice(0, 64) : null,
          accessibleNameHash: typeof data.accessibleName === "string" && data.accessibleName.length > 0
            ? hashIdentityValue(data.accessibleName.slice(0, 200), salt)
            : null,
          attrNames,
          origin,
        };

        const json = JSON.stringify(record);
        if (Buffer.byteLength(json, "utf8") > MAX_RECORD_BYTES) return false;

        try {
          await testInfo.attach(EVIDENCE_ATTACHMENT_NAME, { body: Buffer.from(json, "utf8"), contentType: "application/json" });
          return true;
        } catch {
          _warn("attach");
          return false;
        }
      }

      // Evidence is best-effort: nothing in capture() may fail the consumer's test.
      const safeCapture = async (locator, options) => {
        try { return await capture(locator, options); } catch { _warn("capture"); return false; }
      };

      try {
        await use(safeCapture);
      } finally {
        // No handles are held across calls to `capture()` (each call is
        // stateless beyond the process-local salt), so there is nothing to
        // dispose here beyond letting `salt` fall out of scope.
      }
    },
  });
}

module.exports = { extend, MAX_RECORD_BYTES, EVIDENCE_ATTACHMENT_NAME, IDENTITY_ATTACHMENT_NAME, DECLARED_FIELDS: Object.freeze(["tag", "role", "accessibleNameHash", "attrNames", "origin"]) };
