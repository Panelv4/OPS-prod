import { withRequestScope } from "@/db/tenant-context";
import { readJson } from "@/lib/http";
import { NextResponse } from "next/server";
import { z } from "zod";
import { and, asc, desc, eq, gt, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  customers,
  documents,
  invoices,
  projects,
  purchaseOrders,
  transactions,
  vendors,
} from "@/db/schema";
import { ApiError, handleApiError, requireAuth } from "@/lib/auth";
import { formatMoney, toCents } from "@/lib/finance";
import { generateSecureToken, sanitizeText } from "@/lib/security";
import { recordAuditLog } from "@/lib/audit";
import { canAccessDocument, canViewPayroll } from "@/lib/permissions";
import { withFinancialIdempotency } from "@/lib/idempotency";
import {
  getCashTotals,
  getCategoryTotals,
  getMonthlyCash,
  getOpenInvoiceStats,
  getOpenPurchaseOrderStats,
} from "@/lib/report-queries";
import {
  pageOffset,
  paginationMeta,
  paginationQuerySchema,
} from "@/lib/pagination";

const financeQuerySchema = paginationQuerySchema.extend({
  direction: z.enum(["all", "credit", "debit"]).default("all"),
  category: z.string().trim().min(1).max(80).default("all"),
  receivablesPage: paginationQuerySchema.shape.page,
  payablesPage: paginationQuerySchema.shape.page,
});

export const GET = withRequestScope(async function GET(request: Request) {
  try {
    const ctx = await requireAuth(request, "finance:view");
    const tId = ctx.tenantId;
    const params = new URL(request.url).searchParams;
    const query = financeQuerySchema.parse({
      page: params.get("page") || undefined,
      pageSize: params.get("pageSize") || undefined,
      direction: params.get("direction") || undefined,
      category: params.get("category") || undefined,
      receivablesPage: params.get("receivablesPage") || undefined,
      payablesPage: params.get("payablesPage") || undefined,
    });
    const payrollExcluded = !canViewPayroll(ctx.permissions);
    const offset = pageOffset(query.page, query.pageSize);
    const receivablesOffset = pageOffset(query.receivablesPage, query.pageSize);
    const payablesOffset = pageOffset(query.payablesPage, query.pageSize);
    const listWhere = and(
      eq(transactions.tenantId, tId),
      payrollExcluded ? ne(transactions.type, "payroll") : undefined,
      query.direction !== "all"
        ? eq(transactions.direction, query.direction)
        : undefined,
      query.category !== "all"
        ? eq(transactions.category, query.category)
        : undefined,
    );
    const openInvoicesWhere = and(
      eq(invoices.tenantId, tId),
      eq(invoices.docType, "invoice"),
      gt(invoices.balanceCents, 0),
      ne(invoices.status, "cancelled"),
    );
    const openPoWhere = and(
      eq(purchaseOrders.tenantId, tId),
      gt(purchaseOrders.balanceCents, 0),
      ne(purchaseOrders.status, "cancelled"),
    );
    const today = new Date().toISOString().slice(0, 10);

    const [
      totals,
      monthlyRows,
      incomeCategories,
      expenseCategories,
      countRows,
      txRows,
      invoiceStats,
      receivableRows,
      payableStats,
      payableRows,
    ] = await Promise.all([
      getCashTotals(tId, payrollExcluded),
      getMonthlyCash(tId, payrollExcluded),
      getCategoryTotals(tId, payrollExcluded, "credit", {
        limit: 20,
        includeOther: true,
      }),
      getCategoryTotals(tId, payrollExcluded, "debit", {
        limit: 20,
        includeOther: true,
      }),
      db
        .select({ count: sql<number>`count(*)::int` })
        .from(transactions)
        .where(listWhere),
      db
        .select()
        .from(transactions)
        .where(listWhere)
        .orderBy(desc(transactions.transactionDate), desc(transactions.id))
        .limit(query.pageSize)
        .offset(offset),
      getOpenInvoiceStats(tId, today),
      db
        .select({
          id: invoices.id,
          invoiceNumber: invoices.invoiceNumber,
          dueDate: invoices.dueDate,
          status: invoices.status,
          totalCents: invoices.totalCents,
          balanceCents: invoices.balanceCents,
          customerCompany: customers.company,
        })
        .from(invoices)
        .innerJoin(
          customers,
          and(
            eq(invoices.customerId, customers.id),
            eq(invoices.tenantId, customers.tenantId),
          ),
        )
        .where(openInvoicesWhere)
        .orderBy(asc(invoices.dueDate), asc(invoices.id))
        .limit(query.pageSize)
        .offset(receivablesOffset),
      getOpenPurchaseOrderStats(tId),
      db
        .select({
          id: purchaseOrders.id,
          poNumber: purchaseOrders.poNumber,
          expectedDate: purchaseOrders.expectedDate,
          status: purchaseOrders.status,
          totalCents: purchaseOrders.totalCents,
          balanceCents: purchaseOrders.balanceCents,
          vendorName: vendors.name,
        })
        .from(purchaseOrders)
        .innerJoin(
          vendors,
          and(
            eq(purchaseOrders.vendorId, vendors.id),
            eq(purchaseOrders.tenantId, vendors.tenantId),
          ),
        )
        .where(openPoWhere)
        .orderBy(asc(purchaseOrders.expectedDate), asc(purchaseOrders.id))
        .limit(query.pageSize)
        .offset(payablesOffset),
    ]);

    const monthlyReport = monthlyRows.map((bucket) => ({
      month: bucket.month,
      incomeCents: bucket.incomeCents,
      expenseCents: bucket.expenseCents,
      netCashFlowCents: bucket.incomeCents - bucket.expenseCents,
      income: Math.round(bucket.incomeCents / 100),
      expenses: Math.round(bucket.expenseCents / 100),
      net: Math.round((bucket.incomeCents - bucket.expenseCents) / 100),
    }));

    return NextResponse.json({
      currency: ctx.tenant.currency,
      summary: {
        payrollExcluded,
        totalIncomeCents: totals.incomeCents,
        totalExpenseCents: totals.expenseCents,
        netProfitCents: totals.incomeCents - totals.expenseCents,
        receivablesCents: invoiceStats.balanceCents,
        payablesCents: payableStats.balanceCents,
      },
      profitAndLoss: { incomeCategories, expenseCategories },
      monthlyReport,
      receivables: receivableRows,
      receivablesPagination: paginationMeta(
        query.receivablesPage,
        query.pageSize,
        invoiceStats.count,
      ),
      payables: payableRows,
      payablesPagination: paginationMeta(
        query.payablesPage,
        query.pageSize,
        payableStats.count,
      ),
      transactions: txRows,
      pagination: paginationMeta(
        query.page,
        query.pageSize,
        countRows[0]?.count || 0,
      ),
    });
  } catch (err) {
    return handleApiError(err);
  }
});

