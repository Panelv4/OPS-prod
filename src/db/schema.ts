import {
  pgTable,
  serial,
  integer,
  bigint,
  numeric,
  text,
  boolean,
  timestamp,
  jsonb,
  index,
  uniqueIndex,
  foreignKey,
  pgPolicy,
  check,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

const tenantExpression = sql`tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer`;
function tenantPolicy() {
  return pgPolicy("opspilot_tenant_isolation", {
    for: "all",
    using: tenantExpression,
    withCheck: tenantExpression,
  });
}
function membershipPolicies() {
  return [
    // Writes always require the active tenant; users cannot self-insert membership.
    pgPolicy("opspilot_membership_tenant_write", {
      for: "all",
      using: tenantExpression,
      withCheck: tenantExpression,
    }),
    // Login and workspace switching may read only the authenticated user's rows.
    pgPolicy("opspilot_membership_self_read", {
      for: "select",
      using: sql`user_id = nullif(current_setting('opspilot.user_id', true), '')::integer`,
    }),
  ];
}
function userOwnedTenantPolicy() {
  const expression = sql`tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer and user_id = nullif(current_setting('opspilot.user_id', true), '')::integer`;
  return pgPolicy("opspilot_tenant_isolation", {
    for: "all",
    using: expression,
    withCheck: expression,
  });
}
function notificationReceiptPolicy() {
  const expression = sql`user_id = nullif(current_setting('opspilot.user_id', true), '')::integer and exists (select 1 from notifications n where n.id = notification_id and n.tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer)`;
  return pgPolicy("opspilot_tenant_isolation", {
    for: "all",
    using: expression,
    withCheck: expression,
  });
}

// ============================================================================
// 1. IDENTITY, AUTHENTICATION & MULTI-TENANT WORKSPACES
// ============================================================================

export interface NotificationPrefs {
  inApp: boolean;
  email: boolean;
  invoiceAlerts: boolean;
  leadAlerts: boolean;
  stockAlerts: boolean;
  hrAlerts: boolean;
  taskAlerts: boolean;
  automationAlerts: boolean;
}

export interface DashboardWidgetConfig {
  id: string;
  label: string;
  visible: boolean;
  order: number;
}

export type WorkspaceRole =
  | "owner"
  | "administrator"
  | "manager"
  | "hr_manager"
  | "accountant"
  | "salesperson"
  | "employee";

export type PlanTier = "community" | "starter" | "pro" | "business" | "founder" | "custom";
export type SubscriptionStatus = "free" | "trial" | "active" | "past_due" | "expired" | "cancelled" | "suspended" | "complimentary";
export type PlatformRole = "owner" | "administrator";
export interface PlanEntitlements {
  planId?: PlanTier;
  usdCents?: number;
  durationDays?: number;
  maxUsers: number;
  maxClients?: number;
  maxActiveProjects?: number;
  maxWorkflows: number;
  aiTokenLimit: number;
  aiOpsPerMonth?: number;
  automationExecsPerMonth?: number;
  storageLimit: number;
  features: string[];
  enabledModules: string[];
}

export const users = pgTable(
  "users",
  {
    id: serial("id").primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    fullName: text("full_name").notNull(),
    phone: text("phone"),
    avatarUrl: text("avatar_url"),
    // Legacy metadata only; mailbox verification is not required for access.
    emailVerified: boolean("email_verified").notNull().default(false),
    verificationTokenHash: text("verification_token_hash"),
    verificationExpiresAt: timestamp("verification_expires_at"),
    resetTokenHash: text("reset_token_hash"),
    resetTokenExpiresAt: timestamp("reset_token_expires_at"),
    notificationPrefs: jsonb("notification_prefs")
      .$type<NotificationPrefs>()
      .notNull()
      .default({
        inApp: true,
        email: false,
        invoiceAlerts: true,
        leadAlerts: true,
        stockAlerts: true,
        hrAlerts: true,
        taskAlerts: true,
        automationAlerts: true,
      }),
    lastLoginAt: timestamp("last_login_at"),
    accountStatus: text("account_status").notNull().default("active"),
    deletedAt: timestamp("deleted_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("users_email_idx").on(t.email),
    check(
      "users_account_lifecycle_chk",
      sql`(${t.accountStatus} = 'active' and ${t.deletedAt} is null) or (${t.accountStatus} = 'deleted' and ${t.deletedAt} is not null)`,
    ),
  ],
);

export const tenants = pgTable(
  "tenants",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    industry: text("industry").notNull().default("Technology & Services"),
    currency: text("currency").notNull().default("INR"),
    jurisdiction: text("jurisdiction").notNull().default("IN"),
    taxLabel: text("tax_label").notNull().default("GST"),
    defaultTaxBps: integer("default_tax_bps").notNull().default(1800),
    taxId: text("tax_id"),
    address: text("address"),
    website: text("website"),
    plan: text("plan").$type<PlanTier>().notNull().default("community"),
    billingStatus: text("billing_status").notNull().default("active"),
    customPriceInr: integer("custom_price_inr"),
    planConfig: jsonb("plan_config")
      .$type<
        Record<
          string,
          {
            priceInr: number;
            label: string;
            period: string;
            aiTokenLimit: number;
            maxUsers: number;
          }
        >
      >()
      .notNull()
      .default({}),
    aiProvider: text("ai_provider").notNull().default("deterministic"),
    aiModel: text("ai_model").notNull().default("opspilot-core-v1"),
    aiApiKeyEncrypted: text("ai_api_key_encrypted"),
    lastSweepDate: text("last_sweep_date"),
    aiUsageMonth: text("ai_usage_month"),
    stripeCustomerId: text("stripe_customer_id").unique(),
    stripeSubscriptionId: text("stripe_subscription_id"),
    paidThrough: timestamp("paid_through"),
    primaryOwnerUserId: integer("primary_owner_user_id").references(() => users.id, { onDelete: "set null" }),
    subscriptionStatus: text("subscription_status").$type<SubscriptionStatus>().notNull().default("free"),
    subscriptionSource: text("subscription_source").notNull().default("legacy"),
    manualOverride: boolean("manual_override").notNull().default(false),
    subscriptionStartedAt: timestamp("subscription_started_at"),
    trialEndsAt: timestamp("trial_ends_at"),
    subscriptionDurationDays: integer("subscription_duration_days"),
    renewalMode: text("renewal_mode").notNull().default("none"),
    priceOverrideCents: integer("price_override_cents"),
    providerPlan: text("provider_plan").$type<PlanTier>(),
    providerStatus: text("provider_status"),
    providerPaidThrough: timestamp("provider_paid_through"),
    // Locked agreement terms for the current subscription (null = legacy predating global pricing).
    billingCurrency: text("billing_currency"),
    billingCountry: text("billing_country"),
    agreedPriceMinor: integer("agreed_price_minor"),
    exchangeRateUsed: numeric("exchange_rate_used", { precision: 18, scale: 8 }),
    exchangeRateAt: timestamp("exchange_rate_at", { withTimezone: true }),
    pricingVersion: integer("pricing_version"),
    planEntitlements: jsonb("plan_entitlements").$type<PlanEntitlements>(),
    platformSuspended: boolean("platform_suspended").notNull().default(false),
    suspendedAt: timestamp("suspended_at"),
    suspensionReason: text("suspension_reason"),
    aiTokensUsed: integer("ai_tokens_used").notNull().default(0),
    aiTokenLimit: integer("ai_token_limit").notNull().default(50000),
    aiOpsUsed: integer("ai_ops_used").notNull().default(0),
    aiOpsMonth: text("ai_ops_month").notNull().default(""),
    automationExecsUsed: integer("automation_execs_used").notNull().default(0),
    automationExecsMonth: text("automation_execs_month").notNull().default(""),
    storageBytesUsed: bigint("storage_bytes_used", { mode: "number" })
      .notNull()
      .default(0),
    apiCallsCount: integer("api_calls_count").notNull().default(0),
    dashboardWidgets: jsonb("dashboard_widgets")
      .$type<DashboardWidgetConfig[]>()
      .notNull()
      .default([]),
    rolePermissions: jsonb("role_permissions")
      .$type<Record<string, string[]>>()
      .notNull()
      .default({}),
    lifecycleStatus: text("lifecycle_status").notNull().default("active"),
    closureRequestedAt: timestamp("closure_requested_at"),
    purgeAfter: timestamp("purge_after"),
    closureRequestedBy: integer("closure_requested_by").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    legalHold: boolean("legal_hold").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("tenants_slug_idx").on(t.slug),
    index("tenants_primary_owner_idx").on(t.primaryOwnerUserId),
    index("tenants_subscription_status_idx").on(t.subscriptionStatus),
    index("tenants_created_at_idx").on(t.createdAt),
    check("tenants_platform_subscription_chk", sql`${t.subscriptionStatus} in ('free','trial','active','past_due','expired','cancelled','suspended','complimentary') and ${t.subscriptionSource} in ('legacy','provider','manual') and ${t.renewalMode} in ('none','auto','manual')`),
    check("tenants_platform_price_chk", sql`${t.priceOverrideCents} is null or ${t.priceOverrideCents} >= 0`),
    check("tenants_platform_duration_chk", sql`${t.subscriptionDurationDays} is null or ${t.subscriptionDurationDays} between 1 and 3650`),
    check("tenants_platform_suspension_chk", sql`(${t.platformSuspended} = false and ${t.suspendedAt} is null) or (${t.platformSuspended} = true and ${t.suspendedAt} is not null)`),
    index("tenants_closing_purge_idx")
      .on(t.lifecycleStatus, t.purgeAfter)
      .where(sql`${t.lifecycleStatus} = 'closing'`),
    check(
      "tenants_lifecycle_chk",
      sql`(${t.lifecycleStatus} = 'active' and ${t.closureRequestedAt} is null and ${t.purgeAfter} is null) or (${t.lifecycleStatus} = 'closing' and ${t.closureRequestedAt} is not null and ${t.purgeAfter} > ${t.closureRequestedAt})`,
    ),
  ],
);

export const platformAdmins = pgTable("platform_admins", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  fullName: text("full_name").notNull(),
  passwordHash: text("password_hash").notNull(),
  role: text("role").$type<PlatformRole>().notNull().default("administrator"),
  active: boolean("active").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
}, (t) => [check("platform_admin_role_chk", sql`${t.role} in ('owner','administrator')`)]);

