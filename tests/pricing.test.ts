import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, pool } from "../src/db";
import {
  documentVersions,
  documents,
  exchangeRates as platformRateSnapshots,
  platformSettings,
  pricingOverrides as platformPricingOverrides,
  projects,
  tenants,
  users,
  workspaceMembers,
} from "../src/db/schema";
import { withTenantScope, withoutTenantScope } from "../src/db/tenant-context";
import { detectCountry } from "../src/lib/pricing/geo";
import { normalizeCountry } from "../src/lib/pricing/config";
import {
  buildLocalizedPricing,
  formatMoney,
  resolvePlanPrice,
  type ResolveContext,
} from "../src/lib/pricing/resolve";
import {
  BUILTIN_FALLBACK_RATES,
  invalidateRateCache,
  loadExchangeRates,
  rateFor,
  type RateSnapshot,
} from "../src/lib/pricing/exchange-rates";
import {
  checkCapacity,
  INACTIVE_PROJECT_STATUSES,
  reserveAiOperation,
  reserveAutomationExecution,
  tenantUsage,
} from "../src/lib/entitlements";
import { ALL_DEFAULT_PLANS, type PlanDefinition } from "../src/lib/plans";
import { upiPriceInr, type UpiConfig } from "../src/lib/upi";
import { getPlatformCatalog, getPlatformSettings } from "../src/lib/platform-settings";
import { assertPrivateFixture } from "./fixture-mail";

const tag = randomUUID().slice(0, 8);
const FAKE_COUNTRY = "XT"; // passes normalization, not a real ISO country
const GIB = 1024 * 1024 * 1024;

let tenantA = 0;
let tenantB = 0;
const fixtureUserIds: number[] = [];
let originalRates: Array<{ currency: string; rate: string; fetchedAt: Date; source: string }> = [];
let originalRounding: unknown;
let originalPricingVersion = 1;

function planOf(id: string): PlanDefinition {
  const plan = ALL_DEFAULT_PLANS.find((p) => p.id === id);
  assert.ok(plan, `plan ${id} exists`);
  return plan;
}

function makeCtx(country: string | null, extra: Partial<ResolveContext> = {}): ResolveContext {
  return { country, overrides: [], rates: null, roundingRules: null, pricingVersion: 1, ...extra };
}

function fakeRates(rates: Record<string, number>): RateSnapshot {
  return { rates, fetchedAt: new Date(), source: "test", provider: "test", stale: false, ageHours: 0 };
}

/** RLS'd tenant tables (members, projects, documents) require an active scope. */
function scopedA<T>(fn: () => Promise<T> | T) {
  return withTenantScope({ tenantId: tenantA, userId: fixtureUserIds[0] }, fn);
}
function scopedB<T>(fn: () => Promise<T> | T) {
  return withTenantScope({ tenantId: tenantB, userId: fixtureUserIds[1] }, fn);
}

function requestWith(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1/api/public/pricing", { headers });
}

const failingProvider = {
  id: "offline-test",
  fetchRates: async (): Promise<Record<string, number>> => {
    throw new Error("network disabled in tests");
  },
};

before(async () => {
  assertPrivateFixture();

  // Fixture tenants: A on the seeded Starter plan (3 seats / 20 clients /
  // 10 active projects / 2 GiB / 100 AI ops / 500 automations per month),
  // B on Free (1 seat). active + future paidThrough ⇒ entitled to plan limits.
  const created = await db
    .insert(tenants)
    .values([
      {
        name: "Pricing fixture A",
        slug: `pricing-a-${tag}`,
        plan: "starter",
        subscriptionStatus: "active",
        paidThrough: new Date(Date.now() + 30 * 86400_000),
      },
      {
        name: "Pricing fixture B",
        slug: `pricing-b-${tag}`,
        plan: "community",
        subscriptionStatus: "active",
      },
    ])
    .returning({ id: tenants.id });
  [tenantA, tenantB] = created.map((t) => t.id);

  const createdUsers = await db
    .insert(users)
    .values(
      ["a", "b", "c", "d"].map((k) => ({
        email: `pricing-${k}-${tag}@example.test`,
        passwordHash: "fixture-not-a-login",
        fullName: `Pricing User ${k.toUpperCase()}`,
      })),
    )
    .returning({ id: users.id });
  fixtureUserIds.push(...createdUsers.map((u) => u.id));
  const [userA, userB] = fixtureUserIds;

  await scopedA(() =>
    db.insert(workspaceMembers).values({ tenantId: tenantA, userId: userA, role: "owner" }),
  );
  await scopedB(() =>
    db.insert(workspaceMembers).values({ tenantId: tenantB, userId: userB, role: "owner" }),
  );

  originalRates = await db.select().from(platformRateSnapshots);
  const settingsRow = (await db.select().from(platformSettings).limit(1))[0];
  originalRounding = settingsRow?.roundingRules ?? {};
  originalPricingVersion = settingsRow?.pricingVersion ?? 1;
});

