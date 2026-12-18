import type { Metadata } from "next";
import SupportView from "./support-view";

export const metadata: Metadata = {
  title: "Support & Contact | OpsPilot",
  description:
    "Contact OpsPilot support about payments, plans or your workspace. Email the team, read quick answers, or send a message — we reply within one business day.",
};

export default function SupportPage() {
  return <SupportView />;
}
