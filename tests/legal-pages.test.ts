import assert from "node:assert/strict";
import { test } from "node:test";

const base = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const policies = ["/privacy", "/terms", "/cancellation", "/refunds"];
const publicPages = ["/", "/support", "/register", "/login", "/demo", "/agency-workspace"];

async function body(path: string) {
  const res = await fetch(`${base}${path}`);
  assert.equal(res.status, 200, `${path} must be publicly reachable`);
  const html = await res.text();
  assert.ok(html.length > 1000, `${path} must render content`);
  return html;
}

test("Public pages clearly link the privacy, terms, cancellation and refund policies", async () => {
  for (const path of publicPages) {
    const html = await body(path);
    for (const policy of policies) {
      assert.ok(
        html.includes(`href="${policy}"`),
        `${path} must link ${policy}`,
      );
    }
  }
});

test("Every policy page is live, titled and cross-links the full set", async () => {
  const titles: Record<string, string> = {
    "/privacy": "Privacy Policy",
    "/terms": "Terms of Service",
    "/cancellation": "Cancellation Policy",
    "/refunds": "Refund Policy",
  };
  for (const path of policies) {
    const html = await body(path);
    assert.ok(html.includes(`<title>${titles[path]}`), `${path} must set its own title`);
    for (const policy of policies) {
      assert.ok(
        html.includes(`href="${policy}"`),
        `${path} must cross-link ${policy}`,
      );
    }
    assert.ok(html.includes("OpsPilot.admin@gmail.com"), `${path} must expose a contact channel`);
    assert.ok(html.includes("/support"), `${path} must link the support page`);
  }
});

test("Registration states agreement to the terms before account creation", async () => {
  const html = await body("/register");
  assert.ok(html.includes("Terms of Service"), "register must mention the Terms");
  assert.ok(html.includes("Privacy Policy"), "register must mention the Privacy Policy");
  assert.ok(
    html.includes("Cancellation") && html.includes("Refund"),
    "register must mention cancellation and refund policies",
  );
});
