import { INQUIRY_DISCLOSURE, INQUIRY_DISCLOSURE_BY_KIND, type InquiryKind } from "@shared/inquiryConsent";
import { LEGAL_DOCUMENTS } from "@shared/publicContact";

interface Props {
  kind: InquiryKind;
  contactConsent: boolean;
  onContactConsentChange: (value: boolean) => void;
  marketingConsent: boolean;
  onMarketingConsentChange: (value: boolean) => void;
}

/** Disclosure and consent choices shared by all three public inquiry forms. */
export function InquiryConsent(props: Props) {
  const text = INQUIRY_DISCLOSURE_BY_KIND[props.kind];
  const published = LEGAL_DOCUMENTS.filter((d) => d.href);
  return (
    <>
      <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3 text-[11px] leading-4 text-slate-600 space-y-1.5" data-testid="inquiry-privacy-disclosure">
        <p className="font-semibold text-slate-800">{INQUIRY_DISCLOSURE.heading}</p>
        <p>{text.collection}</p>
        <p>{INQUIRY_DISCLOSURE.noCommitment}</p>
        <p className="break-words">{INQUIRY_DISCLOSURE.contactAndRights}</p>
        {published.length > 0 && (
          <p className="flex gap-3">
            {published.map((d) => (
              <a key={d.label} href={d.href!} target="_blank" rel="noreferrer" className="font-medium text-blue-800 underline">{d.label}</a>
            ))}
          </p>
        )}
      </div>
      <label htmlFor="inq-contact-consent" className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-white p-3 text-xs text-slate-700 cursor-pointer">
        <input
          id="inq-contact-consent"
          type="checkbox"
          required
          checked={props.contactConsent}
          onChange={(e) => props.onContactConsentChange(e.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0"
          data-testid="checkbox-contact-consent"
        />
        <span><strong>Required:</strong> {text.contactConsent}</span>
      </label>
      <label htmlFor="inq-marketing-consent" className="flex items-start gap-2.5 rounded-lg border border-slate-200/80 bg-slate-50/50 p-3 text-xs text-slate-600 cursor-pointer">
        <input
          id="inq-marketing-consent"
          type="checkbox"
          checked={props.marketingConsent}
          onChange={(e) => props.onMarketingConsentChange(e.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0"
          data-testid="checkbox-marketing-consent"
        />
        <span>{INQUIRY_DISCLOSURE.marketingConsent}</span>
      </label>
    </>
  );
}