after(async () => {
  await db.delete(platformRateSnapshots);
  if (originalRates.length)
    await db.insert(platformRateSnapshots).values(
      originalRates.map((r) => ({
        currency: r.currency,
        rate: r.rate,
        fetchedAt: r.fetchedAt,
        source: r.source,
      })),
    );
  await db
    .update(platformSettings)
    .set({ roundingRules: originalRounding as never, pricingVersion: originalPricingVersion })
    .where(sql`1 = 1`);
  await db
    .delete(platformPricingOverrides)
    .where(inArray(platformPricingOverrides.scopeValue, [FAKE_COUNTRY, "EU"]));
  try {
    await scopedA(() => db.delete(tenants).where(eq(tenants.id, tenantA)));
    await scopedB(() => db.delete(tenants).where(eq(tenants.id, tenantB)));
    await db.delete(users).where(inArray(users.id, fixtureUserIds));
  } catch (cleanupErr) {
    console.error("fixture cleanup skipped:", (cleanupErr as Error).message.split("\n")[0]);
  }
  invalidateRateCache();
  await pool.end();
});

// ---------------------------------------------------------------------------
// 1. Country detection (server-side headers only; VPN/missing/invalid cases)
// ---------------------------------------------------------------------------
test("geo: x-vercel-ip-country is trusted", () => {
  assert.equal(detectCountry(requestWith({ "x-vercel-ip-country": "DE" })), "DE");
});

test("geo: fallback header chain works (cf-ipcountry, cloudfront)", () => {
  assert.equal(detectCountry(requestWith({ "cf-ipcountry": "GB" })), "GB");
  assert.equal(detectCountry(requestWith({ "cloudfront-viewer-country": "jp" })), "JP");
});

test("geo: header precedence — vercel beats cloudflare", () => {
  assert.equal(
    detectCountry(requestWith({ "x-vercel-ip-country": "US", "cf-ipcountry": "DE" })),
    "US",
  );
});

test("geo: missing headers → null (USD fallback, never language/timezone guessing)", () => {
  assert.equal(detectCountry(requestWith({})), null);
  assert.equal(detectCountry(requestWith({ "accept-language": "de-DE,de;q=0.9" })), null);
  assert.equal(detectCountry(requestWith({ "x-vercel-ip-country": "" })), null);
});

test("geo: junk / VPN-style values are rejected, not trusted", () => {
  assert.equal(normalizeCountry("de"), "DE");
  assert.equal(normalizeCountry("XX9"), null);
  assert.equal(normalizeCountry("not-a-country"), null);
  assert.equal(normalizeCountry("  12  "), null);
  // a plausible 2-letter code passes normalization (no ISO allow-list) and
  // degrades safely through the pricing chain to USD when nothing matches
  assert.equal(normalizeCountry("zz"), "ZZ");
  assert.equal(detectCountry(requestWith({ "x-vercel-ip-country": "XX9" })), null);
});

