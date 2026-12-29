/**
 * Shared pure financial pricing, reverse-pricing, and validation engine for all four Pricebook Calculator workflows:
 * 1. System Target M&E
 * 2. System Target GM
 * 3. Repair Material Markup
 * 4. Repair Target GM
 *
 * Phase 2 supports customer-configurable financial policies:
 * - additionalCostPolicy: "margin_inclusive" | "pass_through"
 * - financingRecoveryPolicy: "legacy" | "recover" | "exclude"
 * - financingReportingPolicy: "legacy" | "include_in_cogs" | "separate_expense"
 *
 * Used identically by standalone calculators, Reverse Calculator, bulk pushes, new task previews/creation,
 * retries, and regression tests.
 */

export const PRICING_FORMULA_VERSION = "2026-12-phase4-v1" as const;
export const LEGACY_PHASE3_FORMULA_VERSION = "2026-12-phase3-v1" as const;
export const LEGACY_PHASE2_FORMULA_VERSION = "2026-12-phase2-v1" as const;
export const LEGACY_PHASE1_FORMULA_VERSION = "2026-12-phase1-v1" as const;

export type TechCompensationSource =
  | "servicetitan"
  | "servicetitan_cache"
  | "servicetitan_cache_stale"
  | "tenant_manual_fallback"
  | "temporary_manual_input"
  | "unavailable";

export type SystemCalculationMode = "me" | "gm";
export type RepairCalculationMode = "markup" | "gm";
export type AnyCalculationMode = SystemCalculationMode | RepairCalculationMode;

export type AdditionalCostPolicy = "margin_inclusive" | "pass_through";
export type FinancingRecoveryPolicy = "legacy" | "recover" | "exclude";
export type FinancingReportingPolicy = "legacy" | "include_in_cogs" | "separate_expense";

export interface FinancialPolicyConfig {
  formulaVersion?: string;
  additionalCostPolicy?: AdditionalCostPolicy;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
}

export interface EffectiveFinancingPolicy {
  recoverInPrice: boolean;
  includeInCogs: boolean;
}

/**
 * Resolves the effective financing behavior for a given workflow while preserving
 * exact historical method-specific semantics when policy is "legacy".
 */
export function resolveEffectiveFinancingPolicy(
  workflow: "system_me" | "system_gm" | "repair_markup" | "repair_gm",
  recoveryPolicy: FinancingRecoveryPolicy = "legacy",
  reportingPolicy: FinancingReportingPolicy = "legacy",
): EffectiveFinancingPolicy {
  let recoverInPrice: boolean;
  if (recoveryPolicy === "recover") {
    // In System M&E, selling price is defined by totalMe / targetMeRate; financing does not alter the M&E target definition.
    recoverInPrice = workflow !== "system_me";
  } else if (recoveryPolicy === "exclude") {
    recoverInPrice = false;
  } else {
    // "legacy": System GM and Repair Markup recover financing in denominator; System M&E and Repair GM do not.
    recoverInPrice = workflow === "system_gm" || workflow === "repair_markup";
  }

  let includeInCogs: boolean;
  if (reportingPolicy === "include_in_cogs") {
    includeInCogs = true;
  } else if (reportingPolicy === "separate_expense") {
    includeInCogs = false;
  } else {
    // "legacy": System workflows include financing in COGS; Repair workflows report financing separately.
    includeInCogs = workflow === "system_me" || workflow === "system_gm";
  }

  return { recoverInPrice, includeInCogs };
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export interface SystemPricingInput extends FinancialPolicyConfig {
  calculationMode: SystemCalculationMode;
  materialsCost: number;
  equipmentCost: number;
  targetMePercent?: number;
  targetGmPercent?: number;
  salesTaxPercent: number;
  laborMode: "hours" | "percent" | string;
  laborHours: number;
  laborHourlyRate: number;
  /** Actual technician hourly wage (unburdened). When provided in hourly mode, payroll COGS uses highestTechRate * (1 + laborBurdenPercent) instead of burdening the customer billing rate. */
  highestTechRate?: number;
  numTechs?: number;
  laborPercent: number;
  laborBurdenPercent: number;
  commissionPercent: number;
  commissionBurdenPercent: number;
  financingFeePercent: number;
  otherCogs?: number;
  rebates?: number;
  discount?: number;
  discountMode?: "dollar" | "percent";
  roundUp: boolean;
}

export interface SystemPricingResult {
  price: number;
  roundedPrice: number;
  rawMeCost: number;
  tax: number;
  totalMe: number;
  directLabor: number;
  laborCost: number;
  commissionCost: number;
  financingCost: number;
  estimatedLabor: number;
  roundedEstimatedLabor: number;
  totalCogs: number;
  effectiveRevenue: number;
  grossMarginAmount: number;
  grossMarginPercent: number;
  postFinancingContribution: number;
  postFinancingMarginPercent: number;
  mePercent: number;
  denominator: number;
  effectiveFinancing: EffectiveFinancingPolicy;
  effectiveAdditionalCostPolicy: AdditionalCostPolicy;
}

export interface RepairPricingInput extends FinancialPolicyConfig {
  calculationMode: RepairCalculationMode;
  partsCost: number;
  materialMarkupPercent?: number;
  targetGmPercent?: number;
  salesTaxPercent: number;
  laborMode: "hours" | "dollars" | "percent" | string;
  laborHours: number;
  laborHourlyRate: number;
  highestTechRate?: number;
  numTechs?: number;
  laborBurdenPercent: number;
  commissionPercent: number;
  commissionBurdenPercent?: number;
  financingFeePercent: number;
  afterHours?: boolean;
  /** Customer selling-price multiplier when After Hours is enabled (default 1.5). Applied once to normal-hours selling price. */
  afterHoursPricingMultiplier?: number;
  /** Actual technician hourly wage multiplier when After Hours is enabled (default 1.5). Applied to technician pay before payroll burden; never applied to customer billing rate. */
  afterHoursTechPayMultiplier?: number;
  roundUp: boolean;
}

export interface RepairPricingResult {
  price: number;
  roundedPrice: number;
  /** True when Phase 4 hourly calculation with positive hours lacks a valid positive technician compensation rate. */
  compensationBlocked?: boolean;
  rawParts: number;
  salesTax: number;
  subtotal1: number;
  markupAmount: number;
  subtotal2: number;
  directLaborCost: number;
  laborBurden: number;
  burdenedLaborCost: number;
  /** Customer-facing hourly labor charge in Repair Markup mode (hours * numTechs * customer billing rate, without applying payroll burden a second time). */
  customerLaborCharge: number;
  subtotal3: number;
  directCommission: number;
  commissionBurden: number;
  burdenedCommission: number;
  subtotal4: number;
  financingFee: number;
  effectiveTechRate: number;
  techLaborBurdened: number;
  cogs: number;
  grossMarginAmount: number;
  grossMarginPercent: number;
  postFinancingContribution: number;
  postFinancingMarginPercent: number;
  impliedMarkupPercent: number | null;
  denominator: number;
  effectiveFinancing: EffectiveFinancingPolicy;
}

function isFiniteNonNegative(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val) && val >= 0;
}

export function isValidSystemCalculationMode(mode: unknown): mode is SystemCalculationMode {
  return mode === "me" || mode === "gm";
}

export function isValidRepairCalculationMode(mode: unknown): mode is RepairCalculationMode {
  return mode === "markup" || mode === "gm";
}

