import type { InquiryKind } from "./inquiryConsent";

export type ManagedChannel = Exclude<InquiryKind, "founding_customer">;

export const INQUIRY_CHANNEL_LABELS: Record<InquiryKind, string> = {
  founding_customer: "Founding Customer Waitlist",
  enterprise: "Enterprise / Private Equity Inquiries",
  consultant_partner: "Consultant Partner Applications",
};

/** Stable refusal codes and the public wording for a closed channel. */
export const INQUIRY_CHANNEL_CLOSED: Record<InquiryKind, { code: string; message: string }> = {
  founding_customer: { code: "waitlist_closed", message: "Founding Customer requests are currently closed." },
  enterprise: { code: "enterprise_inquiries_closed", message: "Enterprise inquiries are currently closed." },
  consultant_partner: {
    code: "consultant_partner_applications_closed",
    message: "Consultant Partner applications are currently closed.",
  },
};

export const inquiryChannelOpenPhrase = (channel: ManagedChannel) =>
  channel === "enterprise" ? "OPEN PRODUCTION ENTERPRISE INQUIRIES" : "OPEN PRODUCTION PARTNER APPLICATIONS";