export const platformSessions = pgTable("platform_sessions", {
  id: serial("id").primaryKey(),
  adminId: integer("admin_id").notNull().references(() => platformAdmins.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  csrfToken: text("csrf_token").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
}, (t) => [index("platform_sessions_admin_idx").on(t.adminId), index("platform_sessions_expiry_idx").on(t.expiresAt)]);

export const platformAuditLogs = pgTable("platform_audit_logs", {
  id: serial("id").primaryKey(),
  adminId: integer("admin_id").references(() => platformAdmins.id, { onDelete: "set null" }),
  adminEmail: text("admin_email").notNull(),
  adminName: text("admin_name").notNull(),
  tenantId: integer("tenant_id"), // deliberately no FK: immutable attribution survives permanent deletion
  tenantName: text("tenant_name"),
  action: text("action").notNull(),
  before: jsonb("before").$type<Record<string, unknown> | null>(),
  after: jsonb("after").$type<Record<string, unknown> | null>(),
  reason: text("reason"),
  ipAddress: text("ip_address"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [index("platform_audit_tenant_idx").on(t.tenantId, t.createdAt), index("platform_audit_admin_idx").on(t.adminId, t.createdAt), index("platform_audit_created_idx").on(t.createdAt)]);

export const platformSettings = pgTable("platform_settings", {
  id: integer("id").primaryKey().default(1),
  registrationEnabled: boolean("registration_enabled").notNull().default(true),
  maintenanceMode: boolean("maintenance_mode").notNull().default(false),
  announcementEnabled: boolean("announcement_enabled").notNull().default(false),
  announcement: text("announcement").notNull().default(""),
  trialDays: integer("trial_days").notNull().default(14),
  defaultPlan: text("default_plan").$type<PlanTier>().notNull().default("community"),
  /** Per-currency psychological rounding rules for converted prices, e.g. {"EUR":{"mode":"charm9"}}. */
  roundingRules: jsonb("rounding_rules")
    .$type<Record<string, { mode: "nearest" | "charm9" | "ceil" | "none"; step?: number }>>()
    .notNull()
    .default({}),
  /** Bumped whenever configured plan prices change; stored on new agreements for deterministic replay. */
  pricingVersion: integer("pricing_version").notNull().default(1),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  updatedByAdminId: integer("updated_by_admin_id").references(() => platformAdmins.id, { onDelete: "set null" }),
}, (t) => [check("platform_settings_singleton_chk", sql`${t.id} = 1 and ${t.trialDays} between 0 and 365 and ${t.pricingVersion} >= 1`)]);

// Anonymized financial totals survive account erasure; no tenant/user FK or name is retained.
export const platformRevenue = pgTable("platform_revenue", {
  invoiceKeyHash: text("invoice_key_hash").primaryKey(),
  occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
  amountCents: integer("amount_cents").notNull(),
  refundedCents: integer("refunded_cents").notNull().default(0),
  currency: text("currency").notNull(),
  plan: text("plan").$type<PlanTier>().notNull(),
}, (t) => [index("platform_revenue_date_idx").on(t.occurredAt), check("platform_revenue_amount_chk", sql`${t.amountCents} >= 0 and ${t.refundedCents} between 0 and ${t.amountCents}`)]);

export const platformPlans = pgTable("platform_plans", {
  id: text("id").$type<PlanTier>().primaryKey(),
  name: text("name").notNull(),
  usdCents: integer("usd_cents").notNull(),
  /** Deliberate India price in whole INR; independent of USD conversion. */
  inrPrice: integer("inr_price").notNull().default(0),
  durationDays: integer("duration_days").notNull().default(30),
  maxUsers: integer("max_users").notNull(),
  maxClients: integer("max_clients").notNull().default(3),
  maxActiveProjects: integer("max_active_projects").notNull().default(2),
  maxWorkflows: integer("max_workflows").notNull(),
  aiTokenLimit: integer("ai_token_limit").notNull(),
  aiOpsPerMonth: integer("ai_ops_per_month").notNull().default(10),
  automationExecsPerMonth: integer("automation_execs_per_month").notNull().default(20),
  storageLimit: bigint("storage_limit", { mode: "number" }).notNull(),
  features: jsonb("features").$type<string[]>().notNull().default([]),
  enabledModules: jsonb("enabled_modules").$type<string[]>().notNull().default([]),
  active: boolean("active").notNull().default(true),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  check("platform_plan_values_chk", sql`${t.id} in ('community','starter','pro','business','founder','custom') and ${t.usdCents} >= 0 and ${t.durationDays} between 1 and 3650 and ${t.maxUsers} between 1 and 100000 and ${t.maxWorkflows} between 0 and 100000 and ${t.aiTokenLimit} between 0 and 1000000000 and ${t.storageLimit} between 0 and 1099511627776`),
  check("platform_plan_pricing_chk", sql`${t.inrPrice} >= 0 and ${t.maxClients} >= 0 and ${t.maxActiveProjects} >= 0 and ${t.aiOpsPerMonth} >= 0 and ${t.automationExecsPerMonth} >= 0`),
]);

// Regional/country pricing overrides beat exchange-rate conversion (priority 1-2).
// India's deliberate INR pricing lives on platform_plans.inr_price and is checked
// before conversion; no override row is required for it.
export const pricingOverrides = pgTable(
  "pricing_overrides",
  {
    id: serial("id").primaryKey(),
    scopeType: text("scope_type").$type<"country" | "region">().notNull(),
    scopeValue: text("scope_value").notNull(),
    planId: text("plan_id").$type<PlanTier>().notNull(),
    currency: text("currency").notNull(),
    amountMinor: integer("amount_minor").notNull(),
    active: boolean("active").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("pricing_overrides_scope_plan_idx").on(t.scopeType, t.scopeValue, t.planId),
    index("pricing_overrides_plan_idx").on(t.planId),
    check("pricing_overrides_scope_chk", sql`${t.scopeType} in ('country','region') and length(${t.scopeValue}) between 2 and 16 and upper(${t.scopeValue}) = ${t.scopeValue}`),
    check("pricing_overrides_amount_chk", sql`${t.amountMinor} >= 0`),
    check("pricing_overrides_currency_chk", sql`length(${t.currency}) = 3 and upper(${t.currency}) = ${t.currency}`),
  ],
);

// Server-side USD→currency snapshot with rate, timestamp and source.
export const exchangeRates = pgTable(
  "exchange_rates",
  {
    currency: text("currency").primaryKey(),
    rate: numeric("rate", { precision: 18, scale: 8 }).notNull(),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull(),
    source: text("source").notNull(),
  },
  (t) => [
    check("exchange_rates_value_chk", sql`length(${t.currency}) = 3 and upper(${t.currency}) = ${t.currency} and ${t.rate} > 0`),
  ],
);

export const workspaceMembers = pgTable(
  "workspace_members",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").$type<WorkspaceRole>().notNull().default("employee"),
    title: text("title"),
    customPermissions: jsonb("custom_permissions")
      .$type<string[] | null>()
      .default(null),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    ...membershipPolicies(),
    uniqueIndex("workspace_members_tenant_user_idx").on(t.tenantId, t.userId),
    index("workspace_members_user_idx").on(t.userId),
  ],
).enableRLS();

export const workspaceInvitations = pgTable(
  "workspace_invitations",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    role: text("role").$type<WorkspaceRole>().notNull().default("employee"),
    tokenHash: text("token_hash").notNull(),
    // Legacy column; new codes are represented by tokenHash only.
    inviteCode: text("invite_code"),
    invitedByUserId: integer("invited_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    status: text("status").notNull().default("pending"),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    index("workspace_invitations_tenant_idx").on(t.tenantId),
    uniqueIndex("workspace_invitations_token_idx").on(t.tokenHash),
  ],
).enableRLS();

export const sessions = pgTable(
  "sessions",
  {
    id: serial("id").primaryKey(),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    activeTenantId: integer("active_tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    csrfToken: text("csrf_token").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    expiresAt: timestamp("expires_at").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("sessions_token_idx").on(t.tokenHash),
    index("sessions_user_idx").on(t.userId),
  ],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    actorName: text("actor_name").notNull(),
    action: text("action").notNull(),
    module: text("module").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id"),
    summary: text("summary").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}),
    ipAddress: text("ip_address"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    index("audit_logs_tenant_idx").on(t.tenantId),
    index("audit_logs_created_idx").on(t.tenantId, t.createdAt),
  ],
).enableRLS();

// ============================================================================
// 2. CRM MODULE (CUSTOMERS, COMMUNICATIONS, LEADS & PIPELINE)
// ============================================================================

export const customers = pgTable(
  "customers",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    company: text("company").notNull(),
    email: text("email").notNull(),
    phone: text("phone"),
    address: text("address"),
    customerType: text("customer_type").notNull().default("business"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    notes: text("notes"),
    assignedUserId: integer("assigned_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    assignedName: text("assigned_name"),
    totalSpentCents: bigint("total_spent_cents", { mode: "number" })
      .notNull()
      .default(0),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("customers_tenant_pair").on(t.tenantId, t.id),

    index("customers_tenant_idx").on(t.tenantId),
    index("customers_email_idx").on(t.tenantId, t.email),
    index("customers_tenant_created_idx").on(t.tenantId, t.createdAt),
    uniqueIndex("customers_tenant_email_unique_idx").on(
      t.tenantId,
      sql`lower(${t.email})`,
    ),
  ],
).enableRLS();

export const customerCommunications = pgTable(
  "customer_communications",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    authorName: text("author_name").notNull(),
    channel: text("channel").notNull().default("note"),
    subject: text("subject").notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "customer_communications_customerId_tenant_fk",
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),

    index("customer_comms_tenant_idx").on(t.tenantId),
    index("customer_comms_customer_idx").on(t.tenantId, t.customerId),
  ],
).enableRLS();