// ---------------------------------------------------------------------------
// 2. Price resolution: priority chain country > region > INR > USD > fallback
// ---------------------------------------------------------------------------
test("pricing: USD base exact when no country/rate is available", () => {
  const p = resolvePlanPrice(planOf("starter"), makeCtx(null));
  assert.equal(p.currency, "USD");
  assert.equal(p.amountMinor, 3900);
  assert.equal(p.source, "usd-base");
  assert.equal(p.exact, true);
  assert.ok(p.display.includes("39"));
});

test("pricing: India uses configured INR, never conversion", () => {
  const p = resolvePlanPrice(
    planOf("starter"),
    makeCtx("IN", { rates: fakeRates({ INR: 0.012, EUR: 0.92 }) }),
  );
  assert.equal(p.currency, "INR");
  assert.equal(p.amountMinor, 99900); // ₹999.00 stored exact, no rounding
  assert.equal(p.source, "inr-configured");
  assert.equal(p.exact, true);
  assert.equal(p.rate, null); // conversion never touched this price
  assert.ok(p.display.includes("999"));
});

test("pricing: country override beats conversion and USD", async () => {
  await db.insert(platformPricingOverrides).values({
    scopeType: "country",
    scopeValue: FAKE_COUNTRY,
    planId: "starter",
    currency: "EUR",
    amountMinor: 4499,
    active: true,
  });
  const overrides = await db.select().from(platformPricingOverrides);
  const p = resolvePlanPrice(planOf("starter"), makeCtx(FAKE_COUNTRY, { overrides }));
  assert.equal(p.currency, "EUR");
  assert.equal(p.amountMinor, 4499);
  assert.equal(p.source, "country-override");
  assert.equal(p.exact, true);
});

test("pricing: region override applies where no country override exists; country still wins", async () => {
  await db.insert(platformPricingOverrides).values({
    scopeType: "region",
    scopeValue: "EU",
    planId: "starter",
    currency: "EUR",
    amountMinor: 3799,
    active: true,
  });
  const overrides = await db.select().from(platformPricingOverrides);
  // FR (in the EU region, no country override) → region price
  const fr = resolvePlanPrice(planOf("starter"), makeCtx("FR", { overrides }));
  assert.equal(fr.source, "region-override");
  assert.equal(fr.amountMinor, 3799);
  // FAKE_COUNTRY has a country override → country wins over the region row
  const xt = resolvePlanPrice(planOf("starter"), makeCtx(FAKE_COUNTRY, { overrides }));
  assert.equal(xt.source, "country-override");
  assert.equal(xt.amountMinor, 4499);
  // remove the region row so later tests exercise pure conversion
  await db
    .delete(platformPricingOverrides)
    .where(
      and(eq(platformPricingOverrides.scopeValue, "EU"), eq(platformPricingOverrides.planId, "starter")),
    );
});

test("pricing: converted price uses stored rate + rounding", () => {
  const p = resolvePlanPrice(
    planOf("starter"),
    makeCtx("NL", { rates: fakeRates({ EUR: 0.92 }) }),
  );
  assert.equal(p.currency, "EUR");
  assert.equal(p.source, "converted");
  // 3900 × 0.92 = 3588 → default rule {nearest, step:1} rounds to the next
  // whole major unit: €36.00 (display and transaction amount agree exactly)
  assert.equal(p.amountMinor, 3600);
  assert.equal(p.exact, false); // exchange-derived amounts are never "exact"
  assert.ok(p.rate !== null && Math.abs(p.rate - 0.92) < 1e-9);
  assert.ok(p.display.includes("36"));
});

test("pricing: charm9 psychological rounding (€67.94 → €69)", () => {
  const charmPlan: PlanDefinition = { ...planOf("pro"), usdCents: 7385, inrRupees: 0 };
  const p = resolvePlanPrice(
    charmPlan,
    makeCtx("NL", {
      rates: fakeRates({ EUR: 0.92 }),
      roundingRules: { EUR: { mode: "charm9" } },
    }),
  );
  assert.equal(p.currency, "EUR");
  // 7385 × 0.92 = 6794.2 → 6794 → charm9 → 6900 (€69) — the spec example
  assert.equal(p.amountMinor, 6900);
  assert.equal(p.exact, false);
});

