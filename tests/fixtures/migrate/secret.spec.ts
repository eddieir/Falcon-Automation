import { test, expect } from "@playwright/test";

test("'); require('fs'); //  secret-like value", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Name").fill("sk-test-FAKE1234567890abcdefFAKE");
  await expect(page.locator("#title")).toHaveText("*/ `${evil}`   done");
});
