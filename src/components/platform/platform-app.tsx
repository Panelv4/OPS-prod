"use client";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useLoadEffect } from "@/components/providers/useLoadEffect";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Activity, ArrowRight, BarChart3, Bell, BookOpen, Building2, ChevronDown, CreditCard, Database, FileClock, LayoutDashboard, LifeBuoy, Loader2, LogOut, Menu, Search, Settings, ShieldCheck, Users, X } from "lucide-react";
import { Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Legend, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { OpsPilotLogo } from "@/components/brand/OpsPilotLogo";
import { ThemeToggleButton } from "@/components/providers/ThemeProvider";
import { StatCard } from "@/components/ui/primitives";
import { Badge, bytes, Card, date, Empty, ErrorBox, Field, Loading, money, Pager, PLAN_NAMES, PlanNamesProvider, shortDate, SortButton, STATUS_NAMES, Toast, usePlanNames, type Account, type Admin, type Audit, type Pagination, type Payment, type Plan, type Usage } from "./platform-ui";
import { PlatformAccount } from "./platform-account";
import { PlatformSettings } from "./platform-settings";

const NAV = [
  { id: "overview", label: "Overview", icon: LayoutDashboard },
  { id: "accounts", label: "All Accounts", icon: Building2 },
  { id: "subscriptions", label: "Subscriptions", icon: CreditCard },
  { id: "payments", label: "Payments", icon: FileClock },
  { id: "support", label: "Support", icon: LifeBuoy },
  { id: "usage", label: "Usage & Analytics", icon: BarChart3 },
  { id: "audit", label: "Audit Logs", icon: ShieldCheck },
  { id: "settings", label: "Platform Settings", icon: Settings },
  { id: "technical", label: "Technical Requirements", icon: BookOpen },
];
const COLORS = ["#6366f1", "#22c55e", "#f59e0b", "#06b6d4", "#a855f7", "#ef4444", "#64748b", "#ec4899"];
const defaultPagination: Pagination = { page: 1, pageSize: 20, total: 0, totalPages: 0, hasNextPage: false, hasPreviousPage: false };

type Overview = { total: number; active: number; accountsActive: number; paid: number; free: number; trial: number; expired: number; suspended: number; complimentary: number; cancelled: number; pastDue: number; mrrCents: number; revenueCents: number; grossRevenueCents: number; refundedCents: number; invoices: number; conversion: number; converted: number; periodRegistrations: number; distribution: Array<{ plan: string; count: number }>; registrations: Array<{ day: string; count: number }>; periodRevenue: Array<{ day: string; amount: number }>; usage: Usage; period: { from: string; to: string } };

export function PlatformAdminApp({ section = "overview", accountId }: { section?: string; accountId?: number }) {
  const router = useRouter();
  const [admin, setAdmin] = useState<Admin | null>(null);
  const [csrf, setCsrf] = useState("");
  const [planNames, setPlanNames] = useState<Record<string, string>>(PLAN_NAMES);
  const [checking, setChecking] = useState(true);
  const [loginError, setLoginError] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mobile, setMobile] = useState(false);
  const [toast, setToast] = useState<{ message: string; error: boolean } | null>(null);
  const notify = useCallback((message: string, error = false) => { setToast({ message, error }); window.setTimeout(() => setToast(null), 4500); }, []);
  const api = useCallback(async <T = unknown,>(path: string, init?: RequestInit): Promise<T> => {
    const headers = new Headers(init?.headers || {});
    if (init?.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    if (csrf) headers.set("x-csrf-token", csrf);
    const res = await fetch(path, { ...init, headers, credentials: "include", cache: "no-store" });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== "/api/platform/auth") { setAdmin(null); router.replace("/platform-admin/login"); }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status}).`);
    return data as T;
  }, [csrf, router]);
  const refreshPlanNames = useCallback(async () => { try { const result = await api<{ plans: Plan[] }>("/api/platform/settings"); setPlanNames(Object.fromEntries(result.plans.map((p) => [p.id, p.name]))); } catch { /* Keep the stable fallback if the catalog is temporarily unavailable. */ } }, [api]);
  useLoadEffect(refreshPlanNames, 0, Boolean(admin));
  useEffect(() => { let active = true; fetch("/api/platform/auth", { credentials: "include", cache: "no-store" }).then(async (r) => { if (!active) return; if (r.ok) { const d = await r.json(); setAdmin(d.admin); setCsrf(d.csrfToken); } else { setAdmin(null); } }).catch(() => { if (active) setAdmin(null); }).finally(() => { if (active) setChecking(false); }); return () => { active = false; }; }, []);
  useEffect(() => { if (admin && section === "login") router.replace("/platform-admin/overview"); }, [admin, router, section]);
  const login = async (e: React.FormEvent) => { e.preventDefault(); setLoginBusy(true); setLoginError(""); try { const r = await fetch("/api/platform/auth", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "include", body: JSON.stringify({ email, password }) }); const d = await r.json(); if (!r.ok) throw new Error(d.error || "Sign-in failed."); setAdmin(d.admin); setCsrf(d.csrfToken); setPassword(""); router.replace("/platform-admin/overview"); } catch (e) { setLoginError(e instanceof Error ? e.message : "Sign-in failed."); } finally { setLoginBusy(false); } };
  const logout = async () => { try { await api("/api/platform/auth", { method: "DELETE" }); } finally { setAdmin(null); setCsrf(""); router.replace("/platform-admin/login"); } };
  if (checking) return <div className="flex min-h-screen items-center justify-center bg-slate-50 dark:bg-[#0B0F17]"><Loader2 className="h-7 w-7 animate-spin text-indigo-500" aria-label="Loading platform administrator session" /></div>;
  if (!admin) return <div className="flex min-h-screen flex-col bg-slate-50 dark:bg-[#0B0F17]"><header className="flex items-center justify-between px-6 py-5"><OpsPilotLogo size="md" /><ThemeToggleButton /></header><main className="flex flex-1 items-center justify-center px-4 py-10"><div className="w-full max-w-md"><div className="mb-6 flex items-center gap-3"><div className="rounded-2xl bg-indigo-600 p-3 text-white"><ShieldCheck className="h-6 w-6" /></div><div><p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600 dark:text-indigo-400">Control plane</p><h1 className="text-2xl font-semibold tracking-tight">Platform administrator sign in</h1></div></div><div className="op-card p-6 shadow-sm"><p className="mb-5 text-sm text-slate-500 dark:text-slate-400">Separate, explicitly authorized access for OpsPilot platform owners and administrators. Workspace owner credentials do not grant access.</p>{loginError && <ErrorBox message={loginError} />}<form onSubmit={login} className="mt-4 space-y-4"><Field label="Administrator email"><input className="op-input" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field><Field label="Password"><input className="op-input" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field><button className="op-btn-primary h-11 w-full" disabled={loginBusy}>{loginBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />} {loginBusy ? "Signing in…" : "Sign in to platform"}<ArrowRight className="ml-auto h-4 w-4" /></button></form></div><p className="mt-5 text-center text-xs text-slate-500">No public registration. The initial owner is bootstrapped through the secure environment.</p></div></main></div>;
  const active = NAV.find((n) => n.id === section) ?? NAV[0];
  return <PlanNamesProvider names={planNames}><div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-[#0B0F17] dark:text-slate-100"><aside className={`fixed inset-y-0 left-0 z-40 w-64 border-r border-slate-200 bg-white transition-transform dark:border-slate-800 dark:bg-[#0D1422] lg:translate-x-0 ${mobile ? "translate-x-0" : "-translate-x-full"}`}><div className="flex h-16 items-center justify-between border-b border-slate-100 px-5 dark:border-slate-800"><OpsPilotLogo size="sm" /><button className="lg:hidden" aria-label="Close navigation" onClick={() => setMobile(false)}><X className="h-5 w-5" /></button></div><div className="px-4 py-5"><div className="mb-5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-3 dark:border-indigo-900/60 dark:bg-indigo-950/40"><p className="text-[10px] font-bold uppercase tracking-[0.18em] text-indigo-600 dark:text-indigo-400">Platform control plane</p><p className="mt-1 text-xs text-slate-600 dark:text-slate-300">Global administration</p></div><nav className="space-y-1">{NAV.map((n) => <Link key={n.id} href={`/platform-admin/${n.id}`} onClick={() => setMobile(false)} className={`flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium ${active.id === n.id ? "bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300" : "text-slate-600 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"}`}><n.icon className="h-4 w-4" />{n.label}</Link>)}</nav></div><div className="absolute inset-x-0 bottom-0 border-t border-slate-100 p-4 dark:border-slate-800"><div className="flex items-center gap-3"><div className="flex h-9 w-9 items-center justify-center rounded-full bg-indigo-100 text-xs font-bold text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">{admin.fullName.split(" ").map((n) => n[0]).slice(0,2).join("")}</div><div className="min-w-0 flex-1"><p className="truncate text-xs font-semibold">{admin.fullName}</p><p className="truncate text-[11px] text-slate-500">{admin.role === "owner" ? "Platform owner" : "Platform administrator"}</p></div><button aria-label="Sign out" title="Sign out" onClick={logout}><LogOut className="h-4 w-4 text-slate-400" /></button></div></div></aside>{mobile && <button aria-label="Close navigation overlay" className="fixed inset-0 z-30 bg-black/40 lg:hidden" onClick={() => setMobile(false)} />}
    <div className="lg:pl-64"><header className="sticky top-0 z-20 flex h-16 items-center justify-between gap-4 border-b border-slate-200 bg-white/90 px-4 backdrop-blur dark:border-slate-800 dark:bg-[#0D1422]/90 sm:px-6"><div className="flex items-center gap-3"><button className="lg:hidden" aria-label="Open navigation" onClick={() => setMobile(true)}><Menu className="h-5 w-5" /></button><span className="text-xs text-slate-500">Platform</span><span className="text-slate-300">/</span><span className="text-sm font-medium">{accountId ? "Account detail" : active.label}</span></div><div className="flex items-center gap-3"><span className="hidden items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-1 text-[10px] font-semibold text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300 sm:inline-flex"><span className="h-1.5 w-1.5 rounded-full bg-emerald-500" /> Authorized</span><ThemeToggleButton /><button aria-label="Sign out" className="rounded-lg border border-slate-200 p-2 text-slate-500 dark:border-slate-700" onClick={logout}><LogOut className="h-4 w-4" /></button></div></header><main className="mx-auto max-w-[1600px] space-y-6 p-4 sm:p-6 lg:p-8">{accountId ? <PlatformAccount id={accountId} api={api} notify={notify} /> : section === "overview" || section === "login" ? <OverviewPage api={api} /> : section === "accounts" || section === "subscriptions" ? <AccountsPage api={api} subscriptions={section === "subscriptions"} /> : section === "payments" ? <PaymentsPage api={api} notify={notify} /> : section === "support" ? <SupportPage api={api} notify={notify} /> : section === "usage" ? <UsagePage api={api} /> : section === "audit" ? <AuditPage api={api} /> : section === "settings" ? <PlatformSettings api={api} notify={notify} admin={admin} onPlansChanged={refreshPlanNames} /> : <TechnicalPage api={api} />}</main></div>{toast && <Toast {...toast} onClose={() => setToast(null)} />}</div></PlanNamesProvider>;
}

function Header({ title, description, children }: { title: string; description: string; children?: React.ReactNode }) { return <div className="flex flex-wrap items-start justify-between gap-4"><div><h1 className="text-2xl font-semibold tracking-tight">{title}</h1><p className="mt-1 text-sm text-slate-500 dark:text-slate-400">{description}</p></div>{children}</div>; }
function DateFilters({ from, to, setFrom, setTo }: { from: string; to: string; setFrom: (v: string) => void; setTo: (v: string) => void }) { return <div className="flex flex-wrap items-end gap-2"><Field label="From"><input aria-label="From date" className="op-input !w-36" type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field><Field label="To"><input aria-label="To date" className="op-input !w-36" type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field></div>; }

function OverviewPage({ api }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T> }) {
  const planNames = usePlanNames();
  const [data, setData] = useState<Overview | null>(null); const [error, setError] = useState(""); const [from, setFrom] = useState(""); const [to, setTo] = useState("");
  const load = useCallback(async () => { try { setError(""); const q = new URLSearchParams(); if (from) q.set("from", from); if (to) q.set("to", to); setData(await api<Overview>(`/api/platform/overview?${q}`)); } catch (e) { setError(e instanceof Error ? e.message : "Could not load overview."); } }, [api, from, to]); useLoadEffect(load);
  const chart = useMemo(() => { if (!data) return []; const byDay = new Map<string, { day: string; registrations: number; revenue: number }>(); data.registrations.forEach((r) => byDay.set(r.day, { day: r.day, registrations: r.count, revenue: 0 })); data.periodRevenue.forEach((r) => { const d = byDay.get(r.day) ?? { day: r.day, registrations: 0, revenue: 0 }; d.revenue = Number(r.amount) / 100; byDay.set(r.day, d); }); return Array.from(byDay.values()).sort((a,b) => a.day.localeCompare(b.day)); }, [data]);
  return <><Header title="Platform overview" description="Live account, subscription and revenue intelligence across all workspaces."><DateFilters from={from} to={to} setFrom={setFrom} setTo={setTo} /></Header>{error ? <ErrorBox message={error} retry={load} /> : !data ? <Loading /> : <><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"><StatCard label="Total accounts" value={data.total.toLocaleString()} subtext={`${data.periodRegistrations} registered in selected period`} icon={<Building2 className="h-4 w-4" />} /><StatCard label="Active subscriptions" value={data.active.toLocaleString()} subtext={`${data.accountsActive} non-suspended accounts`} icon={<Activity className="h-4 w-4" />} tone="positive" /><StatCard label="Monthly recurring revenue" value={money(data.mrrCents)} subtext="Active recurring paid plans; complimentary excluded" icon={<CreditCard className="h-4 w-4" />} tone="positive" /><StatCard label="Total subscription revenue" value={money(data.revenueCents)} subtext={`${data.invoices} verified invoices · net of refunds`} icon={<BarChart3 className="h-4 w-4" />} /></div><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5"><StatCard label="Free accounts" value={data.free} /><StatCard label="Paid accounts" value={data.paid} subtext="Active and past-due paid plans" /><StatCard label="Trial accounts" value={data.trial} /><StatCard label="Expired / suspended" value={`${data.expired} / ${data.suspended}`} /><StatCard label="Conversion" value={`${data.conversion.toFixed(1)}%`} subtext={`${data.converted} accounts with a verified payment`} /></div><div className="grid gap-5 xl:grid-cols-3"><Card title="Registrations & revenue" description="Interactive daily series for the selected period."><div className="h-72">{chart.length ? <ResponsiveContainer width="100%" height="100%"><AreaChart data={chart}><defs><linearGradient id="platformArea" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stopColor="#6366f1" stopOpacity={0.3}/><stop offset="95%" stopColor="#6366f1" stopOpacity={0}/></linearGradient></defs><CartesianGrid strokeDasharray="3 3" stroke="#334155" opacity={0.2} /><XAxis dataKey="day" tick={{ fontSize: 10 }} minTickGap={30} /><YAxis yAxisId="left" tick={{ fontSize: 10 }} allowDecimals={false} /><YAxis yAxisId="right" orientation="right" tick={{ fontSize: 10 }} /><Tooltip contentStyle={{ borderRadius: 12, fontSize: 12 }} /><Legend /><Area yAxisId="left" type="monotone" dataKey="registrations" name="Registrations" stroke="#6366f1" fill="url(#platformArea)" /><Area yAxisId="right" type="monotone" dataKey="revenue" name="Revenue (USD)" stroke="#22c55e" fill="transparent" /></AreaChart></ResponsiveContainer> : <Empty title="No activity in this period" />}</div></Card><Card title="Plan distribution" description="Current assigned plans, including expired and suspended accounts."><div className="h-72">{data.distribution.length ? <ResponsiveContainer width="100%" height="100%"><PieChart><Pie data={data.distribution.map((p) => ({ name: planNames[p.plan] ?? p.plan, value: p.count }))} dataKey="value" nameKey="name" innerRadius={55} outerRadius={85} paddingAngle={3}>{data.distribution.map((_,i) => <Cell key={i} fill={COLORS[i % COLORS.length]} />)}</Pie><Tooltip /><Legend /></PieChart></ResponsiveContainer> : <Empty title="No accounts yet" />}</div></Card><Card title="Subscription health" description="Current effective statuses; expiry is evaluated in PostgreSQL."><div className="space-y-3">{[["Active",data.active],["Free",data.free],["Trial",data.trial],["Past due",data.pastDue],["Expired",data.expired],["Cancelled",data.cancelled],["Suspended",data.suspended],["Complimentary",data.complimentary]].map(([label,value],i) => <div key={label} className="flex items-center justify-between text-sm"><span className="flex items-center gap-2 text-slate-600 dark:text-slate-300"><span className="h-2 w-2 rounded-full" style={{ background: COLORS[i % COLORS.length] }} />{label}</span><span className="font-semibold">{value}</span></div>)}</div></Card></div></>}</>;
}