test("pricing: rate missing → exact USD fallback for that country", () => {
  const p = resolvePlanPrice(planOf("starter"), makeCtx("CH", { rates: fakeRates({ EUR: 0.92 }) }));
  assert.equal(p.currency, "USD");
  assert.equal(p.amountMinor, 3900);
  assert.equal(p.source, "usd-base");
});

test("pricing: free plan resolves in local currency without any rate", () => {
  const de = resolvePlanPrice(planOf("community"), makeCtx("DE"));
  assert.equal(de.currency, "EUR");
  assert.equal(de.amountMinor, 0);
  assert.equal(de.source, "usd-base");
  const inr = resolvePlanPrice(planOf("community"), makeCtx("IN"));
  assert.equal(inr.currency, "INR");
  assert.equal(inr.amountMinor, 0);
  assert.equal(inr.source, "inr-configured");
});

test("formatMoney: locale-aware with explicit code for ambiguity", () => {
  const inr = formatMoney(199900, "INR"); // ₹1,999.00
  assert.ok(inr.display.includes("1,999"));
  assert.ok(inr.displayWithCode.includes("INR"));
  const jpy = formatMoney(3999, "JPY"); // whole yen → no decimals
  assert.ok(jpy.display.includes("3,999"));
  assert.ok(!jpy.display.includes("."));
  assert.ok(jpy.displayWithCode.includes("JPY"));
});

test("public pricing route: serves localized payload with country headers", async () => {
  invalidateRateCache();
  const { GET } = await import("../src/app/api/public/pricing/route");
  const res = await GET(requestWith({ "x-vercel-ip-country": "IN" }));
  assert.equal(res.status, 200);
  assert.ok(res.headers.get("cache-control")?.includes("private"));
  const body = await res.json();
  assert.equal(body.checkoutCurrency, "INR");
  const starter = body.plans.find((p: { planId: string }) => p.planId === "starter");
  assert.equal(starter.currency, "INR");
  assert.equal(starter.amountMinor, 99900);
  assert.equal(starter.source, "inr-configured");

  const resUs = await GET(requestWith({ "x-vercel-ip-country": "US" }));
  const bodyUs = await resUs.json();
  assert.equal(bodyUs.checkoutCurrency, "USD");
  const starterUs = bodyUs.plans.find((p: { planId: string }) => p.planId === "starter");
  assert.equal(starterUs.currency, "USD");
  assert.equal(starterUs.amountMinor, 3900);
  assert.equal(starterUs.source, "usd-base");
});

test("localized pricing bundle: all four plans, stable and complete", () => {
  const inBundle = buildLocalizedPricing(ALL_DEFAULT_PLANS, makeCtx("IN"));
  assert.ok(inBundle.plans.length >= 4);
  assert.equal(inBundle.checkoutCurrency, "INR");
  const starterIn = inBundle.plans.find((p) => p.planId === "starter");
  assert.equal(starterIn?.amountMinor, 99900);
  const usBundle = buildLocalizedPricing(ALL_DEFAULT_PLANS, makeCtx(null));
  assert.equal(usBundle.checkoutCurrency, "USD");
  const businessUs = usBundle.plans.find((p) => p.planId === "business");
  assert.equal(businessUs?.amountMinor, 14900);
  const communityUs = usBundle.plans.find((p) => p.planId === "community");
  assert.equal(communityUs?.amountMinor, 0);
});

// ---------------------------------------------------------------------------
// 3. Exchange rate service
// ---------------------------------------------------------------------------
test("exchange rates: builtin fallback with no network marks stale, never live", async () => {
  invalidateRateCache();
  await db.delete(platformRateSnapshots); // force the full-fallback path
  invalidateRateCache();
  const snap = await loadExchangeRates({ providers: [failingProvider] });
  assert.ok(Object.keys(snap.rates).length >= Object.keys(BUILTIN_FALLBACK_RATES).length);
  assert.equal(snap.stale, true); // fallback is never presented as live
  assert.equal(snap.source, "builtin-fallback");
  assert.ok("EUR" in snap.rates);
  const snap2 = await loadExchangeRates({ providers: [failingProvider] });
  assert.equal(snap2.source, "builtin-fallback"); // cached path works
});

