import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { pool } from "@/db";
import { captureTenantScope, runInTenantScope } from "@/db/tenant-context";
import type { WorkspaceRole } from "@/db/schema";
import type { AuthContext } from "@/lib/auth";
import { ApiError } from "@/lib/http";
import {
  captureRequestTelemetry,
  logDeferredRequestError,
  runInRequestTelemetry,
} from "@/lib/observability";
import {
  canViewPayroll,
  resolveUserPermissions,
  type Permission,
} from "@/lib/permissions";

const DEFAULT_BATCH_SIZE = 500;
const EXPORT_SCHEMA = "opspilot-privacy-ndjson/v1";

const COMMON_EXCLUSIONS = [
  "Password hashes, session/CSRF hashes, verification/reset tokens, invitation codes/hashes, encrypted AI keys, Stripe customer identifiers, mail payloads and idempotency response bodies are never exported.",
  "Raw document bodies and extracted text previews are excluded; authorized document/version metadata includes a SHA-256 of decoded file bytes for a separate authenticated download workflow.",
  "Rate-limit windows, gateway deduplication, internal product telemetry, AI provider internals/token counters and transient workflow payloads/error logs are operational data and are excluded.",
  "This primary-database export does not claim erasure or export of encrypted backups, SMTP/provider logs or external subprocessors.",
];

const ACCOUNT_EXCLUSIONS = [
  "Tenant-controller CRM, finance, procurement, inventory, project, task, document and audit records are not copied into an individual account export; use a separately permission-scoped workspace export.",
  "Other members' records, role/broadcast notifications and confidential HR notes are excluded. Only the caller's directly addressable identity and self-service records are included.",
];

const WORKSPACE_EXCLUSIONS = [
  "User-specific notifications, notification receipts and login/session metadata belong to individual account exports, not a workspace-wide export. AI conversations are user-owned under RLS; workspace export includes only the caller's own AI messages, including for owners.",
  "HR compensation requires hrms:payroll or hrms:confidential; confidential notes additionally require hrms:confidential. Members/invitations require workspace:users; audit requires workspace:audit.",
];

interface DatasetSpec {
  name: string;
  from: string;
  columns: string;
  where: string;
  key: string;
  keyField: string;
  keyType: "integer" | "text";
  permission: string;
  scopeId: number;
  extraParams: unknown[];
}

interface PlannedDataset extends DatasetSpec {
  rows: number;
  chunks: number;
}

interface ExportPlan {
  header: Record<string, unknown>;
  datasets: DatasetSpec[];
}

interface SpecInput {
  name: string;
  from: string;
  columns: string;
  where?: string;
  key?: string;
  keyField?: string;
  keyType?: "integer" | "text";
}

function spec(
  input: SpecInput,
): Omit<DatasetSpec, "permission" | "scopeId" | "extraParams"> {
  const keyField = input.keyField || "id";
  return {
    ...input,
    key: input.key || keyField,
    keyField,
    keyType: input.keyType || "integer",
    where: input.where || "tenant_id = $1",
  };
}

function documentVisibilityPredicate(
  alias: string,
  role: WorkspaceRole,
  permissions: ReadonlySet<string>,
): string | null {
  if (role === "owner" || role === "administrator") return null;
  const allowed: string[] = [];
  if (permissions.has("documents:view")) allowed.push("workspace");
  if (
    role === "manager" ||
    role === "hr_manager" ||
    role === "accountant" ||
    permissions.has("documents:restricted")
  )
    allowed.push("managers");
  if (role === "hr_manager" || permissions.has("hrms:confidential"))
    allowed.push("hr_only");
  if (role === "accountant" || permissions.has("finance:write"))
    allowed.push("finance_only");
  if (allowed.length === 0) return "false";
  return `${alias}.visibility in (${allowed.map((v) => `'${v}'`).join(",")})`;
}

