import { test, expect } from "@playwright/test";

test.describe("fixture pages", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
  });

  test("home page shows title", async ({ page }) => {
    await page.getByRole("heading", { name: "Fixture Index" }).click();
    await expect(page.locator("#title")).toBeVisible();
    await expect(page.locator("#title")).toHaveText("Fixture Index");
  });

  test("page one accepts a name", async ({ page }) => {
    await page.goto("/p/1");
    await page.getByLabel("Name").fill("Ada");
    await page.getByRole("button", { name: "Toggle 1" }).click();
    await expect(page.locator("#status-1")).toContainText("Toggled");
    await expect(page.locator("#name-1")).toHaveAttribute("name", "name");
  });
});
