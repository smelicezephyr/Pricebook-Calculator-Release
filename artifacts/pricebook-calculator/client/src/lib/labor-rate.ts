import { ZEPHYR_STANDARDS } from "@shared/schema";
import type { Settings } from "@shared/schema";

export function computeTenantRecommendedLaborRate(techRate: number, settings: Settings): number {
  const burdenPct = parseFloat(settings.laborBurdenPercent) / 100 || 0;
  const overheadPct = ZEPHYR_STANDARDS.TARGET_OVERHEAD_PCT / 100;
  const operatingProfitPct = ZEPHYR_STANDARDS.TARGET_OPERATING_PROFIT_PCT / 100;
  const billableUtilization = ZEPHYR_STANDARDS.BILLABLE_UTILIZATION_PCT / 100;
  const annualBillableHours = ZEPHYR_STANDARDS.ANNUAL_PAID_HOURS * billableUtilization;
  const truckCostPerBillableHour = annualBillableHours > 0
    ? ZEPHYR_STANDARDS.ANNUAL_TRUCK_FIELD_COST / annualBillableHours
    : 0;
  const burdenedWage = techRate * (1 + burdenPct);
  const laborCostPerBillableHour = billableUtilization > 0 ? burdenedWage / billableUtilization : 0;
  const recoveryMargin = 1 - overheadPct - operatingProfitPct;
  const rawRate = recoveryMargin > 0
    ? (laborCostPerBillableHour + truckCostPerBillableHour) / recoveryMargin
    : 0;

  return ZEPHYR_STANDARDS.ROUNDING_INCREMENT > 0
    ? Math.ceil(rawRate / ZEPHYR_STANDARDS.ROUNDING_INCREMENT) * ZEPHYR_STANDARDS.ROUNDING_INCREMENT
    : rawRate;
}