function workspaceSpecs(
  scopeId: number,
  role: WorkspaceRole,
  permissions: ReadonlySet<string>,
): DatasetSpec[] {
  const result: DatasetSpec[] = [];
  const add = (
    permission: Permission | Permission[] | null,
    input: SpecInput,
    mode: "any" | "all" = "any",
  ) => {
    const required = permission
      ? Array.isArray(permission)
        ? permission
        : [permission]
      : [];
    const allowed =
      required.length === 0 ||
      (mode === "all"
        ? required.every((p) => permissions.has(p))
        : required.some((p) => permissions.has(p)));
    if (allowed)
      result.push({
        ...spec(input),
        permission: required.length ? required.join("|") : "authenticated",
        scopeId,
        extraParams: [],
      });
  };

  add(null, {
    name: "workspace_profile",
    from: "tenants t",
    columns:
      "t.id, t.name, t.slug, t.industry, t.currency, t.jurisdiction, t.tax_label, t.default_tax_bps, t.tax_id, t.address, t.website, t.plan, t.lifecycle_status, t.closure_requested_at, t.purge_after, t.created_at, t.updated_at",
    where: "t.id = $1",
  });
  add("workspace:billing", {
    name: "workspace_billing",
    from: "tenants t",
    columns:
      "t.id, t.plan, t.billing_status, t.custom_price_inr, t.plan_config, t.paid_through",
    where: "t.id = $1",
  });
  add("workspace:manage", {
    name: "workspace_access_control",
    from: "tenants t",
    columns: "t.id, t.dashboard_widgets, t.role_permissions",
    where: "t.id = $1",
  });
  add("ai:configure", {
    name: "workspace_ai_configuration",
    from: "tenants t",
    columns:
      "t.id, t.ai_provider, t.ai_model, (t.ai_api_key_encrypted is not null) as has_ai_api_key",
    where: "t.id = $1",
  });
  add("workspace:users", {
    name: "workspace_members",
    from: "workspace_members m join users u on u.id = m.user_id",
    columns:
      "m.id, m.tenant_id, m.user_id, u.email, u.full_name, u.account_status, m.role, m.title, m.custom_permissions, m.status, m.created_at",
    where: "m.tenant_id = $1",
    key: "m.id",
  });
  add("workspace:users", {
    name: "workspace_invitations",
    from: "workspace_invitations i",
    columns:
      "i.id, i.tenant_id, i.email, i.role, i.status, i.expires_at, i.created_at",
    where: "i.tenant_id = $1",
    key: "i.id",
  });
  add("crm:view", {
    name: "customers",
    from: "customers",
    columns:
      "id, tenant_id, name, company, email, phone, address, customer_type, tags, notes, assigned_user_id, assigned_name, total_spent_cents, status, created_at, updated_at",
  });
  add("crm:view", {
    name: "leads",
    from: "leads",
    columns:
      "id, tenant_id, customer_id, title, contact_name, company, email, phone, source, estimated_value_cents, priority, stage, assigned_user_id, assigned_name, follow_up_date, notes, created_at, updated_at",
  });
  add("crm:view", {
    name: "customer_communications",
    from: "customer_communications",
    columns:
      "id, tenant_id, customer_id, user_id, author_name, channel, subject, content, created_at",
  });
  add("sales:view", {
    name: "invoices",
    from: "invoices",
    columns:
      "id, tenant_id, project_id, customer_id, doc_type, invoice_number, status, issue_date, due_date, subtotal_cents, discount_cents, tax_cents, total_cents, paid_cents, refunded_cents, balance_cents, currency, notes, reminder_count, last_reminder_at, created_by_user_id, created_at, updated_at",
  });
  add("sales:view", {
    name: "invoice_items",
    from: "invoice_items",
    columns:
      "id, tenant_id, invoice_id, product_id, description, quantity, unit_price_cents, discount_cents, tax_rate_bps, tax_amount_cents, line_total_cents",
  });
  add("finance:view", {
    name: "transactions",
    from: "transactions",
    columns:
      "id, tenant_id, project_id, entry_number, type, direction, category, amount_cents, payment_method, transaction_date, description, customer_id, vendor_id, invoice_id, purchase_order_id, receipt_document_id, status, reversal_of_id, actor_name, created_by_user_id, created_at",
  });
  add("workspace:billing", {
    name: "billing_events",
    from: "billing_events",
    columns:
      "id, tenant_id, previous_plan, new_plan, amount_inr, description, actor_name, created_at",
  });
  add("workspace:billing", {
    name: "subscription_invoices",
    from: "subscription_invoices",
    columns:
      "invoice_id, tenant_id, plan, amount_cents, refunded_cents, currency, period_end, created_at",
    key: "invoice_id",
    keyField: "invoice_id",
    keyType: "text",
  });
  add("procurement:view", {
    name: "vendors",
    from: "vendors",
    columns:
      "id, tenant_id, name, contact_name, email, phone, address, category, tax_id, payment_terms, rating, notes, status, created_at, updated_at",
  });
  add("procurement:view", {
    name: "purchase_orders",
    from: "purchase_orders",
    columns:
      "id, tenant_id, vendor_id, po_number, status, order_date, expected_date, received_date, vendor_invoice_number, subtotal_cents, tax_cents, total_cents, paid_cents, balance_cents, notes, approved_by_name, created_by_user_id, created_at, updated_at",
  });
  add("procurement:view", {
    name: "purchase_order_items",
    from: "purchase_order_items",
    columns:
      "id, tenant_id, purchase_order_id, product_id, description, quantity, received_quantity, unit_cost_cents, tax_rate_bps, line_total_cents",
  });
  add("inventory:view", {
    name: "products",
    from: "products",
    columns:
      "id, tenant_id, vendor_id, sku, name, category, item_type, description, image_url, unit, purchase_price_cents, selling_price_cents, tax_rate_bps, stock_quantity, reorder_level, status, created_at, updated_at",
  });
  add("inventory:view", {
    name: "stock_movements",
    from: "stock_movements",
    columns:
      "id, tenant_id, product_id, movement_type, quantity_delta, previous_stock, new_stock, reference_type, reference_id, reason, actor_name, created_by_user_id, created_at",
  });
  add("projects:view", {
    name: "projects",
    from: "projects",
    columns:
      "id, tenant_id, customer_id, code, name, description, budget_cents, spent_cents, status, start_date, deadline, team_members, owner_name, created_at, updated_at",
  });
  add("projects:view", {
    name: "tasks",
    from: "tasks",
    columns:
      "id, tenant_id, project_id, title, description, assignee_user_id, assignee_name, priority, status, due_date, attachment_document_id, created_by_user_id, created_at, updated_at",
  });
  add("projects:view", {
    name: "task_comments",
    from: "task_comments",
    columns:
      "id, tenant_id, task_id, user_id, author_name, content, created_at",
  });
  add("projects:view", {
    name: "project_time",
    from: "project_time",
    columns: "id, tenant_id, project_id, user_id, minutes, work_date",
  });
  add(["hrms:view", "hrms:payroll"], {
    name: "employees",
    from: "employees e",
    columns:
      "e.id, e.tenant_id, e.user_id, e.employee_code, e.full_name, e.email, e.phone, e.department, e.designation, e.joining_date, e.employment_status, e.manager_name, e.jurisdiction, e.leave_balance_annual, e.leave_balance_sick, e.document_id, e.created_at, e.updated_at",
    where: "e.tenant_id = $1",
    key: "e.id",
  });
  add(["hrms:view", "hrms:payroll"], {
    name: "attendance_records",
    from: "attendance_records",
    columns:
      "id, tenant_id, employee_id, date, check_in_time, check_out_time, status, work_minutes, notes, created_at",
  });
  add(["hrms:view", "hrms:payroll"], {
    name: "leave_requests",
    from: "leave_requests",
    columns:
      "id, tenant_id, employee_id, leave_type, start_date, end_date, days, reason, status, reviewer_name, reviewed_at, created_at",
  });
  if (canViewPayroll(permissions)) {
    add(null, {
      name: "employee_compensation",
      from: "employees e",
      columns:
        "e.id, e.tenant_id, e.employee_code, e.base_salary_cents, e.allowances_cents, e.deductions_cents, e.tax_rate_bps",
      where: "e.tenant_id = $1",
      key: "e.id",
    });
    result[result.length - 1].permission = "hrms:payroll|hrms:confidential";
    add(null, {
      name: "payroll_runs",
      from: "payroll_runs",
      columns:
        "id, tenant_id, employee_id, period, jurisdiction, statutory_label, base_salary_cents, allowances_cents, statutory_deduction_cents, tax_deduction_cents, net_pay_cents, status, paid_at, transaction_id, created_at",
    });
    result[result.length - 1].permission = "hrms:payroll|hrms:confidential";
  }
  add("hrms:confidential", {
    name: "employee_confidential_notes",
    from: "employees e",
    columns:
      "e.id, e.tenant_id, e.employee_code, e.confidential_notes, e.updated_at",
    where: "e.tenant_id = $1",
    key: "e.id",
  });
  if (permissions.has("documents:view")) {
    const visible = documentVisibilityPredicate("d", role, permissions);
    if (visible !== "false") {
      add(null, {
        name: "document_metadata",
        from: "documents d",
        columns:
          "d.id, d.tenant_id, d.title, d.file_name, d.mime_type, d.size_bytes, d.category, d.visibility, d.current_version, case when d.content_base64 is null then null else encode(sha256(decode(d.content_base64, 'base64')), 'hex') end as content_sha256, d.expires_at, d.uploaded_by_user_id, d.uploader_name, d.created_at, d.updated_at",
        where: `d.tenant_id = $1${visible ? ` and ${visible}` : ""}`,
        key: "d.id",
      });
      result[result.length - 1].permission = "documents:view+visibility";
      add(null, {
        name: "document_version_metadata",
        from: "document_versions v join documents d on d.id = v.document_id and d.tenant_id = v.tenant_id",
        columns:
          "v.id, v.tenant_id, v.document_id, v.version_number, v.file_name, v.mime_type, v.size_bytes, case when v.content_base64 is null then null else encode(sha256(decode(v.content_base64, 'base64')), 'hex') end as content_sha256, v.change_note, v.uploader_name, v.created_at",
        where: `v.tenant_id = $1${visible ? ` and ${visible}` : ""}`,
        key: "v.id",
      });
      result[result.length - 1].permission = "documents:view+visibility";
    }
  }
  if (permissions.has("ai:use")) {
    add(null, {
      name: "ai_messages",
      from: "ai_messages",
      columns:
        "id, tenant_id, user_id, role, content, tools_used, structured_data, created_at",
    });
    result[result.length - 1].permission = "ai:use+self";
  }
  add("automation:view", {
    name: "workflows",
    from: "workflows",
    columns:
      "id, tenant_id, name, description, trigger_event, schedule_expression, conditions, actions, approval_status, approved_by_name, is_enabled, generated_by_ai, retry_limit, run_count, last_run_at, created_by_user_id, created_at, updated_at",
  });
  add("automation:view", {
    name: "workflow_executions",
    from: "workflow_executions",
    columns:
      "id, tenant_id, workflow_id, workflow_name, trigger_event, status, attempt_count, next_step, run_after, event_key, started_at, completed_at",
  });
  add("workspace:audit", {
    name: "audit_logs",
    from: "audit_logs",
    columns:
      "id, tenant_id, user_id, actor_name, action, module, entity_type, entity_id, summary, created_at",
  });
  return result;
}