const createTxSchema = z.object({
  projectId: z.number().int().positive().nullable().optional(),
  type: z.enum(["income", "expense", "vendor_payment"]).default("expense"),
  category: z.string().min(2).max(80),
  amount: z.number().positive().optional(),
  amountCents: z.number().int().positive().optional(),
  paymentMethod: z.string().max(50).default("Bank Transfer"),
  transactionDate: z.iso.date().optional(),
  description: z.string().min(2).max(300),
  receiptDocumentId: z.number().int().positive().nullable().optional(),
});

export const POST = withRequestScope(async function POST(request: Request) {
  try {
    const ctx = await requireAuth(request, "finance:write");
    const body = createTxSchema.parse(await readJson(request));

    const amountCents =
      body.amountCents !== undefined
        ? body.amountCents
        : body.amount !== undefined
          ? toCents(body.amount)
          : 0;
    if (amountCents <= 0) {
      throw new ApiError(400, "Transaction amount must be greater than zero.");
    }

    return await withFinancialIdempotency(
      ctx,
      request,
      "ledger.post",
      body,
      async (tx) => {
        if (body.projectId) {
          const [p] = ctx.permissions.has("projects:view")
            ? await tx
                .select({ id: projects.id })
                .from(projects)
                .where(
                  and(
                    eq(projects.id, body.projectId),
                    eq(projects.tenantId, ctx.tenantId),
                  ),
                )
            : [];
          if (!p) throw new ApiError(404, "Project unavailable.");
        }
        if (body.receiptDocumentId) {
          const [doc] = await tx
            .select({ id: documents.id, visibility: documents.visibility })
            .from(documents)
            .where(
              and(
                eq(documents.id, body.receiptDocumentId),
                eq(documents.tenantId, ctx.tenantId),
              ),
            )
            .limit(1);
          if (
            !doc ||
            !ctx.permissions.has("documents:view") ||
            !canAccessDocument(doc.visibility, ctx.role, ctx.permissions)
          ) {
            throw new ApiError(
              404,
              "Receipt document not found in your workspace.",
            );
          }
        }

        const direction = body.type === "income" ? "credit" : "debit";
        const entryNumber = `TXN-${generateSecureToken(4).toUpperCase()}`;

        const [created] = await tx
          .insert(transactions)
          .values({
            tenantId: ctx.tenantId,
            entryNumber,
            projectId: body.projectId ?? null,
            type: body.type,
            direction,
            category: sanitizeText(body.category),
            amountCents,
            paymentMethod: sanitizeText(body.paymentMethod),
            transactionDate:
              body.transactionDate || new Date().toISOString().slice(0, 10),
            description: sanitizeText(body.description),
            receiptDocumentId: body.receiptDocumentId ?? null,
            status: "posted",
            actorName: ctx.user.fullName,
            createdByUserId: ctx.user.id,
          })
          .returning();

        await recordAuditLog(
          {
            tenantId: ctx.tenantId,
            userId: ctx.user.id,
            actorName: ctx.user.fullName,
            action: `ledger.${body.type}_posted`,
            module: "finance",
            entityType: "transaction",
            entityId: created.id,
            summary: `Posted ${entryNumber}: ${body.type} of ${formatMoney(
              amountCents,
              ctx.tenant.currency,
            )} (${created.category})`,
            ipAddress: ctx.ipAddress,
          },
          tx,
        );

        return NextResponse.json({ transaction: created }, { status: 201 });
      },
    );
  } catch (err) {
    return handleApiError(err);
  }
});

