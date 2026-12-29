export interface ProspectTimelineInput {
  id: number;
  created_at: string;
  disclosure_version?: string | null;
  duplicate_submission_count?: number | null;
  last_duplicate_at?: string | null;
}

export interface ProspectAuditEntryInput {
  id: number;
  inquiry_id: number;
  actor_name: string | null;
  previous_status: string | null;
  new_status: string;
  note: string | null;
  created_at: string;
}

export interface ProspectTimelineEvent {
  key: string;
  kind: "stage_transition" | "internal_note" | "privacy_action" | "duplicate_summary" | "initial_submission";
  timestampIso: string;
  timestampMs: number;
  sortOrderId: number;
  actorName: string | null;
  previousStatus: string | null;
  newStatus: string | null;
  note: string | null;
  duplicateCount?: number;
  disclosureVersion?: string | null;
}

const PRIVACY_AUDIT_ACTIONS = new Set([
  "marketing_consent_withdrawn",
  "marketing_withdrawal_repeated",
  "inquiry_withdrawal_recorded",
  "inquiry_reopened",
  "email_corrected",
  "marketing_reconsented",
  "privacy_request_recorded",
  "privacy_request_updated",
]);

const KIND_TIE_PRIORITY: Record<ProspectTimelineEvent["kind"], number> = {
  privacy_action: 5,
  internal_note: 4,
  stage_transition: 3,
  duplicate_summary: 2,
  initial_submission: 1,
};

function parseMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Builds a single unified, deterministic, newest-first prospect activity timeline
 * from actual persisted timestamps and event identities (never fabricates per-duplicate events).
 */
export function buildProspectTimelineNewestFirst(
  inquiry: ProspectTimelineInput,
  auditEntries: readonly ProspectAuditEntryInput[],
): ProspectTimelineEvent[] {
  const events: ProspectTimelineEvent[] = [];

  events.push({
    key: `initial:${inquiry.id}`,
    kind: "initial_submission",
    timestampIso: inquiry.created_at,
    timestampMs: parseMs(inquiry.created_at),
    sortOrderId: 0,
    actorName: null,
    previousStatus: null,
    newStatus: "seat_requested",
    note: null,
    disclosureVersion: inquiry.disclosure_version ?? null,
  });

  const dupCount = Number(inquiry.duplicate_submission_count ?? 0);
  if (dupCount > 0) {
    const dupIso = inquiry.last_duplicate_at ?? inquiry.created_at;
    events.push({
      key: `duplicate:${inquiry.id}`,
      kind: "duplicate_summary",
      timestampIso: dupIso,
      timestampMs: parseMs(dupIso),
      sortOrderId: 0,
      actorName: null,
      previousStatus: null,
      newStatus: null,
      note: null,
      duplicateCount: dupCount,
    });
  }

  for (const entry of auditEntries) {
    if (entry.inquiry_id !== inquiry.id) continue;
    const isNote = entry.new_status === "note_added";
    const isPrivacy = PRIVACY_AUDIT_ACTIONS.has(entry.new_status);
    events.push({
      key: `audit:${entry.id}`,
      kind: isNote ? "internal_note" : isPrivacy ? "privacy_action" : "stage_transition",
      timestampIso: entry.created_at,
      timestampMs: parseMs(entry.created_at),
      sortOrderId: entry.id,
      actorName: entry.actor_name,
      previousStatus: entry.previous_status,
      newStatus: entry.new_status,
      note: entry.note,
    });
  }

  // Unified newest-first sort by persisted timestamp, with deterministic tie-breaker
  events.sort((a, b) => {
    if (b.timestampMs !== a.timestampMs) return b.timestampMs - a.timestampMs;
    if (b.sortOrderId !== a.sortOrderId) return b.sortOrderId - a.sortOrderId;
    if (KIND_TIE_PRIORITY[b.kind] !== KIND_TIE_PRIORITY[a.kind]) {
      return KIND_TIE_PRIORITY[b.kind] - KIND_TIE_PRIORITY[a.kind];
    }
    return b.key.localeCompare(a.key);
  });

  return events;
}

/**
 * Extracts authoritative append-only internal note audit entries sorted newest-first
 * with deterministic tie-breaker by persisted audit ID.
 */
export function getInternalNotesNewestFirst(
  inquiryId: number,
  auditEntries: readonly ProspectAuditEntryInput[],
): ProspectAuditEntryInput[] {
  return auditEntries
    .filter((e) => e.inquiry_id === inquiryId && e.new_status === "note_added")
    .sort((a, b) => {
      const diff = parseMs(b.created_at) - parseMs(a.created_at);
      if (diff !== 0) return diff;
      return b.id - a.id;
    });
}
