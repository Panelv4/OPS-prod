import { and, eq } from "drizzle-orm";
import type { Database } from "@/db";
import { products, stockMovements } from "@/db/schema";
import { ApiError } from "./http";
import { dispatchWorkflowEvent } from "./automation";

export async function postInvoiceStock(
  tx: Database,
  ctx: { tenantId: number; user: { id: number | null; fullName: string } },
  invoiceNumber: string,
  items: { productId: number | null; quantity: number }[],
) {
  for (const it of [...items].sort(
    (a, b) => (a.productId || 0) - (b.productId || 0),
  )) {
    if (!it.productId) continue;
    const [prod] = await tx
      .select()
      .from(products)
      .where(
        and(
          eq(products.id, it.productId),
          eq(products.tenantId, ctx.tenantId),
          eq(products.itemType, "product"),
        ),
      )
      .limit(1)
      .for("update");
    if (!prod) continue;
    if (prod.stockQuantity < it.quantity)
      throw new ApiError(409, "Insufficient stock for invoice.");
    const newStock = prod.stockQuantity - it.quantity;
    await tx
      .update(products)
      .set({ stockQuantity: newStock, updatedAt: new Date() })
      .where(
        and(eq(products.id, prod.id), eq(products.tenantId, ctx.tenantId)),
      );

    await tx.insert(stockMovements).values({
      tenantId: ctx.tenantId,
      productId: prod.id,
      movementType: "sale",
      quantityDelta: newStock - prod.stockQuantity,
      previousStock: prod.stockQuantity,
      newStock,
      referenceType: "INVOICE",
      referenceId: invoiceNumber,
      reason: `Sold on ${invoiceNumber}`,
      actorName: ctx.user.fullName,
      createdByUserId: ctx.user.id,
    });

    if (newStock <= prod.reorderLevel) {
      await dispatchWorkflowEvent(
        {
          tenantId: ctx.tenantId,
          triggerEvent: "stock.low",
          payload: {
            productId: prod.id,
            name: prod.name,
            sku: prod.sku,
            stockQuantity: newStock,
            reorderLevel: prod.reorderLevel,
            link: "/app/inventory",
          },
          userId: ctx.user.id,
        },
        tx,
      );
    }
  }
}

export async function restoreInvoiceStock(
  tx: Database,
  ctx: { tenantId: number; user: { id: number | null; fullName: string } },
  invoiceNumber: string,
) {
  const issued = await tx
    .select()
    .from(stockMovements)
    .where(
      and(
        eq(stockMovements.tenantId, ctx.tenantId),
        eq(stockMovements.referenceType, "INVOICE"),
        eq(stockMovements.referenceId, invoiceNumber),
        eq(stockMovements.movementType, "sale"),
      ),
    )
    .orderBy(stockMovements.productId);
  for (const movement of issued) {
    const [product] = await tx
      .select()
      .from(products)
      .where(
        and(
          eq(products.id, movement.productId),
          eq(products.tenantId, ctx.tenantId),
        ),
      )
      .for("update");
    if (!product) continue;
    const newStock = product.stockQuantity - movement.quantityDelta;
    if (newStock > 2_147_483_647)
      throw new ApiError(409, "Stock exceeds supported range.");
    await tx
      .update(products)
      .set({ stockQuantity: newStock, updatedAt: new Date() })
      .where(
        and(eq(products.id, product.id), eq(products.tenantId, ctx.tenantId)),
      );
    await tx
      .insert(stockMovements)
      .values({
        tenantId: ctx.tenantId,
        productId: product.id,
        movementType: "in",
        quantityDelta: -movement.quantityDelta,
        previousStock: product.stockQuantity,
        newStock,
        referenceType: "CANCELLATION",
        referenceId: invoiceNumber,
        reason: "Cancelled unpaid invoice",
        actorName: ctx.user.fullName,
        createdByUserId: ctx.user.id,
      });
  }
}
