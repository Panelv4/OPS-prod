import type { ReactNode } from "react";
import Link from "next/link";
import { OpsPilotLogo } from "@/components/brand/OpsPilotLogo";

export const POLICY_NAV = [
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/terms", label: "Terms of Service" },
  { href: "/cancellation", label: "Cancellation Policy" },
  { href: "/refunds", label: "Refund Policy" },
] as const;

export function PolicySection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-8">
      <h2 className="text-base font-semibold text-slate-900 dark:text-white">
        {title}
      </h2>
      <div className="mt-2 space-y-3 text-sm leading-6 text-slate-600 dark:text-slate-300">
        {children}
      </div>
    </section>
  );
}

export function PolicyP({ children }: { children: ReactNode }) {
  return <p>{children}</p>;
}

export function PolicyList({ items }: { items: ReactNode[] }) {
  return (
    <ul className="list-disc space-y-1.5 pl-5">
      {items.map((item, i) => (
        <li key={i}>{item}</li>
      ))}
    </ul>
  );
}

export function PolicyPage({
  title,
  summary,
  children,
}: {
  title: string;
  summary: string;
  children: ReactNode;
}) {
  return (
    <div className="min-h-screen bg-white text-slate-900 dark:bg-[#0B0F17] dark:text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-200/80 bg-white/90 backdrop-blur-md dark:border-slate-800/80 dark:bg-[#0B0F17]/90">
        <div className="mx-auto flex h-16 max-w-3xl items-center justify-between px-4 sm:px-6">
          <OpsPilotLogo size="md" />
          <div className="flex items-center gap-5 text-sm font-medium text-slate-600 dark:text-slate-300">
            <Link href="/" className="hover:text-slate-900 dark:hover:text-white">
              Home
            </Link>
            <Link
              href="/support"
              className="hover:text-slate-900 dark:hover:text-white"
            >
              Support
            </Link>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 py-14 sm:px-6">
        <p className="text-xs font-semibold uppercase tracking-[0.2em] text-indigo-600 dark:text-indigo-400">
          Legal
        </p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight">{title}</h1>
        <p className="mt-4 text-sm leading-6 text-slate-600 dark:text-slate-300">
          {summary}
        </p>
        <p className="mt-2 text-xs text-slate-400 dark:text-slate-500">
          Effective December 2026 · Applies to opspilot-brown-five.vercel.app
          and workspaces hosted on OpsPilot.
        </p>

        <article>{children}</article>

        <div className="mt-12 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-300">
          Questions about this page? Email{" "}
          <a
            href="mailto:OpsPilot.admin@gmail.com"
            className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
          >
            OpsPilot.admin@gmail.com
          </a>{" "}
          or use the{" "}
          <Link
            href="/support"
            className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
          >
            Support &amp; Contact
          </Link>{" "}
          page — we reply within one business day.
        </div>
      </main>

      <footer className="border-t border-slate-200 py-8 dark:border-slate-800">
        <div className="mx-auto flex max-w-3xl flex-col items-center justify-between gap-4 px-4 sm:flex-row sm:px-6">
          <p className="text-xs text-slate-500 dark:text-slate-400">
            © {new Date().getFullYear()} OpsPilot
          </p>
          <nav className="flex flex-wrap items-center justify-center gap-4 text-xs font-medium text-slate-600 dark:text-slate-400">
            {POLICY_NAV.map((item) => (
              <Link
                key={item.href}
                href={item.href}
                className="hover:text-slate-900 dark:hover:text-white"
              >
                {item.label}
              </Link>
            ))}
            <Link
              href="/support"
              className="hover:text-slate-900 dark:hover:text-white"
            >
              Support &amp; Contact
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}
