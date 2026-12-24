import { useMemo, useState } from "react";
import {
  ArrowRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Clock,
  HelpCircle,
  Mail,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SALES_CONTACT_EMAIL } from "@shared/publicContact";

export interface RawFaqItem {
  q: string;
  a: string;
}

export type FaqCategoryId =
  | "getting-started"
  | "pricing-engine"
  | "capacity-scaling"
  | "billing-onboarding"
  | "founding-program";

interface CategorizedFaqItem {
  id: string;
  categoryId: FaqCategoryId;
  q: string;
  a: string;
}

interface FaqCategoryMeta {
  id: FaqCategoryId;
  title: string;
  description: string;
}

export const FAQ_CATEGORIES: FaqCategoryMeta[] = [
  {
    id: "getting-started",
    title: "Getting Started & ServiceTitan",
    description: "ServiceTitan requirements, API permissions, data isolation, and product independence.",
  },
  {
    id: "pricing-engine",
    title: "Pricing Engine & Financial Controls",
    description: "Financial pricing accuracy across plans and technician compensation handling.",
  },
  {
    id: "capacity-scaling",
    title: "Service Capacity & Scaling",
    description: "How active managed services are counted, plan limits, and adding tenants.",
  },
  {
    id: "billing-onboarding",
    title: "Billing & Onboarding",
    description: "Subscription changes, Guided Onboarding waivers, Enterprise, and Partner agreements.",
  },
  {
    id: "founding-program",
    title: "Founding Customer Program",
    description: "Eligibility, 25% discount terms, duration, and pre-launch waitlist details.",
  },
];

export type FoundingCampaignPresentationState =
  | "open"
  | "prelaunch_closed"
  | "paused"
  | "ended";

const EVERGREEN_ENROLLMENT_FAQ: CategorizedFaqItem = {
  id: "founding-evergreen-enrollment",
  categoryId: "founding-program",
  q: "How does commercial enrollment work now that the Founding Customer Program has concluded?",
  a: "The Founding Customer promotional window has concluded. New contractor organizations can review our standard Starter, Growth, and Multi-Location / Pro plans above, or contact our team for Enterprise and Consultant Partner scoping.",
};

function classifyFaqCategory(q: string): FaqCategoryId {
  const lower = q.toLowerCase();
  if (lower.includes("founding")) {
    return "founding-program";
  }
  if (
    lower.includes("servicetitan subscription") ||
    lower.includes("api access") ||
    lower.includes("data protected") ||
    lower.includes("affiliated with servicetitan")
  ) {
    return "getting-started";
  }
  if (
    lower.includes("financial pricing accuracy") ||
    lower.includes("technician compensation")
  ) {
    return "pricing-engine";
  }
  if (
    lower.includes("managed pricebook services") ||
    lower.includes("deactivated or deleted") ||
    lower.includes("plan limit") ||
    lower.includes("upgrade my plan") ||
    lower.includes("add more servicetitan tenants")
  ) {
    return "capacity-scaling";
  }
  return "billing-onboarding";
}

interface PricingFaqSectionProps {
  faqs: RawFaqItem[];
  foundingWaitlistOpen: boolean;
  checkoutOpen: boolean;
  /**
   * Optional authoritative campaign lifecycle status if provided by public API.
   * When omitted, derives an accurate neutral state from foundingWaitlistOpen & checkoutOpen
   * without removing useful promotional details during temporary closure.
   */
  campaignPresentationState?: FoundingCampaignPresentationState;
  onRequestSeat: () => void;
  onContactEnterprise: () => void;
  enterpriseOpen?: boolean;
  partnerOpen?: boolean;
}