export const leads = pgTable(
  "leads",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    customerId: integer("customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    title: text("title").notNull(),
    contactName: text("contact_name").notNull(),
    company: text("company").notNull(),
    email: text("email"),
    phone: text("phone"),
    source: text("source").notNull().default("Website"),
    estimatedValueCents: bigint("estimated_value_cents", { mode: "number" })
      .notNull()
      .default(0),
    priority: text("priority").notNull().default("medium"),
    stage: text("stage").notNull().default("new"),
    assignedUserId: integer("assigned_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    assignedName: text("assigned_name"),
    followUpDate: text("follow_up_date"),
    notes: text("notes"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "leads_customerId_tenant_fk",
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),

    index("leads_tenant_idx").on(t.tenantId),
    index("leads_stage_idx").on(t.tenantId, t.stage),
  ],
).enableRLS();

// ============================================================================
// 3. VENDORS, INVENTORY & PROCUREMENT
// ============================================================================

export const vendors = pgTable(
  "vendors",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    contactName: text("contact_name").notNull(),
    email: text("email").notNull(),
    phone: text("phone"),
    address: text("address"),
    category: text("category").notNull().default("General Supplier"),
    taxId: text("tax_id"),
    paymentTerms: text("payment_terms").notNull().default("Net 30"),
    rating: integer("rating").notNull().default(5),
    notes: text("notes"),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("vendors_tenant_pair").on(t.tenantId, t.id),
    index("vendors_tenant_idx").on(t.tenantId),
  ],
).enableRLS();

export const products = pgTable(
  "products",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    vendorId: integer("vendor_id").references(() => vendors.id, {
      onDelete: "set null",
    }),
    sku: text("sku").notNull(),
    name: text("name").notNull(),
    category: text("category").notNull().default("General"),
    itemType: text("item_type").notNull().default("product"),
    description: text("description"),
    imageUrl: text("image_url"),
    unit: text("unit").notNull().default("unit"),
    purchasePriceCents: bigint("purchase_price_cents", { mode: "number" })
      .notNull()
      .default(0),
    sellingPriceCents: bigint("selling_price_cents", { mode: "number" })
      .notNull()
      .default(0),
    taxRateBps: integer("tax_rate_bps").notNull().default(1800),
    stockQuantity: integer("stock_quantity").notNull().default(0),
    reorderLevel: integer("reorder_level").notNull().default(10),
    status: text("status").notNull().default("active"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("products_tenant_pair").on(t.tenantId, t.id),
    foreignKey({
      name: "products_vendorId_tenant_fk",
      columns: [t.tenantId, t.vendorId],
      foreignColumns: [vendors.tenantId, vendors.id],
    }),

    index("products_tenant_idx").on(t.tenantId),
    uniqueIndex("products_tenant_sku_idx").on(t.tenantId, t.sku),
  ],
).enableRLS();

