/** What an administrator is told after a withdrawal attempt. Used by every withdrawal screen. */
import { errorText } from "./platformAdmin";
import { EARLIER_ADDRESS_UNCHANGED } from "../../../shared/previousAddressWording";

export interface WithdrawalResponse {
  alreadyWithdrawn?: boolean;
  replayed?: boolean;
  suppressionActive?: boolean;
  /** Inquiry withdrawals only: whether the inquiry is withdrawn now. */
  inquiryWithdrawn?: boolean;
  previousAddressUnresolved?: boolean;
  previousAddressInquiryCount?: number | null;
}

function base(kind: "marketing" | "inquiry", res: WithdrawalResponse): string {
  const marketingActive = res.suppressionActive === true;
  if (res.replayed) {
    if (kind === "inquiry" && res.inquiryWithdrawn !== true) {
      return `This request had already been recorded, but the inquiry has been reopened since, so it is NOT currently withdrawn. ${
        marketingActive ? "Marketing remains withdrawn." : "Marketing is not currently withdrawn either."
      } Submit again to record a new withdrawal.`;
    }
    if (!marketingActive) {
      return "This request had already been recorded, but consent has been given again since, so marketing is NOT currently withdrawn. Submit again to record a new withdrawal.";
    }
    return "This request had already been recorded; nothing was added.";
  }
  if (!marketingActive && res.suppressionActive !== undefined) {
    return "The request was processed, but marketing is NOT currently withdrawn. Check the record.";
  }
  if (kind === "inquiry") {
    return res.alreadyWithdrawn
      ? "The inquiry was already withdrawn and its original evidence is preserved. The marketing withdrawal was recorded again."
      : "Inquiry withdrawal recorded and audited. Marketing is withdrawn for this address.";
  }
  return res.alreadyWithdrawn
    ? "Repeat withdrawal recorded and audited (the original withdrawal is preserved)."
    : "Marketing consent withdrawn and audited. Contact is now excluded from Marketing-Safe exports.";
}

export function withdrawalOutcomeMessage(kind: "marketing" | "inquiry", res: WithdrawalResponse): string {
  if (!res.previousAddressUnresolved) return base(kind, res);
  const count = typeof res.previousAddressInquiryCount === "number"
    ? ` (${res.previousAddressInquiryCount} inquiry record(s) use it)` : "";
  return `${base(kind, res)} The email was corrected, so this applies to the current address only. ${EARLIER_ADDRESS_UNCHANGED}${count}. It needs a separate review under Privacy Requests.`;
}

export function withdrawalErrorMessage(error: unknown): string {
  const { status, code } = (error ?? {}) as { status?: number; code?: string };
  // No answer, an unreadable answer, or an unexplained server failure: the outcome is unknown.
  if (status === undefined || (status >= 500 && !code)) {
    return "The withdrawal could not be confirmed. It may or may not have been recorded. Check the record before relying on it. Retrying now with the same details will not record it twice.";
  }
  const text = errorText(error);
  return text.includes("NOT recorded") || status >= 500 ? text : `This attempt was not recorded. ${text}`;
}