test("exchange rates: rateFor is deterministic and rejects unknown currencies", async () => {
  const snap = await loadExchangeRates({ providers: [failingProvider] });
  const a = rateFor(snap, "EUR");
  const b = rateFor(snap, "EUR");
  assert.equal(a, b);
  assert.ok(typeof a === "number" && a > 0);
  assert.equal(rateFor(snap, "NOT_A_CURRENCY"), null);
});

// ---------------------------------------------------------------------------
// 4. Entitlements: capacity, quotas, tenant isolation
// ---------------------------------------------------------------------------
test("entitlements: seat capacity blocks extra seats, then usage reflects the inserts", async () => {
  const [, , userC, userD] = fixtureUserIds;
  await scopedA(async () => {
    await db.transaction(async (tx) => {
      // Starter plan allows 5 seats; fixture tenant A already has 1 (owner)
      await checkCapacity(tx, tenantA, "seat", 4); // 1 + 4 = 5 ≤ 5 ✓
      await assert.rejects(() => checkCapacity(tx, tenantA, "seat", 5), /seat/); // 6 > 5
    });
    // this is exactly what the member/invitation route does after checkCapacity
    await db.insert(workspaceMembers).values([
      { tenantId: tenantA, userId: userC, role: "manager" },
      { tenantId: tenantA, userId: userD, role: "employee" },
    ]);
    await db.transaction(async (tx) => {
      await checkCapacity(tx, tenantA, "seat", 2); // now 3 + 2 = 5 ≤ 5 ✓
      await assert.rejects(() => checkCapacity(tx, tenantA, "seat", 3), /seat/); // 6 > 5
    });
    const usage = await db.transaction((tx) => tenantUsage(tx, tenantA));
    assert.equal(usage.seatsUsed, 3);
    assert.equal(usage.seatsLimit, 5);
  });
});

test("entitlements: client + active-project capacity respects plan limits", async () => {
  await scopedA(() =>
    db.transaction(async (tx) => {
      await checkCapacity(tx, tenantA, "client", 20); // 0 + 20 ≤ 20 ✓
      await assert.rejects(() => checkCapacity(tx, tenantA, "client", 21), /client/);
      await checkCapacity(tx, tenantA, "project", 10);
      await assert.rejects(() => checkCapacity(tx, tenantA, "project", 11), /project/);
    }),
  );
});

test("entitlements: completed/cancelled/archived projects do not count", async () => {
  assert.ok(INACTIVE_PROJECT_STATUSES.includes("completed"));
  assert.ok(INACTIVE_PROJECT_STATUSES.includes("canceled"));
  assert.ok(INACTIVE_PROJECT_STATUSES.includes("archived"));
  await scopedA(() =>
    db.insert(projects).values([
      {
        tenantId: tenantA,
        code: `TST-ACT-${tag}`,
        name: "Active fixture",
        startDate: "2026-01-01",
        deadline: "2026-12-31",
        ownerName: "T",
        status: "active",
      },
      {
        tenantId: tenantA,
        code: `TST-DONE-${tag}`,
        name: "Completed fixture",
        startDate: "2026-01-01",
        deadline: "2026-03-31",
        ownerName: "T",
        status: "completed",
      },
      {
        tenantId: tenantA,
        code: `TST-CANC-${tag}`,
        name: "Cancelled fixture",
        startDate: "2026-01-01",
        deadline: "2026-03-31",
        ownerName: "T",
        status: "canceled",
      },
    ]),
  );
  await scopedA(async () => {
    const usage = await db.transaction((tx) => tenantUsage(tx, tenantA));
    assert.equal(usage.activeProjectsUsed, 1); // only the active row counts
    await db.transaction(async (tx) => {
      // 1 active + 9 more fit (capacity 10); the 11th does not
      await checkCapacity(tx, tenantA, "project", 9);
      await assert.rejects(() => checkCapacity(tx, tenantA, "project", 10), /project/);
    });
  });
  // fill to capacity (10 active) and prove the reactivation guard fires —
  // this is the check the projects PATCH route runs for inactive → active
  const fillers = Array.from({ length: 9 }, (_, i) => ({
    tenantId: tenantA,
    code: `TST-FILL-${i}-${tag}`,
    name: `Filler ${i}`,
    startDate: "2026-01-01",
    deadline: "2026-12-31",
    ownerName: "T",
    status: "active",
  }));
  await scopedA(() => db.insert(projects).values(fillers));
  await scopedA(() =>
    db.transaction(async (tx) => {
      await assert.rejects(() => checkCapacity(tx, tenantA, "project", 1), /project/); // 10/10
    }),
  );
});

