import { randomUUID } from "node:crypto";
import { storage } from "./storage";
import {
  authorizeExecution,
  auditRefusal,
  readExecutionSnapshot,
  refuse,
  type ExecutionRefusal,
  type ExecutionSnapshot,
  type ValidationStage,
} from "./pushAuthorization";
import {
  ServiceTitanAPI,
  ServiceTitanMetricsCollector,
  type ServiceTitanAPIOptions,
} from "./servicetitan";
import { pushProgressEmitter, emitProgress } from "./pushProgress";
import {
  pushQueue,
  DEFAULT_LEASE_DURATION_MS,
  type ClaimedPushJob,
} from "./pushQueue";
import type { PushHistory, ServiceTitanTenant, Tenant } from "@shared/schema";
import {
  PRICING_FORMULA_VERSION,
  calculateSystemPrice,
  calculateRepairPrice,
  resolveJobFormulaVersionPolicies,
  assertSafeExternalWritePrice,
  type SystemCalculationMode,
  type RepairCalculationMode,
  type AdditionalCostPolicy,
  type FinancingRecoveryPolicy,
  type FinancingReportingPolicy,
} from "@shared/pricing";
import { sendPushCompleteNotification } from "./email";
import {
  acquireExternalTenantReservation,
  renewExternalTenantReservation,
  isExternalTenantAwaitingReconciliation,
  markExternalTenantReservationAmbiguous,
  releaseExternalTenantReservation,
} from "./externalTenantLock";

export const MIN_UPDATE_CONCURRENCY = 1;
export const MAX_UPDATE_CONCURRENCY = 50;
export const DEFAULT_UPDATE_CONCURRENCY = 20;

export function resolveUpdateConcurrency(requested?: number): number {
  const envRaw = process.env.PUSH_UPDATE_CONCURRENCY;
  const envVal = envRaw ? Number.parseInt(envRaw, 10) : NaN;
  const candidate =
    typeof requested === "number" && Number.isFinite(requested)
      ? Math.round(requested)
      : Number.isFinite(envVal)
      ? envVal
      : DEFAULT_UPDATE_CONCURRENCY;
  return Math.max(MIN_UPDATE_CONCURRENCY, Math.min(MAX_UPDATE_CONCURRENCY, candidate));
}

export interface PersistedJobParams {
  formulaVersion?: string;
  workflowType?: "update_system" | "update_repair";
  calculationMode?: "me" | "gm" | "markup";
  targetMePercent?: number;
  targetGmPercent?: number;
  materialMarkupPercent?: number;
  resolvedTechRate?: number;
  highestTechRate?: number;
  laborMode?: string;
  laborHourlyRate?: number;
  laborPercent?: number;
  numTechs?: number;
  laborBurdenPercent?: number;
  commissionPercent?: number;
  commissionBurdenPercent?: number;
  financingFeePercent?: number;
  salesTaxPercent?: number;
  roundUp?: boolean;
  skipZeroEquipment?: boolean;
  zeroEquipmentSetZeroPrice?: boolean;
  skipNoMaterials?: boolean;
  afterHours?: boolean;
  afterHoursPricingMultiplier?: number;
  afterHoursTechPayMultiplier?: number;
  compensationSource?: string;
  additionalCostPolicy?: AdditionalCostPolicy;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
  concurrency?: number;
  adaptiveConcurrency?: boolean;
}

export interface OriginalServiceValue {
  serviceId: number;
  serviceName: string;
  originalPrice: number;
  originalCost: number;
  newPrice: number;
  updatedAt: string;
}

export interface PushMetrics {
  queueWaitDurationMs: number;
  totalExecutionDurationMs: number;
  serviceCatalogDurationMs: number;
  materialCatalogDurationMs: number;
  equipmentCatalogDurationMs: number;
  calculationDurationMs: number;
  updateDurationMs: number;
  apiRequestsByOperation: Record<string, number>;
  retryCount: number;
  rateLimitCount: number;
  tokenRefreshCount: number;
  configuredConcurrency: number;
  effectiveConcurrency: number;
  adaptiveAdjustments: number;
  successfulUpdatesPerSec: number;
  processedCount: number;
  updatedCount: number;
  skippedCount: number;
  failedCount: number;
  /** Updates ServiceTitan refused. The rest of failedCount was held back before sending. */
  rejectedCount: number;
  ambiguousCount: number;
  cancelledCount: number;
  totalCatalogServices: number;
  matchedServices: number;
  unverifiableCategoryCount: number;
}

export interface PushExecutionHooks {
  apiOptions?: Omit<ServiceTitanAPIOptions, "metrics" | "signal">;
  queueWaitDurationMs?: number;
  checkCancelled?: () => Promise<boolean>;
  /** Asked before the first and every later write batch. False sends nothing further. */
  authorizeWrites?: () => Promise<boolean>;
  onBatchPersist?: (snapshot: {
    processedCount: number;
    updatedCount: number;
    skippedCount: number;
    errorCount: number;
    ambiguousCount: number;
    originalValues: string | null;
    errorMessages: string | null;
  }) => Promise<void>;
}

export interface PushParams {
  tenantId: number;
  historyId: number;
  categoryIds: number[];
  calculationMode?: "me" | "gm";
  targetMePercent: number;
  targetGmPercent?: number;
  roundUp: boolean;
  salesTaxPercent: number;
  laborMode: string;
  laborPercent: number;
  laborHourlyRate: number;
  numTechs?: number;
  laborBurdenPercent: number;
  commissionPercent: number;
  commissionBurdenPercent: number;
  financingFeePercent: number;
  skipZeroEquipment?: boolean;
  zeroEquipmentSetZeroPrice?: boolean;
  highestTechRate?: number;
  formulaVersion?: string;
  additionalCostPolicy?: AdditionalCostPolicy;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
  concurrency?: number;
  adaptiveConcurrency?: boolean;
}

export interface RepairPushParams {
  tenantId: number;
  historyId: number;
  categoryIds: number[];
  calculationMode?: "markup" | "gm";
  materialMarkupPercent: number;
  targetGmPercent?: number;
  highestTechRate?: number;
  salesTaxPercent: number;
  laborMode: string;
  laborHourlyRate: number;
  numTechs?: number;
  laborBurdenPercent: number;
  commissionPercent: number;
  commissionBurdenPercent: number;
  financingFeePercent: number;
  roundUp: boolean;
  skipNoMaterials?: boolean;
  afterHours?: boolean;
  afterHoursPricingMultiplier?: number;
  afterHoursTechPayMultiplier?: number;
  formulaVersion?: string;
  additionalCostPolicy?: AdditionalCostPolicy;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
  concurrency?: number;
  adaptiveConcurrency?: boolean;
}

export interface PushResult {
  processed: number;
  updated: number;
  skipped: number;
  failed: number;
  rejected: number;
  ambiguous: number;
  cancelledCount: number;
  errors: string[];
  cancelled?: boolean;
  originalValues: string | null;
  metrics: PushMetrics;
}

/**
 * Expand selected category IDs to include all active descendant subcategories
 * using the fetched category hierarchy. Prevents missing nested services while
 * strictly constraining updates to selected branches.
 */
export function expandCategorySelection(
  selectedCategoryIds: number[],
  allCategories: Array<{ id: number; parentId?: number | null }>,
): Set<number> {
  const expanded = new Set<number>(selectedCategoryIds);
  const childrenByParent = new Map<number, number[]>();

  for (const cat of allCategories) {
    if (typeof cat.parentId === "number") {
      const list = childrenByParent.get(cat.parentId);
      if (list) list.push(cat.id);
      else childrenByParent.set(cat.parentId, [cat.id]);
    }
  }

  const queue = [...selectedCategoryIds];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current);
    if (!children) continue;
    for (const childId of children) {
      if (!expanded.has(childId)) {
        expanded.add(childId);
        queue.push(childId);
      }
    }
  }

  return expanded;
}

/**
 * Filter a single-pass service catalog locally with strict category membership
 * validation and service ID deduplication.
 * - Excludes services whose category membership cannot be established.
 * - Excludes services outside the expanded selected category set.
 * - Deduplicates by ServiceTitan service ID.
 */
