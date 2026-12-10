/**
 * Shared pure financial pricing and validation engine for all four Pricebook Calculator workflows:
 * 1. System Target M&E
 * 2. System Target GM
 * 3. Repair Material Markup
 * 4. Repair Target GM
 *
 * Used identically by bulk pushes, new task previews/creation, retries, and regression tests.
 */

export const PRICING_FORMULA_VERSION = "2026-12-phase1-v1" as const;

export type SystemCalculationMode = "me" | "gm";
export type RepairCalculationMode = "markup" | "gm";
export type AnyCalculationMode = SystemCalculationMode | RepairCalculationMode;

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export interface SystemPricingInput {
  calculationMode: SystemCalculationMode;
  materialsCost: number;
  equipmentCost: number;
  targetMePercent?: number;
  targetGmPercent?: number;
  salesTaxPercent: number;
  laborMode: "hours" | "percent" | string;
  laborHours: number;
  laborHourlyRate: number;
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
  grossMarginAmount: number;
  grossMarginPercent: number;
  mePercent: number;
  denominator: number;
}

export interface RepairPricingInput {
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
  afterHoursPricingMultiplier?: number;
  roundUp: boolean;
}

export interface RepairPricingResult {
  price: number;
  roundedPrice: number;
  rawParts: number;
  salesTax: number;
  subtotal1: number;
  markupAmount: number;
  subtotal2: number;
  directLaborCost: number;
  laborBurden: number;
  burdenedLaborCost: number;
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
  impliedMarkupPercent: number;
  denominator: number;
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
      const g = input.targetGmPercent / 100;
      const c = ((input.commissionPercent as number) / 100) * (1 + (input.commissionBurdenPercent as number) / 100);
      const f = (input.financingFeePercent as number) / 100;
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
      const c = ((input.commissionPercent as number) / 100) * (1 + (input.laborBurdenPercent as number) / 100);
      const f = (input.financingFeePercent as number) / 100;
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
      const g = input.targetGmPercent / 100;
      const c = ((input.commissionPercent as number) / 100) * (1 + (input.laborBurdenPercent as number) / 100);
      const denomGM = 1 - g - c;
      if (!Number.isFinite(denomGM) || denomGM <= 0) {
        errors.push(
          `Mathematically impossible Target GM %: remaining price denominator is ${(denomGM * 100).toFixed(2)}% (must be > 0%). Reduce Target GM % or commission %.`,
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
  const otherCogs = input.otherCogs ?? 0;
  const rebates = input.rebates ?? 0;

  const c = commissionRate * (1 + commissionBurdenRate);
  const f = financingRate;

  let price = 0;
  let directLabor = 0;
  let laborCost = 0;
  let denominator = 1;

  if (input.calculationMode === "gm") {
    const g = (input.targetGmPercent ?? 0) / 100;
    if (input.laborMode === "hours") {
      directLabor = (input.laborHours || 0) * numTechs * (input.laborHourlyRate || 0);
      laborCost = directLabor * (1 + laborBurdenRate);
      denominator = 1 - g - c - f;
      price = denominator > 0 ? (totalMe + laborCost - rebates * (1 - g)) / denominator : 0;
    } else {
      const lp = laborPercentRate * (1 + laborBurdenRate);
      denominator = 1 - g - c - f - lp;
      price = denominator > 0 ? (totalMe - rebates * (1 - g)) / denominator : 0;
      laborCost = price * lp;
      directLabor = price * laborPercentRate;
    }
    price += otherCogs;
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
      directLabor = (input.laborHours || 0) * numTechs * (input.laborHourlyRate || 0);
      laborCost = directLabor * (1 + laborBurdenRate);
    } else {
      directLabor = price * laborPercentRate;
      laborCost = directLabor * (1 + laborBurdenRate);
    }
  }

  const roundedPrice = input.roundUp ? Math.ceil(price) : Math.round(price * 100) / 100;
  const commissionCost = price * c;
  const financingCost = price * f;
  const estimatedLabor = laborCost + commissionCost + tax + financingCost;
  const roundedEstimatedLabor = Math.round(estimatedLabor * 100) / 100;

  const effectiveRevenue = roundedPrice + rebates;
  const totalCogs = totalMe + laborCost + roundedPrice * c + roundedPrice * f + otherCogs;
  const grossMarginAmount = effectiveRevenue - totalCogs;
  const grossMarginPercent = effectiveRevenue > 0 ? (grossMarginAmount / effectiveRevenue) * 100 : 0;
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
    grossMarginAmount,
    grossMarginPercent,
    mePercent,
    denominator,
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

  const salesTax = rawParts * taxRate;
  const subtotal1 = rawParts + salesTax;
  const c = commissionRate * (1 + burdenRate);

  const effectiveTechRate =
    typeof input.highestTechRate === "number" && input.highestTechRate > 0
      ? input.highestTechRate
      : Math.max(0, input.laborHourlyRate || 0);

  let markupAmount = 0;
  let subtotal2 = subtotal1;
  let directLaborCost = 0;
  let laborBurden = 0;
  let burdenedLaborCost = 0;
  let subtotal3 = subtotal1;
  let directCommission = 0;
  let commissionBurden = 0;
  let burdenedCommission = 0;
  let subtotal4 = 0;
  let financingFee = 0;
  let price = 0;
  let denominator = 1;
  let techLaborBurdened = 0;
  let impliedMarkupPercent = 0;

  if (input.calculationMode === "gm") {
    const g = (input.targetGmPercent ?? 0) / 100;
    denominator = 1 - g - c;
    const ahMult = afterHours ? 1.5 : 1;

    if (isHourly) {
      techLaborBurdened = hours * numTechs * effectiveTechRate * ahMult * (1 + burdenRate);
      directLaborCost = hours * numTechs * (input.laborHourlyRate || 0) * ahMult;
      laborBurden = directLaborCost * burdenRate;
      burdenedLaborCost = directLaborCost + laborBurden;
      price = denominator > 0 ? (subtotal1 + techLaborBurdened) / denominator : 0;
      if (subtotal1 > 0 && denominator > 0) {
        const impliedMarkedUpParts = price * denominator - techLaborBurdened;
        impliedMarkupPercent = (impliedMarkedUpParts / subtotal1 - 1) * 100;
      }
    } else {
      price = denominator > 0 ? subtotal1 / denominator : 0;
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
      const effectiveHourly = afterHours ? (input.laborHourlyRate || 0) * 1.5 : (input.laborHourlyRate || 0);
      directLaborCost = hours * numTechs * effectiveHourly;
      laborBurden = directLaborCost * burdenRate;
      burdenedLaborCost = directLaborCost + laborBurden;
      const markupTechRate =
        typeof input.highestTechRate === "number" && input.highestTechRate > 0 ? input.highestTechRate : 0;
      techLaborBurdened = hours * numTechs * markupTechRate * (1 + burdenRate);
      subtotal3 = subtotal2 + burdenedLaborCost;
    } else {
      subtotal3 = subtotal2;
    }

    denominator = 1 - c - financingRate;
    const basePrice = denominator > 0 ? subtotal3 / denominator : subtotal3;
    price = afterHours ? basePrice * afterHoursPricingMultiplier : basePrice;

    directCommission = price * commissionRate;
    commissionBurden = directCommission * burdenRate;
    burdenedCommission = directCommission + commissionBurden;
    financingFee = price * financingRate;
    subtotal4 = subtotal3 + burdenedCommission;
  }

  const roundedPrice = input.roundUp ? Math.ceil(price) : Math.round(price * 100) / 100;
  // COGS matches RepairGMCalculator.tsx / RepairCalculator.tsx:
  // COGS = partsAtCost (subtotal1) + techLaborBurdened + burdenedCommission (financing excluded from COGS)
  const cogs = subtotal1 + (isHourly ? techLaborBurdened : 0) + roundedPrice * c;
  const grossMarginAmount = roundedPrice - cogs;
  const grossMarginPercent = roundedPrice > 0 ? (grossMarginAmount / roundedPrice) * 100 : 0;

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
    impliedMarkupPercent,
    denominator,
  };
}
