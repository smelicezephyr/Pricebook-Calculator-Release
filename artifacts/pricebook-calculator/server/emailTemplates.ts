import { FOUNDING_MAX_QUALIFYING_ORGS } from "@shared/billing";

export const EMAIL_TEMPLATE_VERSION = "2026-12-v1" as const;

export const NOTIFICATION_TYPES = [
  "founding_waitlist_confirmation",
  "internal_waitlist_inquiry",
  "founding_enrollment_invitation",
  "founding_subscription_activated",
  "founding_expiration_reminder",
  "enterprise_inquiry_confirmation",
  "partner_inquiry_confirmation",
  "internal_sales_inquiry",
  "partner_approved",
  "workspace_invitation",
  "push_completed",
  "onboarding_completed",
  "subscription_activated",
  "payment_failed",
  "connectivity_test",
] as const;

export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export interface RenderedEmailTemplate {
  type: NotificationType;
  version: string;
  subject: string;
  html: string;
  text: string;
  category: "required_transactional" | "optional_operational" | "internal_admin";
}

/** Strict HTML escaping for all untrusted dynamic values. */
export function escapeHtml(input: unknown): string {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Prevents CR/LF email header injection in subjects or display names. */
export function sanitizeHeaderText(input: unknown, maxLen = 200): string {
  return String(input ?? "").replace(/[\r\n\0]+/g, " ").trim().slice(0, maxLen);
}

/** Allows only trusted HTTPS application URLs on approved Pricebook Calculator domains (or localhost in dev). */
export function sanitizeTrustedActionUrl(rawUrl: string | undefined | null): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    const allowedHosts = new Set([
      "pricebook-calc.com",
      "www.pricebook-calc.com",
      "app.pricebook-calc.com",
      "localhost",
      "127.0.0.1",
    ]);
    const isReplitDev = parsed.hostname.endsWith(".replit.dev") || parsed.hostname.endsWith(".replit.app");
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"))) {
      return null;
    }
    if (!allowedHosts.has(parsed.hostname) && !isReplitDev) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function wrapBrandedLayout(params: {
  eyebrow: string;
  heading: string;
  bodyHtml: string;
  ctaLabel?: string;
  ctaUrl?: string | null;
  footerNote?: string;
}): string {
  const safeCtaUrl = sanitizeTrustedActionUrl(params.ctaUrl);
  const ctaBlock = safeCtaUrl && params.ctaLabel
    ? `<p style="margin:24px 0;"><a href="${escapeHtml(safeCtaUrl)}" style="display:inline-block;background:#1D4ED8;color:#FFFFFF;text-decoration:none;font-weight:600;font-size:14px;padding:12px 20px;border-radius:8px;">${escapeHtml(params.ctaLabel)}</a></p>`
    : "";

  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#F8FAFC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0F172A;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="padding:32px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="background:#0F172A;padding:20px 28px;">
              <p style="margin:0;font-size:15px;font-weight:700;letter-spacing:0.02em;color:#FFFFFF;">Pricebook Calculator</p>
              <p style="margin:4px 0 0;font-size:11px;letter-spacing:0.12em;text-transform:uppercase;color:#93C5FD;">${escapeHtml(params.eyebrow)}</p>
            </td>
          </tr>
          <tr>
            <td style="padding:28px;font-size:14px;line-height:1.6;color:#1E293B;">
              <h1 style="margin:0 0 16px;font-size:20px;line-height:1.3;color:#0F172A;">${escapeHtml(params.heading)}</h1>
              ${params.bodyHtml}
              ${ctaBlock}
            </td>
          </tr>
          <tr>
            <td style="background:#F8FAFC;border-top:1px solid #E2E8F0;padding:18px 28px;font-size:12px;line-height:1.5;color:#64748B;">
              <p style="margin:0;">${escapeHtml(params.footerNote ?? "Pricebook Calculator is an independent software product built for home service contractors using ServiceTitan. It is not owned by, endorsed by, or certified by ServiceTitan.")}</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function renderEmailTemplate(
  type: NotificationType,
  data: Record<string, unknown> = {},
): RenderedEmailTemplate {
  const firstName = sanitizeHeaderText(data.firstName ?? "there", 80);
  const companyName = sanitizeHeaderText(data.companyName ?? "your company", 140);
  const planName = sanitizeHeaderText(data.planName ?? "Growth", 80);
  const billingInterval = sanitizeHeaderText(data.billingInterval ?? "annual", 30);
  const standardRenewalPrice = sanitizeHeaderText(data.standardRenewalPrice ?? "the applicable standard subscription price", 120);
  const promoExpiresAt = sanitizeHeaderText(data.promoExpiresAt ?? "your 12-month anniversary", 80);
  const actionUrl = typeof data.actionUrl === "string" ? data.actionUrl : null;

  switch (type) {
    case "founding_waitlist_confirmation": {
      const subject = "You're on the Pricebook Calculator Founding Customer waitlist";
      const text = [
        `Hi ${firstName},`,
        "",
        "Thank you for your interest in Pricebook Calculator.",
        "",
        "You're now on the Founding Customer waitlist. Our Founding Customer Program offers qualifying organizations 25% off eligible base subscription pricing for their first 12 months, including annual subscriptions.",
        "",
        `The program is limited to ${FOUNDING_MAX_QUALIFYING_ORGS} qualifying customer organizations.`,
        "",
        "Joining the waitlist does not require payment, create a subscription or guarantee a founding membership.",
        "",
        "We'll contact you when enrollment becomes available.",
        "",
        "Thank you for helping shape the future of Pricebook Calculator.",
      ].join("\n");
      const html = wrapBrandedLayout({
        eyebrow: "Founding Customer Program",
        heading: "You're on the Founding Customer waitlist",
        bodyHtml: `
          <p>Hi ${escapeHtml(firstName)},</p>
          <p>Thank you for your interest in Pricebook Calculator.</p>
          <p>You're now on the Founding Customer waitlist. Our Founding Customer Program offers qualifying organizations <strong>25% off eligible base subscription pricing for their first 12 months</strong>, including annual subscriptions.</p>
          <p>The program is limited to ${FOUNDING_MAX_QUALIFYING_ORGS} qualifying customer organizations. Joining the waitlist does not require payment, create a subscription or guarantee a founding membership.</p>
          <p>We'll contact you when enrollment becomes available. Thank you for helping shape the future of Pricebook Calculator.</p>
        `,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "internal_waitlist_inquiry":
    case "internal_sales_inquiry": {
      const inquiryLabel = sanitizeHeaderText(data.inquiryType ?? "sales", 60);
      const prospectName = sanitizeHeaderText(data.prospectName ?? firstName, 120);
      const businessEmail = sanitizeHeaderText(data.businessEmail ?? "prospect@example.invalid", 160);
      const tenantCount = sanitizeHeaderText(data.tenantCount ?? "Not specified", 60);
      const submittedAt = sanitizeHeaderText(data.submittedAt ?? new Date().toISOString(), 60);
      const subject = sanitizeHeaderText(`New ${inquiryLabel} inquiry — ${companyName}`);
      const text = [
        `New ${inquiryLabel} inquiry received.`,
        `Prospect: ${prospectName}`,
        `Company: ${companyName}`,
        `Business Email: ${businessEmail}`,
        `Interested Plan: ${planName}`,
        `Tenant Count: ${tenantCount}`,
        `Submitted: ${submittedAt}`,
        actionUrl ? `Review in Sales & Partnerships: ${sanitizeTrustedActionUrl(actionUrl) ?? "(unavailable)"}` : "",
      ].filter(Boolean).join("\n");
      const html = wrapBrandedLayout({
        eyebrow: "Internal Administrative Alert",
        heading: `New ${inquiryLabel} inquiry`,
        bodyHtml: `
          <p><strong>Prospect:</strong> ${escapeHtml(prospectName)}</p>
          <p><strong>Company:</strong> ${escapeHtml(companyName)}</p>
          <p><strong>Business Email:</strong> ${escapeHtml(businessEmail)}</p>
          <p><strong>Interested Plan:</strong> ${escapeHtml(planName)}</p>
          <p><strong>Tenant Count:</strong> ${escapeHtml(tenantCount)}</p>
          <p><strong>Submitted:</strong> ${escapeHtml(submittedAt)}</p>
        `,
        ctaLabel: "Open Sales & Partnerships",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "internal_admin" };
    }

    case "founding_enrollment_invitation": {
      const subject = "Your Pricebook Calculator Founding Customer enrollment invitation";
      const text = [
        `Hi ${firstName},`,
        "",
        `Your organization (${companyName}) has been invited to complete enrollment in the Pricebook Calculator Founding Customer Program (25% off eligible base subscriptions for the first 12 months).`,
        "Additional Pro tenants, Guided Onboarding, Enterprise, and Consultant Partner plans are excluded from the founding discount.",
        "This invitation is scoped to your organization and expires automatically.",
      ].join("\n");
      const html = wrapBrandedLayout({
        eyebrow: "Founding Customer Invitation",
        heading: "Complete your Founding Customer enrollment",
        bodyHtml: `
          <p>Hi ${escapeHtml(firstName)},</p>
          <p>Your organization (<strong>${escapeHtml(companyName)}</strong>) has been invited to enroll in the Pricebook Calculator Founding Customer Program — 25% off eligible Starter, Growth, or Multi-Location / Pro base subscriptions for your first 12 months.</p>
          <p>This invitation is scoped to your organization and expires automatically.</p>
        `,
        ctaLabel: "Review Founding Enrollment",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "founding_expiration_reminder": {
      const daysRemaining = sanitizeHeaderText(data.daysRemaining ?? "30", 10);
      const subject = `Your Founding Customer pricing ends in ${daysRemaining} days`;
      const text = [
        `Hi ${firstName},`,
        "",
        `Your 12-month Founding Customer discount on Pricebook Calculator (${planName}, ${billingInterval}) is scheduled to end on ${promoExpiresAt}.`,
        `After that date, your subscription will renew at ${standardRenewalPrice}, subject to applicable subscription terms.`,
      ].join("\n");
      const html = wrapBrandedLayout({
        eyebrow: "Subscription Notice",
        heading: `Your Founding Customer discount ends in ${daysRemaining} days`,
        bodyHtml: `
          <p>Hi ${escapeHtml(firstName)},</p>
          <p>Your 12-month Founding Customer promotional period for <strong>${escapeHtml(planName)} (${escapeHtml(billingInterval)})</strong> ends on <strong>${escapeHtml(promoExpiresAt)}</strong>.</p>
          <p>Following that date, your subscription renews at ${escapeHtml(standardRenewalPrice)}, subject to applicable subscription terms.</p>
        `,
        ctaLabel: "Manage Billing",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "enterprise_inquiry_confirmation": {
      const subject = "We received your Pricebook Calculator Enterprise inquiry";
      const text = `Hi ${firstName},\n\nThank you for contacting Pricebook Calculator regarding Enterprise plans for ${companyName}. Our team will review your requirements and follow up directly. Submitting an inquiry does not create an account or charge a payment method.`;
      const html = wrapBrandedLayout({
        eyebrow: "Enterprise Sales",
        heading: "Enterprise inquiry received",
        bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p><p>Thank you for contacting Pricebook Calculator regarding Enterprise plans for <strong>${escapeHtml(companyName)}</strong>. Our team will review your requirements and follow up directly.</p><p>Submitting an inquiry does not create an account or collect payment, and we will never ask for ServiceTitan credentials by email.</p>`,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "partner_inquiry_confirmation": {
      const subject = "We received your Pricebook Calculator Consultant Partner inquiry";
      const text = `Hi ${firstName},\n\nThank you for your interest in the Pricebook Calculator Consultant Partner Program for ${companyName}. Partner enrollment requires manual administrator review and explicit client workspace authorization. We will follow up directly after reviewing your submission.`;
      const html = wrapBrandedLayout({
        eyebrow: "Consultant Partner Program",
        heading: "Partner inquiry received",
        bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p><p>Thank you for applying to the Pricebook Calculator Consultant Partner Program for <strong>${escapeHtml(companyName)}</strong>.</p><p>Partner enrollment requires manual administrator approval and explicit client workspace authorization. Submitting an inquiry does not create an account or grant client access.</p>`,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "partner_approved": {
      const subject = "Your Pricebook Calculator Consultant Partner enrollment is approved";
      const text = `Hi ${firstName},\n\nYour Consultant Partner enrollment for ${companyName} has been approved. Client workspaces remain strictly isolated and require explicit client authorization before access is granted.`;
      const html = wrapBrandedLayout({
        eyebrow: "Consultant Partner Program",
        heading: "Partner enrollment approved",
        bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p><p>Your Consultant Partner enrollment for <strong>${escapeHtml(companyName)}</strong> has been approved.</p><p>Each client workspace requires explicit client authorization and remains strictly isolated.</p>`,
        ctaLabel: "Open Pricebook Calculator",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "workspace_invitation": {
      const workspaceName = sanitizeHeaderText(data.workspaceName ?? companyName, 120);
      const subject = `You've been invited to join ${workspaceName} on Pricebook Calculator`;
      const link = sanitizeTrustedActionUrl(actionUrl);
      const terms = "Sign in with this invited, verified email address to join. This invitation expires in 72 hours. If you did not expect it, ignore this email.";
      const text = [
        `Hi ${firstName},`,
        "",
        `You have been invited to join the ${workspaceName} workspace on Pricebook Calculator.`,
        terms,
        ...(link ? ["", link] : []),
      ].join("\n");
      const html = wrapBrandedLayout({
        eyebrow: "Workspace Invitation",
        heading: `Join ${workspaceName} on Pricebook Calculator`,
        bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p><p>You have been invited to join <strong>${escapeHtml(workspaceName)}</strong> on Pricebook Calculator.</p><p>${escapeHtml(terms)}</p>`,
        ctaLabel: "Accept Workspace Invitation",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "push_completed": {
      const tenantName = sanitizeHeaderText(data.tenantName ?? "your tenant", 140);
      const status = sanitizeHeaderText(data.status ?? "completed", 30);
      const rows: Array<[string, string]> = [
        ["Tenant", tenantName],
        ["Pushed by", sanitizeHeaderText(data.pushedByName ?? "Unknown", 120)],
        ["Status", status],
        ...([["Processed", "processedCount"], ["Updated", "updatedCount"], ["Skipped", "skippedCount"], ["Errors", "errorCount"]] as const)
          .map(([label, key]): [string, string] => [label, String(Number(data[key]) || 0)]),
      ];
      const subject = sanitizeHeaderText(`ServiceTitan push ${status}: ${tenantName}`);
      const text = [`ServiceTitan push ${status}.`, "", ...rows.map(([label, value]) => `${label}: ${value}`)].join("\n");
      const html = wrapBrandedLayout({
        eyebrow: "Pricebook Push",
        heading: `ServiceTitan push ${status}`,
        bodyHtml: rows.map(([label, value]) => `<p style="margin:0 0 4px;"><strong>${label}:</strong> ${escapeHtml(value)}</p>`).join(""),
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "optional_operational" };
    }

    case "onboarding_completed": {
      const subject = "Your Pricebook Calculator workspace is ready";
      const text = `Hi ${firstName},\n\nOnboarding for ${companyName} is complete. You can now review financial policies and manage ServiceTitan pricebook pricing in your workspace.`;
      const html = wrapBrandedLayout({
        eyebrow: "Workspace Ready",
        heading: "Onboarding complete",
        bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p><p>Onboarding for <strong>${escapeHtml(companyName)}</strong> is complete. Your workspace is ready to use.</p>`,
        ctaLabel: "Open Workspace",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "optional_operational" };
    }

    case "founding_subscription_activated":
    case "subscription_activated": {
      const isFounding = type === "founding_subscription_activated";
      const subject = isFounding
        ? "Your Pricebook Calculator Founding Customer subscription is active"
        : "Your Pricebook Calculator subscription is active";
      const text = `Hi ${firstName},\n\nYour ${planName} (${billingInterval}) subscription for ${companyName} is now active.${isFounding ? ` Your 25% Founding Customer base discount runs through ${promoExpiresAt}, after which standard renewal pricing applies.` : ""}`;
      const html = wrapBrandedLayout({
        eyebrow: isFounding ? "Founding Customer Subscription" : "Subscription Active",
        heading: isFounding ? "Welcome as a Founding Customer" : "Subscription activated",
        bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p><p>Your <strong>${escapeHtml(planName)} (${escapeHtml(billingInterval)})</strong> subscription for <strong>${escapeHtml(companyName)}</strong> is now active.</p>${isFounding ? `<p>Your 25% Founding Customer base discount applies through <strong>${escapeHtml(promoExpiresAt)}</strong>, after which standard subscription pricing applies.</p>` : ""}`,
        ctaLabel: "Open Pricebook Calculator",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "payment_failed": {
      const subject = "Action required: Pricebook Calculator subscription payment issue";
      const text = `Hi ${firstName},\n\nWe could not process the latest subscription payment for ${companyName}. Please review your billing payment method in your workspace.`;
      const html = wrapBrandedLayout({
        eyebrow: "Billing Notice",
        heading: "Subscription payment requires attention",
        bodyHtml: `<p>Hi ${escapeHtml(firstName)},</p><p>We were unable to process the latest subscription payment for <strong>${escapeHtml(companyName)}</strong>. Please review and update your payment method.</p>`,
        ctaLabel: "Manage Billing",
        ctaUrl: actionUrl,
      });
      return { type, version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "required_transactional" };
    }

    case "connectivity_test":
    default: {
      const subject = "Pricebook Calculator — Controlled Transactional Email Test";
      const text = "This is a synthetic controlled test email from Pricebook Calculator development environment. Production email delivery remains disabled.";
      const html = wrapBrandedLayout({
        eyebrow: "Development Connectivity Test",
        heading: "Transactional email connectivity verified",
        bodyHtml: `<p>This is a synthetic controlled test message from the Pricebook Calculator development environment.</p><p>Production customer email delivery remains locked off.</p>`,
      });
      return { type: "connectivity_test", version: EMAIL_TEMPLATE_VERSION, subject, html, text, category: "internal_admin" };
    }
  }
}
