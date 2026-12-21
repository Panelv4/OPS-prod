"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock3,
  LifeBuoy,
  Loader2,
  Mail,
  MessageSquare,
  ShieldCheck,
} from "lucide-react";
import { OpsPilotLogo } from "@/components/brand/OpsPilotLogo";
import { ThemeToggleButton } from "@/components/providers/ThemeProvider";
import { POLICY_NAV } from "@/components/legal/policy-page";

const SUPPORT_EMAIL = "OpsPilot.admin@gmail.com";
const mailto = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent("OpsPilot support request")}`;

const TOPICS = [
  { id: "payments", label: "Payments & billing" },
  { id: "billing", label: "Plans & subscriptions" },
  { id: "account", label: "My workspace or account" },
  { id: "technical", label: "Technical issue" },
  { id: "other", label: "Something else" },
] as const;

const FAQ = [
  {
    q: "How do I pay for a plan?",
    a: "Open Billing in your workspace, pick a plan and scan the UPI QR with any UPI app (GPay, PhonePe, Paytm…). Submit the transaction reference from the same page — your plan activates once an administrator verifies the transfer, usually within one business day.",
  },
  {
    q: "I already paid by UPI — when does my plan activate?",
    a: "Track it under Billing → Payment submissions. Pending claims are reviewed against the bank transfer; verified claims activate the plan for a full period immediately, and rejected claims always carry a reason.",
  },
  {
    q: "Can I change or cancel my plan?",
    a: "Yes. Billing shows plan switching, renewal dates and cancellation options. For refunds, overrides or invoices, send a message here and we will sort it out.",
  },
  {
    q: "I can't sign in to my workspace.",
    a: "Use the Forgot password link on the sign-in page to get a recovery code. If your workspace was closed or you no longer have access to the owner mailbox, contact us from this page.",
  },
  {
    q: "Is my data secure?",
    a: "Every workspace is isolated with PostgreSQL row-level security, traffic and data are encrypted, and roles are permission-scoped with audit logs for sensitive actions.",
  },
  {
    q: "Do you offer white-label workspaces for agencies?",
    a: "Yes — agencies can run branded workspaces under their own name. See the White-label workspaces page or ask us via the form below.",
  },
];

export default function SupportView() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [topic, setTopic] = useState<string>("payments");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const [open, setOpen] = useState<number | null>(0);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/support", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, topic, message }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(data.error || "Could not send your message.");
      setSent(true);
      setName("");
      setEmail("");
      setMessage("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send your message.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-h-screen bg-white text-slate-900 dark:bg-[#0B0F17] dark:text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#0B0F17]/90">
        <div className="mx-auto flex h-16 max-w-5xl items-center justify-between px-4 sm:px-6">
          <OpsPilotLogo size="md" />
          <div className="flex items-center gap-5 text-sm font-medium text-slate-600 dark:text-slate-300">
            <Link href="/" className="hover:text-slate-900 dark:hover:text-white">
              Home
            </Link>
            <Link href="/login" className="hover:text-slate-900 dark:hover:text-white">
              Sign in
            </Link>
            <ThemeToggleButton />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-14 sm:px-6">
        <div className="max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600 dark:text-indigo-400">
            Support &amp; Contact
          </p>
          <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">
            How can we help?
          </h1>
          <p className="mt-4 text-sm leading-6 text-slate-600 dark:text-slate-300">
            Reach the OpsPilot team directly — payments, plans, or anything about
            your workspace. Messages land in our support inbox and we reply within
            one business day.
          </p>
        </div>

        <div className="mt-10 grid gap-6 lg:grid-cols-2">
          <section className="op-card p-6" aria-label="Contact options">
            <div className="flex items-center gap-3">
              <span className="rounded-xl bg-indigo-600 p-2.5 text-white">
                <LifeBuoy className="h-5 w-5" />
              </span>
              <div>
                <h2 className="text-sm font-semibold">Contact the team</h2>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Directly, no ticket numbers required.
                </p>
              </div>
            </div>
            <ul className="mt-5 space-y-4 text-sm">
              <li className="flex items-start gap-3">
                <Mail className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Email
                  </p>
                  <a
                    href={mailto}
                    className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
                  >
                    {SUPPORT_EMAIL}
                  </a>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <Clock3 className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Response time
                  </p>
                  <p className="text-slate-700 dark:text-slate-300">
                    Within one business day · Mon–Fri (IST)
                  </p>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <MessageSquare className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Paying by UPI?
                  </p>
                  <p className="text-slate-700 dark:text-slate-300">
                    Include your UPI reference so we can verify the transfer in one
                    step.
                  </p>
                </div>
              </li>
              <li className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
                <div>
                  <p className="text-xs font-medium uppercase tracking-wide text-slate-400">
                    Account safety
                  </p>
                  <p className="text-slate-700 dark:text-slate-300">
                    We never ask for your password or recovery codes.
                  </p>
                </div>
              </li>
            </ul>
          </section>

          <section className="op-card p-6" aria-label="Frequently asked questions">
            <h2 className="text-sm font-semibold">Quick answers</h2>
            <div className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
              {FAQ.map((item, i) => (
                <div key={item.q}>
                  <button
                    type="button"
                    aria-expanded={open === i}
                    onClick={() => setOpen(open === i ? null : i)}
                    className="flex w-full items-center justify-between gap-3 py-3 text-left text-sm font-medium text-slate-800 dark:text-slate-200"
                  >
                    {item.q}
                    <ChevronDown
                      className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${
                        open === i ? "rotate-180" : ""
                      }`}
                    />
                  </button>
                  {open === i && (
                    <p className="pb-4 text-xs leading-5 text-slate-600 dark:text-slate-400">
                      {item.a}
                    </p>
                  )}
                </div>
              ))}
            </div>
          </section>
        </div>

        <section className="op-card mt-6 p-6" aria-label="Contact form">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold">Send a message</h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Goes straight to the support inbox. We only use your address to
                reply.
              </p>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="mt-4 flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/40 dark:text-red-300"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              {error}
            </div>
          )}

          {sent ? (
            <div className="mt-5 flex flex-col items-start gap-3 rounded-xl border border-emerald-200 bg-emerald-50 p-5 dark:border-emerald-900/60 dark:bg-emerald-950/40">
              <div className="flex items-center gap-2 text-sm font-semibold text-emerald-800 dark:text-emerald-300">
                <CheckCircle2 className="h-5 w-5" /> Message sent
              </div>
              <p className="text-xs leading-5 text-emerald-700 dark:text-emerald-400">
                Thanks for reaching out — your message is in our support inbox and
                we reply within one business day. Paid by UPI? We will reference
                your transaction while we reply.
              </p>
              <button
                type="button"
                className="rounded-lg border border-emerald-300 px-3 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-100 dark:border-emerald-800 dark:text-emerald-300 dark:hover:bg-emerald-950"
                onClick={() => setSent(false)}
              >
                Send another message
              </button>
            </div>
          ) : (
            <form onSubmit={submit} className="mt-5 grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="op-label">Your name</span>
                <input
                  className="op-input"
                  type="text"
                  autoComplete="name"
                  required
                  minLength={2}
                  maxLength={100}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="block">
                <span className="op-label">Email</span>
                <input
                  className="op-input"
                  type="email"
                  autoComplete="email"
                  required
                  maxLength={150}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />
              </label>
              <label className="block sm:col-span-2">
                <span className="op-label">Topic</span>
                <select
                  className="op-input"
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                >
                  {TOPICS.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block sm:col-span-2">
                <span className="op-label">Message</span>
                <textarea
                  className="op-input min-h-32 resize-y"
                  required
                  minLength={10}
                  maxLength={4000}
                  rows={5}
                  placeholder="Tell us what happened — include your UPI reference for payment questions."
                  value={message}
                  onChange={(e) => setMessage(e.target.value)}
                />
              </label>
              <div className="sm:col-span-2">
                <button
                  type="submit"
                  disabled={busy}
                  className="op-btn-primary h-11 w-full sm:w-auto"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Mail className="h-4 w-4" />
                  )}
                  {busy ? "Sending…" : "Send message"}
                  {!busy && <ArrowRight className="ml-auto h-4 w-4" />}
                </button>
              </div>
            </form>
          )}
        </section>
      </main>

      <footer className="border-t border-slate-200 py-10 dark:border-slate-800">
        <div className="mx-auto flex max-w-5xl flex-col items-center justify-between gap-4 px-4 sm:flex-row sm:px-6">
          <OpsPilotLogo size="sm" />
          <p className="text-xs text-slate-500 dark:text-slate-400">
            © {new Date().getFullYear()} OpsPilot. One operating system from
            client brief to cash collected.
          </p>
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs font-medium text-slate-600 dark:text-slate-400">
            <Link href="/" className="hover:text-slate-900 dark:hover:text-white">
              Home
            </Link>
            <Link href="/login" className="hover:text-slate-900 dark:hover:text-white">
              Sign in
            </Link>
            <Link
              href="/agency-workspace"
              className="hover:text-slate-900 dark:hover:text-white"
            >
              White-label workspaces
            </Link>
            {POLICY_NAV.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="hover:text-slate-900 dark:hover:text-white"
              >
                {item.label}
              </Link>
            ))}
          </div>
        </div>
      </footer>
    </div>
  );
}
