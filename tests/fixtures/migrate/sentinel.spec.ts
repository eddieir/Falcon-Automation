// A sentinel fixture: the module scope runs a side effect (writing a file)
// the instant it is `require()`d or `import()`ed. If PlaywrightImport ever
// executes or transpiles-and-runs this file instead of only parsing its
// syntax tree, the sentinel file below will exist after the import call.
const fs = require("fs");
fs.writeFileSync(__dirname + "/SENTINEL_EXECUTED", "yes");

import { test, expect } from "@playwright/test";

test("looks normal", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator("#title")).toBeVisible();
});
