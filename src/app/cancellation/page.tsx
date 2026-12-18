import type { Metadata } from "next";
import {
  PolicyList,
  PolicyPage,
  PolicyP,
  PolicySection,
} from "@/components/legal/policy-page";

export const metadata: Metadata = {
  title: "Cancellation Policy | OpsPilot",
  description:
    "How to cancel a paid plan, close a workspace or close your OpsPilot account — what happens to access, data and billing at each step.",
};

export default function CancellationPolicyPage() {
  return (
    <PolicyPage
      title="Cancellation Policy"
      summary="You can cancel a paid plan, close a whole workspace, or close your personal account. This page describes each path, what happens to your access afterwards, and what happens to your data. Refunds are covered separately in the Refund Policy."
    >
      <PolicySection title="1. Cancelling a paid plan">
        <PolicyP>
          OpsPilot does not silently renew or auto-charge UPI-paid plans: after
          your paid period ends (the date shown as the access end date in
          Billing), the workspace falls back to Free-plan entitlements unless
          you renew for another period. To stop earlier or to have the
          subscription state changed before the period ends:
        </PolicyP>
        <PolicyList
          items={[
            "Contact support from the Support &amp; Contact page (or reply to any OpsPilot email) with your workspace name and, if you paid by UPI, your transaction reference. We act within one business day.",
            "If hosted (Stripe) billing is enabled for your workspace, use the &quot;Manage subscription&quot; control on the Billing page to cancel in the billing portal; the portal confirmation is your cancellation receipt.",
            "Workspaces managed by a platform administrator (shown with a notice on the Billing page) are cancelled by the support route above.",
          ]}
        />
        <PolicyP>
          Cancelling takes effect at the end of the period you already paid
          for, unless we agree otherwise in writing. You keep full access until
          that date and your workspace content stays exactly where it is —
          cancelling a plan is not closing a workspace.
        </PolicyP>
      </PolicySection>

      <PolicySection title="2. Trials and the free plan">
        <PolicyList
          items={[
            "A trial ends automatically on its displayed end date; no action and no charge are involved.",
            "The free plan has no subscription to cancel. Downgrading from a paid plan to Free at period end requires no cancellation step beyond declining to renew.",
          ]}
        />
      </PolicySection>

      <PolicySection title="3. Closing a workspace">
        <PolicyP>
          Workspace owners can close the whole workspace from Settings →
          Privacy &amp; Data:
        </PolicyP>
        <PolicyList
          items={[
            "Before closing, export your data (Settings → Privacy & Data → workspace export) — after erasure we cannot reconstruct it.",
            "Closing starts a 30-day grace period. During those 30 days the workspace is locked down (invitations and automations stop), you can still sign in to export, and the owner can cancel the closure to restore normal access.",
            "After the grace period, workspace content is erased by a verified operator process and only a non-identifying receipt remains. A legal hold, where applicable, pauses erasure.",
            "If any paid period is still running, close or cancel the plan first (section 1) so billing state matches; outstanding valid payment claims are still reviewed, and eligible amounts are handled under the Refund Policy.",
          ]}
        />
      </PolicySection>

      <PolicySection title="4. Closing your personal account">
        <PolicyList
          items={[
            "Settings → Privacy & Data → close account requires your password and exact email confirmation.",
            "You must first transfer ownership if you are the last active owner of an active workspace, and complete or hand over anything pending in workspaces you belong to.",
            "Closure revokes every session, membership and pending invitation for that identity and anonymizes your login details. It is irreversible for that user ID.",
            "Records inside other people's workspaces (finance history, audit entries, employment records) remain with those workspaces under their owners' retention responsibilities.",
          ]}
        />
      </PolicySection>

      <PolicySection title="5. What cancellation never does">
        <PolicyList
          items={[
            "It does not delete data by itself — plan cancellation keeps data; only workspace closure or account closure (sections 3–4) remove it.",
            "It does not undo completed transactions; refunds are decided strictly under the Refund Policy.",
            "It does not cancel invitations or sessions in other workspaces you belong to.",
          ]}
        />
      </PolicySection>
    </PolicyPage>
  );
}
