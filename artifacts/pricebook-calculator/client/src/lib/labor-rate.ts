import { PRICING_DEFAULTS } from "@shared/schema";
import type { Settings } from "@shared/schema";

function numSetting(raw: string | null | undefined, fallback: number): number {
  const parsed = parseFloat(raw ?? "");
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function computeTenantRecommendedLaborRate(techRate: number, settings: Settings): number {
  const burdenPct = numSetting(settings.laborBurdenPercent, PRICING_DEFAULTS.LABOR_BURDEN_PCT) / 100;
  const overheadPct = numSetting(settings.targetOverheadPercent, PRICING_DEFAULTS.TARGET_OVERHEAD_PCT) / 100;
  const operatingProfitPct = numSetting(settings.targetOperatingProfitPercent, PRICING_DEFAULTS.TARGET_OPERATING_PROFIT_PCT) / 100;
  const billableUtilization = numSetting(settings.billableUtilizationPercent, PRICING_DEFAULTS.BILLABLE_UTILIZATION_PCT) / 100;
  const annualPaidHours = numSetting(settings.annualPaidHours, PRICING_DEFAULTS.ANNUAL_PAID_HOURS);
  const annualTruckCost = numSetting(settings.annualTruckFieldCost, PRICING_DEFAULTS.ANNUAL_TRUCK_FIELD_COST);
  const roundingIncrement = numSetting(settings.laborRateRoundingIncrement, PRICING_DEFAULTS.ROUNDING_INCREMENT);
  const annualBillableHours = annualPaidHours * billableUtilization;
  const truckCostPerBillableHour = annualBillableHours > 0
    ? annualTruckCost / annualBillableHours
    : 0;
  const burdenedWage = techRate * (1 + burdenPct);
  const laborCostPerBillableHour = billableUtilization > 0 ? burdenedWage / billableUtilization : 0;
  const recoveryMargin = 1 - overheadPct - operatingProfitPct;
  const rawRate = recoveryMargin > 0
    ? (laborCostPerBillableHour + truckCostPerBillableHour) / recoveryMargin
    : 0;

  return roundingIncrement > 0
    ? Math.ceil(rawRate / roundingIncrement) * roundingIncrement
    : rawRate;
}
