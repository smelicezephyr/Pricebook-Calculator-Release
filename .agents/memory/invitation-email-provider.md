---
name: Invitation email provider boundary
description: Account-specific Resend DNS requirements and safe invitation email configuration.
---

Use the connected Resend application's API through the existing connector SDK
for invitation mail. Retrieve domain records from this account rather than
substituting generic Resend/Amazon SES examples.

**Why:** This account returned forge.rmta.net CNAME targets for sending
verification, not the commonly documented SES SPF/MX configuration. Sending-only
credentials also cannot read domain verification or email delivery status.

**How to apply:** Read the actual domain record set and check public DNS. Explain
required records without changing DNS or the website's existing records. Receiving
MX is not required for outgoing invitations; do not route incoming domain mail to
Resend without explicit approval. Provider acceptance is not inbox-delivery proof.

The owner reports adding a support inbox in Resend.

**Why:** This is an owner-reported email setup change, not proof of outbound-domain
verification or a request to change the application's sender/reply-to settings.

**How to apply:** Keep inbox setup separate from sending-domain and invitation
delivery acceptance; do not silently change the application's mail configuration.
