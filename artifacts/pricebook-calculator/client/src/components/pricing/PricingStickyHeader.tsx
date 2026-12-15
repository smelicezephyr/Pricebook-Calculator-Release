import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { ChevronDown, Clock, Menu, X } from "lucide-react";
import clsx from "clsx";
import horizontalLogo from "@assets/Logo_-_Horizontal_1772750848213.png";
import { Button } from "@/components/ui/button";

export interface PricingNavSection {
  id: string;
  label: string;
}

export const PRICING_NAV_SECTIONS: PricingNavSection[] = [
  { id: "overview", label: "Overview" },
  { id: "plans", label: "Plans & Pricing" },
  { id: "comparison", label: "Feature Comparison" },
  { id: "onboarding-partners", label: "Onboarding & Partners" },
  { id: "faq", label: "FAQ" },
];

// Reserved for future promotional video workstream (not rendered until video exists)
const FUTURE_PRODUCT_DEMO_SECTION: PricingNavSection = {
  id: "product-demo",
  label: "Product Demo",
};

interface PricingStickyHeaderProps {
  foundingWaitlistOpen: boolean;
  onRequestSeat: () => void;
  /** Future opt-in once promotional video exists; stays false in this phase */
  hasProductDemo?: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function PricingStickyHeader({
  foundingWaitlistOpen,
  onRequestSeat,
  hasProductDemo = false,
}: PricingStickyHeaderProps) {
  const sections = hasProductDemo
    ? [
        PRICING_NAV_SECTIONS[0],
        FUTURE_PRODUCT_DEMO_SECTION,
        ...PRICING_NAV_SECTIONS.slice(1),
      ]
    : PRICING_NAV_SECTIONS;

  const [activeSection, setActiveSection] = useState<string>("overview");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMenuRef = useRef<HTMLDivElement | null>(null);
  const mobileTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Scroll-spy using IntersectionObserver + viewport-top position check
  // (never mutates URL history during ordinary scrolling)
  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const HEADER_OFFSET_PX = 128;

    const computeActiveSection = () => {
      if (window.scrollY < 40) {
        setActiveSection(sections[0]?.id ?? "overview");
        return;
      }
      let current = sections[0]?.id ?? "overview";
      for (const s of sections) {
        const el = document.getElementById(s.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= HEADER_OFFSET_PX) {
          current = s.id;
        }
      }
      setActiveSection(current);
    };

    const elements = sections
      .map((s) => document.getElementById(s.id))
      .filter((el): el is HTMLElement => el !== null);

    let observer: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined" && elements.length > 0) {
      observer = new IntersectionObserver(
        () => {
          computeActiveSection();
        },
        {
          rootMargin: `-${HEADER_OFFSET_PX}px 0px -55% 0px`,
          threshold: [0, 0.1, 0.5, 1],
        },
      );
      for (const el of elements) {
        observer.observe(el);
      }
    }

    window.addEventListener("scroll", computeActiveSection, { passive: true });
    computeActiveSection();

