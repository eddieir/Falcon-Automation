import { test, expect } from "@playwright/test";

test("uses an unsupported construct", async ({ page }) => {
  await page.goto("/");
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => document.title);
  }
});