interface MembershipRow {
  id: number;
  tenant_id: number;
  role: WorkspaceRole;
  custom_permissions: string[] | null;
  member_status: string;
  lifecycle_status: string;
  role_permissions: Record<string, string[]>;
  workspace_name: string;
  workspace_slug: string;
}

async function queryMemberships(client: PoolClient, userId: number) {
  const result = await client.query<MembershipRow>(
    `select m.id, m.tenant_id, m.role, m.custom_permissions,
      m.status as member_status, t.lifecycle_status, t.role_permissions,
      t.name as workspace_name, t.slug as workspace_slug
     from workspace_members m join tenants t on t.id = m.tenant_id
     where m.user_id = $1 order by m.tenant_id, m.id`,
    [userId],
  );
  return result.rows;
}

async function setLocalScope(
  client: PoolClient,
  tenantId: number,
  userId: number,
) {
  await client.query(
    "select set_config('opspilot.tenant_id', $1, true), set_config('opspilot.user_id', $2, true)",
    [String(tenantId), String(userId)],
  );
}

async function workspacePlan(
  client: PoolClient,
  ctx: AuthContext,
  exportId: string,
  batchSize: number,
): Promise<ExportPlan> {
  const current = await client.query<{
    account_status: string;
    member_status: string;
    role: WorkspaceRole;
    custom_permissions: string[] | null;
    lifecycle_status: string;
    role_permissions: Record<string, string[]>;
    name: string;
    slug: string;
  }>(
    `select u.account_status, m.status as member_status, m.role,
      m.custom_permissions, t.lifecycle_status, t.role_permissions, t.name, t.slug
     from users u
     join workspace_members m on m.user_id = u.id and m.tenant_id = $1
     join tenants t on t.id = m.tenant_id
     where u.id = $2 and t.id = $1`,
    [ctx.tenantId, ctx.user.id],
  );
  const row = current.rows[0];
  if (
    !row ||
    row.account_status !== "active" ||
    row.member_status !== "active" ||
    (row.lifecycle_status === "closing" && row.role !== "owner")
  )
    throw new ApiError(401, "Export access is no longer active.");
  const permissions = resolveUserPermissions({
    role: row.role,
    tenantRolePermissions: row.role_permissions,
    customPermissions: row.custom_permissions,
  });
  const datasets = workspaceSpecs(ctx.tenantId, row.role, permissions);
  return {
    datasets,
    header: {
      type: "export_header",
      schema_version: EXPORT_SCHEMA,
      export_id: exportId,
      scope: "workspace",
      started_at: new Date().toISOString(),
      workspace: {
        id: ctx.tenantId,
        name: row.name,
        slug: row.slug,
        lifecycle_status: row.lifecycle_status,
      },
      actor: { user_id: ctx.user.id, role: row.role },
      snapshot: {
        isolation: "REPEATABLE READ",
        read_only: true,
        max_rows_per_query: batchSize,
      },
      datasets: datasets.map((d) => ({
        name: d.name,
        permission: d.permission,
      })),
      exclusions: [...COMMON_EXCLUSIONS, ...WORKSPACE_EXCLUSIONS],
    },
  };
}

