/**
 * The consent wording shown on the three public inquiry forms, and its version.
 * The browser sends the version it displayed; the server accepts only the current one and stores it.
 * ANY change to the wording below needs a new version. Earlier versions stay in the list and on their
 * records (see docs/inquiry-consent-disclosures.md).
 */
import { PRIVACY_CONTACT_EMAIL } from "./publicContact";

export const INQUIRY_DISCLOSURE_VERSION = "2026-12-inquiry-consent-v3" as const;
export const INQUIRY_DISCLOSURE_VERSION_HISTORY = [
  "2026-04-prelaunch-v1",
  "2026-12-inquiry-consent-v2",
  INQUIRY_DISCLOSURE_VERSION,
] as const;

export type InquiryKind = "founding_customer" | "enterprise" | "consultant_partner";

export const INQUIRY_DISCLOSURE = {
  heading: "How we use your information",
  noCommitment:
    "Submitting this form does not create an account, subscription, payment obligation, partnership or promotional allocation.",
  contactAndRights: `We may contact you about this request only with your agreement below. Marketing is a separate, optional choice. To withdraw your request or marketing permission, correct your details, or ask to access or delete them, email ${PRIVACY_CONTACT_EMAIL}. Withdrawing marketing permission does not affect your request.`,
  marketingConsent:
    "Optional: Send me occasional product updates and launch announcements by email from Pricebook Calc.",
} as const;

export const INQUIRY_DISCLOSURE_BY_KIND: Record<InquiryKind, { collection: string; contactConsent: string }> = {
  founding_customer: {
    collection:
      "We collect your name, business email, company details and plan preferences to evaluate pre-launch interest and Founding Customer or commercial enrollment availability.",
    contactConsent: "I agree that Pricebook Calc may contact me about waitlist availability and enrollment opportunities.",
  },
  enterprise: {
    collection:
      "We collect your name, business email, company details, ServiceTitan tenant count and requirements to scope a possible Enterprise agreement.",
    contactConsent: "I agree that Pricebook Calc may contact me about my Enterprise inquiry.",
  },
  consultant_partner: {
    collection:
      "We collect your name, business email, consulting company details, client tenant counts and requirements to review your interest in the Consultant Partner Program.",
    contactConsent: "I agree that Pricebook Calc may contact me about my Consultant Partner Program inquiry.",
  },
};
