import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { errorText, paGet } from "@/lib/platformAdmin";

interface PendingPage {
  total: number;
  page: number;
  pageSize: number;
  items: { id: number; inquiry_id: number; company_name: string; submitted_at: string; is_test_record: boolean }[];
}

/** Lists unreviewed repeat submissions, including those whose record is no longer classified. Summaries only. */
export default function HeldSubmissionAlert({ onOpen }: { onOpen: (inquiryId: number) => void }) {
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ["platform-admin", "inquiries", "held-pending", page],
    queryFn: () => paGet<PendingPage>(`/inquiries/held-submissions?page=${page}`),
    placeholderData: (previous) => previous,
  });
  if (q.error) {
    return <p role="alert" className="text-xs font-medium text-red-700">Unable to check for repeat submissions: {errorText(q.error)}</p>;
  }
  const data = q.data;
  if (!data?.total) return null;
  const pages = Math.ceil(data.total / data.pageSize);
  // Reviewing the last entry on the final page leaves that page empty.
  if (page > pages) setPage(pages);
  return (
    <div className="space-y-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950" role="status" data-testid="held-submission-banner">
      <p className="font-semibold">
        {data.total === 1 ? "1 repeat submission needs your review." : `${data.total} repeat submissions need your review.`}
      </p>
      <ul className="max-h-40 space-y-1 overflow-y-auto">
        {data.items.map((s) => (
          <li key={s.id} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words">
              #{s.inquiry_id} {s.company_name} · {new Date(s.submitted_at).toLocaleString()} · {s.is_test_record ? "test record" : "classification removed"}
            </span>
            <Button type="button" size="sm" variant="outline" className="h-7 text-xs" onClick={() => onOpen(s.inquiry_id)} data-testid={`open-held-${s.id}`}>
              Open record
            </Button>
          </li>
        ))}
      </ul>
      {pages > 1 && (
        <div className="flex items-center gap-2">
          <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</Button>
          <span>Page {page} of {pages}</span>
          <Button type="button" size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={page >= pages} onClick={() => setPage(page + 1)}>Next</Button>
        </div>
      )}
    </div>
  );
}