async function accountPlan(
  client: PoolClient,
  ctx: AuthContext,
  exportId: string,
  batchSize: number,
): Promise<ExportPlan> {
  const userResult = await client.query<{
    account_status: string;
    email: string;
  }>("select account_status, email from users where id = $1", [ctx.user.id]);
  const user = userResult.rows[0];
  if (!user || user.account_status !== "active")
    throw new ApiError(401, "Export access is no longer active.");
  const memberships = await queryMemberships(client, ctx.user.id);
  if (!memberships.some((m) => m.member_status === "active"))
    throw new ApiError(401, "No active workspace membership remains.");

  const datasets: DatasetSpec[] = [
    {
      ...spec({
        name: "account_profile",
        from: "users u",
        columns:
          "u.id, u.email, u.full_name, u.phone, u.avatar_url, u.email_verified, u.notification_prefs, u.last_login_at, u.account_status, u.created_at, u.updated_at",
        where: "u.id = $1",
        key: "u.id",
      }),
      permission: "account:self",
      scopeId: ctx.user.id,
      extraParams: [],
    },
    {
      ...spec({
        name: "account_memberships",
        from: "workspace_members m join tenants t on t.id = m.tenant_id",
        columns:
          "m.id, m.tenant_id, t.name as workspace_name, t.slug as workspace_slug, t.lifecycle_status, m.role, m.title, m.custom_permissions, m.status, m.created_at",
        where: "m.user_id = $1",
        key: "m.id",
      }),
      permission: "account:self",
      scopeId: ctx.user.id,
      extraParams: [],
    },
    {
      ...spec({
        name: "account_session_metadata",
        from: "sessions s",
        columns:
          "s.id, s.active_tenant_id, s.ip_address, s.user_agent, s.expires_at, s.created_at",
        where: "s.user_id = $1",
        key: "s.id",
      }),
      permission: "account:self",
      scopeId: ctx.user.id,
      extraParams: [],
    },
  ];
  const includedWorkspaces: Array<Record<string, unknown>> = [];
  const restrictedWorkspaces: Array<Record<string, unknown>> = [];

  for (const membership of memberships) {
    const accessible =
      membership.member_status === "active" &&
      ["active", "closing"].includes(membership.lifecycle_status);
    if (!accessible) {
      restrictedWorkspaces.push({
        tenant_id: membership.tenant_id,
        reason:
          membership.member_status !== "active"
            ? `membership_${membership.member_status}`
            : `workspace_${membership.lifecycle_status}`,
      });
      continue;
    }
    await setLocalScope(client, membership.tenant_id, ctx.user.id);
    const permissions = resolveUserPermissions({
      role: membership.role,
      tenantRolePermissions: membership.role_permissions,
      customPermissions: membership.custom_permissions,
    });
    const prefix = `workspace_${membership.tenant_id}`;
    const addSelf = (permission: string | null, input: SpecInput) => {
      datasets.push({
        ...spec(input),
        permission: permission || "account:self",
        scopeId: membership.tenant_id,
        extraParams: [ctx.user.id],
      });
    };
    addSelf(null, {
      name: `${prefix}.notifications`,
      from: "notifications n",
      columns:
        "n.id, n.tenant_id, n.title, n.message, n.type, n.link, n.is_read, n.created_at",
      where: "n.tenant_id = $1 and n.user_id = $4",
      key: "n.id",
    });
    addSelf(null, {
      name: `${prefix}.notification_reads`,
      from: "notification_reads r join notifications n on n.id = r.notification_id",
      columns: "r.notification_id, r.user_id",
      where: "n.tenant_id = $1 and r.user_id = $4",
      key: "r.notification_id",
      keyField: "notification_id",
    });
    if (permissions.has("ai:use"))
      addSelf("ai:use", {
        name: `${prefix}.ai_messages`,
        from: "ai_messages a",
        columns:
          "a.id, a.tenant_id, a.role, a.content, a.tools_used, a.structured_data, a.created_at",
        where: "a.tenant_id = $1 and a.user_id = $4",
        key: "a.id",
      });
    if (permissions.has("hrms:view") || permissions.has("hrms:payroll")) {
      addSelf("hrms:self", {
        name: `${prefix}.employee_self`,
        from: "employees e",
        columns:
          "e.id, e.tenant_id, e.employee_code, e.full_name, e.email, e.phone, e.department, e.designation, e.joining_date, e.employment_status, e.manager_name, e.jurisdiction, e.base_salary_cents, e.allowances_cents, e.deductions_cents, e.tax_rate_bps, e.leave_balance_annual, e.leave_balance_sick, e.created_at, e.updated_at",
        where: "e.tenant_id = $1 and e.user_id = $4",
        key: "e.id",
      });
      addSelf("hrms:self", {
        name: `${prefix}.attendance_self`,
        from: "attendance_records a join employees e on e.id = a.employee_id and e.tenant_id = a.tenant_id",
        columns:
          "a.id, a.tenant_id, a.employee_id, a.date, a.check_in_time, a.check_out_time, a.status, a.work_minutes, a.notes, a.created_at",
        where: "a.tenant_id = $1 and e.user_id = $4",
        key: "a.id",
      });
      addSelf("hrms:self", {
        name: `${prefix}.leave_self`,
        from: "leave_requests l join employees e on e.id = l.employee_id and e.tenant_id = l.tenant_id",
        columns:
          "l.id, l.tenant_id, l.employee_id, l.leave_type, l.start_date, l.end_date, l.days, l.reason, l.status, l.reviewer_name, l.reviewed_at, l.created_at",
        where: "l.tenant_id = $1 and e.user_id = $4",
        key: "l.id",
      });
      addSelf("hrms:self", {
        name: `${prefix}.payroll_self`,
        from: "payroll_runs p join employees e on e.id = p.employee_id and e.tenant_id = p.tenant_id",
        columns:
          "p.id, p.tenant_id, p.employee_id, p.period, p.jurisdiction, p.statutory_label, p.base_salary_cents, p.allowances_cents, p.statutory_deduction_cents, p.tax_deduction_cents, p.net_pay_cents, p.status, p.paid_at, p.transaction_id, p.created_at",
        where: "p.tenant_id = $1 and e.user_id = $4",
        key: "p.id",
      });
    }
    if (permissions.has("projects:view"))
      addSelf("projects:view", {
        name: `${prefix}.project_time_self`,
        from: "project_time p",
        columns: "p.id, p.tenant_id, p.project_id, p.minutes, p.work_date",
        where: "p.tenant_id = $1 and p.user_id = $4",
        key: "p.id",
      });
    includedWorkspaces.push({
      tenant_id: membership.tenant_id,
      name: membership.workspace_name,
      slug: membership.workspace_slug,
      role: membership.role,
      lifecycle_status: membership.lifecycle_status,
      permissions: Array.from(permissions).sort(),
    });
  }

  return {
    datasets,
    header: {
      type: "export_header",
      schema_version: EXPORT_SCHEMA,
      export_id: exportId,
      scope: "account",
      started_at: new Date().toISOString(),
      subject: { user_id: ctx.user.id },
      active_workspace_id: ctx.tenantId,
      snapshot: {
        isolation: "REPEATABLE READ",
        read_only: true,
        max_rows_per_query: batchSize,
      },
      included_workspaces: includedWorkspaces,
      restricted_workspaces: restrictedWorkspaces,
      datasets: datasets.map((d) => ({
        name: d.name,
        permission: d.permission,
      })),
      exclusions: [...COMMON_EXCLUSIONS, ...ACCOUNT_EXCLUSIONS],
    },
  };
}