export function validateSystemPricingConfig(input: {
  calculationMode: unknown;
  targetMePercent?: unknown;
  targetGmPercent?: unknown;
  salesTaxPercent: unknown;
  laborMode: unknown;
  laborHourlyRate: unknown;
  laborPercent: unknown;
  numTechs?: unknown;
  laborBurdenPercent: unknown;
  commissionPercent: unknown;
  commissionBurdenPercent: unknown;
  financingFeePercent: unknown;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
}): ValidationResult {
  const errors: string[] = [];

  if (!isValidSystemCalculationMode(input.calculationMode)) {
    errors.push(`Invalid system calculation mode "${String(input.calculationMode)}". Must be "me" or "gm".`);
    return { valid: false, errors };
  }

  if (!isFiniteNonNegative(input.salesTaxPercent) || input.salesTaxPercent >= 100) {
    errors.push("Sales tax percent must be a finite number between 0 and 100.");
  }
  if (!isFiniteNonNegative(input.laborBurdenPercent) || input.laborBurdenPercent > 500) {
    errors.push("Labor burden percent must be a finite non-negative number.");
  }
  if (!isFiniteNonNegative(input.commissionPercent) || input.commissionPercent >= 100) {
    errors.push("Commission percent must be a finite number between 0 and 100.");
  }
  if (!isFiniteNonNegative(input.commissionBurdenPercent) || input.commissionBurdenPercent > 500) {
    errors.push("Commission burden percent must be a finite non-negative number.");
  }
  if (!isFiniteNonNegative(input.financingFeePercent) || input.financingFeePercent >= 100) {
    errors.push("Financing fee percent must be a finite number between 0 and 100.");
  }
  if (input.laborMode !== "hours" && input.laborMode !== "percent") {
    errors.push(`Invalid labor mode "${String(input.laborMode)}". Must be "hours" or "percent".`);
  }
  if (input.laborMode === "hours" && !isFiniteNonNegative(input.laborHourlyRate)) {
    errors.push("Labor hourly rate must be a finite non-negative number.");
  }
  if (input.laborMode === "percent" && (!isFiniteNonNegative(input.laborPercent) || input.laborPercent >= 100)) {
    errors.push("Labor percent must be a finite number between 0 and 100.");
  }
  if (input.numTechs !== undefined && (!isFiniteNonNegative(input.numTechs) || input.numTechs < 1)) {
    errors.push("Number of technicians must be at least 1.");
  }

  if (input.calculationMode === "me") {
    if (
      typeof input.targetMePercent !== "number" ||
      !Number.isFinite(input.targetMePercent) ||
      input.targetMePercent <= 0 ||
      input.targetMePercent >= 100
    ) {
      errors.push("Target M&E percent must be a finite number greater than 0 and less than 100.");
    }
  } else {
    if (
      typeof input.targetGmPercent !== "number" ||
      !Number.isFinite(input.targetGmPercent) ||
      input.targetGmPercent <= 0 ||
      input.targetGmPercent >= 100
    ) {
      errors.push("Target GM percent must be a finite number greater than 0 and less than 100.");
    } else if (errors.length === 0) {
      const effFin = resolveEffectiveFinancingPolicy(
        "system_gm",
        input.financingRecoveryPolicy ?? "legacy",
        input.financingReportingPolicy ?? "legacy",
      );
      const g = input.targetGmPercent / 100;
      const c = ((input.commissionPercent as number) / 100) * (1 + (input.commissionBurdenPercent as number) / 100);
      const f = effFin.recoverInPrice ? (input.financingFeePercent as number) / 100 : 0;
      const lp =
        input.laborMode === "hours"
          ? 0
          : ((input.laborPercent as number) / 100) * (1 + (input.laborBurdenPercent as number) / 100);
      const denom = 1 - g - c - f - lp;
      if (!Number.isFinite(denom) || denom <= 0) {
        errors.push(
          `Mathematically impossible Target GM %: remaining price denominator is ${(denom * 100).toFixed(2)}% (must be > 0%). Reduce Target GM %, commission, financing, or labor %.`,
        );
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function validateRepairPricingConfig(input: {
  calculationMode: unknown;
  materialMarkupPercent?: unknown;
  targetGmPercent?: unknown;
  salesTaxPercent: unknown;
  laborMode: unknown;
  laborHourlyRate: unknown;
  highestTechRate?: unknown;
  numTechs?: unknown;
  laborBurdenPercent: unknown;
  commissionPercent: unknown;
  financingFeePercent: unknown;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
}): ValidationResult {
  const errors: string[] = [];

  if (!isValidRepairCalculationMode(input.calculationMode)) {
    errors.push(`Invalid repair calculation mode "${String(input.calculationMode)}". Must be "markup" or "gm".`);
    return { valid: false, errors };
  }

  if (!isFiniteNonNegative(input.salesTaxPercent) || input.salesTaxPercent >= 100) {
    errors.push("Sales tax percent must be a finite number between 0 and 100.");
  }
  if (!isFiniteNonNegative(input.laborBurdenPercent) || input.laborBurdenPercent > 500) {
    errors.push("Labor burden percent must be a finite non-negative number.");
  }
  if (!isFiniteNonNegative(input.commissionPercent) || input.commissionPercent >= 100) {
    errors.push("Commission percent must be a finite number between 0 and 100.");
  }
  if (!isFiniteNonNegative(input.financingFeePercent) || input.financingFeePercent >= 100) {
    errors.push("Financing fee percent must be a finite number between 0 and 100.");
  }
  const isHourly = input.laborMode === "hours" || input.laborMode === "dollars";
  if (!isHourly && input.laborMode !== "percent") {
    errors.push(`Invalid repair labor mode "${String(input.laborMode)}". Must be "hours", "dollars", or "percent".`);
  }
  if (isHourly && !isFiniteNonNegative(input.laborHourlyRate)) {
    errors.push("Labor hourly rate must be a finite non-negative number.");
  }
  if (input.highestTechRate !== undefined && !isFiniteNonNegative(input.highestTechRate)) {
    errors.push("Technician pay rate must be a finite non-negative number.");
  }
  if (input.numTechs !== undefined && (!isFiniteNonNegative(input.numTechs) || input.numTechs < 1)) {
    errors.push("Number of technicians must be at least 1.");
  }

  if (input.calculationMode === "markup") {
    if (!isFiniteNonNegative(input.materialMarkupPercent)) {
      errors.push("Material markup percent must be a finite non-negative number.");
    } else if (errors.length === 0) {
      const effFin = resolveEffectiveFinancingPolicy(
        "repair_markup",
        input.financingRecoveryPolicy ?? "legacy",
        input.financingReportingPolicy ?? "legacy",
      );
      const c = ((input.commissionPercent as number) / 100) * (1 + (input.laborBurdenPercent as number) / 100);
      const f = effFin.recoverInPrice ? (input.financingFeePercent as number) / 100 : 0;
      const denom = 1 - c - f;
      if (!Number.isFinite(denom) || denom <= 0) {
        errors.push(
          `Mathematically impossible repair margin: burdened commission + financing reaches ${((c + f) * 100).toFixed(2)}% (must be < 100%).`,
        );
      }
    }
  } else {
    if (
      typeof input.targetGmPercent !== "number" ||
      !Number.isFinite(input.targetGmPercent) ||
      input.targetGmPercent <= 0 ||
      input.targetGmPercent >= 100
    ) {
      errors.push("Target GM percent must be a finite number greater than 0 and less than 100.");
    } else if (errors.length === 0) {
      const effFin = resolveEffectiveFinancingPolicy(
        "repair_gm",
        input.financingRecoveryPolicy ?? "legacy",
        input.financingReportingPolicy ?? "legacy",
      );
      const g = input.targetGmPercent / 100;
      const c = ((input.commissionPercent as number) / 100) * (1 + (input.laborBurdenPercent as number) / 100);
      const f = effFin.recoverInPrice ? (input.financingFeePercent as number) / 100 : 0;
      const denomGM = 1 - g - c - f;
      if (!Number.isFinite(denomGM) || denomGM <= 0) {
        errors.push(
          `Mathematically impossible Target GM %: remaining price denominator is ${(denomGM * 100).toFixed(2)}% (must be > 0%). Reduce Target GM %, commission %, or financing %.`,
        );
      }
      // Never silently substitute a $0 labor rate in Repair GM hourly mode
      if (isHourly) {
        const resolvedRate =
          typeof input.highestTechRate === "number" && input.highestTechRate > 0
            ? input.highestTechRate
            : typeof input.laborHourlyRate === "number" && input.laborHourlyRate > 0
            ? input.laborHourlyRate
            : 0;
        if (resolvedRate <= 0) {
          errors.push("A positive technician pay rate or labor hourly rate is required for Repair GM hourly calculation.");
        }
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function calculateSystemPrice(input: SystemPricingInput): SystemPricingResult {
  const materialsCost = Math.max(0, Number.isFinite(input.materialsCost) ? input.materialsCost : 0);
  const equipmentCost = Math.max(0, Number.isFinite(input.equipmentCost) ? input.equipmentCost : 0);
  const rawMeCost = materialsCost + equipmentCost;
  const salesTaxRate = (input.salesTaxPercent || 0) / 100;
  const tax = rawMeCost * salesTaxRate;
  const totalMe = rawMeCost + tax;

  const numTechs = Math.max(1, input.numTechs ?? 1);
  const laborBurdenRate = (input.laborBurdenPercent || 0) / 100;
  const commissionRate = (input.commissionPercent || 0) / 100;
  const commissionBurdenRate = (input.commissionBurdenPercent || 0) / 100;
  const financingRate = (input.financingFeePercent || 0) / 100;
  const laborPercentRate = (input.laborPercent || 0) / 100;
  const otherCogs = Math.max(0, input.otherCogs ?? 0);
  const rebates = Math.max(0, input.rebates ?? 0);

  const effectiveAdditionalCostPolicy: AdditionalCostPolicy = input.additionalCostPolicy ?? "pass_through";
  const effectiveFinancing = resolveEffectiveFinancingPolicy(
    input.calculationMode === "gm" ? "system_gm" : "system_me",
    input.financingRecoveryPolicy ?? "legacy",
    input.financingReportingPolicy ?? "legacy",
  );

  const c = commissionRate * (1 + commissionBurdenRate);
  const f = financingRate;
  const fInDenom = effectiveFinancing.recoverInPrice ? f : 0;

  let price = 0;
  let directLabor = 0;
  let laborCost = 0;
  let denominator = 1;

  if (input.calculationMode === "gm") {
    const g = (input.targetGmPercent ?? 0) / 100;
    const directFixedCosts = effectiveAdditionalCostPolicy === "margin_inclusive" ? totalMe + otherCogs : totalMe;
    const passThroughAddon = effectiveAdditionalCostPolicy === "margin_inclusive" ? 0 : otherCogs;

    if (input.laborMode === "hours") {
      const isPhase4 = input.formulaVersion === PRICING_FORMULA_VERSION;
      const isPhase3Or4 = isPhase4 || input.formulaVersion === LEGACY_PHASE3_FORMULA_VERSION;
      const hasTechWage = typeof input.highestTechRate === "number" && input.highestTechRate > 0;
      const effectiveWageRate = isPhase4
        ? (hasTechWage ? input.highestTechRate! : 0)
        : (isPhase3Or4 && hasTechWage ? input.highestTechRate! : input.laborHourlyRate || 0);
      directLabor = (input.laborHours || 0) * numTechs * effectiveWageRate;
      laborCost = directLabor * (1 + laborBurdenRate);
      denominator = 1 - g - c - fInDenom;
      price = (isPhase4 && (input.laborHours || 0) > 0 && !hasTechWage)
        ? 0
        : (denominator > 0 ? (directFixedCosts + laborCost - rebates * (1 - g)) / denominator : 0);
    } else {
      const lp = laborPercentRate * (1 + laborBurdenRate);
      denominator = 1 - g - c - fInDenom - lp;
      price = denominator > 0 ? (directFixedCosts - rebates * (1 - g)) / denominator : 0;
      laborCost = price * lp;
      directLabor = price * laborPercentRate;
    }
    price += passThroughAddon;
  } else {
    const meRate = (input.targetMePercent ?? 0) / 100;
    denominator = meRate;
    const basePrice = meRate > 0 ? totalMe / meRate : 0;
    const priceBeforeDiscount = basePrice + otherCogs;
    const discountInput = input.discount ?? 0;
    const discountVal =
      input.discountMode === "percent" ? (priceBeforeDiscount * discountInput) / 100 : discountInput;
    price = Math.max(0, priceBeforeDiscount - discountVal);
    if (input.laborMode === "hours") {
      const isPhase4 = input.formulaVersion === PRICING_FORMULA_VERSION;
      const isPhase3Or4 = isPhase4 || input.formulaVersion === LEGACY_PHASE3_FORMULA_VERSION;
      const hasTechWage = typeof input.highestTechRate === "number" && input.highestTechRate > 0;
      const effectiveWageRate = isPhase4
        ? (hasTechWage ? input.highestTechRate! : 0)
        : (isPhase3Or4 && hasTechWage ? input.highestTechRate! : input.laborHourlyRate || 0);
      directLabor = (input.laborHours || 0) * numTechs * effectiveWageRate;
      laborCost = directLabor * (1 + laborBurdenRate);
      if (isPhase4 && (input.laborHours || 0) > 0 && !hasTechWage) {
        price = 0;
      }
    } else {
      directLabor = price * laborPercentRate;
      laborCost = directLabor * (1 + laborBurdenRate);
    }
  }

  const roundCents = (val: number) =>
    input.formulaVersion === LEGACY_PHASE1_FORMULA_VERSION
      ? Math.round(val * 100) / 100
      : Math.round(val * 100 + 1e-9) / 100;
  const roundedPrice = input.roundUp ? Math.ceil(price) : roundCents(price);
  const commissionCost = price * c;
  const financingCost = price * f;
  const estimatedLabor = laborCost + commissionCost + tax + financingCost;
  const roundedEstimatedLabor = Math.round(estimatedLabor * 100) / 100;

  const effectiveRevenue = roundedPrice + rebates;
  const financingOnRounded = roundedPrice * f;
  const financingInCogs = effectiveFinancing.includeInCogs ? financingOnRounded : 0;
  const totalCogs = totalMe + laborCost + roundedPrice * c + financingInCogs + otherCogs;
  const grossMarginAmount = effectiveRevenue - totalCogs;
  const grossMarginPercent = effectiveRevenue > 0 ? (grossMarginAmount / effectiveRevenue) * 100 : 0;

  // Post-financing contribution avoids double-counting financing when already in COGS
  const postFinancingContribution = effectiveFinancing.includeInCogs
    ? grossMarginAmount
    : grossMarginAmount - financingOnRounded;
  const postFinancingMarginPercent = effectiveRevenue > 0 ? (postFinancingContribution / effectiveRevenue) * 100 : 0;
  const mePercent = roundedPrice > 0 ? (totalMe / roundedPrice) * 100 : 0;

  return {
    price,
    roundedPrice,
    rawMeCost,
    tax,
    totalMe,
    directLabor,
    laborCost,
    commissionCost,
    financingCost,
    estimatedLabor,
    roundedEstimatedLabor,
    totalCogs,
    effectiveRevenue,
    grossMarginAmount,
    grossMarginPercent,
    postFinancingContribution,
    postFinancingMarginPercent,
    mePercent,
    denominator,
    effectiveFinancing,
    effectiveAdditionalCostPolicy,
  };
}

export function calculateRepairPrice(input: RepairPricingInput): RepairPricingResult {
  const rawParts = Math.max(0, Number.isFinite(input.partsCost) ? input.partsCost : 0);
  const taxRate = (input.salesTaxPercent || 0) / 100;
  const burdenRate = (input.laborBurdenPercent || 0) / 100;
  const commissionRate = (input.commissionPercent || 0) / 100;
  const financingRate = (input.financingFeePercent || 0) / 100;
  const numTechs = Math.max(1, input.numTechs ?? 1);
  const hours = Math.max(0, input.laborHours || 0);
  const isHourly = input.laborMode === "hours" || input.laborMode === "dollars";
  const afterHours = Boolean(input.afterHours);
  const afterHoursPricingMultiplier = afterHours ? (input.afterHoursPricingMultiplier ?? 1.5) : 1;

  const effectiveFinancing = resolveEffectiveFinancingPolicy(
    input.calculationMode === "gm" ? "repair_gm" : "repair_markup",
    input.financingRecoveryPolicy ?? "legacy",
    input.financingReportingPolicy ?? "legacy",
  );

  const salesTax = rawParts * taxRate;
  const subtotal1 = rawParts + salesTax;
  const c = commissionRate * (1 + burdenRate);
  const fInDenom = effectiveFinancing.recoverInPrice ? financingRate : 0;

  const isPhase4 = input.formulaVersion === PRICING_FORMULA_VERSION;
  const isPhase3Or4 = isPhase4 || input.formulaVersion === LEGACY_PHASE3_FORMULA_VERSION;
  const effectiveTechRate =
    typeof input.highestTechRate === "number" && input.highestTechRate > 0
      ? input.highestTechRate
      : isPhase4
        ? 0
        : Math.max(0, input.laborHourlyRate || 0);

  let markupAmount = 0;
  let subtotal2 = subtotal1;
  let directLaborCost = 0;
  let laborBurden = 0;
  let burdenedLaborCost = 0;
  let customerLaborCharge = 0;
  let subtotal3 = subtotal1;
  let directCommission = 0;
  let commissionBurden = 0;
  let burdenedCommission = 0;
  let subtotal4 = 0;
  let financingFee = 0;
  let price = 0;
  let denominator = 1;
  let techLaborBurdened = 0;
  let impliedMarkupPercent: number | null = null;

  const ahPayrollMult = afterHours
    ? isPhase4
      ? (typeof input.afterHoursTechPayMultiplier === "number" && Number.isFinite(input.afterHoursTechPayMultiplier) && input.afterHoursTechPayMultiplier > 0
          ? input.afterHoursTechPayMultiplier
          : 1.5)
      : 1.5
    : 1;

  // Phase 4: Never silently substitute customer billing rate or $0 for missing hourly technician compensation when hours > 0.
  if (isPhase4 && isHourly && hours > 0 && effectiveTechRate <= 0) {
    return {
      price: 0,
      roundedPrice: 0,
      compensationBlocked: true,
      rawParts,
      salesTax,
      subtotal1,
      markupAmount: input.calculationMode === "markup" ? subtotal1 * ((input.materialMarkupPercent ?? 0) / 100) : 0,
      subtotal2: input.calculationMode === "markup" ? subtotal1 * (1 + (input.materialMarkupPercent ?? 0) / 100) : subtotal1,
      directLaborCost: 0,
      laborBurden: 0,
      burdenedLaborCost: 0,
      customerLaborCharge: 0,
      subtotal3: subtotal1,
      directCommission: 0,
      commissionBurden: 0,
      burdenedCommission: 0,
      subtotal4: subtotal1,
      financingFee: 0,
      effectiveTechRate: 0,
      techLaborBurdened: 0,
      cogs: 0,
      grossMarginAmount: 0,
      grossMarginPercent: 0,
      postFinancingContribution: 0,
      postFinancingMarginPercent: 0,
      impliedMarkupPercent: input.calculationMode === "markup" ? (input.materialMarkupPercent ?? 0) : null,
      denominator: 0,
      effectiveFinancing,
    };
  }

  if (input.calculationMode === "gm") {
    const g = (input.targetGmPercent ?? 0) / 100;
    denominator = 1 - g - c - fInDenom;

    if (isHourly) {
      // FIN-02: Detailed labor breakdown in Repair GM must reflect actual technician compensation, never the customer billing rate.
      directLaborCost = hours * numTechs * (isPhase3Or4 ? effectiveTechRate : (input.laborHourlyRate || 0)) * ahPayrollMult;
      laborBurden = directLaborCost * burdenRate;
      burdenedLaborCost = directLaborCost + laborBurden;
      techLaborBurdened = hours * numTechs * effectiveTechRate * ahPayrollMult * (1 + burdenRate);
      customerLaborCharge = hours * numTechs * (input.laborHourlyRate || 0);
      if (isPhase3Or4) {
        // FIN-01 / Phase 4: Apply configured After Hours selling-price multiplier once to the normal-hours base price;
        // independent overtime tech payroll multiplier is accounted for separately in techLaborBurdened COGS.
        const normalTechLabor = hours * numTechs * effectiveTechRate * (1 + burdenRate);
        const basePrice = denominator > 0 ? (subtotal1 + normalTechLabor) / denominator : 0;
        price = afterHours ? basePrice * afterHoursPricingMultiplier : basePrice;
      } else {
        price = denominator > 0 ? (subtotal1 + techLaborBurdened) / denominator : 0;
      }
      impliedMarkupPercent = null;
    } else {
      // FIN-01: Production Pay After Hours applies the configured After Hours selling-price multiplier.
      // Production Pay never introduces separate hourly technician compensation.
      const basePrice = denominator > 0 ? subtotal1 / denominator : 0;
      price = afterHours && isPhase3Or4 ? basePrice * afterHoursPricingMultiplier : basePrice;
      impliedMarkupPercent = null;
    }

    directCommission = price * commissionRate;
    commissionBurden = directCommission * burdenRate;
    burdenedCommission = directCommission + commissionBurden;
    financingFee = price * financingRate;
    subtotal3 = subtotal1 + burdenedLaborCost;
    subtotal4 = subtotal3 + burdenedCommission;
  } else {
    const markupRate = (input.materialMarkupPercent ?? 0) / 100;
    markupAmount = subtotal1 * markupRate;
    subtotal2 = subtotal1 + markupAmount;
    impliedMarkupPercent = input.materialMarkupPercent ?? 0;

    if (isHourly) {
      const markupTechRate =
        typeof input.highestTechRate === "number" && input.highestTechRate > 0 ? input.highestTechRate : 0;
      // FIN-03 / Phase 4: Reflect independent After Hours technician pay multiplier in actual burdened payroll COGS.
      techLaborBurdened = hours * numTechs * markupTechRate * (isPhase3Or4 ? ahPayrollMult : 1) * (1 + burdenRate);
      if (isPhase3Or4) {
        // FIN-04 / FIN-05: Customer labor billing rate already includes burden, overhead, and profit — do NOT
        // apply payroll burden or tech-pay multiplier to customer billing rate; apply selling-price multiplier once to basePrice.
        customerLaborCharge = hours * numTechs * (input.laborHourlyRate || 0);
        directLaborCost = hours * numTechs * markupTechRate * ahPayrollMult;
        laborBurden = directLaborCost * burdenRate;
        burdenedLaborCost = techLaborBurdened;
        subtotal3 = subtotal2 + customerLaborCharge;
      } else {
        const effectiveHourly = afterHours ? (input.laborHourlyRate || 0) * 1.5 : (input.laborHourlyRate || 0);
        directLaborCost = hours * numTechs * effectiveHourly;
        laborBurden = directLaborCost * burdenRate;
        burdenedLaborCost = directLaborCost + laborBurden;
        customerLaborCharge = burdenedLaborCost;
        subtotal3 = subtotal2 + burdenedLaborCost;
      }
    } else {
      subtotal3 = subtotal2;
    }

    denominator = 1 - c - fInDenom;
    const basePrice = denominator > 0 ? subtotal3 / denominator : subtotal3;
    price = afterHours ? basePrice * afterHoursPricingMultiplier : basePrice;

    directCommission = price * commissionRate;
    commissionBurden = directCommission * burdenRate;
    burdenedCommission = directCommission + commissionBurden;
    financingFee = price * financingRate;
    subtotal4 = subtotal3 + burdenedCommission;
  }

  const roundCents = (val: number) =>
    input.formulaVersion === LEGACY_PHASE1_FORMULA_VERSION
      ? Math.round(val * 100) / 100
      : Math.round(val * 100 + 1e-9) / 100;
  const roundedPrice = input.roundUp ? Math.ceil(price) : roundCents(price);
  const financingOnRounded = roundedPrice * financingRate;
  const financingInCogs = effectiveFinancing.includeInCogs ? financingOnRounded : 0;
  const cogs = subtotal1 + (isHourly ? techLaborBurdened : 0) + roundedPrice * c + financingInCogs;
  const grossMarginAmount = roundedPrice - cogs;
  const grossMarginPercent = roundedPrice > 0 ? (grossMarginAmount / roundedPrice) * 100 : 0;
  const postFinancingContribution = effectiveFinancing.includeInCogs
    ? grossMarginAmount
    : grossMarginAmount - financingOnRounded;
  const postFinancingMarginPercent = roundedPrice > 0 ? (postFinancingContribution / roundedPrice) * 100 : 0;

  return {
    price,
    roundedPrice,
    rawParts,
    salesTax,
    subtotal1,
    markupAmount,
    subtotal2,
    directLaborCost,
    laborBurden,
    burdenedLaborCost,
    customerLaborCharge,
    subtotal3,
    directCommission,
    commissionBurden,
    burdenedCommission,
    subtotal4,
    financingFee,
    effectiveTechRate,
    techLaborBurdened,
    cogs,
    grossMarginAmount,
    grossMarginPercent,
    postFinancingContribution,
    postFinancingMarginPercent,
    impliedMarkupPercent,
    denominator,
    effectiveFinancing,
  };
}

export interface ReverseSystemInput extends FinancialPolicyConfig {
  sellingPrice: number;
  materialsCost: number;
  equipmentCost: number;
  salesTaxPercent: number;
  laborMode: "hours" | "percent" | string;
  laborHours: number;
  laborHourlyRate: number;
  /** Actual technician hourly wage (unburdened). When provided in hourly mode, payroll COGS uses highestTechRate * (1 + laborBurdenPercent) instead of burdening the customer billing rate. */
  highestTechRate?: number;
  numTechs?: number;
  laborPercent: number;
  laborBurdenPercent: number;
  commissionPercent: number;
  commissionBurdenPercent: number;
  financingFeePercent: number;
  otherCogs?: number;
  rebates?: number;
  discount?: number;
  discountMode?: "dollar" | "percent";
}

export interface ReverseSystemResult {
  customerPaidPrice: number;
  discountAmount: number;
  tax: number;
  totalMe: number;
  laborCost: number;
  commissionCost: number;
  financingCost: number;
  estimatedLabor: number;
  totalCogs: number;
  effectiveRevenue: number;
  grossMarginAmount: number;
  grossMarginPercent: number;
  postFinancingContribution: number;
  postFinancingMarginPercent: number;
  mePercent: number;
  effectiveFinancing: EffectiveFinancingPolicy;
}

export function calculateReverseSystemPrice(input: ReverseSystemInput): ReverseSystemResult {
  const priceVal = Math.max(0, Number.isFinite(input.sellingPrice) ? input.sellingPrice : 0);
  const matVal = Math.max(0, Number.isFinite(input.materialsCost) ? input.materialsCost : 0);
  const equipVal = Math.max(0, Number.isFinite(input.equipmentCost) ? input.equipmentCost : 0);
  const salesTaxRate = (input.salesTaxPercent || 0) / 100;
  const tax = (matVal + equipVal) * salesTaxRate;
  const totalMe = matVal + equipVal + tax;
  const otherCogs = Math.max(0, input.otherCogs ?? 0);
  const rebates = Math.max(0, input.rebates ?? 0);

  const discountInput = Math.max(0, input.discount ?? 0);
  const discountAmount = input.discountMode === "percent" ? (priceVal * discountInput) / 100 : discountInput;
  const customerPaidPrice = Math.max(0, priceVal - discountAmount);

  const commissionRate = (input.commissionPercent || 0) / 100;
  const commissionBurdenRate = (input.commissionBurdenPercent || 0) / 100;
  const commissionCost = customerPaidPrice * commissionRate * (1 + commissionBurdenRate);

  const financingRate = (input.financingFeePercent || 0) / 100;
  const financingCost = customerPaidPrice * financingRate;

  const laborBurdenRate = (input.laborBurdenPercent || 0) / 100;
  const numTechs = Math.max(1, input.numTechs ?? 1);
  const isPhase4 = input.formulaVersion === PRICING_FORMULA_VERSION;
  const hasTechWage = typeof input.highestTechRate === "number" && input.highestTechRate > 0;
  const effectiveReverseHourlyWage = isPhase4
    ? (hasTechWage ? input.highestTechRate! : 0)
    : (hasTechWage ? input.highestTechRate! : input.laborHourlyRate || 0);
  const laborCost =
    input.laborMode === "hours"
      ? (input.laborHours || 0) * numTechs * effectiveReverseHourlyWage * (1 + laborBurdenRate)
      : customerPaidPrice * ((input.laborPercent || 0) / 100) * (1 + laborBurdenRate);

  const effectiveFinancing = resolveEffectiveFinancingPolicy(
    "system_gm",
    input.financingRecoveryPolicy ?? "legacy",
    input.financingReportingPolicy ?? "legacy",
  );

  const estimatedLabor = laborCost + commissionCost + tax + financingCost;
  const financingInCogs = effectiveFinancing.includeInCogs ? financingCost : 0;
  const totalCogs = totalMe + laborCost + commissionCost + financingInCogs + otherCogs;
  const effectiveRevenue = customerPaidPrice + rebates;
  const grossMarginAmount = effectiveRevenue - totalCogs;
  const grossMarginPercent = effectiveRevenue > 0 ? (grossMarginAmount / effectiveRevenue) * 100 : 0;
  const postFinancingContribution = effectiveFinancing.includeInCogs
    ? grossMarginAmount
    : grossMarginAmount - financingCost;
  const postFinancingMarginPercent = effectiveRevenue > 0 ? (postFinancingContribution / effectiveRevenue) * 100 : 0;
  const mePercent = effectiveRevenue > 0 ? (totalMe / effectiveRevenue) * 100 : 0;

  return {
    customerPaidPrice,
    discountAmount,
    tax,
    totalMe,
    laborCost,
    commissionCost,
    financingCost,
    estimatedLabor,
    totalCogs,
    effectiveRevenue,
    grossMarginAmount,
    grossMarginPercent,
    postFinancingContribution,
    postFinancingMarginPercent,
    mePercent,
    effectiveFinancing,
  };
}

export interface ReverseRepairInput extends FinancialPolicyConfig {
  sellingPrice: number;
  partsCost: number;
  salesTaxPercent: number;
  laborMode: "hours" | "dollars" | "percent" | string;
  laborHours: number;
  highestTechRate: number;
  numTechs?: number;
  laborBurdenPercent: number;
  commissionPercent: number;
  financingFeePercent: number;
  afterHours?: boolean;
  /** Independent After Hours technician pay multiplier (default 1.5). Applied to highestTechRate before burden. */
  afterHoursTechPayMultiplier?: number;
}

export interface ReverseRepairResult {
  salesTax: number;
  subtotal1: number;
  directLaborCost: number;
  laborBurden: number;
  burdenedLaborCost: number;
  directCommission: number;
  commissionBurden: number;
  burdenedCommission: number;
  financingFee: number;
  totalCogs: number;
  grossMarginAmount: number;
  grossMarginPercent: number;
  postFinancingContribution: number;
  postFinancingMarginPercent: number;
  effectiveFinancing: EffectiveFinancingPolicy;
}

export function calculateReverseRepairPrice(input: ReverseRepairInput): ReverseRepairResult {
  const priceVal = Math.max(0, Number.isFinite(input.sellingPrice) ? input.sellingPrice : 0);
  const partsVal = Math.max(0, Number.isFinite(input.partsCost) ? input.partsCost : 0);
  const taxRate = (input.salesTaxPercent || 0) / 100;
  const burdenRate = (input.laborBurdenPercent || 0) / 100;
  const commissionRate = (input.commissionPercent || 0) / 100;
  const financingRate = (input.financingFeePercent || 0) / 100;
  const numTechs = Math.max(1, input.numTechs ?? 1);
  const isHourly = input.laborMode === "hours" || input.laborMode === "dollars";

  const salesTax = partsVal * taxRate;
  const subtotal1 = partsVal + salesTax;

  const ahTechPayMult = input.afterHours
    ? (typeof input.afterHoursTechPayMultiplier === "number" && Number.isFinite(input.afterHoursTechPayMultiplier) && input.afterHoursTechPayMultiplier > 0
        ? input.afterHoursTechPayMultiplier
        : 1.5)
    : 1;
  const directLaborCost = isHourly ? Math.max(0, input.highestTechRate || 0) * ahTechPayMult * Math.max(0, input.laborHours || 0) * numTechs : 0;
  const laborBurden = directLaborCost * burdenRate;
  const burdenedLaborCost = directLaborCost + laborBurden;

  const directCommission = priceVal * commissionRate;
  const commissionBurden = directCommission * burdenRate;
  const burdenedCommission = directCommission + commissionBurden;
  const financingFee = priceVal * financingRate;

  const effectiveFinancing = resolveEffectiveFinancingPolicy(
    "repair_gm",
    input.financingRecoveryPolicy ?? "legacy",
    input.financingReportingPolicy ?? "legacy",
  );
  const financingInCogs = effectiveFinancing.includeInCogs ? financingFee : 0;
  const totalCogs = subtotal1 + burdenedLaborCost + burdenedCommission + financingInCogs;
  const grossMarginAmount = priceVal - totalCogs;
  const grossMarginPercent = priceVal > 0 ? (grossMarginAmount / priceVal) * 100 : 0;
  const postFinancingContribution = effectiveFinancing.includeInCogs
    ? grossMarginAmount
    : grossMarginAmount - financingFee;
  const postFinancingMarginPercent = priceVal > 0 ? (postFinancingContribution / priceVal) * 100 : 0;

  return {
    salesTax,
    subtotal1,
    directLaborCost,
    laborBurden,
    burdenedLaborCost,
    directCommission,
    commissionBurden,
    burdenedCommission,
    financingFee,
    totalCogs,
    grossMarginAmount,
    grossMarginPercent,
    postFinancingContribution,
    postFinancingMarginPercent,
    effectiveFinancing,
  };
}

export interface LaborBillingRateInput {
  highestTechRate: number;
  annualPaidHours: number;
  billableUtilizationPercent: number;
  annualTruckFieldCost: number;
  laborBurdenPercent: number;
  targetOverheadPercent: number;
  targetOperatingProfitPercent: number;
  laborRateRoundingIncrement: number;
}

export interface LaborBillingRateResult {
  annualBillableHours: number;
  burdenedHourlyWage: number;
  laborCostPerBillableHour: number;
  truckCostPerBillableHour: number;
  directCostPerBillableHour: number;
  recoveryMargin: number;
  rawLaborRate: number;
  recommendedLaborRate: number;
  impliedWageMultiplier: number;
  isComplete: boolean;
  missingInputs: string[];
}

/**
 * Pure cost-buildup customer labor billing rate engine.
 * Keeps technician compensation (highestTechRate), burdened labor cost,
 * and customer billing labor rate explicitly distinct.
 * When required technician compensation is missing/zero, marks the result incomplete
 * and withholds a recommended billing rate so truck-only costs are never presented as fully loaded.
 */
export function calculateLaborBillingRate(input: LaborBillingRateInput): LaborBillingRateResult {
  const highestTechRate = Math.max(0, Number.isFinite(input.highestTechRate) ? input.highestTechRate : 0);
  const annualPaidHours = Math.max(0, Number.isFinite(input.annualPaidHours) ? input.annualPaidHours : 0);
  const billableUtil = Math.max(0, Number.isFinite(input.billableUtilizationPercent) ? input.billableUtilizationPercent : 0) / 100;
  const annualTruckCost = Math.max(0, Number.isFinite(input.annualTruckFieldCost) ? input.annualTruckFieldCost : 0);
  const burdenPct = Math.max(0, Number.isFinite(input.laborBurdenPercent) ? input.laborBurdenPercent : 0) / 100;
  const overheadPct = Math.max(0, Number.isFinite(input.targetOverheadPercent) ? input.targetOverheadPercent : 0) / 100;
  const opProfitPct = Math.max(0, Number.isFinite(input.targetOperatingProfitPercent) ? input.targetOperatingProfitPercent : 0) / 100;
  const roundingIncrement = Math.max(0, Number.isFinite(input.laborRateRoundingIncrement) ? input.laborRateRoundingIncrement : 0);

  const missingInputs: string[] = [];
  if (highestTechRate <= 0) missingInputs.push("highestTechRate");
  if (annualPaidHours <= 0) missingInputs.push("annualPaidHours");
  if (billableUtil <= 0) missingInputs.push("billableUtilizationPercent");
  const recoveryMargin = 1 - overheadPct - opProfitPct;
  if (recoveryMargin <= 0) missingInputs.push("recoveryMargin");

  const annualBillableHours = annualPaidHours * billableUtil;
  const burdenedHourlyWage = highestTechRate * (1 + burdenPct);
  const laborCostPerBillableHour = billableUtil > 0 ? burdenedHourlyWage / billableUtil : 0;
  const truckCostPerBillableHour = annualBillableHours > 0 ? annualTruckCost / annualBillableHours : 0;
  const directCostPerBillableHour = laborCostPerBillableHour + truckCostPerBillableHour;
  const isComplete = missingInputs.length === 0;
  const rawLaborRate = isComplete ? directCostPerBillableHour / recoveryMargin : 0;
  const recommendedLaborRate = isComplete
    ? (roundingIncrement > 0 ? Math.ceil((rawLaborRate - 1e-12) / roundingIncrement) * roundingIncrement : rawLaborRate)
    : 0;
  const impliedWageMultiplier = isComplete && highestTechRate > 0 ? recommendedLaborRate / highestTechRate : 0;

  return {
    annualBillableHours,
    burdenedHourlyWage,
    laborCostPerBillableHour,
    truckCostPerBillableHour,
    directCostPerBillableHour,
    recoveryMargin,
    rawLaborRate,
    recommendedLaborRate,
    impliedWageMultiplier,
    isComplete,
    missingInputs,
  };
}

export type ResolvedFormulaVersionResult =
  | {
      supported: true;
      effectiveVersion:
        | typeof LEGACY_PHASE1_FORMULA_VERSION
        | typeof LEGACY_PHASE2_FORMULA_VERSION
        | typeof LEGACY_PHASE3_FORMULA_VERSION
        | typeof PRICING_FORMULA_VERSION;
      additionalCostPolicy: AdditionalCostPolicy;
      financingRecoveryPolicy: FinancingRecoveryPolicy;
      financingReportingPolicy: FinancingReportingPolicy;
    }
  | {
      supported: false;
      effectiveVersion: string;
      error: string;
    };

/**
 * Resolves exact execution policies for a persisted push job based on its stored formulaVersion.
 * - Absent or Phase 1 ("2026-12-phase1-v1"): enforces Phase 1 legacy semantics (pass_through / legacy).
 * - Phase 2 ("2026-12-phase2-v1"): uses the job's persisted Phase 2 financial policies & Phase 2 formulas.
 * - Phase 3 ("2026-12-phase3-v1"): uses the job's persisted policies & Phase 3 After Hours / labor-basis formulas.
 * - Unknown/unsupported version: fails closed so jobs are never silently mispriced.
 */
export function resolveJobFormulaVersionPolicies(params: {
  formulaVersion?: string;
  additionalCostPolicy?: AdditionalCostPolicy;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
}): ResolvedFormulaVersionResult {
  const version = params.formulaVersion;
  if (!version || version === LEGACY_PHASE1_FORMULA_VERSION) {
    return {
      supported: true,
      effectiveVersion: LEGACY_PHASE1_FORMULA_VERSION,
      additionalCostPolicy: "pass_through",
      financingRecoveryPolicy: "legacy",
      financingReportingPolicy: "legacy",
    };
  }
  if (version === LEGACY_PHASE2_FORMULA_VERSION) {
    return {
      supported: true,
      effectiveVersion: LEGACY_PHASE2_FORMULA_VERSION,
      additionalCostPolicy: params.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: params.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: params.financingReportingPolicy ?? "legacy",
    };
  }
  if (version === LEGACY_PHASE3_FORMULA_VERSION) {
    return {
      supported: true,
      effectiveVersion: LEGACY_PHASE3_FORMULA_VERSION,
      additionalCostPolicy: params.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: params.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: params.financingReportingPolicy ?? "legacy",
    };
  }
  if (version === PRICING_FORMULA_VERSION) {
    return {
      supported: true,
      effectiveVersion: PRICING_FORMULA_VERSION,
      additionalCostPolicy: params.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: params.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: params.financingReportingPolicy ?? "legacy",
    };
  }
  return {
    supported: false,
    effectiveVersion: version,
    error: `Unsupported pricing formula version "${version}". Manual reconciliation is required before executing this push job.`,
  };
}

export type ExternalWriteSafetyCheck =
  | { safe: true }
  | { safe: false; reason: string };

/**
 * Fail-closed financial guard before any external ServiceTitan write (bulk reprice or new task creation).
 * Distinguishes valid zero-cost inputs and explicitly authorized zero-price operations from invalid,
 * non-finite, or mathematically impossible calculations (which must never write $0 externally).
 */
export function assertSafeExternalWritePrice(params: {
  price: number;
  roundedPrice: number;
  denominator: number;
  rawCost: number;
  explicitlyAuthorizedZeroPrice?: boolean;
}): ExternalWriteSafetyCheck {
  const { price, roundedPrice, denominator, rawCost, explicitlyAuthorizedZeroPrice = false } = params;
  if (!Number.isFinite(rawCost) || rawCost < 0) {
    return { safe: false, reason: `Invalid or non-finite raw cost (${String(rawCost)}); refusing external price write.` };
  }
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return { safe: false, reason: `Impossible pricing denominator (${String(denominator)}); refusing external price write.` };
  }
  if (!Number.isFinite(price) || !Number.isFinite(roundedPrice) || roundedPrice < 0) {
    return { safe: false, reason: `Non-finite or negative calculated price (${String(roundedPrice)}); refusing external price write.` };
  }
  if (roundedPrice === 0 && rawCost > 0 && !explicitlyAuthorizedZeroPrice) {
    return { safe: false, reason: `Calculated $0.00 price for positive-cost service ($${rawCost.toFixed(2)}) without explicit zero-price authorization.` };
  }
  return { safe: true };
}

export type PushOperation = "reprice" | "add_new" | "revert" | "retry" | "cancel";
export type PushPermissionLevel = "both" | "reprice_only" | "add_new_only" | "none";

export function isPushPermissionAllowed(
  role: string | undefined,
  pushPermission: PushPermissionLevel | undefined,
  operation: PushOperation,
): boolean {
  if (role === "admin") return true;
  if (role === "everyone" || !role) return false;
  if (!pushPermission || pushPermission === "none") return false;
  if (operation === "add_new") return pushPermission === "both" || pushPermission === "add_new_only";
  // Cancel stops a bulk reprice, so it needs the same permission: adding tasks is not enough.
  if (operation === "reprice" || operation === "revert" || operation === "retry" || operation === "cancel") {
    return pushPermission === "both" || pushPermission === "reprice_only";
  }
  return false;
}

export interface QuoteRecalculationSettings {
  targetMePercent: number;
  salesTaxPercent: number;
  laborMode: string;
  laborHourlyRate: number;
  laborPercent: number;
  laborBurdenPercent: number;
  commissionPercent: number;
  commissionBurdenPercent: number;
  financingFeePercent: number;
  additionalCostPolicy: AdditionalCostPolicy;
  financingRecoveryPolicy: FinancingRecoveryPolicy;
  financingReportingPolicy: FinancingReportingPolicy;
}

export interface HistoricalQuoteRecord {
  id: number;
  title: string;
  customerName?: string | null;
  tenantId?: number | null;
  materialsCost: string | number;
  equipmentCost: string | number;
  laborHoursInput?: string | number | null;
  calculatedPrice: string | number;
  calculatedGrossMargin: string | number;
  calculatedEstimatedLabor: string | number;
  calculatedMePercent: string | number;
  calculatedLaborRate?: string | number | null;
  subcontractorCost?: string | number | null;
  craneCost?: string | number | null;
  permitCost?: string | number | null;
  afterHours?: boolean;
  calculationMode?: string | null;
  formulaVersion?: string | null;
  calculationSnapshot?: string | null;
}

export type QuoteRecalculationResult =
  | {
      supported: false;
      missingFields: string[];
      reason: string;
    }
  | {
      supported: true;
      calculationMode: "system_me" | "system_gm" | "repair_markup" | "repair_gm";
      originalPrice: number;
      recalculatedPrice: number;
      dollarDiff: number;
      percentDiff: number;
      originalGrossMarginPercent: number;
      recalculatedGrossMarginPercent: number;
      recalculatedPostFinancingMarginPercent: number;
      recalculatedEstimatedLabor: number;
      recalculatedMePercent: number;
      originalFormulaVersion: string;
      currentFormulaVersion: typeof PRICING_FORMULA_VERSION;
      originalPolicies: {
        additionalCostPolicy: AdditionalCostPolicy;
        financingRecoveryPolicy: FinancingRecoveryPolicy;
        financingReportingPolicy: FinancingReportingPolicy;
      };
      currentPolicies: {
        additionalCostPolicy: AdditionalCostPolicy;
        financingRecoveryPolicy: FinancingRecoveryPolicy;
        financingReportingPolicy: FinancingReportingPolicy;
      };
      changedAssumptions: string[];
      snapshotJson: string;
    };

/**
 * Pure explicit recalculation engine for historical quotes using current workspace settings.
 * Preserves quote-specific costs, quantities, discounts, rebates, and overrides while applying
 * current workspace financial policies and the current pricing formula version.
 * Fails safely if a historical quote lacks required inputs (never fabricates missing data).
 */
export function recalculateHistoricalQuote(
  quote: HistoricalQuoteRecord,
  currentSettings: QuoteRecalculationSettings,
): QuoteRecalculationResult {
  let parsedSnapshot: any = null;
  if (quote.calculationSnapshot) {
    try {
      parsedSnapshot = JSON.parse(quote.calculationSnapshot);
    } catch {
      return {
        supported: false,
        missingFields: ["calculationSnapshot"],
        reason: "Historical quote snapshot is corrupted and cannot be safely recalculated.",
      };
    }
  }

  const mode = quote.calculationMode ?? parsedSnapshot?.calculationMode ?? null;
  if (!mode || !["system_me", "system_gm", "repair_markup", "repair_gm"].includes(mode)) {
    return {
      supported: false,
      missingFields: ["calculationMode"],
      reason: "This historical quote predates calculation-mode snapshots and lacks the inputs required for safe recalculation.",
    };
  }

  const matVal = Number(quote.materialsCost);
  const equipVal = Number(quote.equipmentCost);
  if (!Number.isFinite(matVal) || !Number.isFinite(equipVal) || matVal < 0 || equipVal < 0) {
    return {
      supported: false,
      missingFields: ["materialsCost", "equipmentCost"],
      reason: "Historical material or equipment cost is missing or invalid.",
    };
  }

  const originalPrice = Number(quote.calculatedPrice) || 0;
  const originalGrossMarginPercent = Number(quote.calculatedGrossMargin) || 0;
  const originalFormulaVersion = quote.formulaVersion ?? parsedSnapshot?.formulaVersion ?? LEGACY_PHASE1_FORMULA_VERSION;
  const originalPolicies = {
    additionalCostPolicy: (parsedSnapshot?.additionalCostPolicy ?? "pass_through") as AdditionalCostPolicy,
    financingRecoveryPolicy: (parsedSnapshot?.financingRecoveryPolicy ?? "legacy") as FinancingRecoveryPolicy,
    financingReportingPolicy: (parsedSnapshot?.financingReportingPolicy ?? "legacy") as FinancingReportingPolicy,
  };
  const currentPolicies = {
    additionalCostPolicy: currentSettings.additionalCostPolicy,
    financingRecoveryPolicy: currentSettings.financingRecoveryPolicy,
    financingReportingPolicy: currentSettings.financingReportingPolicy,
  };

  const inputs = parsedSnapshot?.inputs ?? {};
  const subVal = Number(quote.subcontractorCost ?? inputs.subVal ?? 0) || 0;
  const craneVal = Number(quote.craneCost ?? inputs.craneVal ?? 0) || 0;
  const permitVal = Number(quote.permitCost ?? inputs.permitVal ?? 0) || 0;
  const otherCogs = subVal + craneVal + permitVal;
  const rebates = (Number(inputs.oemRebate) || 0) + (Number(inputs.utilityRebate) || 0);
  const discount = Number(inputs.discount) || 0;
  const discountMode: "dollar" | "percent" = inputs.discountMode === "percent" ? "percent" : "dollar";
  const roundUp = Boolean(inputs.roundUp);

  const changedAssumptions: string[] = [];
  if (originalFormulaVersion !== PRICING_FORMULA_VERSION) {
    changedAssumptions.push(`Formula version: ${originalFormulaVersion} -> ${PRICING_FORMULA_VERSION}`);
  }
  if (originalPolicies.additionalCostPolicy !== currentPolicies.additionalCostPolicy) {
    changedAssumptions.push(`Additional costs: ${originalPolicies.additionalCostPolicy} -> ${currentPolicies.additionalCostPolicy}`);
  }
  if (originalPolicies.financingRecoveryPolicy !== currentPolicies.financingRecoveryPolicy) {
    changedAssumptions.push(`Financing recovery: ${originalPolicies.financingRecoveryPolicy} -> ${currentPolicies.financingRecoveryPolicy}`);
  }
  if (originalPolicies.financingReportingPolicy !== currentPolicies.financingReportingPolicy) {
    changedAssumptions.push(`Financing reporting: ${originalPolicies.financingReportingPolicy} -> ${currentPolicies.financingReportingPolicy}`);
  }

  if (mode === "system_me" || mode === "system_gm") {
    const laborMode = inputs.laborMode ?? currentSettings.laborMode;
    const laborHours = Number(inputs.hoursVal ?? quote.laborHoursInput ?? 0) || 0;
    const laborPercent = Number(inputs.laborPercent ?? currentSettings.laborPercent) || 0;
    const numTechs = Math.max(1, Number(inputs.numTechs) || 1);
    const targetMe = Number(inputs.targetMe ?? quote.calculatedMePercent ?? currentSettings.targetMePercent);
    const targetGm = Number(inputs.targetGm ?? quote.calculatedGrossMargin);

    const calc = calculateSystemPrice({
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationMode: mode === "system_gm" ? "gm" : "me",
      materialsCost: matVal,
      equipmentCost: equipVal,
      targetMePercent: mode === "system_me" ? targetMe : undefined,
      targetGmPercent: mode === "system_gm" ? targetGm : undefined,
      salesTaxPercent: currentSettings.salesTaxPercent,
      laborMode,
      laborHours,
      laborHourlyRate: currentSettings.laborHourlyRate,
      numTechs,
      laborPercent,
      laborBurdenPercent: currentSettings.laborBurdenPercent,
      commissionPercent: currentSettings.commissionPercent,
      commissionBurdenPercent: currentSettings.commissionBurdenPercent,
      financingFeePercent: currentSettings.financingFeePercent,
      otherCogs,
      rebates,
      discount,
      discountMode,
      additionalCostPolicy: currentPolicies.additionalCostPolicy,
      financingRecoveryPolicy: currentPolicies.financingRecoveryPolicy,
      financingReportingPolicy: currentPolicies.financingReportingPolicy,
      roundUp,
    });

    const safety = assertSafeExternalWritePrice({
      price: calc.price,
      roundedPrice: calc.roundedPrice,
      denominator: calc.denominator,
      rawCost: matVal + equipVal,
    });
    if (!safety.safe) {
      return { supported: false, missingFields: [], reason: safety.reason };
    }

    const dollarDiff = Math.round((calc.roundedPrice - originalPrice) * 100) / 100;
    const percentDiff = originalPrice > 0 ? (dollarDiff / originalPrice) * 100 : 0;
    const snapshotJson = JSON.stringify({
      calculationMode: mode,
      formulaVersion: PRICING_FORMULA_VERSION,
      additionalCostPolicy: currentPolicies.additionalCostPolicy,
      financingRecoveryPolicy: currentPolicies.financingRecoveryPolicy,
      financingReportingPolicy: currentPolicies.financingReportingPolicy,
      inputs: { ...inputs, matVal, equipVal, subVal, craneVal, permitVal },
      outputs: {
        price: calc.roundedPrice,
        grossMarginPercent: calc.grossMarginPercent,
        postFinancingMarginPercent: calc.postFinancingMarginPercent,
        estimatedLabor: calc.roundedEstimatedLabor,
      },
      recalculatedFromQuoteId: quote.id,
    });

    return {
      supported: true,
      calculationMode: mode,
      originalPrice,
      recalculatedPrice: calc.roundedPrice,
      dollarDiff,
      percentDiff,
      originalGrossMarginPercent,
      recalculatedGrossMarginPercent: calc.grossMarginPercent,
      recalculatedPostFinancingMarginPercent: calc.postFinancingMarginPercent,
      recalculatedEstimatedLabor: calc.roundedEstimatedLabor,
      recalculatedMePercent: calc.mePercent,
      originalFormulaVersion,
      currentFormulaVersion: PRICING_FORMULA_VERSION,
      originalPolicies,
      currentPolicies,
      changedAssumptions,
      snapshotJson,
    };
  } else {
    const partsCost = matVal + equipVal;
    const laborMode = inputs.laborMode ?? currentSettings.laborMode;
    const laborHours = Number(inputs.laborHours ?? quote.laborHoursInput ?? 0) || 0;
    const highestTechRate = Number(inputs.highestTechRate ?? quote.calculatedLaborRate ?? currentSettings.laborHourlyRate) || 0;
    const targetGm = Number(inputs.targetGm ?? quote.calculatedGrossMargin);
    const materialMarkup = Number(inputs.materialMarkup ?? 200);

    const calc = calculateRepairPrice({
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationMode: mode === "repair_gm" ? "gm" : "markup",
      partsCost,
      materialMarkupPercent: mode === "repair_markup" ? materialMarkup : undefined,
      targetGmPercent: mode === "repair_gm" ? targetGm : undefined,
      salesTaxPercent: currentSettings.salesTaxPercent,
      laborMode,
      laborHours,
      laborHourlyRate: currentSettings.laborHourlyRate,
      highestTechRate,
      numTechs: Math.max(1, Number(inputs.numTechs) || 1),
      laborBurdenPercent: currentSettings.laborBurdenPercent,
      commissionPercent: currentSettings.commissionPercent,
      financingFeePercent: currentSettings.financingFeePercent,
      afterHours: Boolean(quote.afterHours ?? inputs.afterHours),
      financingRecoveryPolicy: currentPolicies.financingRecoveryPolicy,
      financingReportingPolicy: currentPolicies.financingReportingPolicy,
      roundUp,
    });

    const safety = assertSafeExternalWritePrice({
      price: calc.price,
      roundedPrice: calc.roundedPrice,
      denominator: calc.denominator,
      rawCost: partsCost,
    });
    if (!safety.safe) {
      return { supported: false, missingFields: [], reason: safety.reason };
    }

    const dollarDiff = Math.round((calc.roundedPrice - originalPrice) * 100) / 100;
    const percentDiff = originalPrice > 0 ? (dollarDiff / originalPrice) * 100 : 0;
    const snapshotJson = JSON.stringify({
      calculationMode: mode,
      formulaVersion: PRICING_FORMULA_VERSION,
      additionalCostPolicy: currentPolicies.additionalCostPolicy,
      financingRecoveryPolicy: currentPolicies.financingRecoveryPolicy,
      financingReportingPolicy: currentPolicies.financingReportingPolicy,
      inputs: { ...inputs, partsCost, laborHours, highestTechRate },
      outputs: {
        price: calc.roundedPrice,
        grossMarginPercent: calc.grossMarginPercent,
        postFinancingMarginPercent: calc.postFinancingMarginPercent,
      },
      recalculatedFromQuoteId: quote.id,
    });

    return {
      supported: true,
      calculationMode: mode,
      originalPrice,
      recalculatedPrice: calc.roundedPrice,
      dollarDiff,
      percentDiff,
      originalGrossMarginPercent,
      recalculatedGrossMarginPercent: calc.grossMarginPercent,
      recalculatedPostFinancingMarginPercent: calc.postFinancingMarginPercent,
      recalculatedEstimatedLabor: calc.burdenedLaborCost,
      recalculatedMePercent: calc.roundedPrice > 0 ? (calc.subtotal1 / calc.roundedPrice) * 100 : 0,
      originalFormulaVersion,
      currentFormulaVersion: PRICING_FORMULA_VERSION,
      originalPolicies,
      currentPolicies,
      changedAssumptions,
      snapshotJson,
    };
  }
}



