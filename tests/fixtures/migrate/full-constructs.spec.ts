import { test, expect } from "@playwright/test";

test("every supported construct", async ({ page }) => {
  await page.goto("/");
  await page.locator("#name-1").fill("Ada");
  await page.getByRole("button", { name: "Toggle 1" }).click();
  await page.getByTestId("select-1").selectOption("one");
  await page.getByPlaceholder("Your name").check();
  await expect(page.getByText("Ready")).toBeVisible();
  await expect(page.locator("#status-1")).toHaveText("Ready");
  await expect(page.locator("#status-1")).toContainText("Read");
  await expect(page.locator("#name-1")).toHaveAttribute("name", "name");
});