function AccountsPage({ api, subscriptions }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T>; subscriptions: boolean }) {
  const planNames = usePlanNames();
  const [data, setData] = useState<{ items: Account[]; pagination: Pagination }>({ items: [], pagination: defaultPagination }); const [loading,setLoading] = useState(true); const [error,setError] = useState(""); const [q,setQ] = useState(""); const [plan,setPlan] = useState(""); const [status,setStatus] = useState(""); const [accountStatus,setAccountStatus] = useState(""); const [sort,setSort] = useState("createdAt"); const [direction,setDirection] = useState("desc"); const [page,setPage] = useState(1); const [from,setFrom] = useState(""); const [to,setTo] = useState("");
  const load = useCallback(async () => { try { setLoading(true); setError(""); const p = new URLSearchParams({ page: String(page), pageSize: "20", sort, direction }); if(q) p.set("q",q); if(plan) p.set("plan",plan); if(status) p.set("status",status); if(accountStatus) p.set("accountStatus",accountStatus); if(from) p.set("from",from); if(to) p.set("to",to); setData(await api(`/api/platform/${subscriptions ? "subscriptions" : "accounts"}?${p}`)); } catch(e) { setError(e instanceof Error ? e.message : "Could not load accounts."); } finally { setLoading(false); } }, [api, subscriptions, q, plan, status, accountStatus, sort, direction, page, from, to]); useEffect(() => { const t = window.setTimeout(() => void load(), q ? 250 : 0); return () => window.clearTimeout(t); }, [load,q]);
  const sortBy = (field: string) => { if(sort===field) setDirection(direction==="asc" ? "desc" : "asc"); else { setSort(field); setDirection("asc"); } setPage(1); };
  return <><Header title={subscriptions ? "Subscriptions" : "All accounts"} description={subscriptions ? "Manage plans, entitlement status, renewals and manual overrides across all accounts." : "Search and manage every registered workspace and its primary owner."} /><div className="op-card p-4"><div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5"><div className="relative xl:col-span-2"><Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" /><input aria-label="Search accounts" className="op-input pl-9" placeholder="Search business, owner, email, slug or ID" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div><select aria-label="Filter plan" className="op-input" value={plan} onChange={(e) => { setPlan(e.target.value); setPage(1); }}><option value="">All plans</option>{Object.entries(planNames).map(([id,name]) => <option key={id} value={id}>{name}</option>)}</select><select aria-label="Filter subscription status" className="op-input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}><option value="">All subscription statuses</option>{Object.entries(STATUS_NAMES).map(([id,name]) => <option key={id} value={id}>{name}</option>)}</select><select aria-label="Filter account status" className="op-input" value={accountStatus} onChange={(e) => { setAccountStatus(e.target.value); setPage(1); }}><option value="">All account statuses</option><option value="active">Active</option><option value="suspended">Suspended</option><option value="closing">Closing</option></select></div><div className="mt-3"><DateFilters from={from} to={to} setFrom={(v) => { setFrom(v); setPage(1); }} setTo={(v) => { setTo(v); setPage(1); }} /></div></div>{error ? <ErrorBox message={error} retry={load} /> : loading ? <Loading /> : <div className="op-card overflow-hidden"><div className="overflow-x-auto"><table className="w-full min-w-[1250px] text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500 dark:bg-slate-900/60 dark:text-slate-400"><tr><th className="px-4 py-3"><SortButton label="Business / ID" field="name" sort={sort} direction={direction} onSort={sortBy} /></th><th className="px-4 py-3"><SortButton label="Owner" field="owner" sort={sort} direction={direction} onSort={sortBy} /></th><th className="px-4 py-3"><SortButton label="Registered" field="createdAt" sort={sort} direction={direction} onSort={sortBy} /></th><th className="px-4 py-3"><SortButton label="Plan" field="plan" sort={sort} direction={direction} onSort={sortBy} /></th><th className="px-4 py-3"><SortButton label="Status" field="status" sort={sort} direction={direction} onSort={sortBy} /></th><th className="px-4 py-3">Start</th><th className="px-4 py-3"><SortButton label="Expiration" field="expiration" sort={sort} direction={direction} onSort={sortBy} /></th><th className="px-4 py-3">Payment</th><th className="px-4 py-3"><SortButton label="Last login" field="lastLogin" sort={sort} direction={direction} onSort={sortBy} /></th><th className="px-4 py-3">Account</th></tr></thead><tbody>{data.items.map((a) => <tr key={a.id} className="border-t border-slate-100 hover:bg-slate-50 dark:border-slate-800 dark:hover:bg-slate-900/50"><td className="px-4 py-3"><Link href={`/platform-admin/accounts/${a.id}`} className="font-semibold text-indigo-600 hover:underline dark:text-indigo-400">{a.name}</Link><p className="mt-0.5 text-[11px] text-slate-500">#{a.id} · {a.slug}</p></td><td className="px-4 py-3"><p className="font-medium">{a.ownerName ?? "—"}</p><p className="text-[11px] text-slate-500">{a.ownerEmail ?? "—"}</p></td><td className="px-4 py-3 text-xs">{shortDate(a.createdAt)}</td><td className="px-4 py-3"><span className="text-xs font-medium">{planNames[a.plan] ?? a.plan}</span>{a.manualOverride && <p className="text-[10px] text-violet-600 dark:text-violet-400">Manual override</p>}</td><td className="px-4 py-3"><Badge value={a.subscriptionStatus} /></td><td className="px-4 py-3 text-xs">{shortDate(a.subscriptionStartedAt)}</td><td className="px-4 py-3 text-xs">{shortDate(a.paidThrough)}</td><td className="px-4 py-3 text-xs capitalize">{a.paymentStatus === "none" ? "Not charged" : (a.paymentStatus ?? "—").replace(/_/g, " ")}</td><td className="px-4 py-3 text-xs">{shortDate(a.ownerLastLoginAt)}</td><td className="px-4 py-3"><Badge value={a.platformSuspended ? "suspended" : a.lifecycleStatus} /></td></tr>)}</tbody></table></div>{!data.items.length && <Empty title="No accounts match these filters" />}<Pager value={data.pagination} onChange={setPage} /></div>}</>;
}