test("entitlements: AI monthly quota reserves atomically and blocks at the limit", async () => {
  const month = new Date().toISOString().slice(0, 7); // YYYY-MM UTC — same key the code uses
  await db
    .update(tenants)
    .set({ aiOpsUsed: 99, aiOpsMonth: month })
    .where(eq(tenants.id, tenantA));
  await scopedA(async () => {
    await db.transaction(async (tx) => {
      await reserveAiOperation(tx, tenantA); // 99 + 1 = 100 ≤ 100 ✓
      await assert.rejects(() => reserveAiOperation(tx, tenantA), /limit/i);
    });
    const usage = await db.transaction((tx) => tenantUsage(tx, tenantA));
    assert.equal(usage.aiOpsUsed, 100);
    assert.equal(usage.aiOpsLimit, 100);
  });

  // a different month key resets the counter instead of blocking forever
  await db
    .update(tenants)
    .set({ aiOpsUsed: 100, aiOpsMonth: "2000-01" })
    .where(eq(tenants.id, tenantA));
  await scopedA(async () => {
    await db.transaction((tx) => reserveAiOperation(tx, tenantA));
    const usage2 = await db.transaction((tx) => tenantUsage(tx, tenantA));
    assert.equal(usage2.aiOpsUsed, 1);
  });
});

test("entitlements: automation execution quota enforces monthly cap", async () => {
  const month = new Date().toISOString().slice(0, 7);
  // Starter plan allows 500/month
  await db
    .update(tenants)
    .set({ automationExecsUsed: 500, automationExecsMonth: month })
    .where(eq(tenants.id, tenantA));
  await scopedA(() =>
    db.transaction(async (tx) => {
      await assert.rejects(() => reserveAutomationExecution(tx, tenantA), /execution/i);
    }),
  );
  await db
    .update(tenants)
    .set({ automationExecsUsed: 499, automationExecsMonth: month })
    .where(eq(tenants.id, tenantA));
  await scopedA(async () => {
    await db.transaction((tx) => reserveAutomationExecution(tx, tenantA));
    const usage = await db.transaction((tx) => tenantUsage(tx, tenantA));
    assert.equal(usage.automationExecsUsed, 500);
  });
});

test("entitlements: storage byte capacity is enforced from document versions", async () => {
  const oneAndAHalfGib = Math.round(1.5 * GIB); // fits a signed int column
  const docIds = await scopedA(() =>
    db
      .insert(documents)
      .values({
        tenantId: tenantA,
        title: "Storage fixture",
        fileName: "storage.bin",
        mimeType: "application/octet-stream",
        sizeBytes: oneAndAHalfGib,
        uploaderName: "Pricing Test",
      })
      .returning({ id: documents.id }),
  );
  await scopedA(() =>
    db.insert(documentVersions).values({
      tenantId: tenantA,
      documentId: docIds[0].id,
      versionNumber: 1,
      fileName: "storage.bin",
      mimeType: "application/octet-stream",
      sizeBytes: oneAndAHalfGib,
      uploaderName: "Pricing Test",
      changeNote: "fixture",
    }),
  );
  await scopedA(async () => {
    await db.transaction(async (tx) => {
      // Starter plan storage = 2 GiB; 1.5 + 0.5 = 2 GiB fits exactly ✓
      await checkCapacity(tx, tenantA, "bytes", Math.round(0.5 * GIB));
      await assert.rejects(
        () => checkCapacity(tx, tenantA, "bytes", Math.round(0.5 * GIB) + 1),
        /bytes/,
      );
    });
    const usage = await db.transaction((tx) => tenantUsage(tx, tenantA));
    assert.equal(usage.storageBytesUsed, oneAndAHalfGib);
    assert.equal(usage.storageLimit, 2 * GIB);
  });
});