export const stockMovements = pgTable(
  "stock_movements",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    productId: integer("product_id")
      .notNull()
      .references(() => products.id, { onDelete: "cascade" }),
    movementType: text("movement_type").notNull(),
    quantityDelta: integer("quantity_delta").notNull(),
    previousStock: integer("previous_stock").notNull(),
    newStock: integer("new_stock").notNull(),
    referenceType: text("reference_type"),
    referenceId: text("reference_id"),
    reason: text("reason").notNull(),
    actorName: text("actor_name").notNull(),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "stock_movements_productId_tenant_fk",
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }),

    index("stock_movements_tenant_idx").on(t.tenantId),
    index("stock_movements_product_idx").on(t.tenantId, t.productId),
  ],
).enableRLS();

export const purchaseOrders = pgTable(
  "purchase_orders",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    vendorId: integer("vendor_id")
      .notNull()
      .references(() => vendors.id, { onDelete: "restrict" }),
    poNumber: text("po_number").notNull(),
    status: text("status").notNull().default("pending_approval"),
    orderDate: text("order_date").notNull(),
    expectedDate: text("expected_date"),
    receivedDate: text("received_date"),
    vendorInvoiceNumber: text("vendor_invoice_number"),
    subtotalCents: bigint("subtotal_cents", { mode: "number" })
      .notNull()
      .default(0),
    taxCents: bigint("tax_cents", { mode: "number" }).notNull().default(0),
    totalCents: bigint("total_cents", { mode: "number" }).notNull().default(0),
    paidCents: bigint("paid_cents", { mode: "number" }).notNull().default(0),
    balanceCents: bigint("balance_cents", { mode: "number" })
      .notNull()
      .default(0),
    notes: text("notes"),
    approvedByName: text("approved_by_name"),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("purchase_orders_tenant_pair").on(t.tenantId, t.id),
    foreignKey({
      name: "purchase_orders_vendorId_tenant_fk",
      columns: [t.tenantId, t.vendorId],
      foreignColumns: [vendors.tenantId, vendors.id],
    }),

    index("purchase_orders_tenant_idx").on(t.tenantId),
    uniqueIndex("purchase_orders_number_idx").on(t.tenantId, t.poNumber),
    index("purchase_orders_open_report_idx")
      .on(t.tenantId, t.expectedDate, t.id)
      .where(sql`${t.balanceCents} > 0 and ${t.status} <> 'cancelled'`),
    check(
      "purchase_orders_settlement_chk",
      sql`${t.totalCents} >= 0 and ${t.paidCents} >= 0 and ${t.balanceCents} >= 0 and ${t.paidCents} + ${t.balanceCents} = ${t.totalCents}`,
    ),
  ],
).enableRLS();

export const purchaseOrderItems = pgTable(
  "purchase_order_items",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    purchaseOrderId: integer("purchase_order_id")
      .notNull()
      .references(() => purchaseOrders.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, {
      onDelete: "set null",
    }),
    description: text("description").notNull(),
    quantity: integer("quantity").notNull(),
    receivedQuantity: integer("received_quantity").notNull().default(0),
    unitCostCents: bigint("unit_cost_cents", { mode: "number" }).notNull(),
    taxRateBps: integer("tax_rate_bps").notNull().default(1800),
    lineTotalCents: bigint("line_total_cents", { mode: "number" }).notNull(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "purchase_order_items_purchaseOrderId_tenant_fk",
      columns: [t.tenantId, t.purchaseOrderId],
      foreignColumns: [purchaseOrders.tenantId, purchaseOrders.id],
    }),
    foreignKey({
      name: "purchase_order_items_productId_tenant_fk",
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }),
    index("po_items_po_idx").on(t.tenantId, t.purchaseOrderId),
  ],
).enableRLS();

// ============================================================================
// 4. SALES, QUOTATIONS, ORDERS & INVOICING
// ============================================================================

export const invoices = pgTable(
  "invoices",
  {
    projectId: integer("project_id"),
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    customerId: integer("customer_id")
      .notNull()
      .references(() => customers.id, { onDelete: "restrict" }),
    docType: text("doc_type").notNull().default("invoice"), // quotation | sales_order | invoice
    invoiceNumber: text("invoice_number").notNull(),
    status: text("status").notNull().default("sent"), // draft | sent | approved | partial | paid | overdue | refunded | cancelled
    fulfillmentStatus: text("fulfillment_status"), // external fulfillment; native documents remain null
    issueDate: text("issue_date").notNull(),
    dueDate: text("due_date").notNull(),
    subtotalCents: bigint("subtotal_cents", { mode: "number" })
      .notNull()
      .default(0),
    discountCents: bigint("discount_cents", { mode: "number" })
      .notNull()
      .default(0),
    taxCents: bigint("tax_cents", { mode: "number" }).notNull().default(0),
    totalCents: bigint("total_cents", { mode: "number" }).notNull().default(0),
    paidCents: bigint("paid_cents", { mode: "number" }).notNull().default(0),
    refundedCents: bigint("refunded_cents", { mode: "number" })
      .notNull()
      .default(0),
    balanceCents: bigint("balance_cents", { mode: "number" })
      .notNull()
      .default(0),
    currency: text("currency").notNull().default("INR"),
    notes: text("notes"),
    reminderCount: integer("reminder_count").notNull().default(0),
    lastReminderAt: timestamp("last_reminder_at"),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "invoices_project_tenant_fk",
      columns: [t.tenantId, t.projectId],
      foreignColumns: [projects.tenantId, projects.id],
    }),
    index("invoices_project_idx").on(t.tenantId, t.projectId),
    uniqueIndex("invoices_tenant_pair").on(t.tenantId, t.id),
    foreignKey({
      name: "invoices_customerId_tenant_fk",
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),

    index("invoices_tenant_idx").on(t.tenantId),
    check("invoices_fulfillment_chk", sql`${t.fulfillmentStatus} is null or ${t.fulfillmentStatus} in ('unfulfilled','partial','fulfilled','cancelled','returned','unknown')`),
    uniqueIndex("invoices_number_idx").on(t.tenantId, t.invoiceNumber),
    index("invoices_open_report_idx")
      .on(t.tenantId, t.dueDate, t.id)
      .where(
        sql`${t.docType} = 'invoice' and ${t.balanceCents} > 0 and ${t.status} <> 'cancelled'`,
      ),
  ],
).enableRLS();

export const invoiceItems = pgTable(
  "invoice_items",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    invoiceId: integer("invoice_id")
      .notNull()
      .references(() => invoices.id, { onDelete: "cascade" }),
    productId: integer("product_id").references(() => products.id, {
      onDelete: "set null",
    }),
    description: text("description").notNull(),
    quantity: integer("quantity").notNull(),
    unitPriceCents: bigint("unit_price_cents", { mode: "number" }).notNull(),
    discountCents: bigint("discount_cents", { mode: "number" })
      .notNull()
      .default(0),
    taxRateBps: integer("tax_rate_bps").notNull().default(1800),
    taxAmountCents: bigint("tax_amount_cents", { mode: "number" })
      .notNull()
      .default(0),
    lineTotalCents: bigint("line_total_cents", { mode: "number" }).notNull(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "invoice_items_invoiceId_tenant_fk",
      columns: [t.tenantId, t.invoiceId],
      foreignColumns: [invoices.tenantId, invoices.id],
    }),
    foreignKey({
      name: "invoice_items_productId_tenant_fk",
      columns: [t.tenantId, t.productId],
      foreignColumns: [products.tenantId, products.id],
    }),
    index("invoice_items_invoice_idx").on(t.tenantId, t.invoiceId),
  ],
).enableRLS();

// ============================================================================
// 5. DOCUMENTS MANAGEMENT
// ============================================================================

export const documents = pgTable(
  "documents",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    category: text("category").notNull().default("general"),
    visibility: text("visibility").notNull().default("workspace"), // workspace | managers | hr_only | finance_only
    currentVersion: integer("current_version").notNull().default(1),
    contentBase64: text("content_base64"),
    textPreview: text("text_preview"),
    expiresAt: text("expires_at"),
    uploadedByUserId: integer("uploaded_by_user_id").references(
      () => users.id,
      {
        onDelete: "set null",
      },
    ),
    uploaderName: text("uploader_name").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("documents_tenant_pair").on(t.tenantId, t.id),
    index("documents_tenant_idx").on(t.tenantId),
  ],
).enableRLS();