type UpiClaim = { id: number; tenantId: number; accountName: string; plan: string; amountInr: number; reference: string; note: string | null; status: string; reviewReason: string | null; reviewedAt: string | null; createdAt: string };

function UpiClaimsCard({ api, notify }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T>; notify: (message: string, error?: boolean) => void }) {
  const planNames = usePlanNames();
  const [items, setItems] = useState<UpiClaim[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setError(""); setItems((await api<{ items: UpiClaim[] }>("/api/platform/upi-claims?pageSize=50")).items); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not load UPI payment claims."); }
    finally { setLoading(false); }
  }, [api]);
  useLoadEffect(load);
  const review = async (id: number, status: "verified" | "rejected") => {
    if (busy) return;
    const input = window.prompt(
      status === "rejected"
        ? "Rejection reason (at least 8 characters):"
        : "Verification note (optional — at least 8 characters if provided):",
    );
    if (input === null) return;
    const reason = input.trim();
    if (reason && reason.length < 8) { notify("A note must be at least 8 characters; leave it blank instead.", true); return; }
    if (status === "rejected" && reason.length < 8) { notify("Rejection reason must be at least 8 characters.", true); return; }
    setBusy(true);
    try {
      await api(`/api/platform/upi-claims/${id}`, { method: "PATCH", body: JSON.stringify({ status, reason: reason || undefined }) });
      notify(status === "verified" ? "Payment verified; the plan is now active." : "Payment claim rejected.");
      await load();
    } catch (e) { notify(e instanceof Error ? e.message : "Could not update the claim.", true); }
    finally { setBusy(false); }
  };
  return (
    <div className="op-card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3 dark:border-slate-800">
        <div>
          <h2 className="text-sm font-semibold text-slate-900 dark:text-white">UPI payment claims</h2>
          <p className="text-xs text-slate-500">Check the transfer in the bank app, then verify. Verifying activates the claimed plan for one period from today.</p>
        </div>
      </div>
      {error ? <ErrorBox message={error} retry={load} /> : loading ? <div className="h-32 animate-pulse bg-slate-100 dark:bg-slate-800" /> : !items.length ? <div className="p-4"><Empty title="No UPI payment claims" description="Claims appear here when a workspace owner submits a UPI transaction reference." /></div> : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[880px] text-left text-sm">
            <thead className="bg-slate-50 text-xs text-slate-500 dark:bg-slate-900/60">
              <tr>
                <th className="px-4 py-3">Account</th>
                <th className="px-4 py-3">Plan</th>
                <th className="px-4 py-3">Amount</th>
                <th className="px-4 py-3">Reference</th>
                <th className="px-4 py-3">Submitted</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Actions</th>
              </tr>
            </thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id} className="border-t border-slate-100 dark:border-slate-800">
                  <td className="px-4 py-3"><Link href={`/platform-admin/accounts/${c.tenantId}`} className="text-xs font-medium text-indigo-600 dark:text-indigo-400">{c.accountName}</Link></td>
                  <td className="px-4 py-3 text-xs">{planNames[c.plan] ?? c.plan}</td>
                  <td className="px-4 py-3 text-xs font-semibold">₹{c.amountInr.toLocaleString("en-IN")}</td>
                  <td className="px-4 py-3">
                    <p className="font-mono text-xs">{c.reference}</p>
                    {c.note && <p className="text-[11px] text-slate-500">Note: {c.note}</p>}
                    {c.reviewReason && <p className="text-[11px] text-slate-500">Reason: {c.reviewReason}</p>}
                  </td>
                  <td className="px-4 py-3 text-xs">{date(c.createdAt)}</td>
                  <td className="px-4 py-3"><Badge value={c.status} /></td>
                  <td className="px-4 py-3">
                    {c.status === "pending" ? (
                      <div className="flex gap-2">
                        <button type="button" disabled={busy} onClick={() => review(c.id, "verified")} className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">Verify</button>
                        <button type="button" disabled={busy} onClick={() => review(c.id, "rejected")} className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300">Reject</button>
                      </div>
                    ) : <span className="text-[11px] text-slate-500">{date(c.reviewedAt)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

type SupportTicket = { id: number; name: string; email: string; topic: string; message: string; status: string; responseNote: string | null; respondedAt: string | null; createdAt: string; updatedAt: string };

const SUPPORT_TOPIC_LABELS: Record<string, string> = { billing: "Billing", payments: "Payments", account: "Account", technical: "Technical", other: "Other" };

function SupportPage({ api, notify }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T>; notify: (message: string, error?: boolean) => void }) {
  const [items, setItems] = useState<SupportTicket[]>([]);
  const [pagination, setPagination] = useState<Pagination>(defaultPagination);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      setLoading(true);
      setError("");
      const p = new URLSearchParams({ page: String(page), pageSize: "20" });
      if (q) p.set("q", q);
      if (status) p.set("status", status);
      const data = await api<{ items: SupportTicket[]; pagination: Pagination }>(`/api/platform/support-tickets?${p}`);
      setItems(data.items);
      setPagination(data.pagination);
    } catch (e) { setError(e instanceof Error ? e.message : "Could not load support messages."); }
    finally { setLoading(false); }
  }, [api, page, q, status]);
  useEffect(() => { const t = window.setTimeout(() => void load(), q ? 250 : 0); return () => window.clearTimeout(t); }, [load, q]);
  const update = async (id: number, body: Record<string, unknown>, success: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await api<{ notified?: boolean }>(`/api/platform/support-tickets/${id}`, { method: "PATCH", body: JSON.stringify(body) });
      if (res && typeof res.notified === "boolean" && !res.notified && body.status === "responded") notify(`${success} The sender has no workspace account — reply to their email directly.`);
      else notify(success);
      await load();
    } catch (e) { notify(e instanceof Error ? e.message : "Could not update the ticket.", true); }
    finally { setBusy(false); }
  };
  const respond = (t: SupportTicket) => {
    const input = window.prompt("Reply to the sender (at least 8 characters):");
    if (input === null) return;
    const note = input.trim();
    if (note.length < 8) { notify("A response note must be at least 8 characters.", true); return; }
    void update(t.id, { status: "responded", responseNote: note }, "Response saved and queued for the sender.");
  };
  const close = (t: SupportTicket) => {
    const input = window.prompt("Closing note (optional — at least 8 characters if provided):");
    if (input === null) return;
    const note = input.trim();
    if (note && note.length < 8) { notify("A note must be at least 8 characters; leave it blank instead.", true); return; }
    void update(t.id, { status: "closed", ...(note ? { responseNote: note } : {}) }, "Ticket closed.");
  };
  const reopen = (t: SupportTicket) => { void update(t.id, { status: "open" }, "Ticket reopened."); };
  return (
    <>
      <Header title="Support inbox" description="Messages from the public Support & Contact page, with replies sent back to workspace owners." />
      <div className="op-card p-4">
        <div className="grid gap-3 md:grid-cols-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
            <input aria-label="Search support messages" className="op-input pl-9" placeholder="Search name, email, topic or message" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} />
          </div>
          <select aria-label="Filter ticket status" className="op-input" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}>
            <option value="">All statuses</option>
            <option value="open">Open</option>
            <option value="responded">Responded</option>
            <option value="closed">Closed</option>
          </select>
        </div>
      </div>
      {error ? <ErrorBox message={error} retry={load} /> : loading ? <div className="op-card h-64 animate-pulse bg-slate-100 dark:bg-slate-800" /> : (
        <div className="op-card overflow-hidden">
          {!items.length ? <div className="p-4"><Empty title="No support messages" description="Messages from the Support & Contact page appear here as soon as they arrive." /></div> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[1080px] text-left text-sm">
                <thead className="bg-slate-50 text-xs text-slate-500 dark:bg-slate-900/60 dark:text-slate-400">
                  <tr>
                    <th className="px-4 py-3">From</th>
                    <th className="px-4 py-3">Topic</th>
                    <th className="px-4 py-3">Message</th>
                    <th className="px-4 py-3">Received</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((t) => (
                    <tr key={t.id} className="border-t border-slate-100 align-top dark:border-slate-800">
                      <td className="px-4 py-3"><p className="text-xs font-medium">{t.name}</p><p className="text-[11px] text-slate-500">{t.email}</p></td>
                      <td className="px-4 py-3 text-xs capitalize">{SUPPORT_TOPIC_LABELS[t.topic] ?? t.topic}</td>
                      <td className="max-w-md px-4 py-3">
                        <p className="line-clamp-2 text-xs text-slate-600 dark:text-slate-300" title={t.message}>{t.message}</p>
                        {t.responseNote && <p className="mt-1 line-clamp-2 text-[11px] text-emerald-700 dark:text-emerald-400" title={t.responseNote}>Reply: {t.responseNote}</p>}
                      </td>
                      <td className="px-4 py-3 text-xs">{date(t.createdAt)}</td>
                      <td className="px-4 py-3"><Badge value={t.status} /></td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap gap-2">
                          {t.status !== "responded" && (
                            <button type="button" disabled={busy} onClick={() => respond(t)} className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-50">Respond</button>
                          )}
                          {t.status !== "closed" && (
                            <button type="button" disabled={busy} onClick={() => close(t)} className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300">Close</button>
                          )}
                          {t.status !== "open" && (
                            <button type="button" disabled={busy} onClick={() => reopen(t)} className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300">Reopen</button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <Pager value={pagination} onChange={setPage} />
        </div>
      )}
    </>
  );
}

function PaymentsPage({ api, notify }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T>; notify: (message: string, error?: boolean) => void }) {
  const planNames = usePlanNames();
  const [data,setData] = useState<{items:Payment[];pagination:Pagination}>({items:[],pagination:defaultPagination}); const [error,setError] = useState(""); const [loading,setLoading] = useState(true); const [q,setQ] = useState(""); const [plan,setPlan] = useState(""); const [status,setStatus] = useState(""); const [page,setPage] = useState(1); const [from,setFrom] = useState(""); const [to,setTo] = useState("");
  const load = useCallback(async () => { try { setLoading(true); setError(""); const p = new URLSearchParams({page:String(page),pageSize:"20"}); if(q) p.set("q",q); if(plan) p.set("plan",plan); if(status) p.set("status",status); if(from) p.set("from",from); if(to) p.set("to",to); setData(await api(`/api/platform/payments?${p}`)); } catch(e) { setError(e instanceof Error ? e.message : "Could not load payments."); } finally { setLoading(false); } }, [api,q,plan,status,page,from,to]); useLoadEffect(load);
  return <><Header title="Payments" description="Verified Stripe test-mode subscription settlements and refunds. No synthetic complimentary payments." /><UpiClaimsCard api={api} notify={notify} /><div className="op-card flex flex-wrap gap-3 p-4"><input aria-label="Search payments" className="op-input !w-64" placeholder="Invoice ID or account" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /><select aria-label="Payment plan" className="op-input !w-40" value={plan} onChange={(e) => { setPlan(e.target.value); setPage(1); }}><option value="">All plans</option>{Object.entries(planNames).map(([id,name]) => <option key={id} value={id}>{name}</option>)}</select><select aria-label="Payment status" className="op-input !w-40" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }}><option value="">All statuses</option><option value="paid">Paid</option><option value="partial">Partially refunded</option><option value="refunded">Refunded</option></select><DateFilters from={from} to={to} setFrom={setFrom} setTo={setTo} /></div>{error ? <ErrorBox message={error} retry={load} /> : loading ? <Loading /> : <div className="op-card overflow-hidden"><div className="overflow-x-auto"><table className="w-full min-w-[800px] text-left text-sm"><thead className="bg-slate-50 text-xs text-slate-500 dark:bg-slate-900/60"><tr><th className="px-4 py-3">Invoice / account</th><th className="px-4 py-3">Plan</th><th className="px-4 py-3">Amount</th><th className="px-4 py-3">Refunded</th><th className="px-4 py-3">Date</th><th className="px-4 py-3">Status</th></tr></thead><tbody>{data.items.map((p) => <tr key={p.invoiceId} className="border-t border-slate-100 dark:border-slate-800"><td className="px-4 py-3"><p className="font-mono text-xs">{p.invoiceId}</p><Link href={`/platform-admin/accounts/${p.tenantId}`} className="text-xs text-indigo-600 dark:text-indigo-400">{p.accountName}</Link></td><td className="px-4 py-3">{planNames[p.plan]}</td><td className="px-4 py-3">{money(p.amountCents,p.currency.toUpperCase())}</td><td className="px-4 py-3">{money(p.refundedCents,p.currency.toUpperCase())}</td><td className="px-4 py-3 text-xs">{date(p.createdAt)}</td><td className="px-4 py-3"><Badge value={p.status} /></td></tr>)}</tbody></table></div>{!data.items.length && <Empty title="No verified payments" />}<Pager value={data.pagination} onChange={setPage} /></div>}</>;
}