export function filterCatalogServicesLocally<T extends {
  id: number;
  categoryId?: number;
  categories?: Array<{ id?: number }>;
}>(
  fetchedServices: T[],
  expandedCategorySet: Set<number>,
): { matched: T[]; unverifiableCount: number } {
  const matched: T[] = [];
  const seenServiceIds = new Set<number>();
  let unverifiableCount = 0;

  for (const service of fetchedServices) {
    if (seenServiceIds.has(service.id)) {
      continue;
    }

    const serviceCategoryIds = new Set<number>();
    if (typeof service.categoryId === "number") {
      serviceCategoryIds.add(service.categoryId);
    }
    if (Array.isArray(service.categories)) {
      for (const category of service.categories) {
        if (typeof category?.id === "number") {
          serviceCategoryIds.add(category.id);
        }
      }
    }

    if (serviceCategoryIds.size === 0) {
      unverifiableCount++;
      continue;
    }

    let inSelected = false;
    for (const id of serviceCategoryIds) {
      if (expandedCategorySet.has(id)) {
        inSelected = true;
        break;
      }
    }
    if (!inSelected) {
      continue;
    }

    seenServiceIds.add(service.id);
    matched.push(service);
  }

  return { matched, unverifiableCount };
}

function buildCostMaps(allMaterials: any[], allEquipment: any[]) {
  // Use primaryVendor.primarySubAccount.cost when available — matches ServiceTitan UI "Cost"
  const effectiveMaterialCost = (mat: any): number => {
    const subCost = mat.primaryVendor?.primarySubAccount?.cost;
    if (typeof subCost === "number" && subCost > 0) return subCost;
    return mat.cost || 0;
  };

  const materialCostMap = new Map<number, number>();
  for (const mat of allMaterials) {
    materialCostMap.set(mat.id, effectiveMaterialCost(mat));
  }

  const equipmentCostMap = new Map<number, number>();
  const equipmentMaterialsMap = new Map<number, Array<{ skuId: number; qty: number }>>();
  for (const equip of allEquipment) {
    equipmentCostMap.set(equip.id, equip.cost || 0);
    const linkedMats: Array<{ skuId: number; qty: number }> = [];
    if (equip.equipmentMaterials && equip.equipmentMaterials.length > 0) {
      for (const em of equip.equipmentMaterials) {
        linkedMats.push({ skuId: em.skuId, qty: em.quantity || 1 });
      }
    } else if (equip.materials && equip.materials.length > 0) {
      for (const em of equip.materials) {
        linkedMats.push({ skuId: em.id, qty: em.quantity || 1 });
      }
    }
    if (linkedMats.length > 0) {
      equipmentMaterialsMap.set(equip.id, linkedMats);
    }
  }

  return { materialCostMap, equipmentCostMap, equipmentMaterialsMap };
}

async function fetchCatalogSinglePass(
  stApi: ServiceTitanAPI,
  tenantId: number,
  categoryIds: number[],
  logPrefix: string,
): Promise<{
  allServices: any[];
  totalCatalogServices: number;
  unverifiableCount: number;
  serviceCatalogDurationMs: number;
}> {
  const servicesStart = Date.now();
  let expandedCategorySet = new Set<number>(categoryIds);

  try {
    const allCats = await stApi.getCategories();
    expandedCategorySet = expandCategorySelection(categoryIds, allCats);
  } catch (err: any) {
    console.log(`[${logPrefix}] Warning: Could not fetch category tree for descendant expansion: ${err.message}`);
  }

  // ServiceTitan's /pricebook/v2/.../services endpoint ignores categoryId query filters
  // and returns the full tenant catalog on every call. Fetch once and filter locally.
  const fetchedServices = await stApi.getServices(undefined, (page, count) => {
    emitProgress(
      tenantId,
      "services",
      `Loading services catalog (page ${page}, ${count} loaded)...`,
      Math.min(page * 5, 95),
      100,
    );
  });

  const { matched: allServices, unverifiableCount } = filterCatalogServicesLocally(
    fetchedServices,
    expandedCategorySet,
  );
  const serviceCatalogDurationMs = Date.now() - servicesStart;

  console.log(
    `[${logPrefix}] Single-pass catalog fetched in ${serviceCatalogDurationMs}ms: ${allServices.length} matched across ${categoryIds.length} selected (${expandedCategorySet.size} with descendants) from ${fetchedServices.length} total (${unverifiableCount} lacked category metadata)`,
  );
  emitProgress(
    tenantId,
    "services",
    `Matched ${allServices.length} services across ${categoryIds.length} selected categories`,
    100,
    100,
  );

  return {
    allServices,
    totalCatalogServices: fetchedServices.length,
    unverifiableCount,
    serviceCatalogDurationMs,
  };
}

interface PendingPriceUpdate {
  service: any;
  roundedPrice: number;
  currentPrice: number;
  currentCost: number;
}

async function executeUpdatesWithAdaptiveConcurrency(params: {
  stApi: ServiceTitanAPI;
  metricsCollector: ServiceTitanMetricsCollector;
  tenantId: number;
  pendingUpdates: PendingPriceUpdate[];
  configuredConcurrency: number;
  adaptiveConcurrency: boolean;
  results: PushResult;
  originalValues: OriginalServiceValue[];
  checkCancelled: () => Promise<boolean>;
  hooks?: PushExecutionHooks;
}): Promise<{ wasCancelled: boolean; updateDurationMs: number; effectiveConcurrency: number; adaptiveAdjustments: number }> {
  const {
    stApi,
    metricsCollector,
    tenantId,
    pendingUpdates,
    configuredConcurrency,
    adaptiveConcurrency,
    results,
    originalValues,
    checkCancelled,
    hooks,
  } = params;

  const updateStart = Date.now();
  let currentConcurrency = configuredConcurrency;
  const adaptiveFloor = Math.min(configuredConcurrency, 5);
  let cleanStreak = 0;
  let adaptiveAdjustments = 0;
  let totalBatchConcurrencySum = 0;
  let batchCount = 0;
  let wasCancelled = false;

  pushProgressEmitter.startPhase(tenantId, "updating");
  emitProgress(
    tenantId,
    "updating",
    `Updating ${pendingUpdates.length} services (${currentConcurrency} at a time)...`,
    0,
    pendingUpdates.length,
  );

  let cursor = 0;
  let notSent = 0;
  while (cursor < pendingUpdates.length) {
    if (await checkCancelled()) {
      wasCancelled = true;
      results.cancelledCount = pendingUpdates.length - cursor;
      break;
    }

    // Nothing more is scheduled once any outcome is unknown.
    if (results.ambiguous > 0) {
      results.cancelledCount = pendingUpdates.length - cursor;
      break;
    }

    if (hooks?.authorizeWrites && !(await hooks.authorizeWrites())) {
      wasCancelled = true;
      results.cancelledCount = pendingUpdates.length - cursor;
      break;
    }

    const batchSize = currentConcurrency;
    const batch = pendingUpdates.slice(cursor, cursor + batchSize);
    cursor += batch.length;
    batchCount++;
    totalBatchConcurrencySum += batch.length;

    const rateLimitsBefore = metricsCollector.rateLimitCount;

    const batchResults = await Promise.allSettled(
      batch.map(async (update) => {
        // Only write authorized writable 'price' field; never write read-only 'cost'.
        // Retries are handled strictly inside ServiceTitanAPI.request() (no nested retry).
        await stApi.updateService(update.service.id, {
          price: update.roundedPrice,
        });
        const originalEntry: OriginalServiceValue = {
          serviceId: update.service.id,
          serviceName: update.service.name ?? update.service.displayName ?? "",
          originalPrice: update.currentPrice,
          originalCost: update.currentCost,
          newPrice: update.roundedPrice,
          updatedAt: new Date().toISOString(),
        };
        return { originalEntry, update };
      }),
    );

    let batchErrors = 0;
    for (let idx = 0; idx < batchResults.length; idx++) {
      const result = batchResults[idx];
      const item = batch[idx];
      if (result.status === "fulfilled") {
        results.updated++;
        originalValues.push(result.value.originalEntry);
      } else {
        const reason: any = result.reason;
        if (reason?.writeOutcome === "not_dispatched") {
          notSent++;
          // A stop is explained once for the whole push; anything else that kept one update back is listed.
          if (!reason.stoppedBeforeSend) results.errors.push(`Not sent for service ${item.service.id}: ${reason.message}`);
          continue;
        }
        batchErrors++;
        if (reason?.writeOutcome !== "rejected") {
          results.ambiguous++;
          // The only record of what this price was: unknown updates are not in the confirmed originals.
          results.errors.push(
            `Ambiguous update outcome for service ${item.service.id} (${item.service.name ?? item.service.displayName ?? ""}): price before $${Number(item.currentPrice).toFixed(2)}, price sent $${item.roundedPrice.toFixed(2)}. ${
              typeof reason?.status === "number" ? `ServiceTitan answered HTTP ${reason.status}.` : "ServiceTitan did not confirm the change."}`,
          );
        } else {
          results.failed++;
          results.rejected++;
          results.errors.push(
            `Failed to update service ${item.service.id}: ${result.reason?.message || "Unknown error"}`,
          );
        }
      }
    }

    const newRateLimits = metricsCollector.rateLimitCount - rateLimitsBefore;
    if (adaptiveConcurrency) {
      if (newRateLimits > 0) {
        const nextConcurrency = Math.max(adaptiveFloor, Math.floor(currentConcurrency / 2));
        if (nextConcurrency !== currentConcurrency) {
          currentConcurrency = nextConcurrency;
          adaptiveAdjustments++;
        }
        cleanStreak = 0;
      } else if (batchErrors === 0) {
        cleanStreak++;
        if (cleanStreak >= 3 && currentConcurrency < configuredConcurrency) {
          currentConcurrency = Math.min(configuredConcurrency, currentConcurrency + 2);
          adaptiveAdjustments++;
          cleanStreak = 0;
        }
      } else {
        cleanStreak = 0;
      }
    }

    if (hooks?.onBatchPersist) {
      await hooks.onBatchPersist({
        processedCount: results.processed,
        updatedCount: results.updated,
        skippedCount: results.skipped,
        errorCount: results.errors.length,
        ambiguousCount: results.ambiguous,
        originalValues: originalValues.length > 0 ? JSON.stringify(originalValues) : null,
        errorMessages: results.errors.length > 0 ? JSON.stringify(results.errors) : null,
      });
    }

    emitProgress(
      tenantId,
      "updating",
      `Updated ${cursor} of ${pendingUpdates.length} services...`,
      cursor,
      pendingUpdates.length,
    );
  }

  results.cancelledCount += notSent;
  const updateDurationMs = Date.now() - updateStart;
  const effectiveConcurrency =
    batchCount > 0 ? Number((totalBatchConcurrencySum / batchCount).toFixed(2)) : configuredConcurrency;

  return { wasCancelled, updateDurationMs, effectiveConcurrency, adaptiveAdjustments };
}

