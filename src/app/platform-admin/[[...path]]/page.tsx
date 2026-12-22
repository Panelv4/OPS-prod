import { notFound } from "next/navigation";
import { PlatformAdminApp } from "@/components/platform/platform-app";

export const dynamic = "force-dynamic";
const sections = new Set(["overview", "accounts", "subscriptions", "payments", "usage", "audit", "settings", "technical", "login"]);
export default async function PlatformAdminPage({ params }: { params: Promise<{ path?: string[] }> }) {
  const { path = [] } = await params;
  const section = path[0] || "overview";
  if (!sections.has(section) || (section !== "accounts" && path.length > 1) || path.length > 2) notFound();
  if (section === "accounts" && path.length === 2 && (!/^\d+$/.test(path[1]) || !Number.isSafeInteger(Number(path[1])) || Number(path[1]) < 1 || Number(path[1]) > 2147483647)) notFound();
  const accountId = section === "accounts" && path[1] ? Number(path[1]) : undefined;
  return <PlatformAdminApp section={section} accountId={accountId} />;
}
