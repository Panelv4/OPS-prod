import type { Metadata } from "next";
import {
  PolicyList,
  PolicyPage,
  PolicyP,
  PolicySection,
} from "@/components/legal/policy-page";

export const metadata: Metadata = {
  title: "Refund Policy | OpsPilot",
  description:
    "When OpsPilot refunds a UPI or hosted payment, how to request one, how refunds are returned and what is not refundable.",
};

export default function RefundPolicyPage() {
  return (
    <PolicyPage
      title="Refund Policy"
      summary="We would rather fix a problem than keep a payment that is not earned. Paid access on OpsPilot is granted for a clear period — when something went wrong with that exchange, a refund may be due. This page says when, how, and how fast."
    >
      <PolicySection title="1. When a refund is due">
        <PolicyList
          items={[
            "Duplicate payment: you (or a colleague) paid twice for the same period. The extra verified payment is refunded in full.",
            "Payment taken in error or for the wrong workspace, reported while we can still verify the transfer.",
            "Verified payment but plan never activated: if your UPI transfer was confirmed and the plan was never activated (or activation had to be reversed), you choose — we activate the plan for the period, or refund the amount in full.",
            "Cancellation during the cooling-off window: if you cancel within seven (7) calendar days of a first activation of a paid plan and have made only limited, evaluative use of it, we refund the period price minus any payment-method charges that actually applied to us.",
            "Service failure: if a persistent, unresolved technical failure on our side made the service substantially unusable for your workspace during a paid period, we refund the unused portion of that period, prorated by remaining days.",
            "We terminate your workspace without breach of these Terms: the unused prepaid portion of your last paid period is refunded automatically under the Terms of Service.",
          ]}
        />
      </PolicySection>

      <PolicySection title="2. When a refund is not available">
        <PolicyList
          items={[
            "Change of mind after the seven-day window, or after substantial use of the period.",
            "Downgrades, unused seats or modules inside an otherwise working period — cancel or downgrade for the next period instead (see the Cancellation Policy).",
            "Suspension or termination caused by breach of the Terms of Service.",
            "Free-plan usage, trials, or periods already fully consumed.",
            "Custom, white-label or other individually scoped work after work has started, unless the separate written scope for that work says otherwise.",
            "Payments made to third parties (for example services you buy through your own integrations) — those are refunded by those providers.",
          ]}
        />
      </PolicySection>

      <PolicySection title="3. How to request one">
        <PolicyList
          items={[
            "Open the Support &amp; Contact page (topic: Payments &amp; billing) or email OpsPilot.admin@gmail.com.",
            "Include: workspace name, the UPI reference or hosted-payment reference, the amount and date paid, and a short description of the problem.",
            "If you still have the bank/UPI confirmation, attach or quote it — it lets us verify in one step.",
          ]}
        />
        <PolicyP>
          We acknowledge within one business day and decide within three (3)
          business days for standard cases (duplicates, activation failures).
          If we decline, we explain why and point you to the next step.
        </PolicyP>
      </PolicySection>

      <PolicySection title="4. How refunds are paid">
        <PolicyList
          items={[
            "UPI payments are returned by bank transfer/UPI to the account the payment came from. We may ask for the originating VPA or bank details solely to execute the return, never for your UPI PIN or passwords.",
            "Hosted (Stripe) payments are returned to the original payment method through the provider.",
            "Approved standard refunds are initiated within five (5) business days and reach you within ten (10) business days of approval, depending on your bank.",
            "Refunds are made in the currency of the original payment; bank or forex fees outside our control are not covered.",
          ]}
        />
      </PolicySection>

      <PolicySection title="5. Disputes and chargebacks">
        <PolicyP>
          If you disagree with a decision, reply to the support thread — a
          second review is available. Starting a bank dispute or chargeback is
          your right, but please contact us first where possible: most
          conflicts (duplicates, failed activation, wrong reference) are
          resolved faster directly, and a duplicate refund plus a chargeback
          for the same payment would have to be reversed.
        </PolicyP>
      </PolicySection>

      <PolicySection title="6. Changes">
        <PolicyP>
          The version published on this page with its effective date applies to
          requests made after that date. Changes will not retroactively remove
          a refund that became due under an earlier version.
        </PolicyP>
      </PolicySection>
    </PolicyPage>
  );
}