/** The last progress message of a push. Anything unconfirmed or unsent is never described as success. */
function reportEnd(tenantId: number, results: PushResult, totalServices: number, skipped: string) {
  if (results.ambiguous > 0) {
    emitProgress(tenantId, "cancelled",
      `Stopped with uncertain changes. Confirmed ${results.updated}, unknown ${results.ambiguous}. Check the unknown services in ServiceTitan.`,
      results.updated, totalServices);
  } else if (results.cancelled) {
    emitProgress(tenantId, "cancelled", `Push cancelled. Updated ${results.updated} services before stopping.`, results.updated, totalServices);
  } else if (results.cancelledCount > 0) {
    emitProgress(tenantId, "cancelled", `Push stopped. Updated ${results.updated} services; ${results.cancelledCount} updates were not sent.`, results.updated, totalServices);
  } else {
    emitProgress(tenantId, "complete",
      results.errors.length > 0
        ? `Completed with ${results.errors.length} errors. Updated ${results.updated} of ${results.processed} services ${skipped}.`
        : `Successfully updated ${results.updated} of ${results.processed} services ${skipped}.`,
      results.updated, results.processed);
  }
}

function finalizeMetrics(input: {
  queueWaitDurationMs: number;
  totalExecutionDurationMs: number;
  serviceCatalogDurationMs: number;
  materialCatalogDurationMs: number;
  equipmentCatalogDurationMs: number;
  calculationDurationMs: number;
  updateDurationMs: number;
  metricsCollector: ServiceTitanMetricsCollector;
  configuredConcurrency: number;
  effectiveConcurrency: number;
  adaptiveAdjustments: number;
  results: PushResult;
  totalCatalogServices: number;
  matchedServices: number;
  unverifiableCategoryCount: number;
}): PushMetrics {
  const apiSnapshot = input.metricsCollector.snapshot();
  const totalSec = Math.max(input.totalExecutionDurationMs / 1000, 0.001);
  return {
    queueWaitDurationMs: input.queueWaitDurationMs,
    totalExecutionDurationMs: input.totalExecutionDurationMs,
    serviceCatalogDurationMs: input.serviceCatalogDurationMs,
    materialCatalogDurationMs: input.materialCatalogDurationMs,
    equipmentCatalogDurationMs: input.equipmentCatalogDurationMs,
    calculationDurationMs: input.calculationDurationMs,
    updateDurationMs: input.updateDurationMs,
    apiRequestsByOperation: apiSnapshot.apiRequestsByOperation,
    retryCount: apiSnapshot.retryCount,
    rateLimitCount: apiSnapshot.rateLimitCount,
    tokenRefreshCount: apiSnapshot.tokenRefreshCount,
    configuredConcurrency: input.configuredConcurrency,
    effectiveConcurrency: input.effectiveConcurrency,
    adaptiveAdjustments: input.adaptiveAdjustments,
    successfulUpdatesPerSec: Number((input.results.updated / totalSec).toFixed(2)),
    processedCount: input.results.processed,
    updatedCount: input.results.updated,
    skippedCount: input.results.skipped,
    failedCount: input.results.failed,
    rejectedCount: input.results.rejected,
    ambiguousCount: input.results.ambiguous,
    cancelledCount: input.results.cancelledCount,
    totalCatalogServices: input.totalCatalogServices,
    matchedServices: input.matchedServices,
    unverifiableCategoryCount: input.unverifiableCategoryCount,
  };
}

