import { withRequestScope } from "@/db/tenant-context";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { supportTickets } from "@/db/schema";
import { handleApiError } from "@/lib/auth";
import { readJson } from "@/lib/http";
import { checkRateLimit } from "@/lib/rate-limit";
import { getClientIp } from "@/lib/security";

const supportSchema = z
  .object({
    name: z.string().trim().min(2).max(100),
    email: z.string().trim().email().max(150),
    topic: z.enum(["billing", "payments", "account", "technical", "other"]),
    message: z.string().trim().min(10).max(4000),
  })
  .strict();

export const POST = withRequestScope(async function POST(request: Request) {
  try {
    // With TRUST_PROXY unset the shared subject still caps overall volume;
    // the per-address window below is the precise abuse control.
    const rl = await checkRateLimit(`support:${getClientIp(request)}`, 30, 600_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Too many messages. Please wait a few minutes and try again." },
        { status: 429 },
      );
    }

    const body = supportSchema.parse(await readJson(request));
    const email = body.email.toLowerCase();
    const emailRl = await checkRateLimit(`support-email:${email}`, 5, 600_000);
    if (!emailRl.allowed) {
      return NextResponse.json(
        { error: "Too many messages from this address. Please wait a few minutes and try again." },
        { status: 429 },
      );
    }

    await db.insert(supportTickets).values({
      name: body.name,
      email,
      topic: body.topic,
      message: body.message,
    });

    return NextResponse.json({
      ok: true,
      message:
        "Thanks — your message is with our support team. We reply within one business day.",
    });
  } catch (err) {
    return handleApiError(err);
  }
});