function UsagePage({ api }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T> }) {
  const [data,setData] = useState<{usage:Usage;activity:Array<{day:string;module:string;requests:number}>}|null>(null); const [error,setError] = useState(""); const [from,setFrom] = useState(""); const [to,setTo] = useState("");
  const load = useCallback(async () => { try { setError(""); const p = new URLSearchParams(); if(from) p.set("from",from); if(to) p.set("to",to); setData(await api(`/api/platform/usage?${p}`)); } catch(e) { setError(e instanceof Error ? e.message : "Could not load usage."); } }, [api,from,to]); useLoadEffect(load);
  const chart = useMemo(() => { const map = new Map<string,number>(); data?.activity.forEach((a) => map.set(a.module,(map.get(a.module) ?? 0)+Number(a.requests))); return Array.from(map,([module,requests]) => ({module,requests})); }, [data]);
  return <><Header title="Usage & analytics" description="Real aggregate workspace usage, storage and AI consumption."><DateFilters from={from} to={to} setFrom={setFrom} setTo={setTo} /></Header>{error ? <ErrorBox message={error} retry={load} /> : !data ? <Loading /> : <><div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4"><StatCard label="Active seats" value={data.usage.seats} /><StatCard label="Workflows" value={data.usage.workflows} /><StatCard label="Versioned storage" value={bytes(data.usage.storageBytes)} /><StatCard label="AI tokens" value={data.usage.aiTokens.toLocaleString()} /></div><Card title="API activity by module" description="Aggregate counters only; no user identifiers or request payloads."><div className="h-72">{chart.length ? <ResponsiveContainer width="100%" height="100%"><BarChart data={chart}><CartesianGrid strokeDasharray="3 3" opacity={0.2} /><XAxis dataKey="module" tick={{fontSize:10}} /><YAxis tick={{fontSize:10}} /><Tooltip /><Bar dataKey="requests" fill="#6366f1" radius={[6,6,0,0]} /></BarChart></ResponsiveContainer> : <Empty title="No module activity in this period" />}</div></Card></>}</>;
}

function AuditPage({ api }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T> }) {
  const [data,setData] = useState<{items:Audit[];pagination:Pagination}>({items:[],pagination:defaultPagination}); const [error,setError] = useState(""); const [loading,setLoading] = useState(true); const [q,setQ] = useState(""); const [page,setPage] = useState(1); const [from,setFrom] = useState(""); const [to,setTo] = useState("");
  const load = useCallback(async () => { try { setLoading(true); setError(""); const p=new URLSearchParams({page:String(page),pageSize:"20"}); if(q)p.set("q",q); if(from)p.set("from",from); if(to)p.set("to",to); setData(await api(`/api/platform/audit?${p}`)); } catch(e) { setError(e instanceof Error ? e.message : "Could not load audit logs."); } finally { setLoading(false); } }, [api,q,page,from,to]); useLoadEffect(load);
  return <><Header title="Audit logs" description="Immutable administrator actions, account attribution, before/after snapshots and reasons." /><div className="op-card flex flex-wrap gap-3 p-4"><input aria-label="Search audit logs" className="op-input !w-72" placeholder="Action, administrator, account or reason" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /><DateFilters from={from} to={to} setFrom={setFrom} setTo={setTo} /></div>{error ? <ErrorBox message={error} retry={load} /> : loading ? <Loading /> : <div className="op-card overflow-hidden"><div className="space-y-3 p-4">{data.items.length ? data.items.map((a) => <details key={a.id} className="rounded-xl border border-slate-200 p-4 dark:border-slate-700"><summary className="cursor-pointer"><div className="flex flex-wrap items-center justify-between gap-2"><div><p className="text-sm font-semibold">{a.action}</p><p className="mt-1 text-xs text-slate-500">{a.adminName} · {a.adminEmail} · {a.tenantName ?? "Platform"}</p></div><span className="text-xs text-slate-500">{date(a.createdAt)}</span></div></summary><p className="mt-3 text-xs text-slate-500">Reason: {a.reason ?? "—"}</p><div className="mt-3 grid gap-3 md:grid-cols-2"><pre className="overflow-auto rounded bg-slate-100 p-3 text-xs dark:bg-slate-800">Before: {JSON.stringify(a.before,null,2)}</pre><pre className="overflow-auto rounded bg-slate-100 p-3 text-xs dark:bg-slate-800">After: {JSON.stringify(a.after,null,2)}</pre></div></details>) : <Empty title="No administrator actions recorded" />}</div><Pager value={data.pagination} onChange={setPage} /></div>}</>;
}