const reverseTxSchema = z.object({
  id: z.number().int().positive(),
  reason: z.string().min(3).max(240),
});

/**
 * Historical financial transactions are NEVER silently overwritten or deleted.
 * Corrections post an auditable reversing entry and mark the original as `reversed`.
 */
export const PATCH = withRequestScope(async function PATCH(request: Request) {
  try {
    const ctx = await requireAuth(request, "finance:reverse");
    const body = reverseTxSchema.parse(await readJson(request));

    return await withFinancialIdempotency(
      ctx,
      request,
      "ledger.reverse",
      body,
      async (tx) => {
        const [original] = await tx
          .select()
          .from(transactions)
          .where(
            and(
              eq(transactions.id, body.id),
              eq(transactions.tenantId, ctx.tenantId),
            ),
          )
          .limit(1)
          .for("update");
        if (!original) {
          throw new ApiError(404, "Ledger entry not found in this workspace.");
        }
        if (
          original.invoiceId ||
          original.purchaseOrderId ||
          original.type === "payroll"
        )
          throw new ApiError(
            409,
            "Correct linked settlements in their originating module.",
          );
        if (original.status === "reversed") {
          throw new ApiError(
            400,
            "This transaction has already been reversed.",
          );
        }

        await tx
          .update(transactions)
          .set({ status: "reversed" })
          .where(
            and(
              eq(transactions.id, original.id),
              eq(transactions.tenantId, ctx.tenantId),
            ),
          );

        const reversalEntryNumber = `REV-${generateSecureToken(4).toUpperCase()}`;
        const [reversal] = await tx
          .insert(transactions)
          .values({
            tenantId: ctx.tenantId,
            entryNumber: reversalEntryNumber,
            type: "reversal",
            direction: original.direction === "credit" ? "debit" : "credit",
            category: original.category,
            amountCents: original.amountCents,
            paymentMethod: original.paymentMethod,
            transactionDate: new Date().toISOString().slice(0, 10),
            description: `Reversal of ${original.entryNumber}: ${sanitizeText(body.reason)}`,
            status: "reversed",
            projectId: original.projectId,
            reversalOfId: original.id,
            actorName: ctx.user.fullName,
            createdByUserId: ctx.user.id,
          })
          .returning();

        await recordAuditLog(
          {
            tenantId: ctx.tenantId,
            userId: ctx.user.id,
            actorName: ctx.user.fullName,
            action: "ledger.entry_reversed",
            module: "finance",
            entityType: "transaction",
            entityId: original.id,
            summary: `Reversed ${original.entryNumber} via ${reversalEntryNumber} — Reason: ${sanitizeText(
              body.reason,
            )}`,
            ipAddress: ctx.ipAddress,
          },
          tx,
        );

        return NextResponse.json({ originalId: original.id, reversal });
      },
    );
  } catch (err) {
    return handleApiError(err);
  }
});