export async function processPush(
  params: PushParams,
  tenant: Tenant,
  hooks?: PushExecutionHooks,
): Promise<PushResult> {
  const {
    tenantId,
    historyId,
    categoryIds,
    calculationMode = "me",
    targetMePercent,
    targetGmPercent,
    roundUp,
    salesTaxPercent,
    laborMode,
    laborPercent,
    laborHourlyRate,
    numTechs = 1,
    laborBurdenPercent,
    commissionPercent,
    commissionBurdenPercent,
    financingFeePercent,
    skipZeroEquipment = false,
    zeroEquipmentSetZeroPrice = false,
    concurrency,
    adaptiveConcurrency = true,
  } = params;

  const configuredConcurrency = resolveUpdateConcurrency(concurrency);
  const execStart = Date.now();
  const queueWaitDurationMs = hooks?.queueWaitDurationMs ?? 0;
  const metricsCollector = new ServiceTitanMetricsCollector();

  const salesTaxRate = salesTaxPercent / 100;
  const laborPercentRate = laborPercent / 100;
  const laborBurdenRate = laborBurdenPercent / 100;
  const commissionRate = commissionPercent / 100;
  const commissionBurdenRate = commissionBurdenPercent / 100;
  const financingRate = financingFeePercent / 100;

  console.log(
    `[Push] Starting push for tenant ${tenantId} (history ${historyId}), categories: [${categoryIds.join(", ")}], targetMePercent: ${targetMePercent}%, roundUp: ${roundUp}, concurrency: ${configuredConcurrency}`,
  );

  pushProgressEmitter.startPush(tenantId);
  pushProgressEmitter.startPhase(tenantId, "services");
  emitProgress(tenantId, "services", "Starting push...", 0, 100);

  const stApi = new ServiceTitanAPI(tenant, {
    ...(hooks?.apiOptions ?? {}),
    stopAfterUnknownWrite: true,
    metrics: metricsCollector,
  });

  const checkCancelled = async (): Promise<boolean> => {
    if (pushProgressEmitter.isCancelled(tenantId)) return true;
    if (hooks?.checkCancelled) return hooks.checkCancelled();
    return false;
  };

  const results: PushResult = {
    processed: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    rejected: 0,
    ambiguous: 0,
    cancelledCount: 0,
    errors: [],
    originalValues: null,
    metrics: {} as PushMetrics,
  };

  let serviceCatalogDurationMs = 0;
  let materialCatalogDurationMs = 0;
  let equipmentCatalogDurationMs = 0;
  let calculationDurationMs = 0;
  let updateDurationMs = 0;
  let totalCatalogServices = 0;
  let matchedServices = 0;
  let unverifiableCategoryCount = 0;
  let effectiveConcurrency = configuredConcurrency;
  let adaptiveAdjustments = 0;

  try {
    emitProgress(tenantId, "services", "Loading services catalog...", 0, 100);

    const catalogRes = await fetchCatalogSinglePass(stApi, tenantId, categoryIds, "Push");
    const allServices = catalogRes.allServices;
    serviceCatalogDurationMs = catalogRes.serviceCatalogDurationMs;
    totalCatalogServices = catalogRes.totalCatalogServices;
    matchedServices = allServices.length;
    unverifiableCategoryCount = catalogRes.unverifiableCount;

    if (allServices.length === 0) {
      emitProgress(tenantId, "complete", "No services found in selected categories", 0, 0);
      results.metrics = finalizeMetrics({
        queueWaitDurationMs,
        totalExecutionDurationMs: Date.now() - execStart,
        serviceCatalogDurationMs,
        materialCatalogDurationMs,
        equipmentCatalogDurationMs,
        calculationDurationMs,
        updateDurationMs,
        metricsCollector,
        configuredConcurrency,
        effectiveConcurrency,
        adaptiveAdjustments,
        results,
        totalCatalogServices,
        matchedServices,
        unverifiableCategoryCount,
      });
      return results;
    }

    pushProgressEmitter.startPhase(tenantId, "materials");
    emitProgress(tenantId, "materials", "Loading materials catalog...", 0, 100);
    const materialsStart = Date.now();
    const allMaterials = await stApi.getMaterials((page) => {
      emitProgress(tenantId, "materials", `Loading materials catalog (page ${page})...`, Math.min(page * 10, 95), 100);
    });
    materialCatalogDurationMs = Date.now() - materialsStart;
    emitProgress(tenantId, "materials", `Loaded ${allMaterials.length} materials`, 100, 100);

    pushProgressEmitter.startPhase(tenantId, "equipment");
    emitProgress(tenantId, "equipment", "Loading equipment catalog...", 0, 100);
    const equipmentStart = Date.now();
    const allEquipment = await stApi.getEquipment((page) => {
      emitProgress(tenantId, "equipment", `Loading equipment catalog (page ${page})...`, Math.min(page * 10, 95), 100);
    });
    equipmentCatalogDurationMs = Date.now() - equipmentStart;
    emitProgress(tenantId, "equipment", `Loaded ${allEquipment.length} equipment`, 100, 100);

    const { materialCostMap, equipmentCostMap, equipmentMaterialsMap } = buildCostMaps(allMaterials, allEquipment);

    const calcStart = Date.now();
    const totalServices = allServices.length;
    pushProgressEmitter.startPhase(tenantId, "updating");
    emitProgress(tenantId, "updating", `Processing ${totalServices} services...`, 0, totalServices);

    const originalValues: OriginalServiceValue[] = [];
    let wasCancelled = false;
    pushProgressEmitter.clearCancel(tenantId);

    const pendingUpdates: PendingPriceUpdate[] = [];

    for (const service of allServices) {
      if (results.processed % 50 === 0 && (await checkCancelled())) {
        wasCancelled = true;
        break;
      }

      results.processed++;

      if (results.processed % 100 === 0 || results.processed === totalServices) {
        emitProgress(
          tenantId,
          "updating",
          `Calculating ${results.processed} of ${totalServices} services...`,
          results.processed,
          totalServices,
        );
      }

      let materialsCost = 0;
      let equipmentCost = 0;

      if (service.serviceMaterials && service.serviceMaterials.length > 0) {
        for (const mat of service.serviceMaterials) {
          const cost = materialCostMap.get(mat.skuId) || 0;
          materialsCost += cost * (mat.quantity || 1);
        }
      }

      if (service.serviceEquipment && service.serviceEquipment.length > 0) {
        for (const equip of service.serviceEquipment) {
          const equipQty = equip.quantity || 1;
          const cost = equipmentCostMap.get(equip.skuId) || 0;
          equipmentCost += cost * equipQty;

          const equipLinkedMats = equipmentMaterialsMap.get(equip.skuId);
          if (equipLinkedMats && equipLinkedMats.length > 0) {
            for (const linkedMat of equipLinkedMats) {
              const matCost = materialCostMap.get(linkedMat.skuId) || 0;
              materialsCost += matCost * linkedMat.qty * equipQty;
            }
          }
        }
      }

      const rawMeCost = materialsCost + equipmentCost;

      if (skipZeroEquipment && equipmentCost === 0) {
        if (zeroEquipmentSetZeroPrice) {
          const currentPrice = service.price || 0;
          const currentCost = service.cost || 0;
          if (currentPrice !== 0) {
            pendingUpdates.push({ service, roundedPrice: 0, currentPrice, currentCost });
          }
        } else {
          results.skipped++;
        }
        continue;
      }

      const calc = calculateSystemPrice({
        formulaVersion: params.formulaVersion,
        calculationMode,
        materialsCost,
        equipmentCost,
        targetMePercent,
        targetGmPercent: targetGmPercent ?? targetMePercent,
        salesTaxPercent,
        laborMode,
        laborHours: service.hours || 0,
        laborHourlyRate,
        highestTechRate: params.highestTechRate,
        numTechs,
        laborPercent,
        laborBurdenPercent,
        commissionPercent,
        commissionBurdenPercent,
        financingFeePercent,
        additionalCostPolicy: params.additionalCostPolicy,
        financingRecoveryPolicy: params.financingRecoveryPolicy,
        financingReportingPolicy: params.financingReportingPolicy,
        roundUp,
      });

      const safety = assertSafeExternalWritePrice({
        price: calc.price,
        roundedPrice: calc.roundedPrice,
        denominator: calc.denominator,
        rawCost: rawMeCost,
      });
      if (!safety.safe) {
        results.failed++;
        results.errors.push(`Service ${service.id}: ${safety.reason}`);
        continue;
      }

      const roundedPrice = calc.roundedPrice;
      const roundedCost = calc.roundedEstimatedLabor;

      const currentPrice = service.price || 0;
      const currentCost = service.cost || 0;
      const priceChanged = Math.abs(roundedPrice - currentPrice) > 0.01;
      const costChanged = Math.abs(roundedCost - currentCost) > 0.01;

      if (priceChanged || costChanged) {
        pendingUpdates.push({ service, roundedPrice, currentPrice, currentCost });
      }
    }

    calculationDurationMs = Date.now() - calcStart;

    if (wasCancelled) {
      pushProgressEmitter.clearCancel(tenantId);
      emitProgress(tenantId, "cancelled", "Push cancelled during calculation. No services were updated.", 0, totalServices);
      results.cancelled = true;
      results.cancelledCount = totalServices - results.processed;
      results.metrics = finalizeMetrics({
        queueWaitDurationMs,
        totalExecutionDurationMs: Date.now() - execStart,
        serviceCatalogDurationMs,
        materialCatalogDurationMs,
        equipmentCatalogDurationMs,
        calculationDurationMs,
        updateDurationMs,
        metricsCollector,
        configuredConcurrency,
        effectiveConcurrency,
        adaptiveAdjustments,
        results,
        totalCatalogServices,
        matchedServices,
        unverifiableCategoryCount,
      });
      return results;
    }

    const updateOutcome = await executeUpdatesWithAdaptiveConcurrency({
      stApi,
      metricsCollector,
      tenantId,
      pendingUpdates,
      configuredConcurrency,
      adaptiveConcurrency,
      results,
      originalValues,
      checkCancelled,
      hooks,
    });

    wasCancelled = updateOutcome.wasCancelled;
    updateDurationMs = updateOutcome.updateDurationMs;
    effectiveConcurrency = updateOutcome.effectiveConcurrency;
    adaptiveAdjustments = updateOutcome.adaptiveAdjustments;

    pushProgressEmitter.clearCancel(tenantId);
    results.originalValues = originalValues.length > 0 ? JSON.stringify(originalValues) : null;

    results.cancelled = wasCancelled || undefined;
    reportEnd(tenantId, results, totalServices, "(" + results.skipped + " skipped - no M&E)");

    results.metrics = finalizeMetrics({
      queueWaitDurationMs,
      totalExecutionDurationMs: Date.now() - execStart,
      serviceCatalogDurationMs,
      materialCatalogDurationMs,
      equipmentCatalogDurationMs,
      calculationDurationMs,
      updateDurationMs,
      metricsCollector,
      configuredConcurrency,
      effectiveConcurrency,
      adaptiveAdjustments,
      results,
      totalCatalogServices,
      matchedServices,
      unverifiableCategoryCount,
    });

    return results;
  } catch (err: any) {
    emitProgress(tenantId, "error", `Push failed: ${err.message}`, 0, 0);
    throw err;
  }
}

