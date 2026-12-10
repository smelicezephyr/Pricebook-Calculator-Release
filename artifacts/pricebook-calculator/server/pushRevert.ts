import { ServiceTitanAPI, type ServiceTitanAPIOptions } from "./servicetitan";
import type { PushHistory, Tenant } from "@shared/schema";
import { resolveUpdateConcurrency } from "./pushProcessor";

export interface RevertOriginalEntry {
  serviceId: number;
  serviceName?: string;
  originalPrice: number;
  originalCost?: number;
  newPrice?: number;
  updatedAt?: string;
}

export interface RevertConflict {
  serviceId: number;
  serviceName: string;
  expectedPrice: number;
  currentPrice: number;
  originalPrice: number;
}

export interface RevertAuditRecord {
  timestamp: string;
  actorUserId: number | null;
  actorName: string | null;
  forceOverwrite: boolean;
  authorizationReason: string | null;
  conflictsDetected: number;
  revertedCount: number;
  failedCount: number;
  skippedCount: number;
  outcome: "reverted" | "conflict_blocked" | "partial_revert";
}

export interface RevertExecutionResult {
  status: "reverted" | "conflict_blocked" | "partial_revert";
  reverted: number;
  total: number;
  conflicts: RevertConflict[];
  errors: string[];
  audit: RevertAuditRecord;
}

export async function executePushRevert(params: {
  historyItem: PushHistory;
  tenant: Tenant;
  actorUserId: number | null;
  actorName: string | null;
  forceOverwrite?: boolean;
  authorizationReason?: string | null;
  concurrency?: number;
  apiOptions?: ServiceTitanAPIOptions;
}): Promise<RevertExecutionResult> {
  const {
    historyItem,
    tenant,
    actorUserId,
    actorName,
    forceOverwrite = false,
    authorizationReason = null,
    concurrency,
    apiOptions,
  } = params;

  const originalValues: RevertOriginalEntry[] = JSON.parse(historyItem.originalValues || "[]");
  for (const entry of originalValues) {
    if (
      typeof entry.serviceId !== "number" ||
      !Number.isInteger(entry.serviceId) ||
      typeof entry.originalPrice !== "number" ||
      !Number.isFinite(entry.originalPrice) ||
      entry.originalPrice < 0
    ) {
      throw new Error(
        `Invalid stored original price snapshot for service ${String(entry?.serviceId)}; refusing to dispatch revert PATCH.`,
      );
    }
  }
  const stApi = new ServiceTitanAPI(tenant, apiOptions);
  const effectiveConcurrency = Math.min(resolveUpdateConcurrency(concurrency), 20);

  // Step 1: Detect subsequent external price changes before overwriting
  const conflicts: RevertConflict[] = [];
  const checkErrors: string[] = [];

  for (let i = 0; i < originalValues.length; i += effectiveConcurrency) {
    const batch = originalValues.slice(i, i + effectiveConcurrency);
    const settled = await Promise.allSettled(
      batch.map(async (item) => {
        if (typeof item.newPrice !== "number" || !Number.isFinite(item.newPrice)) {
          return { item, conflict: null };
        }
        const current = await stApi.getServiceById(item.serviceId);
        const currentPrice = typeof current?.price === "number" ? current.price : Number(current?.price ?? NaN);
        if (Number.isFinite(currentPrice) && Math.abs(currentPrice - item.newPrice) > 0.01) {
          return {
            item,
            conflict: {
              serviceId: item.serviceId,
              serviceName: item.serviceName || current?.name || current?.displayName || `Service ${item.serviceId}`,
              expectedPrice: item.newPrice,
              currentPrice,
              originalPrice: item.originalPrice,
            } satisfies RevertConflict,
          };
        }
        return { item, conflict: null };
      }),
    );

    for (let idx = 0; idx < settled.length; idx++) {
      const res = settled[idx];
      if (res.status === "fulfilled") {
        if (res.value.conflict) conflicts.push(res.value.conflict);
      } else {
        checkErrors.push(
          `Could not verify current price for service ${batch[idx].serviceId}: ${res.reason?.message || "Unknown error"}`,
        );
      }
    }
  }

  // Block overwrite when external price changes are detected unless explicitly authorized
  if (conflicts.length > 0 && !forceOverwrite) {
    const audit: RevertAuditRecord = {
      timestamp: new Date().toISOString(),
      actorUserId,
      actorName,
      forceOverwrite: false,
      authorizationReason: null,
      conflictsDetected: conflicts.length,
      revertedCount: 0,
      failedCount: checkErrors.length,
      skippedCount: originalValues.length,
      outcome: "conflict_blocked",
    };
    return {
      status: "conflict_blocked",
      reverted: 0,
      total: originalValues.length,
      conflicts,
      errors: checkErrors,
      audit,
    };
  }

  // Step 2: Revert ONLY writable 'price' field (never read-only 'cost')
  let reverted = 0;
  const errors = [...checkErrors];

  for (let i = 0; i < originalValues.length; i += effectiveConcurrency) {
    const batch = originalValues.slice(i, i + effectiveConcurrency);
    const settled = await Promise.allSettled(
      batch.map(async (item) => {
        await stApi.updateService(item.serviceId, {
          price: item.originalPrice,
        });
        return item.serviceId;
      }),
    );

    for (let idx = 0; idx < settled.length; idx++) {
      const res = settled[idx];
      if (res.status === "fulfilled") {
        reverted++;
      } else {
        errors.push(`Failed to revert service ${batch[idx].serviceId}: ${res.reason?.message || "Unknown error"}`);
      }
    }
  }

  const outcome: "reverted" | "partial_revert" =
    reverted === originalValues.length && errors.length === 0 ? "reverted" : "partial_revert";

  const audit: RevertAuditRecord = {
    timestamp: new Date().toISOString(),
    actorUserId,
    actorName,
    forceOverwrite,
    authorizationReason: authorizationReason ?? null,
    conflictsDetected: conflicts.length,
    revertedCount: reverted,
    failedCount: originalValues.length - reverted,
    skippedCount: 0,
    outcome,
  };

  return {
    status: outcome,
    reverted,
    total: originalValues.length,
    conflicts,
    errors,
    audit,
  };
}
