// The same proof from a Playwright test, which also attaches the decision so a
// report (and Allure, when installed) shows it next to the run.
const { test, expect } = require("@playwright/test");
const fixture = require("../fixtures/strict-checkout/project");
const Render = require("../../src/core/outcome/AllureDecision");

test.beforeAll(fixture.startStore);
test.afterAll(fixture.stopStore);

for (const [fault, decision] of [[null, "ALLOW"], ["wrong-amount", "BLOCK"]]) {
    // Playwright requires a destructuring pattern first, even when no fixture is used.
    // eslint-disable-next-line no-empty-pattern
    test(`strict checkout:${fault || "correct order"} is ${decision}`, async ({}, testInfo) => {
        testInfo.setTimeout(90_000);
        const cleanups = [];
        try {
            const project = await fixture.project((fn) => cleanups.push(fn));
            await project.fault(fault);
            await project.strict();
            const report = project.report();
            await Render.attach(testInfo, report);
            expect(report.strictDecision.decision).toBe(decision);
        } finally {
            cleanups.forEach((fn) => fn());
        }
    });
}
