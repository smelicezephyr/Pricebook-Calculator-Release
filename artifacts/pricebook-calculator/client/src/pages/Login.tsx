import { useEffect, useState } from "react";
import { useClerk } from "@clerk/react";
import { ArrowRight, Clock, ShieldCheck } from "lucide-react";
import horizontalLogo from "@assets/Logo_-_Horizontal_1772750848213.png";
import { clearAuthSessionMarker, useAuth } from "@/contexts/AuthContext";
import {
  FOUNDING_DISCOUNT_PERCENT,
  FOUNDING_DURATION_MONTHS,
  FOUNDING_MAX_QUALIFYING_ORGS,
} from "@shared/billing";

const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

const ERROR_MESSAGES: Record<string, string> = {
  auth_failed: "Google sign-in couldn't be completed. Please try again.",
  oauth_unavailable: "Google sign-in is temporarily unavailable. Please try again later.",
};

export default function Login({
  authCheckFailed = false,
  authErrorMessage,
}: {
  authCheckFailed?: boolean;
  authErrorMessage?: string | null;
}) {
  const { sessionExpired } = useAuth();
  const { signOut } = useClerk();
  // Fail-closed: default to pre_launch/closed while loading or if /api/public/pricing is unavailable
  const [foundingWaitlistOpen, setFoundingWaitlistOpen] = useState(false);
  const [campaignStatus, setCampaignStatus] = useState<"pre_launch" | "open" | "paused" | "ended">("pre_launch");
  const [campaignCapacityExhausted, setCampaignCapacityExhausted] = useState(false);

  useEffect(() => {
    let active = true;
    fetch(`${basePath}/api/public/pricing`, { credentials: "same-origin" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data) return;
        const isOpen =
          data?.launch?.publicWaitlistOpen === true &&
          data?.waitlist?.foundingOpen === true;
        setFoundingWaitlistOpen(isOpen);
        const st = data?.campaign?.status;
        if (st === "pre_launch" || st === "open" || st === "paused" || st === "ended") {
          setCampaignStatus(st);
        }
        setCampaignCapacityExhausted(Boolean(data?.campaign?.capacityExhausted));
      })
      .catch(() => {
        if (active) {
          setFoundingWaitlistOpen(false);
          setCampaignStatus("pre_launch");
          setCampaignCapacityExhausted(false);
        }
      });
    return () => {
      active = false;
    };
  }, []);
  const errorCode = new URLSearchParams(window.location.search).get("error");
  const errorMessage = authErrorMessage || (authCheckFailed
    ? "We couldn't check your sign-in session. Check your connection and try again."
    : errorCode
      ? ERROR_MESSAGES[errorCode] ?? ERROR_MESSAGES.auth_failed
      : null);

  const handleSwitchAccount = async () => {
    clearAuthSessionMarker();
    await signOut({ redirectUrl: "/" });
  };

  return (
    <main className="relative flex min-h-screen items-center justify-center overflow-hidden bg-slate-50 px-4 py-10 sm:px-6">
      <div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute -right-36 -top-40 h-[28rem] w-[28rem] rounded-full bg-blue-100/70 blur-3xl" />
        <div className="absolute -bottom-48 -left-40 h-[30rem] w-[30rem] rounded-full bg-indigo-100/60 blur-3xl" />
      </div>

      <div className="relative grid w-full max-w-5xl overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-xl shadow-slate-900/5 lg:min-h-[560px] lg:grid-cols-[1.08fr_0.92fr]">
        <section className="flex flex-col justify-between gap-7 bg-gradient-to-br from-slate-950 via-slate-900 to-blue-950 p-7 text-white sm:p-10 lg:p-12">
          <div>
            <img src={horizontalLogo} alt="Pricebook Calc" className="h-11 w-auto max-w-full rounded-sm bg-white p-1 object-contain object-left sm:h-12" />
          </div>

          <div className="space-y-6">
            <div className="max-w-md">
              <div className="mb-4 inline-flex items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3 py-1.5 text-xs font-medium text-blue-100">
                <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                Secure sign-in
              </div>
              <h1 className="text-3xl font-semibold leading-[1.15] tracking-[-0.015em] sm:text-4xl text-balance">
                Smarter pricing. Stronger margins.
              </h1>
              <p className="mt-3 text-sm leading-6 text-slate-300 sm:text-base">
                Build consistent estimates and manage your ServiceTitan pricebook with confidence.
              </p>
            </div>

            {campaignStatus !== "ended" ? (
              <div
                className="rounded-2xl border border-blue-200/20 bg-slate-800/60 p-5 shadow-lg shadow-slate-950/20 sm:p-6"
                data-testid="card-founding-customer-promo"
                data-campaign-status={campaignStatus}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-sky-300">
                    FOUNDING CUSTOMER PROGRAM
                  </p>
                  {!foundingWaitlistOpen && (
                    <span
                      className="inline-flex items-center gap-1 rounded-full border border-blue-300/30 bg-blue-950/70 px-2.5 py-0.5 text-[11px] font-medium text-blue-100"
                      data-testid="badge-login-enrollment-coming-soon"
                    >
                      <Clock className="h-3 w-3 text-sky-300" aria-hidden="true" />
                      {campaignStatus === "paused" ? "Enrollment Temporarily Paused" : "Enrollment Coming Soon"}
                    </span>
                  )}
                </div>
                <p className="mt-2.5 text-lg font-semibold leading-snug text-white sm:text-xl text-balance">
                  Be among the first {FOUNDING_MAX_QUALIFYING_ORGS}.
                </p>
                <p className="mt-1 text-xl font-semibold tracking-[-0.01em] leading-snug text-sky-200 sm:text-2xl text-balance">
                  Save {FOUNDING_DISCOUNT_PERCENT}% for your first {FOUNDING_DURATION_MONTHS} months.
                </p>
                {foundingWaitlistOpen ? (
                  <p className="mt-2.5 text-sm leading-6 text-slate-200">
                    {campaignCapacityExhausted
                      ? "Initial promotional allocations are currently filled. Join the waitlist for future availability—no payment required today."
                      : "Request early access and join our founding customer waitlist. No payment required today."}
                  </p>
                ) : campaignStatus === "paused" ? (
                  <p className="mt-2.5 text-sm leading-6 text-slate-200">
                    Founding Customer waitlist requests are temporarily paused. Review plans and pricing today while we prepare the next enrollment window.
                  </p>
                ) : (
                  <p className="mt-2.5 text-sm leading-6 text-slate-200">
                    Founding Customer enrollment is coming soon. Review plans and pricing today&mdash;no payment is required to submit an eligible waitlist request once enrollment opens.
                  </p>
                )}

                <a
                  href={`${basePath}/pricing`}
                  className="mt-5 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-white px-5 py-3 text-sm font-semibold text-slate-950 shadow-sm transition hover:bg-blue-50 active:bg-blue-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950"
                  data-testid="link-login-pricing"
                >
                  <span>
                    {foundingWaitlistOpen ? "Explore Plans & Request a Seat" : "Explore Plans & Pricing"}
                  </span>
                  <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                </a>

                <p className="mt-2.5 text-center text-xs text-slate-300">
                  {foundingWaitlistOpen
                    ? "Limited founding customer availability · Waitlist requests do not guarantee promotional allocation"
                    : `Limited to the first ${FOUNDING_MAX_QUALIFYING_ORGS} qualifying organizations`}
                </p>
              </div>
            ) : (
              <div
                className="rounded-2xl border border-white/15 bg-slate-800/50 p-5 shadow-lg shadow-slate-950/20 sm:p-6"
                data-testid="card-standard-pricing-info"
                data-campaign-status="ended"
              >
                <p className="text-[11px] font-semibold uppercase tracking-[0.14em] text-slate-300">
                  PLANS &amp; PRICING
                </p>
                <p className="mt-2 text-base font-semibold leading-snug text-white">
                  Explore Pricebook Calc plans for ServiceTitan contractors.
                </p>
                <p className="mt-2 text-sm leading-6 text-slate-300">
                  Review standard subscription tiers, Guided Onboarding, and Enterprise options.
                </p>
                <a
                  href={`${basePath}/pricing`}
                  className="mt-4 flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-white px-5 py-3 text-sm font-semibold text-slate-950 shadow-sm transition hover:bg-blue-50"
                  data-testid="link-login-pricing"
                >
                  <span>Explore Plans &amp; Pricing</span>
                  <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
                </a>
              </div>
            )}
          </div>

          <div className="text-xs text-slate-400">
            <span>Pricing tools for service businesses</span>
          </div>
        </section>

        <section className="flex items-center justify-center p-6 sm:p-10 lg:p-12">
          <div className="w-full max-w-sm">
            <div className="mb-8">
              <p className="text-xs font-semibold uppercase tracking-[0.14em] text-blue-700">Existing customers</p>
              <h2 className="mt-2.5 text-2xl font-semibold tracking-[-0.01em] leading-tight text-slate-950 sm:text-3xl text-balance">
                Sign in to your workspace
              </h2>
              <p className="mt-3 text-sm leading-6 text-slate-600">
                Use your existing account to access your workspace. New workspace registration is closed during pre-launch validation.
              </p>
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="mb-5 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm leading-5 text-red-800"
              >
                {errorMessage}
                {authCheckFailed && (
                  <button
                    type="button"
                    onClick={handleSwitchAccount}
                    className="mt-2 block font-semibold underline underline-offset-2"
                  >
                    Sign out and choose another account
                  </button>
                )}
              </div>
            )}
            {!errorMessage && sessionExpired && (
              <div
                role="status"
                className="mb-5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm leading-5 text-amber-900"
              >
                Your session expired. Sign in again to continue.
              </div>
            )}

            <a
              href={`${basePath}/sign-in`}
              className="flex min-h-12 w-full items-center justify-center rounded-xl border border-blue-700 bg-blue-700 px-5 py-3 text-sm font-semibold text-white shadow-sm transition hover:border-blue-800 hover:bg-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2"
              data-testid="button-signin"
            >
              Continue to sign in
            </a>

            <p className="mt-4 text-center text-xs leading-5 text-slate-500">
              Google sign-in is available for existing accounts.
            </p>

            <div
              role="status"
              data-testid="status-registration-closed"
              className="mt-8 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm leading-6 text-slate-600"
            >
              {foundingWaitlistOpen ? (
                <>
                  New workspace registration is currently closed. Prospective customers are invited to{" "}
                  <a
                    href={`${basePath}/pricing`}
                    className="font-semibold text-blue-700 underline underline-offset-2 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 rounded-sm"
                    data-testid="link-registration-waitlist"
                  >
                    join our Founding Customer waitlist
                  </a>
                  .
                </>
              ) : (
                <>
                  New workspace registration is currently closed. Founding Customer enrollment is coming soon &mdash;{" "}
                  <a
                    href={`${basePath}/pricing`}
                    className="font-semibold text-blue-700 underline underline-offset-2 hover:text-blue-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 focus-visible:ring-offset-2 rounded-sm"
                    data-testid="link-registration-waitlist"
                  >
                    explore plans and pricing
                  </a>{" "}
                  to learn more.
                </>
              )}
            </div>
          </div>
        </section>
      </div>
    </main>
  );
}