// ─── Repair Push ──────────────────────────────────────────────────────────────

export async function processRepairPush(
  params: RepairPushParams,
  tenant: Tenant,
  hooks?: PushExecutionHooks,
): Promise<PushResult> {
  const {
    tenantId,
    historyId,
    categoryIds,
    calculationMode = "markup",
    materialMarkupPercent,
    targetGmPercent,
    highestTechRate,
    salesTaxPercent,
    laborMode,
    laborHourlyRate: baseLaborHourlyRate,
    numTechs = 1,
    laborBurdenPercent,
    commissionPercent,
    financingFeePercent,
    roundUp,
    skipNoMaterials = false,
    afterHours = false,
    afterHoursPricingMultiplier = 1,
    concurrency,
    adaptiveConcurrency = true,
  } = params;

  const configuredConcurrency = resolveUpdateConcurrency(concurrency);
  const execStart = Date.now();
  const queueWaitDurationMs = hooks?.queueWaitDurationMs ?? 0;
  const metricsCollector = new ServiceTitanMetricsCollector();

  const laborHourlyRate = afterHours ? baseLaborHourlyRate * 1.5 : baseLaborHourlyRate;
  const markupRate = materialMarkupPercent / 100;
  const taxRate = salesTaxPercent / 100;
  const burdenRate = laborBurdenPercent / 100;
  const commissionRate = commissionPercent / 100;
  const financingRate = financingFeePercent / 100;

  console.log(
    `[RepairPush] Starting for tenant ${tenantId} (history ${historyId}), markup: ${materialMarkupPercent}%, laborMode: ${laborMode}, skipNoMaterials: ${skipNoMaterials}, concurrency: ${configuredConcurrency}`,
  );

  pushProgressEmitter.startPush(tenantId);
  pushProgressEmitter.startPhase(tenantId, "services");
  emitProgress(tenantId, "services", "Starting repair push...", 0, 100);

  const stApi = new ServiceTitanAPI(tenant, {
    ...(hooks?.apiOptions ?? {}),
    stopAfterUnknownWrite: true,
    metrics: metricsCollector,
  });

  const checkCancelled = async (): Promise<boolean> => {
    if (pushProgressEmitter.isCancelled(tenantId)) return true;
    if (hooks?.checkCancelled) return hooks.checkCancelled();
    return false;
  };

  const results: PushResult = {
    processed: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    rejected: 0,
    ambiguous: 0,
    cancelledCount: 0,
    errors: [],
    originalValues: null,
    metrics: {} as PushMetrics,
  };

  let serviceCatalogDurationMs = 0;
  let materialCatalogDurationMs = 0;
  let equipmentCatalogDurationMs = 0;
  let calculationDurationMs = 0;
  let updateDurationMs = 0;
  let totalCatalogServices = 0;
  let matchedServices = 0;
  let unverifiableCategoryCount = 0;
  let effectiveConcurrency = configuredConcurrency;
  let adaptiveAdjustments = 0;

  try {
    emitProgress(tenantId, "services", "Loading services catalog...", 0, 100);

    const catalogRes = await fetchCatalogSinglePass(stApi, tenantId, categoryIds, "RepairPush");
    const allServices = catalogRes.allServices;
    serviceCatalogDurationMs = catalogRes.serviceCatalogDurationMs;
    totalCatalogServices = catalogRes.totalCatalogServices;
    matchedServices = allServices.length;
    unverifiableCategoryCount = catalogRes.unverifiableCount;

    if (allServices.length === 0) {
      emitProgress(tenantId, "complete", "No services found in selected categories", 0, 0);
      results.metrics = finalizeMetrics({
        queueWaitDurationMs,
        totalExecutionDurationMs: Date.now() - execStart,
        serviceCatalogDurationMs,
        materialCatalogDurationMs,
        equipmentCatalogDurationMs,
        calculationDurationMs,
        updateDurationMs,
        metricsCollector,
        configuredConcurrency,
        effectiveConcurrency,
        adaptiveAdjustments,
        results,
        totalCatalogServices,
        matchedServices,
        unverifiableCategoryCount,
      });
      return results;
    }

    pushProgressEmitter.startPhase(tenantId, "materials");
    emitProgress(tenantId, "materials", "Loading materials catalog...", 0, 100);
    const materialsStart = Date.now();
    const allMaterials = await stApi.getMaterials((page) => {
      emitProgress(tenantId, "materials", `Loading materials catalog (page ${page})...`, Math.min(page * 10, 95), 100);
    });
    materialCatalogDurationMs = Date.now() - materialsStart;
    emitProgress(tenantId, "materials", `Loaded ${allMaterials.length} materials`, 100, 100);

    pushProgressEmitter.startPhase(tenantId, "equipment");
    emitProgress(tenantId, "equipment", "Loading equipment catalog...", 0, 100);
    const equipmentStart = Date.now();
    const allEquipment = await stApi.getEquipment((page) => {
      emitProgress(tenantId, "equipment", `Loading equipment catalog (page ${page})...`, Math.min(page * 10, 95), 100);
    });
    equipmentCatalogDurationMs = Date.now() - equipmentStart;
    emitProgress(tenantId, "equipment", `Loaded ${allEquipment.length} equipment`, 100, 100);

    const { materialCostMap, equipmentCostMap, equipmentMaterialsMap } = buildCostMaps(allMaterials, allEquipment);

    const calcStart = Date.now();
    const totalServices = allServices.length;
    pushProgressEmitter.startPhase(tenantId, "updating");
    emitProgress(tenantId, "updating", `Processing ${totalServices} services...`, 0, totalServices);

    const originalValues: OriginalServiceValue[] = [];
    let wasCancelled = false;
    pushProgressEmitter.clearCancel(tenantId);

    const pendingUpdates: PendingPriceUpdate[] = [];

    for (const service of allServices) {
      if (results.processed % 50 === 0 && (await checkCancelled())) {
        wasCancelled = true;
        break;
      }

      results.processed++;

      if (results.processed % 100 === 0 || results.processed === totalServices) {
        emitProgress(
          tenantId,
          "updating",
          `Calculating ${results.processed} of ${totalServices} services...`,
          results.processed,
          totalServices,
        );
      }

      let materialsCost = 0;
      let equipmentCost = 0;

      if (service.serviceMaterials && service.serviceMaterials.length > 0) {
        for (const mat of service.serviceMaterials) {
          materialsCost += (materialCostMap.get(mat.skuId) || 0) * (mat.quantity || 1);
        }
      }

      if (service.serviceEquipment && service.serviceEquipment.length > 0) {
        for (const equip of service.serviceEquipment) {
          const equipQty = equip.quantity || 1;
          equipmentCost += (equipmentCostMap.get(equip.skuId) || 0) * equipQty;
          const equipLinkedMats = equipmentMaterialsMap.get(equip.skuId);
          if (equipLinkedMats) {
            for (const lm of equipLinkedMats) {
              materialsCost += (materialCostMap.get(lm.skuId) || 0) * lm.qty * equipQty;
            }
          }
        }
      }

      const rawParts = materialsCost + equipmentCost;

      if (skipNoMaterials && rawParts === 0) {
        results.skipped++;
        continue;
      }

      const calc = calculateRepairPrice({
        formulaVersion: params.formulaVersion,
        calculationMode,
        partsCost: rawParts,
        materialMarkupPercent,
        targetGmPercent: targetGmPercent ?? materialMarkupPercent,
        salesTaxPercent,
        laborMode,
        laborHours: service.hours || 0,
        laborHourlyRate: baseLaborHourlyRate,
        highestTechRate,
        numTechs,
        laborBurdenPercent,
        commissionPercent,
        financingFeePercent,
        afterHours,
        afterHoursPricingMultiplier,
        afterHoursTechPayMultiplier: params.afterHoursTechPayMultiplier,
        financingRecoveryPolicy: params.financingRecoveryPolicy,
        financingReportingPolicy: params.financingReportingPolicy,
        roundUp,
      });

      const safety = assertSafeExternalWritePrice({
        price: calc.price,
        roundedPrice: calc.roundedPrice,
        denominator: calc.denominator,
        rawCost: rawParts,
      });
      if (!safety.safe) {
        results.failed++;
        results.errors.push(`Service ${service.id}: ${safety.reason}`);
        continue;
      }

      const roundedPrice = calc.roundedPrice;

      const currentPrice = service.price || 0;
      if (Math.abs(roundedPrice - currentPrice) > 0.01) {
        pendingUpdates.push({ service, roundedPrice, currentPrice, currentCost: service.cost || 0 });
      }
    }

    calculationDurationMs = Date.now() - calcStart;

    if (wasCancelled) {
      pushProgressEmitter.clearCancel(tenantId);
      emitProgress(tenantId, "cancelled", "Push cancelled during calculation. No services were updated.", 0, totalServices);
      results.cancelled = true;
      results.cancelledCount = totalServices - results.processed;
      results.metrics = finalizeMetrics({
        queueWaitDurationMs,
        totalExecutionDurationMs: Date.now() - execStart,
        serviceCatalogDurationMs,
        materialCatalogDurationMs,
        equipmentCatalogDurationMs,
        calculationDurationMs,
        updateDurationMs,
        metricsCollector,
        configuredConcurrency,
        effectiveConcurrency,
        adaptiveAdjustments,
        results,
        totalCatalogServices,
        matchedServices,
        unverifiableCategoryCount,
      });
      return results;
    }

    const updateOutcome = await executeUpdatesWithAdaptiveConcurrency({
      stApi,
      metricsCollector,
      tenantId,
      pendingUpdates,
      configuredConcurrency,
      adaptiveConcurrency,
      results,
      originalValues,
      checkCancelled,
      hooks,
    });

    wasCancelled = updateOutcome.wasCancelled;
    updateDurationMs = updateOutcome.updateDurationMs;
    effectiveConcurrency = updateOutcome.effectiveConcurrency;
    adaptiveAdjustments = updateOutcome.adaptiveAdjustments;

    pushProgressEmitter.clearCancel(tenantId);
    results.originalValues = originalValues.length > 0 ? JSON.stringify(originalValues) : null;

    results.cancelled = wasCancelled || undefined;
    reportEnd(tenantId, results, totalServices, "(" + results.skipped + " skipped)");

    results.metrics = finalizeMetrics({
      queueWaitDurationMs,
      totalExecutionDurationMs: Date.now() - execStart,
      serviceCatalogDurationMs,
      materialCatalogDurationMs,
      equipmentCatalogDurationMs,
      calculationDurationMs,
      updateDurationMs,
      metricsCollector,
      configuredConcurrency,
      effectiveConcurrency,
      adaptiveAdjustments,
      results,
      totalCatalogServices,
      matchedServices,
      unverifiableCategoryCount,
    });

    return results;
  } catch (err: any) {
    emitProgress(tenantId, "error", `Repair push failed: ${err.message}`, 0, 0);
    throw err;
  }
}