export function PricingFaqSection({
  faqs,
  foundingWaitlistOpen,
  checkoutOpen,
  campaignPresentationState,
  onRequestSeat,
  onContactEnterprise,
  enterpriseOpen = false,
  partnerOpen = false,
}: PricingFaqSectionProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [expandedIds, setExpandedIds] = useState<string[]>([]);

  const effectiveCampaignState: FoundingCampaignPresentationState =
    campaignPresentationState ??
    (foundingWaitlistOpen ? "open" : "prelaunch_closed");

  const categorizedFaqs = useMemo<CategorizedFaqItem[]>(() => {
    const items: CategorizedFaqItem[] = [];
    faqs.forEach((item, index) => {
      const categoryId = classifyFaqCategory(item.q);
      if (categoryId === "founding-program" && effectiveCampaignState === "ended") {
        // Retire time-sensitive promotional questions once campaign has definitively ended
        return;
      }
      items.push({
        id: `${categoryId}-${index}`,
        categoryId,
        q: item.q,
        a: item.a,
      });
    });

    if (effectiveCampaignState === "ended") {
      items.push(EVERGREEN_ENROLLMENT_FAQ);
    }

    return items;
  }, [faqs, effectiveCampaignState]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredCategories = useMemo(() => {
    return FAQ_CATEGORIES.map((category) => {
      const categoryItems = categorizedFaqs.filter(
        (item) => item.categoryId === category.id,
      );
      if (!normalizedQuery) {
        return { ...category, items: categoryItems };
      }
      const categoryMatches =
        category.title.toLowerCase().includes(normalizedQuery) ||
        category.description.toLowerCase().includes(normalizedQuery);
      const matchingItems = categoryItems.filter(
        (item) =>
          categoryMatches ||
          item.q.toLowerCase().includes(normalizedQuery) ||
          item.a.toLowerCase().includes(normalizedQuery),
      );
      return { ...category, items: matchingItems };
    }).filter((cat) => cat.items.length > 0);
  }, [categorizedFaqs, normalizedQuery]);

  const visibleItemIds = useMemo(
    () => filteredCategories.flatMap((c) => c.items.map((i) => i.id)),
    [filteredCategories],
  );

  const allVisibleExpanded =
    visibleItemIds.length > 0 &&
    visibleItemIds.every((id) => expandedIds.includes(id));

  const handleExpandAll = () => {
    setExpandedIds((prev) => Array.from(new Set([...prev, ...visibleItemIds])));
  };

  const handleCollapseAll = () => {
    if (!normalizedQuery) {
      setExpandedIds([]);
      return;
    }
    const visibleSet = new Set(visibleItemIds);
    setExpandedIds((prev) => prev.filter((id) => !visibleSet.has(id)));
  };

  const handleCategoryAccordionChange = (categoryId: FaqCategoryId, openValues: string[]) => {
    const categoryAllIds = new Set(
      categorizedFaqs
        .filter((i) => i.categoryId === categoryId)
        .map((i) => i.id),
    );
    setExpandedIds((prev) => {
      const others = prev.filter((id) => !categoryAllIds.has(id));
      return [...others, ...openValues];
    });
  };

  const campaignStatusBadge = (() => {
    if (effectiveCampaignState === "open") {
      return {
        label: "Waitlist Open",
        className: "border-emerald-200 bg-emerald-50 text-emerald-800",
      };
    }
    if (effectiveCampaignState === "paused") {
      return {
        label: "Waitlist Temporarily Paused",
        className: "border-amber-200 bg-amber-50 text-amber-800",
      };
    }
    if (effectiveCampaignState === "ended") {
      return {
        label: "Program Concluded",
        className: "border-slate-200 bg-slate-100 text-slate-600",
      };
    }
    return {
      label: "Enrollment Coming Soon",
      className: "border-blue-200/80 bg-blue-50/70 text-blue-900",
    };
  })();

  return (
    <section
      id="faq"
      className="scroll-mt-24 mx-auto max-w-5xl px-4 py-14 sm:px-6 lg:px-8"
      data-testid="section-pricing-faq"
    >
      {/* Section Heading */}
      <div className="text-center max-w-2xl mx-auto">
        <p className="text-xs font-semibold uppercase tracking-[0.14em] text-blue-700 flex items-center justify-center gap-1.5">
          <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" /> Frequently Asked Questions
        </p>
        <h2 className="mt-2.5 text-2xl font-semibold tracking-[-0.01em] leading-tight text-slate-950 sm:text-3xl text-balance">
          Everything you need to know
        </h2>
        <p className="mt-2.5 text-sm leading-6 text-slate-600 text-balance">
          Explore common questions about plans, billing, pricing automation and ServiceTitan.
        </p>
      </div>

      {/* Prominent Search + Expand/Collapse Controls */}
      <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="relative flex-1" role="search" aria-label="Search frequently asked questions">
          <label htmlFor="faq-search-input" className="sr-only">
            Search frequently asked questions
          </label>
          <Search
            className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400"
            aria-hidden="true"
          />
          <Input
            id="faq-search-input"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search ServiceTitan permissions, capacity, billing, or Founding offer..."
            className="h-11 bg-white pl-10 pr-10 text-sm border-slate-300 shadow-sm focus-visible:ring-blue-600"
            data-testid="faq-search-input"
          />
          {searchQuery.length > 0 && (
            <button
              type="button"
              onClick={() => setSearchQuery("")}
              aria-label="Clear FAQ search"
              data-testid="faq-search-clear"
              className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-600"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExpandAll}
            disabled={visibleItemIds.length === 0 || allVisibleExpanded}
            className="min-h-[40px] gap-1.5 bg-white text-xs font-semibold text-slate-700"
            data-testid="faq-expand-all"
          >
            <ChevronsUpDown className="h-3.5 w-3.5" aria-hidden="true" />
            Expand All
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleCollapseAll}
            disabled={expandedIds.length === 0}
            className="min-h-[40px] gap-1.5 bg-white text-xs font-semibold text-slate-700"
            data-testid="faq-collapse-all"
          >
            <ChevronsDownUp className="h-3.5 w-3.5" aria-hidden="true" />
            Collapse All
          </Button>
        </div>
      </div>

      {/* Live Search Summary */}
      {normalizedQuery && (
        <p
          className="mt-3 text-xs font-medium text-slate-600"
          role="status"
          aria-live="polite"
          data-testid="faq-search-count"
        >
          Showing {visibleItemIds.length}{" "}
          {visibleItemIds.length === 1 ? "matching question" : "matching questions"} across{" "}
          {filteredCategories.length}{" "}
          {filteredCategories.length === 1 ? "category" : "categories"}.
        </p>
      )}

      {/* Categorized Multi-Expand Accordion or Empty State */}
      {filteredCategories.length === 0 ? (
        <div
          className="mt-8 rounded-2xl border border-slate-200 bg-white px-6 py-10 text-center shadow-sm"
          role="status"
          data-testid="faq-empty-state"
        >
          <p className="text-sm font-semibold text-slate-900">
            No FAQ answers matched &ldquo;{searchQuery.trim()}&rdquo;
          </p>
          <p className="mt-1.5 text-xs text-slate-600">
            Try searching for terms like ServiceTitan, capacity, rollback, onboarding, or Founding.
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setSearchQuery("")}
            className="mt-4"
            data-testid="faq-empty-clear"
          >
            Clear search
          </Button>
        </div>
      ) : (
        <div className="mt-8 space-y-6" data-testid="faq-categories-list">
          {filteredCategories.map((category) => {
            const openInCategory = category.items
              .map((i) => i.id)
              .filter((id) => expandedIds.includes(id));

            return (
              <div
                key={category.id}
                className="rounded-2xl border border-slate-200 bg-white shadow-sm overflow-hidden"
                data-testid={`faq-category-${category.id}`}
              >
                <div className="border-b border-slate-100 bg-slate-50/75 px-5 py-4 sm:px-6">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-[15px] sm:text-base font-semibold tracking-normal leading-snug text-slate-950">
                      {category.title}
                    </h3>
                    {category.id === "founding-program" && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${campaignStatusBadge.className}`}
                        data-testid="faq-founding-status-badge"
                      >
                        {effectiveCampaignState === "open" ? (
                          <Sparkles className="h-3 w-3" aria-hidden="true" />
                        ) : (
                          <Clock className="h-3 w-3" aria-hidden="true" />
                        )}
                        {campaignStatusBadge.label}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs leading-5 text-slate-600">{category.description}</p>
                </div>

                <Accordion
                  type="multiple"
                  value={openInCategory}
                  onValueChange={(vals) => handleCategoryAccordionChange(category.id, vals)}
                  className="divide-y divide-slate-100"
                >
                  {category.items.map((item) => (
                    <AccordionItem
                      key={item.id}
                      value={item.id}
                      className="border-b-0 px-5 sm:px-6"
                      data-testid={`faq-item-${item.id}`}
                    >
                      <AccordionTrigger className="py-4 text-left text-sm font-semibold text-slate-900 hover:no-underline hover:text-blue-800 gap-4">
                        <span>{item.q}</span>
                      </AccordionTrigger>
                      <AccordionContent className="pb-5 text-sm leading-6 text-slate-600">
                        {item.a}
                      </AccordionContent>
                    </AccordionItem>
                  ))}
                </Accordion>
              </div>
            );
          })}
        </div>
      )}

      {/* Closing Contact & Availability-Aware CTA */}
      <div
        className="mt-10 rounded-2xl border border-slate-200 bg-gradient-to-br from-slate-950 via-slate-900 to-blue-950 p-6 text-white shadow-lg sm:p-8"
        data-testid="faq-closing-cta"
      >
        <div className="flex flex-col gap-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-xl space-y-2">
            <h3 className="text-xl sm:text-2xl font-semibold tracking-[-0.01em] leading-snug text-white">
              Still have questions?
            </h3>
            <p className="text-sm leading-6 text-slate-200">
              Contact us to learn more about Pricebook Calc and find the right plan for your business.
            </p>
            <p className="text-xs text-blue-200 flex flex-wrap items-center gap-1.5">
              <Mail className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>General and sales questions: </span>
              <a
                href={`mailto:${SALES_CONTACT_EMAIL}`}
                className="font-semibold text-white underline underline-offset-2 hover:text-blue-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400 rounded-sm"
                data-testid="faq-contact-email"
              >
                {SALES_CONTACT_EMAIL}
              </a>
            </p>
          </div>

          <div className="flex flex-col gap-2.5 sm:items-end shrink-0">
            {foundingWaitlistOpen ? (
              <Button
                type="button"
                onClick={onRequestSeat}
                className="w-full sm:w-auto min-h-[44px] bg-blue-600 hover:bg-blue-500 text-white font-semibold gap-1.5"
                data-testid="faq-closing-request-seat"
              >
                Request a Seat <ArrowRight className="h-4 w-4" aria-hidden="true" />
              </Button>
            ) : checkoutOpen ? (
              <Button
                type="button"
                asChild
                className="w-full sm:w-auto min-h-[44px] bg-blue-600 hover:bg-blue-500 text-white font-semibold gap-1.5"
              >
                <a href="#plans">
                  Review Plans <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </a>
              </Button>
            ) : (
              <div
                className="rounded-xl border border-blue-300/20 bg-white/5 px-4 py-2.5 text-xs text-slate-200"
                role="status"
                data-testid="faq-closing-closed-notice"
              >
                <span className="inline-flex items-center gap-1.5 font-medium text-white">
                  <Clock className="h-3.5 w-3.5 text-blue-300" aria-hidden="true" />
                  Founding Customer enrollment is coming soon
                </span>
                <p className="mt-0.5 text-[11px] text-slate-300">
                  Seat requests will open shortly.{" "}
                  {enterpriseOpen && partnerOpen ? "Enterprise & Partner inquiries are open."
                    : enterpriseOpen ? "Enterprise inquiries are open. Consultant Partner applications are currently closed."
                    : partnerOpen ? "Consultant Partner applications are open. Enterprise inquiries are currently closed."
                    : "Enterprise inquiries and Consultant Partner applications are currently closed."}
                </p>
              </div>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onContactEnterprise}
              className="w-full sm:w-auto border-white/25 bg-white/10 text-white hover:bg-white/20 hover:text-white"
              data-testid="faq-closing-enterprise"
            >
              Contact Enterprise Sales
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
