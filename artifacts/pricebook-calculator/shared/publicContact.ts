/**
 * Published contact addresses, one per purpose. Each inbox is owner-verified for receiving.
 * Do not add another until the owner has verified it.
 */
/** General questions and sales. */
export const SALES_CONTACT_EMAIL = "hello@pricebook-calc.com";
/** Technical and account help. */
export const SUPPORT_CONTACT_EMAIL = "support@pricebook-calc.com";
/** Privacy, consent withdrawal, correction, access and deletion. Shown in the consent disclosure. */
export const PRIVACY_CONTACT_EMAIL = "privacy@pricebook-calc.com";

/**
 * Permanent legal pages. Neither is published: no route exists and nothing links to them.
 * Set `href` (for example "/privacy") only when the owner-approved document is live at that address;
 * the inquiry disclosure then links to it. Changing what a form shows also needs a new disclosure version.
 */
export const LEGAL_DOCUMENTS: ReadonlyArray<{ label: string; href: string | null }> = [
  { label: "Privacy Policy", href: null },
  { label: "Terms of Service", href: null },
];