    // Handle direct hash on initial load and browser back/forward hash changes
    const scrollToCurrentHash = () => {
      const hashId = window.location.hash.replace(/^#/, "");
      if (!hashId) return;
      const target = document.getElementById(hashId);
      if (target) {
        setActiveSection(hashId);
        target.scrollIntoView({
          behavior: prefersReducedMotion() ? "auto" : "smooth",
          block: "start",
        });
      }
    };

    let timer: number | undefined;
    if (window.location.hash) {
      timer = window.setTimeout(scrollToCurrentHash, 50);
    }
    window.addEventListener("hashchange", scrollToCurrentHash);

    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      window.removeEventListener("scroll", computeActiveSection);
      window.removeEventListener("hashchange", scrollToCurrentHash);
      observer?.disconnect();
    };
  }, [sections.map((s) => s.id).join(",")]);

  // Close mobile dropdown on Escape or outside click
  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setMobileMenuOpen(false);
        mobileTriggerRef.current?.focus();
      }
    };
    const onPointerDown = (ev: MouseEvent) => {
      if (
        mobileMenuRef.current &&
        !mobileMenuRef.current.contains(ev.target as Node) &&
        mobileTriggerRef.current &&
        !mobileTriggerRef.current.contains(ev.target as Node)
      ) {
        setMobileMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [mobileMenuOpen]);

  const handleNavigate = (ev: React.MouseEvent<HTMLAnchorElement>, sectionId: string) => {
    ev.preventDefault();
    setMobileMenuOpen(false);
    setActiveSection(sectionId);

    const target = document.getElementById(sectionId);
    if (target) {
      target.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "start",
      });
    }

    // Record explicit anchor click in history for back/forward support (never during scroll)
    if (typeof window !== "undefined" && window.location.hash !== `#${sectionId}`) {
      window.history.pushState(null, "", `#${sectionId}`);
    }
  };

  const activeLabel =
    sections.find((s) => s.id === activeSection)?.label ?? "Sections";

  return (
    <header
      className="sticky top-0 z-30 border-b border-slate-200/90 bg-white/95 backdrop-blur-md shadow-[0_1px_2px_rgba(15,23,42,0.04)]"
      data-testid="pricing-sticky-header"
    >
      <div className="mx-auto flex max-w-7xl items-center justify-between gap-2 px-4 py-3 sm:px-6 lg:px-8">
        {/* Left: Brand Logo */}
        <Link
          href="/pricing"
          className="flex shrink-0 items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 rounded-sm"
          data-testid="public-nav-logo"
        >
          <img
            src={horizontalLogo}
            alt="Pricebook Calc"
            className="h-7 w-auto object-contain sm:h-8 lg:h-9"
          />
        </Link>

        {/* Center: Desktop Section Navigation */}
        <nav
          className="hidden lg:flex items-center gap-0.5 xl:gap-1 text-[13px] xl:text-sm font-medium text-slate-600"
          aria-label="Pricing page sections"
          data-testid="desktop-pricing-nav"
        >
          {sections.map((section) => {
            const isActive = activeSection === section.id;
            return (
              <a
                key={section.id}
                href={`#${section.id}`}
                onClick={(ev) => handleNavigate(ev, section.id)}
                aria-current={isActive ? "location" : undefined}
                data-testid={`nav-link-${section.id}`}
                className={clsx(
                  "rounded-lg px-2 xl:px-3 py-1.5 transition-colors whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600",
                  isActive
                    ? "bg-blue-50 font-semibold text-blue-800"
                    : "text-slate-600 hover:bg-slate-100/80 hover:text-slate-950",
                )}
              >
                {section.label}
              </a>
            );
          })}
        </nav>

        {/* Right: Account & Commercial CTA Actions + Mobile Section Menu Trigger */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <Button
            variant="outline"
            size="sm"
            asChild
            className="px-2.5 sm:px-3"
            data-testid="public-nav-signin"
          >
            <Link href="/login">Sign in</Link>
          </Button>
          {foundingWaitlistOpen ? (
            <Button
              type="button"
              size="sm"
              onClick={onRequestSeat}
              className="bg-blue-700 hover:bg-blue-800 text-white font-semibold px-2.5 sm:px-3.5"
              data-testid="public-nav-request-seat"
            >
              Request a Seat
            </Button>
          ) : (
            <span
              className="inline-flex items-center gap-1.5 rounded-md border border-blue-200/80 bg-blue-50/70 px-2.5 py-1.5 text-[11px] sm:px-3 sm:text-xs font-medium text-blue-900 whitespace-nowrap"
              data-testid="public-nav-waitlist-closed"
            >
              <Clock className="h-3 w-3 sm:h-3.5 sm:w-3.5 text-blue-700 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline lg:hidden xl:inline">Enrollment Coming Soon</span>
              <span className="sm:hidden lg:inline xl:hidden">Coming Soon</span>
            </span>
          )}

          {/* Compact Mobile/Tablet Section Dropdown Button (< lg) */}
          <button
            ref={mobileTriggerRef}
            type="button"
            onClick={() => setMobileMenuOpen((v) => !v)}
            aria-expanded={mobileMenuOpen}
            aria-controls="mobile-pricing-sections-menu"
            aria-label="Toggle section navigation menu"
            data-testid="mobile-nav-menu-trigger"
            className="inline-flex lg:hidden items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600 min-h-[34px]"
          >
            {mobileMenuOpen ? (
              <X className="h-4 w-4 text-slate-700" aria-hidden="true" />
            ) : (
              <Menu className="h-4 w-4 text-slate-700" aria-hidden="true" />
            )}
            <span className="hidden sm:inline max-w-[140px] truncate">{activeLabel}</span>
            <ChevronDown
              className={clsx(
                "h-3.5 w-3.5 text-slate-500 transition-transform",
                mobileMenuOpen && "rotate-180",
              )}
              aria-hidden="true"
            />
          </button>
        </div>
      </div>

      {/* Tablet/Mobile Dropdown Section Menu */}
      {mobileMenuOpen && (
        <div
          ref={mobileMenuRef}
          id="mobile-pricing-sections-menu"
          className="border-t border-slate-200 bg-white px-4 py-2.5 shadow-lg lg:hidden"
          data-testid="mobile-pricing-nav"
        >
          <nav aria-label="Mobile pricing page sections" className="mx-auto max-w-7xl flex flex-col gap-1">
            {sections.map((section) => {
              const isActive = activeSection === section.id;
              return (
                <a
                  key={section.id}
                  href={`#${section.id}`}
                  onClick={(ev) => handleNavigate(ev, section.id)}
                  aria-current={isActive ? "location" : undefined}
                  data-testid={`mobile-nav-link-${section.id}`}
                  className={clsx(
                    "flex items-center justify-between rounded-lg px-3 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600",
                    isActive
                      ? "bg-blue-50 text-blue-800 font-semibold"
                      : "text-slate-700 hover:bg-slate-100 hover:text-slate-950",
                  )}
                >
                  <span>{section.label}</span>
                  {isActive && (
                    <span className="text-[11px] font-semibold text-blue-700">Viewing</span>
                  )}
                </a>
              );
            })}
          </nav>
        </div>
      )}
    </header>
  );
}