export const documentVersions = pgTable(
  "document_versions",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    documentId: integer("document_id")
      .notNull()
      .references(() => documents.id, { onDelete: "cascade" }),
    versionNumber: integer("version_number").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    contentBase64: text("content_base64"),
    changeNote: text("change_note").notNull(),
    uploaderName: text("uploader_name").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "document_versions_documentId_tenant_fk",
      columns: [t.tenantId, t.documentId],
      foreignColumns: [documents.tenantId, documents.id],
    }),
    index("doc_versions_doc_idx").on(t.tenantId, t.documentId),
  ],
).enableRLS();

// ============================================================================
// 6. FINANCE & IMMUTABLE LEDGER
// ============================================================================

export const transactions = pgTable(
  "transactions",
  {
    projectId: integer("project_id"),
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    entryNumber: text("entry_number").notNull(),
    type: text("type").notNull(), // income | expense | refund | vendor_payment | payroll | reversal
    direction: text("direction").notNull(), // credit (inflow) | debit (outflow)
    category: text("category").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    paymentMethod: text("payment_method").notNull().default("Bank Transfer"),
    transactionDate: text("transaction_date").notNull(),
    description: text("description").notNull(),
    customerId: integer("customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    vendorId: integer("vendor_id").references(() => vendors.id, {
      onDelete: "set null",
    }),
    invoiceId: integer("invoice_id").references(() => invoices.id, {
      onDelete: "set null",
    }),
    purchaseOrderId: integer("purchase_order_id").references(
      () => purchaseOrders.id,
      {
        onDelete: "set null",
      },
    ),
    receiptDocumentId: integer("receipt_document_id").references(
      () => documents.id,
      {
        onDelete: "set null",
      },
    ),
    status: text("status").notNull().default("posted"), // posted | reversed
    reversalOfId: integer("reversal_of_id"),
    actorName: text("actor_name").notNull(),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "transactions_project_tenant_fk",
      columns: [t.tenantId, t.projectId],
      foreignColumns: [projects.tenantId, projects.id],
    }),
    check("transactions_amount_positive_chk", sql`${t.amountCents} > 0`),
    uniqueIndex("transactions_reversal_once_idx")
      .on(t.tenantId, t.reversalOfId)
      .where(sql`${t.reversalOfId} is not null`),
    index("transactions_project_idx").on(t.tenantId, t.projectId),
    uniqueIndex("transactions_tenant_pair").on(t.tenantId, t.id),
    foreignKey({
      name: "transactions_customerId_tenant_fk",
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    foreignKey({
      name: "transactions_vendorId_tenant_fk",
      columns: [t.tenantId, t.vendorId],
      foreignColumns: [vendors.tenantId, vendors.id],
    }),
    foreignKey({
      name: "transactions_invoiceId_tenant_fk",
      columns: [t.tenantId, t.invoiceId],
      foreignColumns: [invoices.tenantId, invoices.id],
    }),
    foreignKey({
      name: "transactions_purchaseOrderId_tenant_fk",
      columns: [t.tenantId, t.purchaseOrderId],
      foreignColumns: [purchaseOrders.tenantId, purchaseOrders.id],
    }),
    foreignKey({
      name: "transactions_receiptDocumentId_tenant_fk",
      columns: [t.tenantId, t.receiptDocumentId],
      foreignColumns: [documents.tenantId, documents.id],
    }),

    index("transactions_tenant_idx").on(t.tenantId),
    index("transactions_date_idx").on(t.tenantId, t.transactionDate),
    index("transactions_list_page_idx").on(t.tenantId, t.transactionDate, t.id),
  ],
).enableRLS();

// ============================================================================
// 7. HRMS (EMPLOYEES, ATTENDANCE, LEAVE, JURISDICTION-AWARE PAYROLL)
// ============================================================================

export const employees = pgTable(
  "employees",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    employeeCode: text("employee_code").notNull(),
    fullName: text("full_name").notNull(),
    email: text("email").notNull(),
    phone: text("phone"),
    department: text("department").notNull(),
    designation: text("designation").notNull(),
    joiningDate: text("joining_date").notNull(),
    employmentStatus: text("employment_status").notNull().default("active"),
    managerName: text("manager_name"),
    jurisdiction: text("jurisdiction").notNull().default("IN"),
    baseSalaryCents: bigint("base_salary_cents", { mode: "number" })
      .notNull()
      .default(0),
    allowancesCents: bigint("allowances_cents", { mode: "number" })
      .notNull()
      .default(0),
    deductionsCents: bigint("deductions_cents", { mode: "number" })
      .notNull()
      .default(0),
    taxRateBps: integer("tax_rate_bps").notNull().default(1000),
    leaveBalanceAnnual: integer("leave_balance_annual").notNull().default(18),
    leaveBalanceSick: integer("leave_balance_sick").notNull().default(10),
    confidentialNotes: text("confidential_notes"),
    documentId: integer("document_id").references(() => documents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("employees_tenant_pair").on(t.tenantId, t.id),
    foreignKey({
      name: "employees_documentId_tenant_fk",
      columns: [t.tenantId, t.documentId],
      foreignColumns: [documents.tenantId, documents.id],
    }),

    index("employees_tenant_idx").on(t.tenantId),
    uniqueIndex("employees_code_idx").on(t.tenantId, t.employeeCode),
  ],
).enableRLS();

export const attendanceRecords = pgTable(
  "attendance_records",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    employeeId: integer("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    checkInTime: text("check_in_time"),
    checkOutTime: text("check_out_time"),
    status: text("status").notNull().default("present"), // present | late | absent | remote | on_leave
    workMinutes: integer("work_minutes").notNull().default(0),
    notes: text("notes"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "attendance_records_employeeId_tenant_fk",
      columns: [t.tenantId, t.employeeId],
      foreignColumns: [employees.tenantId, employees.id],
    }),

    index("attendance_tenant_date_idx").on(t.tenantId, t.date),
    uniqueIndex("attendance_emp_date_idx").on(t.tenantId, t.employeeId, t.date),
  ],
).enableRLS();

export const leaveRequests = pgTable(
  "leave_requests",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    employeeId: integer("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    leaveType: text("leave_type").notNull().default("annual"),
    startDate: text("start_date").notNull(),
    endDate: text("end_date").notNull(),
    days: integer("days").notNull(),
    reason: text("reason").notNull(),
    status: text("status").notNull().default("pending"), // pending | approved | rejected
    reviewerName: text("reviewer_name"),
    reviewedAt: timestamp("reviewed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "leave_requests_employeeId_tenant_fk",
      columns: [t.tenantId, t.employeeId],
      foreignColumns: [employees.tenantId, employees.id],
    }),
    index("leave_requests_tenant_idx").on(t.tenantId),
  ],
).enableRLS();

