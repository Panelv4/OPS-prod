"use client";
import React, { createContext, useContext, useEffect, useState } from "react";
import { AlertTriangle, Megaphone } from "lucide-react";
import { DEFAULT_PLANS, type PlanDefinition } from "@/lib/plans";

type PublicSettings = { registrationEnabled: boolean; maintenanceMode: boolean; announcementEnabled: boolean; announcement: string; trialDays: number; defaultPlan?: string; plans: PlanDefinition[] };
const fallback: PublicSettings = { registrationEnabled: true, maintenanceMode: false, announcementEnabled: false, announcement: "", trialDays: 14, plans: DEFAULT_PLANS };
const Context = createContext<PublicSettings>(fallback);
export function PublicPlatformProvider({ children }: { children: React.ReactNode }) {
  const [data, setData] = useState(fallback);
  useEffect(() => { let active = true; fetch("/api/public/platform", { cache: "no-store" }).then((r) => r.ok ? r.json() : null).then((d) => { if (active && d) setData(d); }).catch(() => undefined); return () => { active = false; }; }, []);
  return <Context.Provider value={data}>{(data.maintenanceMode || (data.announcementEnabled && data.announcement)) && <div className={`flex items-start justify-center gap-2 px-4 py-2 text-center text-xs ${data.maintenanceMode ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200" : "bg-indigo-50 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200"}`}>{data.maintenanceMode ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> : <Megaphone className="mt-0.5 h-4 w-4 shrink-0" />}<span>{data.maintenanceMode ? "Platform maintenance is in progress. Customer access may be temporarily unavailable." : data.announcement}</span></div>}{children}</Context.Provider>;
}
export function usePublicPlatform() { return useContext(Context); }
