import type { Metadata } from "next";
import type { ReactNode } from "react";
import { Analytics } from "@vercel/analytics/next";
import "@fontsource-variable/plus-jakarta-sans";
import "@fontsource-variable/jetbrains-mono";
import { ThemeProvider } from "@/components/providers/ThemeProvider";
import { PublicPlatformProvider } from "@/components/providers/PublicPlatformProvider";
import { PricingProvider } from "@/components/providers/PricingProvider";
import "./globals.css";

export const metadata: Metadata = {
  title: "OpsPilot — From client brief to outstanding balance",
  description:
    "Track client projects, logged time, invoices and recorded payments in one agency workspace. Explore a fictional walkthrough without signing in.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <ThemeProvider><PublicPlatformProvider><PricingProvider>{children}</PricingProvider></PublicPlatformProvider></ThemeProvider>
        <Analytics />
      </body>
    </html>
  );
}
