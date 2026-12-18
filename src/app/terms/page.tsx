import type { Metadata } from "next";
import {
  PolicyList,
  PolicyPage,
  PolicyP,
  PolicySection,
} from "@/components/legal/policy-page";

export const metadata: Metadata = {
  title: "Terms of Service | OpsPilot",
  description:
    "The agreement governing your use of OpsPilot: accounts, acceptable use, plans and payment, intellectual property, termination and liability.",
};

export default function TermsOfServicePage() {
  return (
    <PolicyPage
      title="Terms of Service"
      summary="These Terms govern your access to and use of the OpsPilot website, workspace service and related applications. By creating a workspace or using the service you agree to them. If you use OpsPilot for a business, you confirm you have authority to bind that business."
    >
      <PolicySection title="1. The service">
        <PolicyP>
          OpsPilot is a hosted business workspace providing modules such as
          dashboard, CRM, sales, finance, HRMS, inventory, procurement,
          projects, documents, AI assistance, automations and reporting. The
          specific modules available to your workspace depend on your plan and
          your administrator&apos;s configuration. We may improve, add or
          retire features over time; where a change materially reduces a
          feature you actively pay for, we will give reasonable notice.
        </PolicyP>
      </PolicySection>

      <PolicySection title="2. Accounts and workspaces">
        <PolicyList
          items={[
            "You must provide accurate registration information and keep your password confidential. You are responsible for activity that happens through your account.",
            "Each workspace is isolated. Invite only people you authorize; workspace owners and administrators control membership and roles inside their workspace.",
            "You must be at least 18 years old and able to enter into a binding agreement.",
            "If your workspace is closed or suspended, access may be restricted as described in these Terms and the Cancellation Policy.",
          ]}
        />
      </PolicySection>

      <PolicySection title="3. Your content">
        <PolicyP>
          You keep ownership of everything you and your members put into a
          workspace. You give OpsPilot a limited licence to host, process,
          back up and display that content solely to operate the service for
          you — for example to render reports, send invitations you trigger, or
          generate the exports you request. You confirm you have the rights and
          permissions to enter that content and that it does not violate the
          law or anyone else&apos;s rights.
        </PolicyP>
      </PolicySection>

      <PolicySection title="4. Acceptable use">
        <PolicyP>You must not, and must not let others:</PolicyP>
        <PolicyList
          items={[
            "use OpsPilot for unlawful activity, fraud, harassment, or to store or distribute malware or unauthorized copies of material;",
            "attempt to access another workspace, probe or bypass security and rate limits, or reverse engineer the service except where the law expressly allows it;",
            "send unsolicited bulk or marketing messages through the service or any connected channel. Messages you send must comply with applicable anti-spam laws, and you must have permission or another lawful basis for each recipient — public business listings and scraped lists are not permission;",
            "resell or white-label the service outside an approved white-label arrangement, or misrepresent that content produced by OpsPilot (including invoices) is issued by OpsPilot;",
            "use automated access in a way that degrades the service for others, or exceed plan quotas deliberately to evade limits.",
          ]}
        />
      </PolicySection>

      <PolicySection title="5. Plans, prices and payment">
        <PolicyList
          items={[
            "OpsPilot offers a free plan and paid plans. The price, duration and entitlements shown on the Billing page or an order conversation are the ones that apply to your purchase; prices exclude taxes you may owe.",
            "Paid access is granted for the period you pay for. Unless you explicitly arrange an auto-renewal with us, subscriptions are not charged automatically — after the paid period ends, the workspace falls back to Free-plan entitlements unless renewed.",
            "Payment today is completed by UPI: you scan the QR shown on the Billing page, pay in your own UPI app, and submit the transaction reference for verification. Your plan activates after an administrator verifies the transfer, usually within one business day.",
            "Where hosted (Stripe) checkout is enabled, the Billing page shows that clearly, together with the mode in effect. Test-mode billing never creates a real charge.",
            "We may change prices or plan contents for future periods with reasonable notice; changes never rewrite a period you have already paid for.",
          ]}
        />
        <PolicyP>
          See the Cancellation Policy for how to stop a paid plan and the
          Refund Policy for when a payment may be returned.
        </PolicyP>
      </PolicySection>

      <PolicySection title="6. Third-party integrations">
        <PolicyP>
          You may connect OpsPilot to third-party services using your own
          credentials. Those services operate under their own terms; OpsPilot
          is not responsible for their acts, omissions or availability. You can
          disconnect an integration at any time from the Integrations module.
        </PolicyP>
      </PolicySection>

      <PolicySection title="7. Intellectual property">
        <PolicyP>
          OpsPilot — the platform, interface, brand and code — remains the
          property of OpsPilot and its licensors. These Terms do not transfer
          any ownership to you. If you send us feedback or suggestions, we may
          use them without obligation or compensation to you.
        </PolicyP>
      </PolicySection>

      <PolicySection title="8. Suspension and termination">
        <PolicyList
          items={[
            "You may stop using OpsPilot at any time; the Cancellation Policy explains closing a paid plan, a workspace or your account.",
            "We may suspend or terminate access if you materially or repeatedly breach these Terms, if required by law, or to address a security risk — with notice where reasonably possible and lawful.",
            "If we terminate without your breach, we will refund the unused prepaid portion of your last paid period under the Refund Policy.",
            "Sections that by their nature should survive (including licences you granted, disclaimers, liability limits and payment obligations) survive termination.",
          ]}
        />
      </PolicySection>

      <PolicySection title="9. Disclaimers and liability">
        <PolicyP>
          The service is provided &quot;as is&quot; and &quot;as
          available&quot;. To the extent permitted by law, we disclaim implied
          warranties of merchantability, fitness for a particular purpose and
          non-infringement, and we do not promise uninterrupted or error-free
          operation. OpsPilot is a business tool; you remain responsible for
          the decisions you make using it (including financial, employment and
          tax decisions) and for keeping your own copies of important records
          through our export tools.
        </PolicyP>
        <PolicyP>
          To the extent permitted by law, OpsPilot&apos;s aggregate liability
          arising out of or relating to the service is limited to the amounts
          you paid to OpsPilot for the service in the twelve months before the
          event giving rise to the claim. Neither party is liable for
          indirect, incidental or consequential losses. Nothing in these Terms
          limits liability that cannot be limited by law.
        </PolicyP>
      </PolicySection>

      <PolicySection title="10. Changes to these Terms">
        <PolicyP>
          We may update these Terms. The current version is always published on
          this page with its effective date. For material changes we will
          announce them in the product or by email where reasonably possible;
          continued use after the effective date constitutes acceptance. If you
          do not agree, stop using the service and close your workspace under
          the Cancellation Policy.
        </PolicyP>
      </PolicySection>

      <PolicySection title="11. Contact and dispute resolution">
        <PolicyP>
          These Terms are governed by the laws of India, without regard to
          conflict-of-law rules. Before starting any formal proceeding, you and
          OpsPilot agree to attempt resolution in good faith through the
          Support &amp; Contact page or OpsPilot.admin@gmail.com and allowing
          thirty (30) days for a response. Nothing here limits either
          party&apos;s right to seek urgent injunctive relief or the remedies
          available under mandatory consumer law.
        </PolicyP>
      </PolicySection>
    </PolicyPage>
  );
}