export const payrollRuns = pgTable(
  "payroll_runs",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    employeeId: integer("employee_id")
      .notNull()
      .references(() => employees.id, { onDelete: "cascade" }),
    period: text("period").notNull(), // YYYY-MM
    jurisdiction: text("jurisdiction").notNull().default("IN"),
    statutoryLabel: text("statutory_label").notNull().default("PF/ESI & TDS"),
    baseSalaryCents: bigint("base_salary_cents", { mode: "number" }).notNull(),
    allowancesCents: bigint("allowances_cents", { mode: "number" }).notNull(),
    statutoryDeductionCents: bigint("statutory_deduction_cents", {
      mode: "number",
    }).notNull(),
    taxDeductionCents: bigint("tax_deduction_cents", {
      mode: "number",
    }).notNull(),
    netPayCents: bigint("net_pay_cents", { mode: "number" }).notNull(),
    status: text("status").notNull().default("processed"), // processed | paid
    paidAt: timestamp("paid_at"),
    transactionId: integer("transaction_id").references(() => transactions.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "payroll_runs_employeeId_tenant_fk",
      columns: [t.tenantId, t.employeeId],
      foreignColumns: [employees.tenantId, employees.id],
    }),
    foreignKey({
      name: "payroll_runs_transactionId_tenant_fk",
      columns: [t.tenantId, t.transactionId],
      foreignColumns: [transactions.tenantId, transactions.id],
    }),

    index("payroll_tenant_idx").on(t.tenantId),
    uniqueIndex("payroll_emp_period_idx").on(
      t.tenantId,
      t.employeeId,
      t.period,
    ),
    uniqueIndex("payroll_transaction_once_idx")
      .on(t.tenantId, t.transactionId)
      .where(sql`${t.transactionId} is not null`),
  ],
).enableRLS();

// ============================================================================
// 8. PROJECT & TASK MANAGEMENT
// ============================================================================

export const projects = pgTable(
  "projects",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    customerId: integer("customer_id").references(() => customers.id, {
      onDelete: "set null",
    }),
    code: text("code").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    budgetCents: bigint("budget_cents", { mode: "number" })
      .notNull()
      .default(0),
    spentCents: bigint("spent_cents", { mode: "number" }).notNull().default(0),
    status: text("status").notNull().default("active"), // planning | active | delayed | on_hold | completed
    startDate: text("start_date").notNull(),
    deadline: text("deadline").notNull(),
    teamMembers: jsonb("team_members").$type<string[]>().notNull().default([]),
    ownerName: text("owner_name").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("projects_tenant_pair").on(t.tenantId, t.id),
    foreignKey({
      name: "projects_customerId_tenant_fk",
      columns: [t.tenantId, t.customerId],
      foreignColumns: [customers.tenantId, customers.id],
    }),
    index("projects_tenant_idx").on(t.tenantId),
    check("projects_spend_nonnegative_chk", sql`${t.spentCents} >= 0`),
  ],
).enableRLS();

export const tasks = pgTable(
  "tasks",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    projectId: integer("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    title: text("title").notNull(),
    description: text("description"),
    assigneeUserId: integer("assignee_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    assigneeName: text("assignee_name"),
    priority: text("priority").notNull().default("medium"), // low | medium | high | urgent
    status: text("status").notNull().default("todo"), // todo | in_progress | review | done
    dueDate: text("due_date"),
    attachmentDocumentId: integer("attachment_document_id").references(
      () => documents.id,
      { onDelete: "set null" },
    ),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("tasks_tenant_pair").on(t.tenantId, t.id),
    foreignKey({
      name: "tasks_projectId_tenant_fk",
      columns: [t.tenantId, t.projectId],
      foreignColumns: [projects.tenantId, projects.id],
    }),
    foreignKey({
      name: "tasks_attachmentDocumentId_tenant_fk",
      columns: [t.tenantId, t.attachmentDocumentId],
      foreignColumns: [documents.tenantId, documents.id],
    }),

    index("tasks_tenant_idx").on(t.tenantId),
    index("tasks_project_idx").on(t.tenantId, t.projectId),
    index("tasks_open_due_idx")
      .on(t.tenantId, t.dueDate)
      .where(sql`${t.status} <> 'done'`),
  ],
).enableRLS();

export const taskComments = pgTable(
  "task_comments",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    authorName: text("author_name").notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "task_comments_taskId_tenant_fk",
      columns: [t.tenantId, t.taskId],
      foreignColumns: [tasks.tenantId, tasks.id],
    }),
    index("task_comments_task_idx").on(t.tenantId, t.taskId),
  ],
).enableRLS();

// ============================================================================
// 9. WORKFLOW AUTOMATION ENGINE
// ============================================================================

export interface WorkflowCondition {
  field: string;
  operator: "eq" | "neq" | "gt" | "lt" | "contains";
  value: string | number;
}

export interface WorkflowAction {
  type:
    | "notify"
    | "create_task"
    | "send_invoice_reminder"
    | "delay"
    | "require_approval"
    | "log_audit";
  targetRole?: string;
  title?: string;
  message?: string;
  priority?: string;
  delayMinutes?: number;
}

export const workflows = pgTable(
  "workflows",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    triggerEvent: text("trigger_event").notNull(), // lead.created | invoice.overdue | stock.low | leave.requested | task.overdue | invoice.paid | schedule.daily
    scheduleExpression: text("schedule_expression"),
    conditions: jsonb("conditions")
      .$type<WorkflowCondition[]>()
      .notNull()
      .default([]),
    actions: jsonb("actions").$type<WorkflowAction[]>().notNull().default([]),
    approvalStatus: text("approval_status")
      .notNull()
      .default("pending_approval"), // draft | pending_approval | approved
    approvedByName: text("approved_by_name"),
    isEnabled: boolean("is_enabled").notNull().default(false),
    generatedByAi: boolean("generated_by_ai").notNull().default(false),
    retryLimit: integer("retry_limit").notNull().default(2),
    runCount: integer("run_count").notNull().default(0),
    lastRunAt: timestamp("last_run_at"),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("workflows_tenant_pair").on(t.tenantId, t.id),
    index("workflows_tenant_idx").on(t.tenantId),
  ],
).enableRLS();

export const workflowExecutions = pgTable(
  "workflow_executions",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    workflowId: integer("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    workflowName: text("workflow_name").notNull(),
    triggerEvent: text("trigger_event").notNull(),
    status: text("status").notNull().default("completed"), // completed | awaiting_approval | scheduled | failed
    attemptCount: integer("attempt_count").notNull().default(1),
    nextStep: integer("next_step").notNull().default(0),
    runAfter: timestamp("run_after").notNull().defaultNow(),
    eventKey: text("event_key"),
    triggerPayload: jsonb("trigger_payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    stepLogs: jsonb("step_logs")
      .$type<
        Array<{ step: string; status: string; detail: string; at: string }>
      >()
      .notNull()
      .default([]),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at").notNull().defaultNow(),
    completedAt: timestamp("completed_at"),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "workflow_executions_workflowId_tenant_fk",
      columns: [t.tenantId, t.workflowId],
      foreignColumns: [workflows.tenantId, workflows.id],
    }),
    index("workflow_exec_tenant_idx").on(t.tenantId),
    index("workflow_exec_due_idx").on(t.status, t.runAfter),
    index("workflow_exec_completed_idx").on(t.status, t.completedAt),
    uniqueIndex("workflow_event_once_idx").on(t.workflowId, t.eventKey),
  ],
).enableRLS();

// ============================================================================
// 9B. FINANCIAL REQUEST IDEMPOTENCY (7-DAY REPLAY RECEIPTS)
// ============================================================================

export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    operation: text("operation").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status"),
    responseBody: jsonb("response_body").$type<Record<string, unknown>>(),
    createdByUserId: integer("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    tenantPolicy(),
    check("idempotency_expiry_chk", sql`${t.expiresAt} > ${t.createdAt}`),
    uniqueIndex("idempotency_tenant_key_idx").on(t.tenantId, t.key),
    index("idempotency_expiry_idx").on(t.expiresAt),
  ],
).enableRLS();

// ============================================================================
// 10. NOTIFICATIONS, OPSPILOT AI & BILLING
// ============================================================================

export const notifications = pgTable(
  "notifications",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: integer("user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    targetRole: text("target_role"),
    title: text("title").notNull(),
    message: text("message").notNull(),
    type: text("type").notNull().default("info"), // info | success | warning | alert | automation
    link: text("link"),
    isRead: boolean("is_read").notNull().default(false),
    emailQueued: boolean("email_queued").notNull().default(false),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    index("notifications_tenant_idx").on(t.tenantId, t.isRead),
  ],
).enableRLS();

