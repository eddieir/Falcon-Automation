import { expect, test } from "@playwright/test";
import { helper } from "./helper";

test("items page shows the heading", async ({ page }) => {
  await page.goto("/items");
  await expect(page.getByRole("heading", { name: "Items" })).toBeVisible();
});

test("add button is visible", async ({ page }) => {
  await page.goto("/items");
  await expect(page.getByRole("button", { name: "Add Item" })).toBeVisible();
});

test("uses a helper", async ({ page }) => {
  await page.goto("/items");
  await helper(page);
});

test("floating call", async ({ page }) => {
  page.goto("/items");
});

test.describe("with hooks", () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  test("inside a describe that changes its context", async ({ page }) => {
    await page.goto("/items");
  });
});
