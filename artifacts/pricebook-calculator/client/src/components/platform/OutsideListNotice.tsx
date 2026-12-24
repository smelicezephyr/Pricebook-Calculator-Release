import { Button } from "@/components/ui/button";

export type RecordView = "commercial" | "test" | "all";

export interface ListingState {
  /** The list for the current view and filters has finished loading. */
  settled: boolean;
  listed: boolean;
  view: RecordView;
  filtered: boolean;
  /** Switches to the view holding this record and clears search and filters. The record stays open. */
  show: (isTest: boolean) => void;
}

const VIEW_NAMES = { commercial: "Commercial records", test: "Test records", all: "All records" } as const;

/** Explains why the open record is not in the list beside it, so it is never mistaken for a listed one. */
export default function OutsideListNotice({ listing, isTest, reference }: {
  listing: ListingState;
  isTest: boolean;
  reference: number;
}) {
  if (!listing.settled || listing.listed) return null;
  const wrongView = listing.view !== "all" && (listing.view === "test") !== isTest;
  const target = VIEW_NAMES[isTest ? "test" : "commercial"];
  return (
    <div className="space-y-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950" role="status" data-testid="outside-list-notice">
      <p className="font-semibold">Record #{reference} is not in the current list.</p>
      <p>
        {wrongView
          ? `It is a ${isTest ? "test" : "commercial"} record, and you are viewing ${VIEW_NAMES[listing.view]}.`
          : listing.filtered
            ? "It is not among the results for the current search and filters."
            : "The list shows the newest 200 records, and this one is older."}{" "}
        It stays open here.
      </p>
      {(wrongView || listing.filtered) && (
        <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => listing.show(isTest)}>
          {wrongView ? `View in ${target}${listing.filtered ? " and clear filters" : ""}` : "Clear search and filters"}
        </Button>
      )}
    </div>
  );
}