export interface AiPendingAction {
  id: string;
  actionType:
    "send_overdue_reminders" | "create_task" | "create_workflow_draft";
  summary: string;
  payload: Record<string, unknown>;
  status: "pending" | "confirmed" | "cancelled";
}

export const aiMessages = pgTable(
  "ai_messages",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(), // user | assistant
    content: text("content").notNull(),
    toolsUsed: jsonb("tools_used").$type<string[]>().notNull().default([]),
    structuredData: jsonb("structured_data")
      .$type<Record<string, unknown> | null>()
      .default(null),
    accessScope: text("access_scope"),
    pendingAction: jsonb("pending_action")
      .$type<AiPendingAction | null>()
      .default(null),
    tokensUsed: integer("tokens_used").notNull().default(0),
    provider: text("provider").notNull().default("deterministic"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    userOwnedTenantPolicy(),
    index("ai_messages_tenant_user_idx").on(t.tenantId, t.userId),
  ],
).enableRLS();

export const billingEvents = pgTable(
  "billing_events",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    previousPlan: text("previous_plan").notNull(),
    newPlan: text("new_plan").notNull(),
    amountInr: integer("amount_inr").notNull().default(0),
    description: text("description").notNull(),
    actorName: text("actor_name").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [tenantPolicy(), index("billing_events_tenant_idx").on(t.tenantId)],
).enableRLS();

export const rateWindows = pgTable(
  "rate_windows",
  {
    key: text("key").primaryKey(),
    hits: integer("hits").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("rate_window_expiry").on(t.expiresAt)],
);

