/** The one public contact address currently published. Do not add another until the owner has verified it. */
export const PUBLIC_CONTACT_EMAIL = "pricebook.calc@gmail.com";

/**
 * Permanent legal pages. Neither is published: no route exists and nothing links to them.
 * Set `href` (for example "/privacy") only when the owner-approved document is live at that address;
 * the inquiry disclosure then links to it. Changing what a form shows also needs a new disclosure version.
 */
export const LEGAL_DOCUMENTS: ReadonlyArray<{ label: string; href: string | null }> = [
  { label: "Privacy Policy", href: null },
  { label: "Terms of Service", href: null },
];
