import { test, expect } from "@playwright/test";

test("'); require('fs'); //  secret-like value", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Name").fill("canary-value-must-not-be-echoed");
  await expect(page.locator("#title")).toHaveText("*/ `${evil}`   done");
});
