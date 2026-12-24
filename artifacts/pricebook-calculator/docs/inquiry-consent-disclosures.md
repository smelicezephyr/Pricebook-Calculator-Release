# Public inquiry consent disclosures

Wording and version live in `shared/inquiryConsent.ts`. Any wording change needs a new version; keep this history.
Records are never re-labelled, and migration 0014 refuses to overwrite a stored version.

## `2026-12-inquiry-consent-v2` (current)
All three forms show the same component: a type-specific collection statement, the no-account / no-subscription /
no-payment / no-partnership / no-allocation statement, withdrawal, correction, access and deletion instructions, a
required unchecked contact checkbox and an optional unchecked marketing checkbox. The server requires
`contactConsent: true` and the version the browser displayed. A stored record is identified by this version **and** its
inquiry type.

## `2026-04-prelaunch-v1` (historical)
The same version label was stored for three different presentations:

- **Founding Customer:** heading "How we use your waitlist information"; "We collect your name, business email, company
  details, and plan preferences solely to evaluate pre-launch interest and notify you about Founding Customer or
  commercial enrollment availability." "Submitting this request does not create an account, guarantee a promotional
  allocation, or create any payment obligation. To request correction or removal of your details, email
  pricebook.calc@gmail.com." Required: "I agree that Pricebook Calc may contact me regarding waitlist availability and
  enrollment opportunities. I understand no account or payment obligation is created today." Optional: "Send me
  occasional product updates and launch announcements from Pricebook Calc."
- **Enterprise and Consultant Partner:** no disclosure and no consent checkboxes. The forms did not send contact
  consent and the server stored `contact_consent = true` by default. Marketing consent was stored as false unless
  sent, and these forms offered no way to opt in. (The browser sent the marketing state variable, which was reset to
  false when a form opened.)

**Do not treat `contact_consent` on a v1 Enterprise or Partner record as affirmative consent.** It was inferred.

A duplicate submission only counts the duplicate. It does not record the new consent or version on an older record.

## Availability (audited, not changed)
| Inquiry type | Global public waitlist and campaign switches | Production requirements |
| --- | --- | --- |
| Founding Customer | Must be open | Canonical host and valid rate-limit configuration |
| Enterprise | Not consulted | Canonical host and valid rate-limit configuration |
| Consultant Partner | Not consulted | Canonical host and valid rate-limit configuration |

Valid configuration includes a dedicated 64-hex `PUBLIC_INQUIRY_RATE_LIMIT_SECRET`; without it production answers 503.
`PRODUCTION_WAITLIST_READINESS_VERIFIED` is **not** checked on submission. So configuring the secret would start
accepting Enterprise and Partner submissions even while the waitlist is closed.

**Production on 2026-12-24 (owner evidence):** readiness reported only the policy-verification blocker, and that
evaluation checks the dedicated secret. The secret is therefore configured, and by the source code Enterprise and Partner
submissions are **accepted in production now**, independently of Gate A. No production submission was made to test this.

## Contact addresses and legal pages
- Public address: `pricebook.calc@gmail.com`, defined once in `shared/publicContact.ts`.
- Email reply-to and sender are separate deployment settings (`RESEND_REPLY_TO`, `RESEND_FROM_EMAIL`).
- `/privacy` and `/terms` do not exist. Set `href` in `LEGAL_DOCUMENTS` only when approved text is live. The footer
  dialogs on the pricing page are interim notes, not finalized policies.