// Only encrypted delivery payloads are retained while queued; terminal rows record status only.
export const mailJobs = pgTable(
  "mail_jobs",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").notNull(),
    payload: text("payload"),
    status: text("status").notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    runAfter: timestamp("run_after", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    finishedAt: timestamp("finished_at"),
    recipientHash: text("recipient_hash"),
    userId: integer("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    tenantId: integer("tenant_id").references(() => tenants.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    index("mail_due_idx").on(t.status, t.runAfter),
    index("mail_finished_idx").on(t.status, t.finishedAt),
    index("mail_recipient_idx").on(t.recipientHash, t.status),
    index("mail_tenant_idx").on(t.tenantId, t.status),
  ],
);

export const gatewayEvents = pgTable(
  "gateway_events",
  {
    eventId: text("event_id").primaryKey(),
    kind: text("kind").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("gateway_events_created_idx").on(t.createdAt)],
);

// Non-tenant control plane: opaque replica IDs and aggregate liveness only.
export const workerHeartbeats = pgTable(
  "worker_heartbeats",
  {
    workerId: text("worker_id").primaryKey(),
    service: text("service").notNull().default("worker"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    state: text("state").notNull().default("starting"),
    iterationStartedAt: timestamp("iteration_started_at", {
      withTimezone: true,
    }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
    lastFailureCode: text("last_failure_code"),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    iterations: integer("iterations").notNull().default(0),
    pollIntervalMs: integer("poll_interval_ms").notNull(),
    shuttingDown: boolean("shutting_down").notNull().default(false),
  },
  (t) => [
    index("worker_heartbeat_idx").on(t.heartbeatAt),
    check(
      "worker_heartbeat_counters_chk",
      sql`${t.consecutiveFailures} >= 0 and ${t.iterations} >= 0 and ${t.pollIntervalMs} between 100 and 300000`,
    ),
    check(
      "worker_heartbeat_state_chk",
      sql`${t.state} in ('starting', 'running', 'idle', 'stopping')`,
    ),
    check(
      "worker_heartbeat_identity_chk",
      sql`${t.service} = 'worker' and ${t.workerId} ~ '^[0-9a-f]{16,64}$'`,
    ),
    check(
      "worker_heartbeat_failure_class_chk",
      sql`${t.lastFailureCode} is null or ${t.lastFailureCode} in ('Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'AbortError', 'TimeoutError', 'ApiError', 'ZodError') or ${t.lastFailureCode} ~ '^PostgreSQL:[0-9A-Z]{5}$'`,
    ),
  ],
);
export const subscriptionInvoices = pgTable(
  "subscription_invoices",
  {
    invoiceId: text("invoice_id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id),
    subscriptionId: text("subscription_id").notNull(),
    chargeId: text("charge_id").unique(),
    plan: text("plan").$type<PlanTier>().notNull(),
    amountCents: integer("amount_cents").notNull(),
    refundedCents: integer("refunded_cents").notNull().default(0),
    currency: text("currency").notNull(),
    periodEnd: timestamp("period_end").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    index("subscription_invoice_workspace_idx").on(t.tenantId, t.periodEnd),
  ],
).enableRLS();

// UPI QR payment submissions: workspace owners file a transaction reference;
// platform administrators verify against the bank app before access activates.
export const upiPaymentClaims = pgTable(
  "upi_payment_claims",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    plan: text("plan").$type<PlanTier>().notNull(),
    amountInr: integer("amount_inr").notNull(),
    reference: text("reference").notNull(),
    note: text("note"),
    status: text("status")
      .$type<"pending" | "verified" | "rejected">()
      .notNull()
      .default("pending"),
    reviewReason: text("review_reason"),
    reviewedAt: timestamp("reviewed_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("upi_claims_reference_idx").on(t.reference),
    index("upi_claims_tenant_idx").on(t.tenantId),
    index("upi_claims_status_idx").on(t.status),
    check("upi_claims_plan_chk", sql`${t.plan} in ('starter','pro','business')`),
    check("upi_claims_amount_chk", sql`${t.amountInr} > 0`),
    check("upi_claims_status_chk", sql`${t.status} in ('pending','verified','rejected')`),
    check(
      "upi_claims_reviewed_chk",
      sql`(${t.status} = 'pending' and ${t.reviewedAt} is null) or (${t.status} <> 'pending' and ${t.reviewedAt} is not null)`,
    ),
  ],
).enableRLS();

// Public support & contact messages submitted from /support. No workspace
// linkage by design; platform administrators triage them from the console.
export const supportTickets = pgTable(
  "support_tickets",
  {
    id: serial("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    topic: text("topic")
      .$type<"billing" | "payments" | "account" | "technical" | "other">()
      .notNull()
      .default("other"),
    message: text("message").notNull(),
    status: text("status")
      .$type<"open" | "responded" | "closed">()
      .notNull()
      .default("open"),
    responseNote: text("response_note"),
    respondedAt: timestamp("responded_at"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("support_tickets_status_idx").on(t.status),
    index("support_tickets_created_idx").on(t.createdAt),
    check(
      "support_tickets_topic_chk",
      sql`${t.topic} in ('billing','payments','account','technical','other')`,
    ),
    check(
      "support_tickets_status_chk",
      sql`${t.status} in ('open','responded','closed')`,
    ),
  ],
);

export const projectTime = pgTable(
  "project_time",
  {
    id: serial("id").primaryKey(),
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id),
    minutes: integer("minutes").notNull(),
    workDate: text("work_date").notNull(),
  },
  (t) => [
    tenantPolicy(),
    foreignKey({
      name: "project_time_projectId_tenant_fk",
      columns: [t.tenantId, t.projectId],
      foreignColumns: [projects.tenantId, projects.id],
    }),
    index("project_time_workspace_idx").on(t.tenantId, t.projectId),
  ],
).enableRLS();

// Minimal product telemetry: no user identifiers, search terms, or financial values.
export const workspaceActivity = pgTable(
  "workspace_activity",
  {
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    module: text("module").notNull(),
    requests: integer("requests").notNull().default(1),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("workspace_activity_once_idx").on(t.tenantId, t.day, t.module),
    index("workspace_activity_day_idx").on(t.day),
  ],
).enableRLS();
export const milestones = pgTable(
  "workspace_milestones",
  {
    tenantId: integer("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    step: text("step").notNull(),
    reachedAt: timestamp("reached_at").notNull().defaultNow(),
  },
  (t) => [
    tenantPolicy(),
    uniqueIndex("workspace_milestone_once_idx").on(t.tenantId, t.step),
  ],
).enableRLS();

// A read receipt belongs to one user; a broadcast's state must not change for their teammates.
export const notificationReads = pgTable(
  "notification_reads",
  {
    notificationId: integer("notification_id")
      .notNull()
      .references(() => notifications.id, { onDelete: "cascade" }),
    userId: integer("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [
    notificationReceiptPolicy(),
    uniqueIndex("notification_read_once").on(t.notificationId, t.userId),
  ],
).enableRLS();

// Migrator-only evidence retained after a tenant and its append-only audit rows
// are erased. Runtime receives no table grant; there is deliberately no tenant FK.
export const workspacePurgeReceipts = pgTable("workspace_purge_receipts", {
  receiptId: uuid("receipt_id").primaryKey().defaultRandom(),
  tenantId: integer("tenant_id").notNull().unique(),
  slugSha256: text("slug_sha256").notNull(),
  approvalRef: text("approval_ref").notNull(),
  purgedBy: text("purged_by").notNull(),
  purgedAt: timestamp("purged_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ============================================================================
// 15. COMMERCE INTEGRATION ENGINE (tenant-owned, durable, encrypted)
// ============================================================================

export type IntegrationProvider = "custom" | "shopify" | "woocommerce" | "csv";
export type IntegrationMode = "webhook" | "api" | "csv";
export type IntegrationStockMode = "orders" | "external" | "off";
export interface IntegrationConfig {
  stockMode: IntegrationStockMode;
  updateExisting: boolean;
  allowGuest: boolean;
  pageSize: number;
  resources: string[];
  locationId?: string;
}

export const integrations = pgTable("integrations", {
  id: serial("id").primaryKey(),
  tenantId: integer("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  provider: text("provider").$type<IntegrationProvider>().notNull(),
  name: text("name").notNull(),
  mode: text("mode").$type<IntegrationMode>().notNull(),
  status: text("status").notNull().default("active"),
  webhookTokenHash: text("webhook_token_hash"),
  webhookTokenCiphertext: text("webhook_token_ciphertext"),
  webhookSecretCiphertext: text("webhook_secret_ciphertext"),
  credentialsCiphertext: text("credentials_ciphertext"),
  credentialExpiresAt: timestamp("credential_expires_at", { withTimezone: true }),
  baseUrl: text("base_url"),
  config: jsonb("config").$type<IntegrationConfig>().notNull(),
  syncIntervalMinutes: integer("sync_interval_minutes").notNull().default(0),
  nextSyncAt: timestamp("next_sync_at", { withTimezone: true }),
  lastSyncAt: timestamp("last_sync_at", { withTimezone: true }),
  lastErrorCode: text("last_error_code"),
  createdByUserId: integer("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  tenantPolicy(),
  uniqueIndex("integrations_tenant_pair").on(t.tenantId, t.id),
  uniqueIndex("integrations_webhook_hash_idx").on(t.webhookTokenHash),
  index("integrations_tenant_idx").on(t.tenantId),
  index("integrations_next_sync_idx").on(t.nextSyncAt).where(sql`${t.status} = 'active'`),
  check("integrations_provider_chk", sql`${t.provider} in ('custom','shopify','woocommerce','csv')`),
  check("integrations_mode_chk", sql`${t.mode} in ('webhook','api','csv')`),
  check("integrations_status_chk", sql`${t.status} in ('active','disconnected')`),
  check("integrations_interval_chk", sql`${t.syncIntervalMinutes} between 0 and 1440`),
]).enableRLS();

export const integrationRuns = pgTable("integration_runs", {
  id: serial("id").primaryKey(),
  tenantId: integer("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  integrationId: integer("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  source: text("source").notNull(),
  status: text("status").notNull().default("queued"),
  resourceIndex: integer("resource_index").notNull().default(0),
  page: integer("page").notNull().default(1),
  cursorCiphertext: text("cursor_ciphertext"),
  attempts: integer("attempts").notNull().default(0),
  runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
  leaseToken: text("lease_token"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  lastErrorCode: text("last_error_code"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  tenantPolicy(),
  uniqueIndex("integration_runs_tenant_pair").on(t.tenantId,t.id),
  foreignKey({ name: "integration_runs_integration_tenant_fk", columns: [t.tenantId,t.integrationId], foreignColumns: [integrations.tenantId,integrations.id] }),
  index("integration_runs_tenant_idx").on(t.tenantId,t.integrationId,t.createdAt),
  index("integration_runs_due_idx").on(t.status,t.runAfter),
  check("integration_runs_source_chk", sql`${t.source} in ('manual','scheduled','csv')`),
  check("integration_runs_status_chk", sql`${t.status} in ('queued','running','completed','failed','cancelled')`),
  check("integration_runs_attempts_chk", sql`${t.attempts} >= 0 and ${t.page} >= 1 and ${t.resourceIndex} >= 0`),
]).enableRLS();

export const integrationEvents = pgTable("integration_events", {
  id: serial("id").primaryKey(),
  tenantId: integer("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  integrationId: integer("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  runId: integer("run_id").references(() => integrationRuns.id, { onDelete: "set null" }),
  eventKey: text("event_key").notNull(),
  eventType: text("event_type").notNull(),
  source: text("source").notNull(),
  rowNumber: integer("row_number"),
  payloadCiphertext: text("payload_ciphertext"),
  payloadHash: text("payload_hash").notNull(),
  status: text("status").notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(6),
  runAfter: timestamp("run_after", { withTimezone: true }).notNull().defaultNow(),
  leaseToken: text("lease_token"),
  leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
  lastErrorCode: text("last_error_code"),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  tenantPolicy(),
  foreignKey({ name: "integration_events_integration_tenant_fk", columns: [t.tenantId,t.integrationId], foreignColumns: [integrations.tenantId,integrations.id] }),
  foreignKey({ name: "integration_events_run_tenant_fk", columns: [t.tenantId,t.runId], foreignColumns: [integrationRuns.tenantId,integrationRuns.id] }),
  uniqueIndex("integration_events_key_idx").on(t.integrationId,t.eventKey),
  index("integration_events_tenant_idx").on(t.tenantId,t.integrationId,t.createdAt),
  index("integration_events_due_idx").on(t.status,t.runAfter),
  index("integration_events_run_idx").on(t.tenantId,t.runId),
  check("integration_events_source_chk", sql`${t.source} in ('webhook','api','csv')`),
  check("integration_events_status_chk", sql`${t.status} in ('queued','processing','processed','skipped','failed')`),
  check("integration_events_attempts_chk", sql`${t.attempts} >= 0 and ${t.maxAttempts} between 1 and 20`),
]).enableRLS();

export const integrationObjects = pgTable("integration_objects", {
  id: serial("id").primaryKey(),
  tenantId: integer("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  integrationId: integer("integration_id").notNull().references(() => integrations.id, { onDelete: "cascade" }),
  kind: text("kind").notNull(),
  externalId: text("external_id").notNull(),
  localId: integer("local_id").notNull(),
  version: text("version"),
  fingerprint: text("fingerprint"),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  tenantPolicy(),
  foreignKey({ name: "integration_objects_integration_tenant_fk", columns: [t.tenantId,t.integrationId], foreignColumns: [integrations.tenantId,integrations.id] }),
  uniqueIndex("integration_objects_external_idx").on(t.integrationId,t.kind,t.externalId),
  index("integration_objects_tenant_idx").on(t.tenantId,t.integrationId,t.kind),
  check("integration_objects_kind_chk", sql`${t.kind} in ('customer','product','order','payment','refund','stock')`),
]).enableRLS();
