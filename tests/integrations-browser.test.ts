import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright-core";
import { assertPrivateFixture } from "./fixture-mail";
import { pool } from "../src/db";

async function main() {
  assertPrivateFixture();
  const base = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
  const tag = randomUUID();
  const email = `integration-browser-${tag}@example.test`;
  const password = `Browser9-${randomUUID()}`;
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    headless: true,
    args: ["--disable-dev-shm-usage", "--no-sandbox"],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === base
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (m) => {
      if (
        m.type() === "error" &&
        /^(?:TypeError|ReferenceError|SyntaxError):/.test(m.text())
      )
        errors.push(m.text().split("\n")[0]);
    });
    page.setDefaultTimeout(12000);
    await page.goto(`${base}/register`);
    await page.getByLabel("Full Name").fill("Integration Browser");
    await page.getByLabel("Work Email").fill(email);
    await page.getByLabel("Password").fill(password);
    await page
      .getByLabel("Business / Workspace Name")
      .fill(`Integration Browser ${tag}`);
    await page.getByRole("button", { name: "Launch Workspace" }).click();
    await page
      .getByRole("heading", { name: /Your first client engagement/ })
      .waitFor();
    await page
      .getByRole("link", { name: "Integrations", exact: true })
      .first()
      .click();
    await page
      .getByRole("heading", { name: "Integrations", exact: true })
      .waitFor();
    await page.getByRole("button", { name: "Connect integration" }).click();
    let dialog = page.getByRole("dialog", { name: "Connect an integration" });
    await dialog.getByLabel("Name", { exact: true }).fill("Browser website");
    await dialog.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByText("Save this webhook secret now").waitFor();
    const secret = await page.locator("code").first().textContent();
    assert.match(secret || "", /^[0-9a-f]{64}$/);
    const management = await page.request.get(`${base}/api/integrations`);
    assert.equal(management.status(), 200);
    assert.equal((await management.text()).includes(secret!), false);
    await page.getByRole("button", { name: "Dismiss" }).click();
    await page.getByText("Unique webhook URL").waitFor();
    await page
      .getByRole("button", { name: "Configuration", exact: true })
      .click();
    await page.getByLabel("Stock authority").selectOption("off");
    await page.getByRole("button", { name: "Save configuration" }).click();
    await page.getByText("Integration update", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Event logs", exact: true }).click();
    await page.getByText("No events yet.").waitFor();
    await page.getByRole("button", { name: "Connect integration" }).click();
    dialog = page.getByRole("dialog", { name: "Connect an integration" });
    await dialog.getByLabel("Provider").selectOption("csv");
    await dialog.getByLabel("Name", { exact: true }).fill("Browser CSV");
    await dialog.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: "CSV import", exact: true }).click();
    await page.getByLabel("Entity", { exact: true }).selectOption("products");
    await page
      .getByLabel("CSV", { exact: true })
      .fill(
        `sku,name,selling_price,stock\nBROWSER-${tag},Browser Product,10,3`,
      );
    await page.getByRole("button", { name: "Preview", exact: true }).click();
    await page.getByText("1 valid · 0 invalid · 1 source rows").waitFor();
    await page
      .getByRole("button", { name: "Confirm import", exact: true })
      .click();
    await page
      .getByText("1 successful · 0 skipped · 0 failed · 0 queued")
      .waitFor();
    await page.goto(`${base}/app/inventory`);
    await page.getByText("Browser Product", { exact: true }).waitFor();
    await page.goto(`${base}/app/integrations`);
    await page.getByRole("button", { name: /Browser website/ }).click();
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await page
      .getByRole("button", { name: "Reconnect", exact: true })
      .waitFor();
    await page.getByRole("button", { name: "Reconnect", exact: true }).click();
    await page.getByText("Save this webhook secret now").waitFor();
    await page.getByRole("button", { name: "Dismiss" }).click();
    await page.getByRole("button", { name: "Connect integration" }).click();
    dialog = page.getByRole("dialog", { name: "Connect an integration" });
    await dialog.getByLabel("Name", { exact: true }).fill("Browser API");
    await dialog.getByLabel("Mode").selectOption("api");
    await dialog
      .getByLabel("API base URL")
      .fill("https://fixture.example.test/v1");
    await dialog.getByLabel("Access token").fill("browser-fixture-token");
    await dialog.getByLabel("Sync interval (minutes, 0 = manual)").fill("0");
    await dialog.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByText("Save this webhook secret now").waitFor();
    await page.getByRole("button", { name: "Dismiss" }).click();
    page.once("dialog", (d) => d.accept());
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await page.getByRole("button", { name: "Reconnect", exact: true }).click();
    dialog = page.getByRole("dialog", { name: "Reconnect integration" });
    assert.equal(await dialog.getByLabel("Mode").isDisabled(), true);
    assert.equal(
      await dialog.getByLabel("API base URL").inputValue(),
      "https://fixture.example.test/v1",
    );
    await dialog.getByLabel("Access token").fill("browser-reconnected-token");
    await dialog
      .getByRole("button", { name: "Reconnect", exact: true })
      .click();
    await page.getByText("Save this webhook secret now").waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow = await page.evaluate(() => ({
      width: document.documentElement.scrollWidth,
      viewport: innerWidth,
      items: Array.from(document.querySelectorAll("body *"))
        .map((el) => ({
          tag: el.tagName,
          cls: el.className,
          right: el.getBoundingClientRect().right,
          width: el.getBoundingClientRect().width,
        }))
        .filter((x) => x.right > innerWidth + 1)
        .slice(0, 15),
    }));
    if (overflow.width > overflow.viewport)
      console.log(JSON.stringify(overflow));
    assert.equal(overflow.width <= overflow.viewport, true);
    assert.deepEqual(errors, []);
    console.log(
      "PASS integration setup, one-time secret, config, logs, CSV preview/confirm, native inventory, webhook/API disconnect/reconnect and mobile width",
    );
  } finally {
    await browser.close();
  }
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
