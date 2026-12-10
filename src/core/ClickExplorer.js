const Logger = require("../../utils/Logger");
const InteractionPolicy = require("./InteractionPolicy");

const MAX_SKIPPED_LOG = 200;
const skippedLog = [];

/**
 * ClickExplorer — recursive web crawler for autonomous UI exploration.
 *
 * Discovers and clicks interactive elements depth-first, recording visited
 * URLs to prevent cycles.  Designed to work alongside DOMIssueScanner: the
 * crawler surfaces pages; DOMIssueScanner analyses each one for defects.
 *
 * Key fix (Phase 1):
 *   The previous implementation built selectors using `[innerText="…"]`,
 *   which is NOT a valid CSS attribute selector — innerText is a DOM property,
 *   not an HTML attribute.  This caused every `waitForSelector()` call to fail
 *   silently or throw, making the crawler unable to click anything on real pages.
 *
 *   Selectors are now built from actual HTML attributes in priority order:
 *     data-testid  →  id  →  aria-label  →  name  →  text-based Playwright locator
 *   This matches Playwright best-practice locator guidance and produces selectors
 *   that survive minor DOM restructuring.
 */
class ClickExplorer {
    constructor(page) {
        this.page = page;
        this.visitedPages = new Set();
        this.maxDepth = 2;
        this.exploredElements = []; // audit log for reporting
    }

    /**
     * The clickable elements of a page, with attribute-based selectors.
     * Shared by the sequential crawl and the parallel discovery.
     */
    static async listCandidates(page) {
        return page.evaluate(() => {
            /**
             * Derive the most stable CSS selector from an element's attributes.
             * Priority: data-testid > id > aria-label > name > (fallback = null)
             * The caller handles the null case with a text-based Playwright locator.
             */
            function buildSelector(el) {
                const tag = el.tagName.toLowerCase();

                const testId = el.getAttribute("data-testid");
                if (testId) return `[data-testid="${CSS.escape(testId)}"]`;

                if (el.id) return `#${CSS.escape(el.id)}`;

                const ariaLabel = el.getAttribute("aria-label");
                if (ariaLabel) return `${tag}[aria-label="${CSS.escape(ariaLabel)}"]`;

                const name = el.getAttribute("name");
                if (name) return `${tag}[name="${CSS.escape(name)}"]`;

                const type = el.getAttribute("type");
                if (type) return `${tag}[type="${CSS.escape(type)}"]`;

                // Return null — caller will fall back to getByText()
                return null;
            }

            return [...document.querySelectorAll("a, button")].map((el) => ({
                selector: buildSelector(el),
                text: (el.innerText || el.textContent || "").trim().substring(0, 100),
                href: el.getAttribute("href") || null,
                hasHandler: el.tagName.toLowerCase() !== "a" || el.hasAttribute("onclick") || el.hasAttribute("role"),
                newTab: el.getAttribute("target") === "_blank",
                kind: el.tagName.toLowerCase() === "a" ? "link" : "button",
                submit: el.tagName === "BUTTON" && el.type === "submit" && !!el.form,
                hint: [el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("value"), el.id, el.getAttribute("name")].filter(Boolean).join(" "),
            }));
        });
    }

    /** Record a control the interaction policy refused, for the report and the log. */
    static recordSkipped(element, reason) {
        if (skippedLog.length >= MAX_SKIPPED_LOG) return;
        skippedLog.push({ text: element.text || null, selector: element.selector || null, href: element.href || null, reason });
    }

    /** Controls skipped by the interaction policy so far in this process (bounded). */
    static getSkippedControls() {
        return skippedLog.map((s) => ({ ...s }));
    }

    static resetSkippedControls() {
        skippedLog.length = 0;
    }

    /**
     * The clickable elements of a page that the interaction policy allows.
     * Refused controls are logged and recorded, never clicked or followed.
     */
    static async listAllowedCandidates(page) {
        const all = await ClickExplorer.listCandidates(page);
        const allowed = [];
        for (const element of all) {
            const verdict = InteractionPolicy.evaluate(element);
            if (verdict.allowed) {
                allowed.push(element);
            } else {
                ClickExplorer.recordSkipped(element, verdict.reason);
                Logger.info(`⏭  Skipped "${element.text || element.selector || element.href}" (${verdict.reason})`);
            }
        }
        return allowed;
    }

    /**
     * Click one candidate: attribute selector first, text locator as fallback.
     * Returns whether a click happened.
     */
    static async clickElement(page, element) {
        // Defence in depth: callers filter with listAllowedCandidates, but a click is never made on a refused control.
        const verdict = InteractionPolicy.evaluate(element);
        if (!verdict.allowed) {
            ClickExplorer.recordSkipped(element, verdict.reason);
            return false;
        }
        let clicked = false;
        if (element.selector) {
            try {
                await page.waitForSelector(element.selector, { state: "visible", timeout: 4000 });
                await page.click(element.selector);
                clicked = true;
            } catch {
                Logger.warning(`⚠️ Attribute selector failed for "${element.text}", falling back to text locator.`);
            }
        }
        if (!clicked && element.text) {
            try {
                await page.getByText(element.text, { exact: true }).first().click({ timeout: 4000 });
                clicked = true;
            } catch {
                Logger.warning(`⚠️ Text locator also failed for "${element.text}".`);
            }
        }
        return clicked;
    }

    async explore(depth = 0) {
        if (depth > this.maxDepth) {
            Logger.info("🛑 Reached max exploration depth, stopping navigation.");
            return;
        }

        const currentUrl = await this.page.url();
        if (this.visitedPages.has(currentUrl)) {
            Logger.info(`🔄 Skipping already visited page: ${currentUrl}`);
            return;
        }

        Logger.info(`🌍 Exploring page: ${currentUrl}`);
        this.visitedPages.add(currentUrl);

        const clickableElements = await ClickExplorer.listAllowedCandidates(this.page);

        // Process a bounded slice to avoid unbounded execution time
        const candidates = clickableElements.filter((el) => el.text).slice(0, 5);

        for (const element of candidates) {
            try {
                Logger.info(`🖱 Exploring: "${element.text}"`);

                const clicked = await ClickExplorer.clickElement(this.page, element);

                if (!clicked) continue;

                this.exploredElements.push({
                    url: currentUrl,
                    element: element.text,
                    selector: element.selector,
                    depth,
                    timestamp: new Date().toISOString(),
                });

                if (element.newTab) {
                    Logger.info("🔄 Detected new tab — staying on current page.");
                    // Do not follow new tabs: stay in the same browser context
                    continue;
                }

                await this.page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
                await this.explore(depth + 1);
                if (this.page.url() !== currentUrl) {
                    await this.page.goBack({ waitUntil: "domcontentloaded" }).catch(() => {});
                }
            } catch (error) {
                Logger.warning(`⚠️ Failed to explore "${element.text}": ${error.message}`);
            }
        }
    }

    /** Returns the audit log of every element visited during this run. */
    getExplorationLog() {
        return {
            visitedPages: Array.from(this.visitedPages),
            exploredElements: this.exploredElements,
            skippedElements: ClickExplorer.getSkippedControls(),
        };
    }
}

module.exports = ClickExplorer;