test("isolation: tenant B is unaffected by tenant A's reservations (two-tenant proof)", async () => {
  const usageB = await scopedB(() => db.transaction((tx) => tenantUsage(tx, tenantB)));
  assert.equal(usageB.seatsUsed, 1); // B only has its owner
  // Free plan: 1 seat max → B cannot add seats even though A has three
  await scopedB(() =>
    db.transaction(async (tx) => {
      await assert.rejects(() => checkCapacity(tx, tenantB, "seat", 1), /seat/);
    }),
  );
  const usageA = await scopedA(() => db.transaction((tx) => tenantUsage(tx, tenantA)));
  assert.equal(usageA.seatsUsed, 3);
  assert.notEqual(usageA.seatsUsed, usageB.seatsUsed);
  // A's stored bytes are invisible to B
  assert.equal(usageB.storageBytesUsed, 0);
  assert.ok(usageA.storageBytesUsed > 0);
  // quotas are per-tenant: A's automation burn never appears on B
  assert.equal(usageB.automationExecsUsed, 0);
  assert.ok(usageA.automationExecsUsed > 0);
});

// ---------------------------------------------------------------------------
// 5. UPI price integrity (amount validation source of truth)
// ---------------------------------------------------------------------------
test("UPI: central INR price drives claim amount validation", async () => {
  const catalog = await getPlatformCatalog();
  const starter = catalog.find((p) => p.id === "starter");
  assert.ok(starter, "starter plan exists after 0019 migration");
  assert.equal(starter!.inrRupees, 999); // seeded by 0019
  // server config without env overrides: configured INR price is the source
  const cfg: UpiConfig = { upiId: "fixture@okhdfcbank", qrImage: "/upi-qr.png", perUsdInr: 84, overrides: {} };
  assert.equal(upiPriceInr(cfg, starter!), 999);
  // the review guard compares claim.amountInr to this exact value:
  assert.equal(999 === upiPriceInr(cfg, starter!), true);
  assert.equal(899 === upiPriceInr(cfg, starter!), false); // → 409 mismatch
  // operational env override still wins when configured (UPI_INR_STARTER)
  const cfgOverride: UpiConfig = { ...cfg, overrides: { starter: 949 } };
  assert.equal(upiPriceInr(cfgOverride, starter!), 949);
  // community has no INR price and $0 → no UPI flow
  const community = catalog.find((p) => p.id === "community")!;
  assert.equal(upiPriceInr(cfg, community), null);
});

// ---------------------------------------------------------------------------
// 6. Admin pricing overview (server-side data for the admin panel)
// ---------------------------------------------------------------------------
test("admin: pricingOverview exposes plans, overrides, rates, rounding, version", async () => {
  const { pricingOverview } = await import("../src/lib/platform-data");
  const overview = await pricingOverview();
  assert.ok(overview.plans.some((p) => p.id === "starter" && p.inrRupees === 999));
  assert.ok(overview.plans.some((p) => p.id === "business" && p.limits.maxActiveProjects === 150));
  assert.ok(overview.overrides.some((o) => o.scopeValue === FAKE_COUNTRY));
  assert.ok(typeof overview.pricingVersion === "number");
  assert.ok(overview.fallback.currencies > 10);
  assert.ok(overview.countries && typeof overview.countries === "object");
});

test("admin: pricing settings carry trial + version seeded by 0019", async () => {
  const settings = await getPlatformSettings();
  assert.ok(settings.pricingVersion >= 1);
  assert.equal(settings.trialDays, 14);
  assert.equal(settings.defaultPlan, "community");
});