// ─── Durable Queue Execution ──────────────────────────────────────────────────

async function failWithoutChanges(job: ClaimedPushJob, record: PushHistory, refusal: ExecutionRefusal, stage: ValidationStage): Promise<void> {
  if (!(await pushQueue.verifyLeaseOwnership(job.id, job.workerId, job.attemptCount))) return;
  const message = `Operation stopped before any changes. ${refusal.message} No changes were made in ServiceTitan. Review it and submit the push again.`;
  await auditRefusal("push.execution_refused", refusal, {
    stage, historyId: job.id, workspaceId: record.workspaceId, tenantRecordId: record.tenantId,
    userId: record.pushedByUserId, operation: record.pushType,
  });
  const recorded = await pushQueue.updateClaimed(job, {
    status: "failed",
    completedAt: new Date(),
    workerId: null,
    leaseExpiresAt: null,
    errorCount: 1,
    errorMessages: JSON.stringify([message]),
    metrics: JSON.stringify({ stopCode: refusal.code }),
  });
  // A superseded execution must not overwrite what the screen shows for a newer one.
  if (recorded) emitProgress(record.tenantId, "error", message, 0, 0);
}

export async function processClaimedPushJob(job: ClaimedPushJob): Promise<void> {
  const historyId = job.id;
  const historyItem = await storage.getPushHistoryItem(historyId);
  if (!historyItem) {
    console.log(`[PushQueue] Claimed history item ${historyId} not found`);
    return;
  }

  // Checked on claim (and so again whenever a job is reclaimed or requeued), before credentials are loaded.
  const claimStage: ValidationStage = job.attemptCount > 1 ? "reclaim" : "claim";
  const denied = await authorizeExecution(historyItem);
  if (denied) return failWithoutChanges(job, historyItem, denied, claimStage);
  const { snapshot, params: persistedParams } = readExecutionSnapshot(historyItem)! as { snapshot: ExecutionSnapshot; params: PersistedJobParams };

  let tenant: ServiceTitanTenant | undefined;
  try {
    tenant = await storage.getTenantWithCredentials(historyItem.tenantId, snapshot.workspaceId);
  } catch {
    tenant = undefined;
  }
  if (!tenant) {
    return failWithoutChanges(job, historyItem,
      { code: "tenant_unavailable", message: "The ServiceTitan connection or its credentials are not available." }, "before_requests");
  }
  // The loaded connection is the one every request uses, so it is checked itself.
  const redirected = await authorizeExecution(historyItem, tenant);
  if (redirected) return failWithoutChanges(job, historyItem, redirected, "before_requests");

  const createdMs = historyItem.createdAt ? new Date(historyItem.createdAt).getTime() : Date.now();
  const startedMs = historyItem.startedAt ? new Date(historyItem.startedAt).getTime() : Date.now();
  const queueWaitDurationMs = Math.max(0, startedMs - createdMs);

  let leaseLost = false;
  // Well inside the lease even at its shortest setting: an expired lease is no longer revived.
  const heartbeatIntervalMs = Math.max(1_000, Math.floor(DEFAULT_LEASE_DURATION_MS / 4));
  const heartbeatTimer = setInterval(() => {
    void pushQueue
      .renewLease(historyId, job.workerId, DEFAULT_LEASE_DURATION_MS, job.attemptCount)
      .then((renewed) => {
        if (!renewed) {
          leaseLost = true;
          console.warn(`[PushQueue] Lease lost for history ${historyId} (worker ${job.workerId}); halting writes.`);
          return;
        }
        // A long batch must not let the hold lapse once writing. Loading is deliberately unchanged (F8).
        if (externalWritesDispatched && reservation) {
          return renewExternalTenantReservation(reservation.externalTenantKey, reservation.ownerToken, DEFAULT_LEASE_DURATION_MS).then(() => {});
        }
      })
      .catch((err) => {
        console.error(`[PushQueue] Lease heartbeat failed for history ${historyId}:`, err);
      });
  }, heartbeatIntervalMs);
  if (typeof heartbeatTimer.unref === "function") {
    heartbeatTimer.unref();
  }

  const categoryIds: number[] = JSON.parse(historyItem.categoryIds || "[]");

  type Stop = ExecutionRefusal & { stage: ValidationStage };
  let stopped: Stop | null = null;
  // Held per claim, so an earlier execution of this job (even by this process) can never pass for this one.
  let reservation: { externalTenantKey: string; ownerToken: string } | undefined;
  let externalWritesDispatched = false;
  let progressUnsaved = false;

  /** Everything that must still be true to send a write. Anything that can't be established refuses it. */
  const findObstacle = async (): Promise<ExecutionRefusal | null> => {
    try {
      const denied = await authorizeExecution(historyItem, tenant);
      if (denied) return denied;
      const owned = () => pushQueue.verifyLeaseOwnership(historyId, job.workerId, job.attemptCount);
      if (!(await owned())) {
        leaseLost = true;
        return refuse("ownership_lost");
      }
      if (await pushQueue.isCancellationRequestedInDb(historyId)) return refuse("cancelled");
      if (!reservation) return refuse("reservation_lost");
      const { externalTenantKey, ownerToken } = reservation;
      if (!(await renewExternalTenantReservation(externalTenantKey, ownerToken, DEFAULT_LEASE_DURATION_MS))) {
        return refuse(await isExternalTenantAwaitingReconciliation(externalTenantKey) ? "reconciliation_required" : "reservation_lost");
      }
      // Last, and atomic: the claim, lease and cancellation state at the moment of dispatch.
      if (!(await pushQueue.markExternalWritesStarted(job))) {
        if (await owned()) return refuse("cancelled");
        leaseLost = true;
        return refuse("ownership_lost");
      }
      externalWritesDispatched = true;
      return null;
    } catch (error) {
      console.error(`[PushQueue] Could not confirm write protections for history ${historyId}:`, error instanceof Error ? error.message : "unknown error");
      return refuse("authorization_unavailable");
    }
  };

  // One check per request, never shared, so each is made after everything that request waited for.
  const stillAuthorized = async (stage: ValidationStage): Promise<Stop | null> => {
    if (stopped) return stopped;
    const obstacle = await findObstacle();
    if (obstacle) stopped ??= { ...obstacle, stage };
    return stopped;
  };

  const hooks: PushExecutionHooks = {
    queueWaitDurationMs,
    checkCancelled: async () => leaseLost || (await pushQueue.isCancellationRequestedInDb(historyId)),
    authorizeWrites: async () => {
      if (progressUnsaved) {
        stopped ??= { code: "authorization_unavailable", message: "Progress could not be saved, so no further updates were sent.", stage: "before_write_batch" };
      }
      return !(await stillAuthorized("before_write_batch"));
    },
    apiOptions: {
      // A local test endpoint may listen on a new port since submission; its environment was verified above.
      baseUrl: snapshot.environment === "synthetic" ? undefined : snapshot.apiBaseUrl,
      authUrl: snapshot.environment === "synthetic" ? undefined : snapshot.authUrl,
      beforeWrite: (resend) => stillAuthorized(resend ? "before_write_retry" : "before_write"),
    },
    onBatchPersist: async (progress) => {
      try {
        if (reservation) {
          await renewExternalTenantReservation(reservation.externalTenantKey, reservation.ownerToken, DEFAULT_LEASE_DURATION_MS);
        }
        const saved = (await pushQueue.renewLease(historyId, job.workerId, DEFAULT_LEASE_DURATION_MS, job.attemptCount))
          && (await pushQueue.updateClaimed(job, { ...progress, heartbeatAt: new Date() }));
        if (!saved) {
          leaseLost = true;
          await pushQueue.recordDispatchedEvidence(job, progress);
        }
      } catch (error) {
        // The results stay in memory for the final write; nothing more is sent on top of unrecorded work.
        progressUnsaved = true;
        console.error(`[PushQueue] Progress for history ${historyId} could not be saved:`, error instanceof Error ? error.message : "unknown error");
      }
    },
  };

  try {
    const versionResolution = resolveJobFormulaVersionPolicies(persistedParams);
    if (!versionResolution.supported) {
      await pushQueue.updateClaimed(job, {
        status: "failed",
        completedAt: new Date(),
        workerId: null,
        leaseExpiresAt: null,
        errorCount: 1,
        errorMessages: JSON.stringify([versionResolution.error]),
      });
      return;
    }

    const isRepairPush = historyItem.pushType === "update_repair";

    const reservationAttempt = await acquireExternalTenantReservation({
      externalTenantId: snapshot.externalTenantId,
      environment: snapshot.environment === "integration" ? "integration" : "production",
      operationType: isRepairPush ? "bulk_repair_push" : "bulk_system_push",
      operationId: `push-${historyId}`,
      workspaceId: historyItem.workspaceId ?? tenant.workspaceId ?? null,
      tenantDbId: historyItem.tenantId,
      initiatedByUserId: historyItem.pushedByUserId ?? null,
      leaseDurationMs: DEFAULT_LEASE_DURATION_MS,
      // Attempt numbers are per job, so the job is part of it; the random part keeps every execution distinct.
      ownerToken: `${job.workerId}#${historyId}#${job.attemptCount}#${randomUUID()}`,
    });
    if (!reservationAttempt.acquired) {
      // Another operation holds the external tenant reservation; re-queue if active or fail if ambiguous
      if (reservationAttempt.conflict.status === "ambiguous_reconciliation_required") {
        await pushQueue.updateClaimed(job, {
          status: "failed",
          completedAt: new Date(),
          workerId: null,
          leaseExpiresAt: null,
          errorCount: 1,
          errorMessages: JSON.stringify([
            `External ServiceTitan tenant requires ambiguous-write reconciliation (${reservationAttempt.conflict.ambiguityReason ?? "unknown"}) before running new pushes.`,
          ]),
        });
      } else {
        await pushQueue.updateClaimed(job, {
          status: "pending",
          workerId: null,
          leaseExpiresAt: null,
        });
      }
      return;
    }
    const { externalTenantKey, ownerToken } = reservationAttempt.reservation;
    reservation = { externalTenantKey, ownerToken };
    let finalized = false;

    try {
    const results = isRepairPush
      ? await processRepairPush(
          {
            tenantId: historyItem.tenantId,
            historyId,
            categoryIds,
            calculationMode: persistedParams.calculationMode === "gm" ? "gm" : "markup",
            materialMarkupPercent:
              persistedParams.materialMarkupPercent ?? parseFloat(historyItem.targetMePercent),
            targetGmPercent:
              persistedParams.targetGmPercent ?? parseFloat(historyItem.targetMePercent),
            highestTechRate:
              persistedParams.resolvedTechRate ?? persistedParams.highestTechRate,
            salesTaxPercent:
              persistedParams.salesTaxPercent ?? parseFloat(historyItem.salesTaxPercent),
            laborMode: persistedParams.laborMode ?? historyItem.laborMode,
            laborHourlyRate:
              persistedParams.laborHourlyRate ?? parseFloat(historyItem.laborHourlyRate),
            numTechs: persistedParams.numTechs ?? 1,
            laborBurdenPercent:
              persistedParams.laborBurdenPercent ?? parseFloat(historyItem.laborBurdenPercent),
            commissionPercent:
              persistedParams.commissionPercent ?? parseFloat(historyItem.commissionPercent),
            commissionBurdenPercent:
              persistedParams.commissionBurdenPercent ?? parseFloat(historyItem.commissionBurdenPercent),
            financingFeePercent:
              persistedParams.financingFeePercent ?? parseFloat(historyItem.financingFeePercent),
            roundUp: persistedParams.roundUp ?? historyItem.roundUp,
            skipNoMaterials: persistedParams.skipNoMaterials ?? historyItem.skipZeroEquipment ?? false,
            afterHours: persistedParams.afterHours ?? false,
            afterHoursPricingMultiplier:
              persistedParams.afterHoursPricingMultiplier ??
              (persistedParams.afterHours ? tenant.afterHoursMultiplier ?? 1.5 : 1),
            afterHoursTechPayMultiplier:
              persistedParams.afterHoursTechPayMultiplier ??
              (persistedParams.afterHours ? (tenant as any).afterHoursTechPayMultiplier ?? 1.5 : 1),
            formulaVersion: versionResolution.effectiveVersion,
            financingRecoveryPolicy: versionResolution.financingRecoveryPolicy,
            financingReportingPolicy: versionResolution.financingReportingPolicy,
            concurrency: persistedParams.concurrency,
            adaptiveConcurrency: persistedParams.adaptiveConcurrency ?? true,
          },
          tenant!,
          hooks,
        )
      : await processPush(
          {
            tenantId: historyItem.tenantId,
            historyId,
            categoryIds,
            calculationMode: persistedParams.calculationMode === "gm" ? "gm" : "me",
            targetMePercent:
              persistedParams.targetMePercent ?? parseFloat(historyItem.targetMePercent),
            targetGmPercent:
              persistedParams.targetGmPercent ?? parseFloat(historyItem.targetMePercent),
            roundUp: persistedParams.roundUp ?? historyItem.roundUp,
            salesTaxPercent:
              persistedParams.salesTaxPercent ?? parseFloat(historyItem.salesTaxPercent),
            laborMode: persistedParams.laborMode ?? historyItem.laborMode,
            laborPercent:
              persistedParams.laborPercent ?? parseFloat(historyItem.laborPercent),
            laborHourlyRate:
              persistedParams.laborHourlyRate ?? parseFloat(historyItem.laborHourlyRate),
            highestTechRate:
              persistedParams.resolvedTechRate ?? persistedParams.highestTechRate,
            numTechs: persistedParams.numTechs ?? 1,
            laborBurdenPercent:
              persistedParams.laborBurdenPercent ?? parseFloat(historyItem.laborBurdenPercent),
            commissionPercent:
              persistedParams.commissionPercent ?? parseFloat(historyItem.commissionPercent),
            commissionBurdenPercent:
              persistedParams.commissionBurdenPercent ?? parseFloat(historyItem.commissionBurdenPercent),
            financingFeePercent:
              persistedParams.financingFeePercent ?? parseFloat(historyItem.financingFeePercent),
            skipZeroEquipment: persistedParams.skipZeroEquipment ?? historyItem.skipZeroEquipment ?? false,
            zeroEquipmentSetZeroPrice: persistedParams.zeroEquipmentSetZeroPrice ?? false,
            formulaVersion: versionResolution.effectiveVersion,
            additionalCostPolicy: versionResolution.additionalCostPolicy,
            financingRecoveryPolicy: versionResolution.financingRecoveryPolicy,
            financingReportingPolicy: versionResolution.financingReportingPolicy,
            concurrency: persistedParams.concurrency,
            adaptiveConcurrency: persistedParams.adaptiveConcurrency ?? true,
          },
          tenant,
          hooks,
        );

    // A refusal part-way is reported as stopped, never as a full success.
    if (leaseLost && results.cancelled) stopped ??= { ...refuse("ownership_lost"), stage: "before_write_batch" };
    const halted = stopped as Stop | null;
    const attempted = results.updated + results.failed + results.ambiguous;
    let finalStatus: "completed" | "cancelled" | "failed" =
      results.cancelled || halted || results.ambiguous > 0 ? "cancelled" : "completed";
    if (halted) {
      const planned = attempted + results.cancelledCount;
      if (attempted === 0 && halted.code !== "cancelled") finalStatus = "failed";
      results.errors.unshift(attempted === 0
        ? `Operation stopped before any changes. ${halted.message} No changes were made in ServiceTitan. Review it and submit the push again.`
        : `Operation stopped${results.updated > 0 ? " after partial completion" : ""}. ${halted.message} Stopped after ${results.updated} of ${planned} price updates; the rest were not sent.${
          results.ambiguous > 0 ? ` Reconciliation required: ${results.ambiguous} update(s) have an unknown outcome. Check them in ServiceTitan.` : ""}`);
      await auditRefusal(attempted === 0 ? "push.execution_refused" : "push.execution_stopped", halted, {
        stage: halted.stage, historyId, workspaceId: historyItem.workspaceId, tenantRecordId: historyItem.tenantId,
        userId: historyItem.pushedByUserId, operation: historyItem.pushType,
        confirmed: results.updated, attempted, uncertain: results.ambiguous,
      });
    } else if (results.ambiguous > 0) {
      results.errors.unshift(`Stopped with uncertain changes. ${results.ambiguous} update(s) have an unknown outcome, so nothing more was sent. Confirmed ${results.updated}, rejected ${results.rejected}, not sent ${results.cancelledCount}. Check them in ServiceTitan before changing those prices. Further pushes for this ServiceTitan tenant are on hold.`);
    }
    const stopCode = halted?.code ?? (results.ambiguous > 0 ? "unknown_outcome" : results.cancelled ? "cancelled" : undefined);
    const outcome = {
      processedCount: results.processed,
      updatedCount: results.updated,
      skippedCount: results.skipped,
      errorCount: results.errors.length,
      ambiguousCount: results.ambiguous,
      errorMessages: results.errors.length > 0 ? JSON.stringify(results.errors) : null,
      originalValues: results.originalValues,
    };
    finalized = !leaseLost && await pushQueue.updateClaimed(job, {
      ...outcome,
      status: finalStatus,
      completedAt: new Date(),
      workerId: null,
      leaseExpiresAt: null,
      metrics: JSON.stringify({ ...results.metrics, stopCode }),
    });
    // Without the claim the record's state belongs to recovery or a newer execution; only evidence is added.
    if (!finalized) {
      leaseLost = true;
      console.warn(`[PushQueue] Skipping final status write for history ${historyId}; worker ${job.workerId} no longer owns lease.`);
      await pushQueue.recordDispatchedEvidence(job, outcome);
      return;
    }

    if (results.ambiguous > 0) {
      await markExternalTenantReservationAmbiguous(
        externalTenantKey,
        ownerToken,
        `Push ${historyId} finished with ${results.ambiguous} ambiguous external update(s).`,
      );
    }
    if (halted || results.ambiguous > 0) {
      emitProgress(historyItem.tenantId, "cancelled", results.errors[0], results.updated, attempted + results.cancelledCount);
    }
    if (finalStatus === "failed") return;

    // Completion email (fire-and-forget). Recipients are resolved for this workspace and tenant at dispatch.
    void sendPushCompleteNotification({
      historyId,
      workspaceId: historyItem.workspaceId ?? null,
      tenantId: tenant.id,
      summary: {
        tenantName: tenant.name,
        pushedByName: historyItem.pushedByName ?? "Unknown",
        status: finalStatus,
        processedCount: results.processed,
        updatedCount: results.updated,
        skippedCount: results.skipped,
        errorCount: results.errors.length,
      },
    }).catch(() => console.warn(`[PushQueue] Completion email could not be prepared for history ${historyId}`));
    } finally {
      // Writes without a recorded result are unknown, whatever interrupted them.
      if (externalWritesDispatched && !finalized) {
        await markExternalTenantReservationAmbiguous(
          externalTenantKey,
          ownerToken,
          `Worker could not record the result after external writes began for push ${historyId}.`,
        ).catch(() => {});
      } else {
        await releaseExternalTenantReservation(externalTenantKey, ownerToken).catch(() => {});
      }
    }
  } catch (err: any) {
    console.error(`[PushQueue] Push failed for history ${historyId}:`, err);
    await pushQueue.updateClaimed(job, {
      status: "failed",
      completedAt: new Date(),
      workerId: null,
      leaseExpiresAt: null,
      errorMessages: JSON.stringify([err.message || "Push failed"]),
      errorCount: 1,
    });
  } finally {
    clearInterval(heartbeatTimer);
  }
}

// Register durable worker runner so claimNextJob -> processClaimedPushJob executes automatically
pushQueue.setJobRunner(processClaimedPushJob);

export async function processQueuedPush(historyId: number): Promise<void> {
  await pushQueue.triggerDrain();
}

pushQueue.on("ready", async () => {
  await pushQueue.triggerDrain();
});
