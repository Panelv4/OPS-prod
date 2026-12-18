import type { Metadata } from "next";
import {
  PolicyList,
  PolicyPage,
  PolicyP,
  PolicySection,
} from "@/components/legal/policy-page";

export const metadata: Metadata = {
  title: "Privacy Policy | OpsPilot",
  description:
    "How OpsPilot collects, uses, secures and retains account, workspace and support data — and the export and deletion tools available to you.",
};

export default function PrivacyPolicyPage() {
  return (
    <PolicyPage
      title="Privacy Policy"
      summary="This policy explains what information OpsPilot handles when you visit our public pages, create a workspace or use the product — how we use it, who processes it on our behalf, and the controls you have. Your workspace content belongs to you; we process it to run the service."
    >
      <PolicySection title="1. Who this applies to">
        <PolicyP>
          &quot;OpsPilot&quot; is the operator of this website and the workspace
          service. For account identity, security, billing relationship and
          support records, OpsPilot decides how the information is used. For
          content inside your workspace (contacts, employees, projects,
          invoices, documents and similar records), your business is the owner
          of that content and OpsPilot processes it on your instructions to
          provide the service. You must have a lawful basis to enter that
          content and to notify the people it concerns.
        </PolicyP>
        <PolicyP>
          Privacy questions can be sent to OpsPilot.admin@gmail.com or through
          the Support &amp; Contact page.
        </PolicyP>
      </PolicySection>

      <PolicySection title="2. Information we collect">
        <PolicyList
          items={[
            "Account data: your name, email address, a salted password hash, workspace membership and role, and notification preferences. We never store your plaintext password.",
            "Workspace data you or your members enter: CRM records, sales and invoice data, finance entries, HR and payroll records, inventory, projects, tasks, documents and their versions, automation definitions, and assistant conversations. Each workspace is logically isolated from every other workspace.",
            "Payment data you submit: the plan, amount, UPI reference and optional note you attach to a payment claim. We never see or store your UPI PIN, card number or bank password — the payment happens inside your own UPI app.",
            "Support data: the name, email address, topic and message you send from the Support &amp; Contact page, plus our replies and status history.",
            "Security and technical data: session identifiers, timestamps, rate-limit signals and, where the environment makes it available, IP address and truncated user-agent information — used for sign-in security, abuse prevention and audit.",
            "Product metrics: aggregated counts such as active seats, workflow runs, storage and API usage, used for capacity and product understanding. We do not build advertising profiles from your workspace activity.",
          ]}
        />

        <p className="text-sm font-medium text-slate-800 dark:text-slate-200">
          Cookies and local storage
        </p>
        <PolicyList
          items={[
            "opspilot_session — essential sign-in credential (HttpOnly, SameSite=Lax, Secure in production, expires after the session lifetime).",
            "A per-session CSRF value held in page memory to protect state-changing requests; it is not a tracking identifier.",
            "opspilot-theme — optional light/dark display preference stored in your browser until you clear it.",
          ]}
        />
        <PolicyP>
          We use no advertising cookies, tracking pixels or third-party font
          requests. You can clear stored preferences at any time through your
          browser.
        </PolicyP>
      </PolicySection>

      <PolicySection title="3. How we use information">
        <PolicyList
          items={[
            "To provide the service: authenticate you, isolate workspaces, render your modules, and process the actions you request.",
            "Transactional email: workspace invitations, password recovery, billing notifications and replies to your support messages, sent through our email relay.",
            "Security and abuse prevention: rate limiting, session revocation, audit trails and investigation of misuse.",
            "Service operation: capacity planning, aggregated usage understanding, diagnostics and improvement of the product.",
            "Legal compliance: where we are genuinely required to retain or disclose information, we limit it to what the obligation demands.",
          ]}
        />
      </PolicySection>

      <PolicySection title="4. Who processes your information">
        <PolicyP>
          We do not sell personal information and do not share your workspace
          content with advertisers. We rely on a small set of service
          providers who process information only to run OpsPilot:
        </PolicyP>
        <PolicyList
          items={[
            "Vercel — application hosting and delivery.",
            "Supabase — managed PostgreSQL database hosting.",
            "Brevo (smtp-relay.brevo.com) — delivery of transactional email we send on your behalf.",
            "Your UPI application and bank — for payments; they operate under their own privacy policies and we receive only the resulting transaction reference.",
            "An external AI provider — only if a workspace owner explicitly connects one and enables external AI requests. The feature is off by default, provider keys are encrypted at rest, and only the text you submit is sent.",
            "Integration providers you choose to connect (for example your own messaging or tooling accounts) — governed by those providers' terms and your configuration.",
          ]}
        />
      </PolicySection>

      <PolicySection title="5. Security">
        <PolicyList
          items={[
            "Every workspace is isolated with PostgreSQL row-level security; ordinary database access cannot read another workspace's rows.",
            "Traffic is encrypted in transit; passwords are hashed with a strong adaptive hash; provider keys we hold are encrypted at rest.",
            "Access inside a workspace follows role-based permissions with audit logs for sensitive actions.",
            "Platform administration uses a separate, explicitly authorized control plane — workspace credentials never grant it.",
          ]}
        />
        <PolicyP>
          No system is perfectly secure. If we become aware of a breach that
          affects your personal information, we will notify you and the
          relevant authorities as required by applicable law.
        </PolicyP>
      </PolicySection>

      <PolicySection title="6. Retention">
        <PolicyList
          items={[
            "Account and workspace data are kept while your account/workspace is active, and for as long as you need the service.",
            "Sessions expire automatically (up to 14 days); recovery codes expire in 30 minutes; invitations expire in 7 days.",
            "Queued email payloads are cleared after successful delivery or when a job reaches a terminal state; finished mail jobs become deletion-eligible after 30 days.",
            "Expired rate-limit windows are pruned automatically.",
            "Workspace closure enters a 30-day grace period during which owners can export or cancel; after the grace period and operator verification, workspace content is erased and a minimal non-identifying receipt remains.",
            "Account closure anonymizes your identity to an unusable tombstone and revokes your sessions, memberships and invitations. Some business records inside workspaces (finance history, audit entries, employment records) are retained by the workspace's owner under their own retention obligations — closure of your login is not total erasure of business records you contributed to someone else's workspace.",
          ]}
        />
      </PolicySection>

      <PolicySection title="7. Your choices and rights">
        <PolicyList
          items={[
            "Export: Settings → Privacy & Data lets you download a verified export of your account data, and workspace owners/administrators can export workspace data, all with your password reconfirmed.",
            "Correct: most profile and workspace records can be edited directly in the product.",
            "Delete: Settings → Privacy & Data supports closing your account (irreversible for that user ID; the last owner of an active workspace must transfer ownership or close the workspace first) and requesting workspace closure with a 30-day grace period.",
            "Object or ask: contact OpsPilot.admin@gmail.com for access, correction, deletion or objection requests that the self-service tools do not cover, and we will respond within a reasonable period after verifying who you are. We will never ask for your password to process a request.",
          ]}
        />
        <PolicyP>
          Requests that concern records held inside a customer workspace should
          normally go to that workspace&apos;s owner, who controls those
          records; we assist workspace owners as a processor on their
          instructions.
        </PolicyP>
      </PolicySection>

      <PolicySection title="8. Children and sensitive data">
        <PolicyP>
          OpsPilot is a business tool and is not directed at children. Do not
          upload government identity numbers, payment-card details, health
          records, secrets or other highly sensitive data you are not
          authorized to store.
        </PolicyP>
      </PolicySection>

      <PolicySection title="9. Changes to this policy">
        <PolicyP>
          We will update this page when our practices change and revise the
          effective date above. For material changes we will announce the
          update in the product or by email where reasonably possible before it
          takes effect.
        </PolicyP>
      </PolicySection>
    </PolicyPage>
  );
}
