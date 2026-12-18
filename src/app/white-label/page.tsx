import type { Metadata } from "next";
import Link from "next/link";
import { ArrowRight, Building2, Check, Mail, ShieldCheck } from "lucide-react";
import { OpsPilotLogo } from "@/components/brand/OpsPilotLogo";
import { ThemeToggleButton } from "@/components/providers/ThemeProvider";

export const metadata: Metadata = {
  title: "White-label agency workspace | OpsPilot",
  description:
    "Explore workspace branding, project handoffs and printed invoices for small service agencies. Contact OpsPilot about scope and availability.",
};

const inquiryUrl =
  "mailto:OpsPilot.admin@gmail.com?subject=White-label%20workspace%20enquiry";

const included = [
  "Workspace name and a text monogram in the signed-in navigation",
  "Workspace branding on printable invoice and payslip headers",
  "Client records, project tasks, logged time and project-linked invoices",
  "Separate workspaces, team roles and permission-scoped access",
];

const boundaries = [
  "Shared hosted product; no dedicated custom domain or custom logo upload is included",
  "Public pages, sign-in and system emails keep OpsPilot branding",
  "No external client portal, source-code transfer or bespoke integrations are included",
  "No live checkout on this page; scope and pricing are discussed by email",
];

export default function WhiteLabelPage() {
  return (
    <div className="min-h-screen bg-white text-slate-900 dark:bg-[#0B0F17] dark:text-slate-100">
      <header className="border-b border-slate-200/80 bg-white/90 dark:border-slate-800/80 dark:bg-[#0B0F17]/90">
        <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
          <Link href="/" aria-label="OpsPilot home">
            <OpsPilotLogo size="md" />
          </Link>
          <nav
            aria-label="White-label navigation"
            className="flex items-center gap-4 text-sm font-medium text-slate-600 dark:text-slate-300"
          >
            <Link
              href="/demo"
              className="hidden hover:text-slate-900 sm:inline dark:hover:text-white"
            >
              Explore demo
            </Link>
            <ThemeToggleButton />
            <a href={inquiryUrl} className="op-btn-primary text-xs sm:text-sm">
              Contact us <ArrowRight className="h-4 w-4" />
            </a>
          </nav>
        </div>
      </header>

      <main>
        <section className="border-b border-slate-200/70 py-16 sm:py-24 dark:border-slate-800/70">
          <div className="mx-auto max-w-4xl px-4 text-center sm:px-6">
            <div className="mb-5 inline-flex items-center gap-2 rounded-full border border-slate-200 bg-slate-50 px-3.5 py-1 text-xs font-medium text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300">
              <Building2 className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-400" />{" "}
              For small service agencies
            </div>
            <h1 className="text-4xl font-bold tracking-tight sm:text-6xl">
              Your agency’s name.
              <br />
              <span className="text-slate-500 dark:text-slate-400">
                One place to run delivery and billing.
              </span>
            </h1>
            <p className="mx-auto mt-6 max-w-2xl text-base leading-relaxed text-slate-600 sm:text-lg dark:text-slate-400">
              Give your internal team a workspace-branded app for projects,
              milestones and invoices. Keep your existing accounting system; use
              OpsPilot to make the delivery-to-billing handoff visible.
            </p>
            <div className="mt-8 flex flex-col items-center justify-center gap-3 sm:flex-row">
              <Link
                href="/demo"
                className="op-btn-primary h-11 w-full px-6 sm:w-auto"
              >
                Explore the sample workspace <ArrowRight className="h-4 w-4" />
              </Link>
              <a
                href={inquiryUrl}
                className="op-btn-secondary h-11 w-full px-6 sm:w-auto"
              >
                <Mail className="h-4 w-4" /> Email about white-label
              </a>
            </div>
            <p className="mt-4 text-xs text-slate-500 dark:text-slate-400">
              The sample is fictional and needs no sign-in. No payment is
              collected on this page.
            </p>
          </div>
        </section>

        <section aria-labelledby="workspace-scope" className="py-16 sm:py-20">
          <div className="mx-auto max-w-6xl px-4 sm:px-6">
            <div className="grid gap-8 md:grid-cols-2">
              <div className="op-card p-6 sm:p-8">
                <h2 id="workspace-scope" className="text-xl font-semibold">
                  What workspace branding covers
                </h2>
                <ul className="mt-5 space-y-3 text-sm text-slate-600 dark:text-slate-300">
                  {included.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="op-card p-6 sm:p-8">
                <h2 className="flex items-center gap-2 text-xl font-semibold">
                  <ShieldCheck className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />{" "}
                  Scope and boundaries
                </h2>
                <ul className="mt-5 space-y-3 text-sm text-slate-600 dark:text-slate-300">
                  {boundaries.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <span
                        aria-hidden="true"
                        className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-400 dark:bg-slate-500"
                      />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          </div>
        </section>

        <section
          aria-labelledby="contact-heading"
          className="border-t border-slate-200/70 py-14 dark:border-slate-800/70"
        >
          <div className="mx-auto max-w-3xl px-4 text-center sm:px-6">
            <h2 id="contact-heading" className="text-2xl font-semibold">
              Want to see it with your agency’s name?
            </h2>
            <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
              Tell us about your team and which handoff is manual. We can
              discuss scope, availability and pricing before you commit.
            </p>
            <a
              href={inquiryUrl}
              className="mt-6 inline-flex items-center gap-2 text-sm font-semibold text-indigo-700 hover:underline dark:text-indigo-400"
            >
              <Mail className="h-4 w-4" /> OpsPilot.admin@gmail.com
            </a>
          </div>
        </section>
      </main>

      <footer className="border-t border-slate-200/70 px-4 py-8 text-center text-xs text-slate-500 dark:border-slate-800/70 dark:text-slate-400">
        <Link href="/" className="hover:underline">
          Back to OpsPilot
        </Link>
        <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1">
          <Link href="/privacy" className="hover:underline">
            Privacy Policy
          </Link>
          <Link href="/terms" className="hover:underline">
            Terms of Service
          </Link>
          <Link href="/cancellation" className="hover:underline">
            Cancellation Policy
          </Link>
          <Link href="/refunds" className="hover:underline">
            Refund Policy
          </Link>
        </div>
      </footer>
    </div>
  );
}