export interface PrivacyExportControls {
  batchSize?: number;
  failAfterRecords?: number;
  onComplete?: (summary: { totalRecords: number }) => Promise<void>;
  onClose?: (reason: "complete" | "cancelled" | "error") => void;
}

export async function createPrivacyExportResponse(params: {
  scope: "account" | "workspace";
  ctx: AuthContext;
  controls?: PrivacyExportControls;
}): Promise<Response> {
  const batchSize = Math.min(
    DEFAULT_BATCH_SIZE,
    Math.max(1, Math.floor(params.controls?.batchSize || DEFAULT_BATCH_SIZE)),
  );
  const exportId = randomUUID();
  // ReadableStream pull/cancel may run after withRequestScope has returned.
  // Re-enter the authenticated scope explicitly so the instrumented pool never
  // rebinds this dedicated snapshot connection to EMPTY_SCOPE mid-export.
  const exportScope = captureTenantScope();
  const requestTelemetry = captureRequestTelemetry();
  const client = await runInTenantScope(exportScope, () => pool.connect());
  let cleanupPromise: Promise<void> | null = null;
  const cleanup = () => {
    cleanupPromise ??= (async () => {
      try {
        await runInTenantScope(exportScope, () => client.query("ROLLBACK"));
      } finally {
        client.release();
      }
    })();
    return cleanupPromise;
  };

  let plan: ExportPlan;
  try {
    plan = await runInTenantScope(exportScope, async () => {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      await setLocalScope(client, params.ctx.tenantId, params.ctx.user.id);
      return params.scope === "workspace"
        ? await workspacePlan(client, params.ctx, exportId, batchSize)
        : await accountPlan(client, params.ctx, exportId, batchSize);
    });
  } catch (error) {
    await cleanup().catch(() => undefined);
    params.controls?.onClose?.("error");
    throw error;
  }

  const digest = createHash("sha256");
  const encoder = new TextEncoder();
  const datasets: PlannedDataset[] = plan.datasets.map((d) => ({
    ...d,
    rows: 0,
    chunks: 0,
  }));
  let sequence = 0;
  let cancelled = false;
  let closed = false;
  const started = Date.now();

  const encodeLine = (value: unknown) => {
    const line = `${JSON.stringify(value)}\n`;
    digest.update(line, "utf8");
    return line;
  };

  async function* records(): AsyncGenerator<
    string,
    { totalRecords: number },
    void
  > {
    yield encodeLine(plan.header);
    for (const dataset of datasets) {
      // Account exports span workspaces on one connection; LOCAL settings keep
      // the pool wrapper's session-level binding cache valid across ROLLBACK.
      if (params.scope === "account" && dataset.name.startsWith("workspace_"))
        await runInTenantScope(exportScope, () =>
          setLocalScope(client, dataset.scopeId, params.ctx.user.id),
        );
      let cursor: string | number | null = null;
      while (true) {
        if (cancelled) return { totalRecords: sequence };
        const text = `select ${dataset.columns} from ${dataset.from}
          where ${dataset.where}
            and ($2::${dataset.keyType} is null or ${dataset.key} > $2::${dataset.keyType})
          order by ${dataset.key} asc limit $3`;
        const result = await runInTenantScope(exportScope, () =>
          client.query(text, [
            dataset.scopeId,
            cursor,
            batchSize,
            ...dataset.extraParams,
          ]),
        );
        if (result.rows.length === 0) break;
        dataset.chunks += 1;
        for (const row of result.rows as Record<string, unknown>[]) {
          if (cancelled) return { totalRecords: sequence };
          sequence += 1;
          dataset.rows += 1;
          if (
            params.controls?.failAfterRecords !== undefined &&
            sequence > params.controls.failAfterRecords
          )
            throw new Error("Injected privacy export failure");
          const key = row[dataset.keyField];
          if (key === undefined || key === null)
            throw new Error("Export keyset column missing");
          cursor = key as string | number;
          yield encodeLine({
            type: "record",
            sequence,
            dataset: dataset.name,
            key,
            data: row,
          });
        }
        if (result.rows.length < batchSize) break;
      }
    }
    return { totalRecords: sequence };
  }

  const iterator = records();
  let activePull: Promise<void> | null = null;
  const closeWith = async (reason: "complete" | "cancelled" | "error") => {
    if (closed) return;
    closed = true;
    await cleanup().catch(() => undefined);
    params.controls?.onClose?.(reason);
  };

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (cancelled || closed) return;
      activePull = runInRequestTelemetry(requestTelemetry, () =>
        runInTenantScope(exportScope, async () => {
          try {
            const next = await iterator.next();
            if (cancelled) {
              await closeWith("cancelled");
              return;
            }
            if (!next.done) {
              controller.enqueue(encoder.encode(next.value));
              return;
            }
            const counts = next.value;
            await cleanup();
            await params.controls?.onComplete?.(counts);
            const manifest = {
              type: "manifest",
              schema_version: EXPORT_SCHEMA,
              export_id: exportId,
              status: "complete",
              started_at: plan.header.started_at,
              completed_at: new Date().toISOString(),
              duration_ms: Date.now() - started,
              total_records: counts.totalRecords,
              datasets: datasets.map((d) => ({
                name: d.name,
                rows: d.rows,
                chunks: d.chunks,
              })),
              content_sha256: digest.copy().digest("hex"),
              digest_rule:
                "SHA-256 of UTF-8 bytes for every preceding NDJSON line, including each trailing newline; excludes this manifest line.",
            };
            closed = true;
            params.controls?.onClose?.("complete");
            controller.enqueue(encoder.encode(`${JSON.stringify(manifest)}\n`));
            controller.close();
          } catch (error) {
            await closeWith(cancelled ? "cancelled" : "error");
            if (!cancelled) {
              logDeferredRequestError(
                requestTelemetry,
                "privacy.export.stream_failed",
                error,
                { exportId, exportScope: params.scope },
              );
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({
                    type: "export_error",
                    schema_version: EXPORT_SCHEMA,
                    export_id: exportId,
                    status: "incomplete",
                    failed_at: new Date().toISOString(),
                    error:
                      "Export ended before completion. Discard this file; no completion manifest is valid.",
                  })}\n`,
                ),
              );
              controller.close();
            }
          }
        }),
      );
      return activePull;
    },
    async cancel() {
      cancelled = true;
      if (activePull) await activePull.catch(() => undefined);
      await runInTenantScope(exportScope, () => closeWith("cancelled"));
    },
  });

  const subject =
    params.scope === "workspace"
      ? `workspace-${params.ctx.tenantId}`
      : `account-${params.ctx.user.id}`;
  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="opspilot-${subject}-${exportId}.ndjson"`,
      "Cache-Control": "private, no-store, max-age=0",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-OpsPilot-Export-Id": exportId,
      "X-OpsPilot-Export-Schema": EXPORT_SCHEMA,
    },
  });
}
