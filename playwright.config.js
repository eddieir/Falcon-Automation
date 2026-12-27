// @ts-check
const { defineConfig, devices } = require("@playwright/test");
const { optionalRequire } = require("./src/core/util/optionalRequire");
const { requireLocal } = require("./tests/fixtures/ci-store/requireLocal");

// Allure is an optional package: without it the run goes on with the other reporters.
function allureReporter() {
    try {
        optionalRequire("allure-playwright", "Allure reporting", require.resolve);
        return [["allure-playwright"]];
    } catch (error) {
        if (error.code !== "FALCON_OPTIONAL_DEPENDENCY_MISSING") throw error;
        process.stderr.write(`${error.message}\n`);
        return [];
    }
}

/**
 * Playwright configuration for Falcon's native test suite.
 *
 * Phase 3 addition:
 *   - Adds allure-playwright reporter so full_automation.test.js and any
 *     future spec files generate a rich Allure HTML report alongside the
 *     built-in JSON reporter.
 *   - Configures screenshot capture on failure and a test retry on CI so
 *     flaky tests get one extra attempt before being counted as failures.
 *
 * Run native tests:  npx playwright test
 * Generate report:   npx allure generate allure-results --clean -o allure-report
 * Open report:       npx allure open allure-report
 */
module.exports = defineConfig({
    // Resolve specs from the project root
    testDir: "./tests",
    // tests/demo/ drives a live third-party site and is run by hand with its
    // own config (playwright.demo.config.js) — never as part of `npx
    // playwright test` or CI, which must not depend on somebody else's deploy.
    testIgnore: ["**/regression/**", "**/demo/**"],
    testMatch: ["**/*.test.js", "**/*.spec.js"],

    // Maximum time one test can run (ms)
    timeout: 60_000,

    // Retry once on CI, no retries locally
    retries: process.env.CI ? 1 : 0,

    // Parallel workers — all CPUs on CI, 1 locally to keep output readable
    workers: process.env.CI ? undefined : 1,

    // Reporters
    reporter: [
        // Standard terminal output
        ["list"],
        // Machine-readable JSON (already used by test:e2e script)
        ["json", { outputFile: "reports/playwright-results.json" }],
        // Allure — generates files into allure-results/ for post-processing
        ...allureReporter(),
    ],

    use: {
        // Local targets only; unset means no base URL, never a public one.
        baseURL: process.env.BASE_URL ? requireLocal("BASE_URL") : undefined,

        // Capture screenshots on every failure
        screenshot: "only-on-failure",

        // Capture a video clip of failing tests
        video: "retain-on-failure",

        // Respect the HEADLESS env var
        headless: process.env.HEADLESS !== "false",

        // Allure metadata
        actionTimeout: 10_000,
    },

    projects: [
        {
            name: "chromium",
            use: { ...devices["Desktop Chrome"] },
        },
    ],

    // Output folder for test artefacts (screenshots, videos)
    outputDir: "reports/test-artifacts/",
});