function TechnicalPage({ api }: { api: <T = unknown>(path: string, init?: RequestInit) => Promise<T> }) {
  const [data,setData] = useState<{health:{ok:boolean;checkedAt?:string;database?:unknown;queues?:unknown;workers?:unknown};billingMode:string;stack:Record<string,string>}|null>(null); const [error,setError] = useState(""); const load = useCallback(async () => { try { setError(""); setData(await api("/api/platform/technical")); } catch(e) { setError(e instanceof Error ? e.message : "Could not load technical status."); } }, [api]); useLoadEffect(load);
  return <><Header title="Technical requirements" description="Deployment, database, security and operational status for the platform control plane." />{error ? <ErrorBox message={error} retry={load} /> : !data ? <Loading /> : <><div className="grid gap-5 lg:grid-cols-2"><Card title="Runtime health"><div className="flex items-center gap-2 text-sm"><span className={`h-2 w-2 rounded-full ${data.health.ok ? "bg-emerald-500" : "bg-red-500"}`} />{data.health.ok ? "Operational" : "Degraded"}</div><pre className="mt-4 max-h-72 overflow-auto rounded-lg bg-slate-100 p-3 text-xs dark:bg-slate-800">{JSON.stringify(data.health,null,2)}</pre></Card><Card title="Stack & security"><dl className="space-y-3 text-sm">{Object.entries(data.stack).map(([k,v]) => <div key={k} className="flex justify-between gap-4"><dt className="capitalize text-slate-500">{k.replace(/([A-Z])/g," $1")}</dt><dd className="text-right font-medium">{v}</dd></div>)}<div className="flex justify-between"><dt className="text-slate-500">Billing mode</dt><dd className="font-medium">{data.billingMode}</dd></div></dl></Card></div><Card title="Bootstrap & migration checklist"><ol className="list-decimal space-y-3 pl-5 text-sm text-slate-600 dark:text-slate-300"><li>Use a dedicated PostgreSQL database and restricted runtime role. Apply journaled migrations with <code>npm run db:migrate -- --grant-runtime</code>.</li><li>Set <code>PLATFORM_OWNER_EMAIL</code>, <code>PLATFORM_OWNER_PASSWORD</code> and optionally <code>PLATFORM_OWNER_NAME</code> in a secure operator shell. Run <code>npm run platform:bootstrap</code>.</li><li>Sign in at <code>/platform-admin/login</code>. Only that owner can explicitly authorize additional platform administrators.</li><li>Never expose migration credentials or Stripe live keys to web or worker processes. This release supports Stripe test mode only.</li><li>Existing entitlement snapshots are preserved when catalog settings change. Manual overrides are authoritative until explicitly released.</li></ol></Card></>}</>;
}
