import { useState, useEffect, useRef } from "react";
import { useSettings } from "@/hooks/use-settings";
import { useAuth } from "@/contexts/AuthContext";
import { useCalculatorState } from "@/contexts/CalculatorContext";
import { useCreateQuote } from "@/hooks/use-quotes";
import { InputMoney } from "@/components/InputMoney";
import { TechCompensationBanner } from "@/components/TechCompensationBanner";
import { ResultsCard } from "@/components/ResultsCard";
import { RevealPriceGate } from "@/components/RevealPriceGate";
import { TenantTaxSelector } from "@/components/TenantTaxSelector";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { RefreshCw, Target, Loader2, Save, Moon, DollarSign } from "lucide-react";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { toPng } from "html-to-image";
import { useToast } from "@/hooks/use-toast";
import { useTenants } from "@/hooks/use-tenants";
import type { Settings } from "@shared/schema";
import { PRICING_DEFAULTS } from "@shared/schema";
import { calculateRepairPrice, PRICING_FORMULA_VERSION } from "@shared/pricing";

function safeNum(raw: string | null | undefined, fallback: number): number {
  const n = parseFloat(raw ?? "");
  return Number.isNaN(n) ? fallback : n;
}

function computeRecommendedLaborRate(s: Settings): number {
  const highestTechRate = safeNum(s.highestTechRate, 0);
  if (highestTechRate <= 0) return 0;
  const annualPaidHours = safeNum(s.annualPaidHours, PRICING_DEFAULTS.ANNUAL_PAID_HOURS);
  const billableUtil = safeNum(s.billableUtilizationPercent, PRICING_DEFAULTS.BILLABLE_UTILIZATION_PCT) / 100;
  const annualTruckCost = safeNum(s.annualTruckFieldCost, PRICING_DEFAULTS.ANNUAL_TRUCK_FIELD_COST);
  const roundingIncrement = safeNum(s.laborRateRoundingIncrement, PRICING_DEFAULTS.ROUNDING_INCREMENT);
  const overheadPct = safeNum(s.targetOverheadPercent, PRICING_DEFAULTS.TARGET_OVERHEAD_PCT) / 100;
  const opProfitPct = safeNum(s.targetOperatingProfitPercent, PRICING_DEFAULTS.TARGET_OPERATING_PROFIT_PCT) / 100;
  const burdenPct = safeNum(s.laborBurdenPercent, PRICING_DEFAULTS.LABOR_BURDEN_PCT) / 100;

  const annualBillableHours = annualPaidHours * billableUtil;
  const burdenedHourlyWage = highestTechRate * (1 + burdenPct);
  const laborCostPerBillableHour = burdenedHourlyWage / billableUtil;
  const truckCostPerBillableHour = annualBillableHours > 0 ? annualTruckCost / annualBillableHours : 0;
  const directCostPerBillableHour = laborCostPerBillableHour + truckCostPerBillableHour;
  const recoveryMargin = 1 - overheadPct - opProfitPct;
  if (recoveryMargin <= 0) return 0;
  const rawLaborRate = directCostPerBillableHour / recoveryMargin;
  return Math.ceil(rawLaborRate / roundingIncrement) * roundingIncrement;
}

export default function RepairGMCalculator() {
  const { toast } = useToast();
  const { isPriceGated, isReporting, isAdmin } = useAuth();
  const { setRepairGmSnapshot } = useCalculatorState();
  const createQuote = useCreateQuote();
  const { tenants: tenantList } = useTenants();
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [isSaveOpen, setIsSaveOpen] = useState(false);
  const [quoteTitle, setQuoteTitle] = useState("");
  const [afterHours, setAfterHours] = useState(false);

  const [partsCost, setPartsCost] = useState("");
  const [salesTaxPercent, setSalesTaxPercent] = useState("6.35");
  const [selectedTenantId, setSelectedTenantId] = useState<number | null>(null);
  const [laborMode, setLaborMode] = useState<"dollars" | "percent">("dollars");
  const [laborRate, setLaborRate] = useState("175.00");
  const [highestTechRate, setHighestTechRate] = useState("");
  const [laborHours, setLaborHours] = useState("");
  const [numTechs, setNumTechs] = useState("1");
  const [commissionPercent, setCommissionPercent] = useState("10.00");
  const [financingFeePercent, setFinancingFeePercent] = useState("4.00");
  const [targetGm, setTargetGm] = useState("");
  const [roundUp, setRoundUp] = useState(true);
  const [hasInitialized, setHasInitialized] = useState(false);
  const { settings, techCompensation, refreshTechRate, isLoading: settingsLoading } = useSettings(selectedTenantId);

  useEffect(() => {
    if (settings && !hasInitialized) {
      setSalesTaxPercent(settings.salesTaxPercent || "6.35");
      const defaultHighestTechRate = parseFloat(settings.highestTechRate || "0") || 0;
      if (defaultHighestTechRate > 0) {
        setHighestTechRate(defaultHighestTechRate.toFixed(2));
        setLaborRate(computeRecommendedLaborRate(settings).toFixed(2));
      } else {
        setLaborRate(settings.laborHourlyRate || "175.00");
      }
      setCommissionPercent(settings.commissionPercent || "10.00");
      setFinancingFeePercent(settings.financingFeePercent || "4.00");
      setTargetGm((parseFloat(settings.grossMarginMinPercent || "52") + 20).toFixed(1));
      setHasInitialized(true);
    }
  }, [settings, hasInitialized]);

  // When TenantTaxSelector silently updates settings with a new tech rate,
  // re-apply the rates even though the page is already initialized.
  useEffect(() => {
    if (!hasInitialized || !settings) return;
    const newTechRate = parseFloat(settings.highestTechRate || "0") || 0;
    if (newTechRate > 0) {
      setHighestTechRate(newTechRate.toFixed(2));
      setLaborRate(computeRecommendedLaborRate(settings).toFixed(2));
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.highestTechRate, settings?.laborHourlyRate]);

  const resetInputs = () => {
    setPartsCost("");
    setLaborHours("");
    setNumTechs("1");
    setLaborMode("dollars");
    setSalesTaxPercent(settings?.salesTaxPercent || "6.35");
    const defaultHighestTechRate = parseFloat(settings?.highestTechRate || "0") || 0;
    if (defaultHighestTechRate > 0) {
      setHighestTechRate(defaultHighestTechRate.toFixed(2));
      setLaborRate(settings ? computeRecommendedLaborRate(settings).toFixed(2) : "175.00");
    } else {
      setHighestTechRate("");
      setLaborRate(settings?.laborHourlyRate || "175.00");
    }
    setCommissionPercent(settings?.commissionPercent || "10.00");
    setFinancingFeePercent(settings?.financingFeePercent || "4.00");
    setTargetGm((parseFloat(settings?.grossMarginMinPercent || "52") + 20).toFixed(1));
    setRoundUp(true);
  };

  const selectedTenant = tenantList.find(t => t.id === selectedTenantId);
  const afterHoursPricingMultiplier = (selectedTenant as any)?.afterHoursMultiplier ?? 1.5;
  const afterHoursTechPayMultiplier = (selectedTenant as any)?.afterHoursTechPayMultiplier ?? 1.5;
  const resolvedCompensationSource =
    techCompensation?.rate != null && techCompensation.rate > 0
      ? techCompensation.source
      : parseFloat(highestTechRate) > 0
        ? "temporary_manual_input"
        : "unavailable";

  const partsVal = parseFloat(partsCost) || 0;
  const laborRateVal = parseFloat(laborRate) || 0;
  const highestTechRateVal = parseFloat(highestTechRate) || 0;
  const hoursVal = parseFloat(laborHours) || 0;
  const numTechsVal = Math.max(1, parseFloat(numTechs) || 1);
  const workspaceBurdenPct = safeNum(settings?.laborBurdenPercent, PRICING_DEFAULTS.LABOR_BURDEN_PCT);
  const burdenRate = workspaceBurdenPct / 100;
  const taxRate = (parseFloat(salesTaxPercent) || 0) / 100;
  const commissionRate = (parseFloat(commissionPercent) || 0) / 100;
  const financingRate = (parseFloat(financingFeePercent) || 0) / 100;
  const parsedTargetGm = targetGm.trim() === "" ? NaN : parseFloat(targetGm);
  const companyMinGm = parseFloat(settings?.grossMarginMinPercent || "52") || 52;
  const isTargetGmInvalid =
    !Number.isFinite(parsedTargetGm) ||
    parsedTargetGm <= 0 ||
    parsedTargetGm >= 100 ||
    (!isReporting && parsedTargetGm < companyMinGm);
  const targetGmError =
    targetGm.trim() === ""
      ? "Enter a target gross margin percentage."
      : !Number.isFinite(parsedTargetGm) || parsedTargetGm <= 0 || parsedTargetGm >= 100
      ? "Target gross margin must be between 1% and 99%."
      : !isReporting && parsedTargetGm < companyMinGm
      ? `Target gross margin cannot be below your company's minimum of ${companyMinGm}%.`
      : null;
  const targetGmVal = isTargetGmInvalid ? 0 : parsedTargetGm;
  const g = targetGmVal / 100;

  const [results, setResults] = useState({
    price: 0,
    estimatedLabor: 0,
    directLaborCost: 0,
    laborRate: 0,
    solvedMarkupPct: null as number | null,
    breakdown: {
      materials: 0,
      equipment: 0,
      tax: 0,
      commission: 0,
      financing: 0,
      laborCost: 0,
    },
    metrics: {
      grossMarginPercent: 0,
      grossMarginAmount: 0,
      mePercent: 0,
    },
  });

  useEffect(() => {
    if (isTargetGmInvalid) {
      setResults({
        price: 0,
        estimatedLabor: 0,
        directLaborCost: 0,
        laborRate: 0,
        solvedMarkupPct: null,
        breakdown: { materials: partsVal, equipment: 0, tax: 0, commission: 0, financing: 0, laborCost: 0 },
        metrics: { grossMarginPercent: 0, grossMarginAmount: 0, mePercent: 0 },
      });
      return;
    }

    const res = calculateRepairPrice({
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationMode: "gm",
      partsCost: partsVal,
      targetGmPercent: targetGmVal,
      salesTaxPercent: parseFloat(salesTaxPercent) || 0,
      laborMode,
      laborHours: hoursVal,
      laborHourlyRate: laborRateVal,
      highestTechRate: highestTechRateVal > 0 ? highestTechRateVal : undefined,
      numTechs: numTechsVal,
      laborBurdenPercent: workspaceBurdenPct,
      commissionPercent: parseFloat(commissionPercent) || 0,
      financingFeePercent: parseFloat(financingFeePercent) || 0,
      financingRecoveryPolicy: settings?.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: settings?.financingReportingPolicy ?? "legacy",
      afterHours,
      afterHoursPricingMultiplier,
      afterHoursTechPayMultiplier,
      roundUp,
    });

    const displayPrice = res.compensationBlocked ? 0 : (roundUp ? res.roundedPrice : res.price);
    const estimatedLabor = res.compensationBlocked ? 0 : (res.burdenedLaborCost + res.burdenedCommission + res.salesTax + res.financingFee);
    const totalHours = hoursVal * numTechsVal;
    const laborRateResult = laborMode === "dollars" && totalHours > 0
      ? laborRateVal
      : 0;
    const mePercent = displayPrice > 0 ? (res.subtotal1 / displayPrice) * 100 : 0;

    setResults({
      price: displayPrice,
      estimatedLabor,
      directLaborCost: res.directLaborCost,
      laborRate: laborRateResult,
      solvedMarkupPct: res.impliedMarkupPercent,
      breakdown: {
        materials: partsVal,
        equipment: 0,
        tax: res.salesTax,
        commission: res.burdenedCommission,
        financing: res.financingFee,
        laborCost: res.burdenedLaborCost,
      },
      metrics: {
        grossMarginPercent: res.grossMarginPercent,
        grossMarginAmount: res.grossMarginAmount,
        mePercent,
      },
    });

    if (displayPrice > 0 || partsVal > 0) {
      setRepairGmSnapshot({
        source: "repair_gm",
        sellingPrice: displayPrice > 0 ? displayPrice.toFixed(2) : "",
        partsCost,
        materialMarkup: "200",
        targetGm,
        laborRate,
        laborHours,
        numTechs,
        burdenPercent: String(workspaceBurdenPct),
        salesTaxPercent,
        commissionPercent,
        financingFeePercent,
        highestTechRate,
        laborMode,
        afterHours,
        afterHoursPricingMultiplier,
        afterHoursTechPayMultiplier,
        compensationSource: resolvedCompensationSource,
        roundUp,
        tenantId: selectedTenantId,
        financingRecoveryPolicy: settings?.financingRecoveryPolicy ?? "legacy",
        financingReportingPolicy: settings?.financingReportingPolicy ?? "legacy",
        updatedAt: Date.now(),
      });
    }
  }, [
    partsVal, laborRateVal, highestTechRateVal, hoursVal, numTechsVal,
    salesTaxPercent, commissionPercent, financingFeePercent, targetGmVal, isTargetGmInvalid,
    laborMode, afterHours, afterHoursPricingMultiplier, afterHoursTechPayMultiplier, resolvedCompensationSource, roundUp, settings,
  ]);

  const downloadImage = async () => {
    if (!resultsRef.current) return;
    try {
      const dataUrl = await toPng(resultsRef.current, { cacheBust: true, backgroundColor: "#fff" });
      const link = document.createElement("a");
      link.download = `repair-gm-quote-${new Date().toISOString().split("T")[0]}.png`;
      link.href = dataUrl;
      link.click();
      toast({ title: "Image Saved", description: "The quote image has been downloaded successfully." });
    } catch {
      toast({ variant: "destructive", title: "Error", description: "Failed to save the image." });
    }
  };

  const buildRepairGmSnapshot = () =>
    JSON.stringify({
      calculationMode: "repair_gm",
      formulaVersion: PRICING_FORMULA_VERSION,
      additionalCostPolicy: settings?.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: settings?.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: settings?.financingReportingPolicy ?? "legacy",
      inputs: {
        partsVal,
        targetGm: targetGmVal,
        salesTaxPercent,
        laborMode,
        laborHours: hoursVal,
        numTechs: numTechsVal,
        highestTechRate: highestTechRateVal,
        laborRate: laborRateVal,
        commissionPercent,
        financingFeePercent,
        afterHours,
        afterHoursPricingMultiplier,
        roundUp,
      },
      breakdown: {
        materials: results.breakdown.materials,
        tax: results.breakdown.tax,
        taxedPartsCost: results.breakdown.materials + results.breakdown.tax,
        laborCost: results.breakdown.laborCost,
        commission: results.breakdown.commission,
        financing: results.breakdown.financing,
      },
      outputs: {
        price: results.price,
        grossMarginPercent: results.metrics.grossMarginPercent,
        grossMarginAmount: results.metrics.grossMarginAmount,
        estimatedLabor: results.estimatedLabor,
      },
    });

  const handleSave = () => {
    createQuote.mutate({
      taxRateUsedPercent: salesTaxPercent,
      title: quoteTitle || "Untitled Repair GM Quote",
      tenantId: selectedTenantId,
      materialsCost: partsVal.toString(),
      equipmentCost: "0",
      laborHoursInput: laborMode === "dollars" ? hoursVal.toString() : "0",
      calculatedPrice: results.price.toFixed(2),
      calculatedGrossMargin: results.metrics.grossMarginPercent.toFixed(2),
      calculatedEstimatedLabor: results.estimatedLabor.toFixed(2),
      calculatedMePercent: results.metrics.mePercent.toFixed(2),
      calculatedLaborRate: results.laborRate > 0 ? results.laborRate.toFixed(2) : null,
      subcontractorCost: "0",
      craneCost: "0",
      permitCost: "0",
      afterHours,
      calculationMode: "repair_gm",
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationSnapshot: buildRepairGmSnapshot(),
    } as any, {
      onSuccess: async () => {
        await downloadImage();
        setIsSaveOpen(false);
        setQuoteTitle("");
      },
    });
  };

  if (settingsLoading || !settings) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  const priceKey = results.price.toFixed(2);
  const effectivePriceGated = Boolean(settings?.requirePriceReveal && !isAdmin);
  const locked = effectivePriceGated && revealedKey !== priceKey;

  const handleReveal = async (jobNumber: string, customerName: string) => {
    await createQuote.mutateAsync({
      taxRateUsedPercent: salesTaxPercent,
      title: jobNumber,
      customerName: customerName || null,
      tenantId: selectedTenantId,
      materialsCost: partsVal.toString(),
      equipmentCost: "0",
      laborHoursInput: laborMode === "dollars" ? hoursVal.toString() : "0",
      calculatedPrice: results.price.toFixed(2),
      calculatedGrossMargin: results.metrics.grossMarginPercent.toFixed(2),
      calculatedEstimatedLabor: results.estimatedLabor.toFixed(2),
      calculatedMePercent: results.metrics.mePercent.toFixed(2),
      calculatedLaborRate: results.laborRate > 0 ? results.laborRate.toFixed(2) : null,
      subcontractorCost: "0",
      craneCost: "0",
      permitCost: "0",
      afterHours,
      calculationMode: "repair_gm",
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationSnapshot: buildRepairGmSnapshot(),
    } as any);
    setRevealedKey(priceKey);
  };

  const gmMarginHealth = (() => {
    if (results.price <= 0) {
      return { label: 'Enter costs to calculate', color: 'bg-slate-300', textColor: 'text-muted-foreground', glow: 'none' };
    }
    const gm = results.metrics.grossMarginPercent;
    const min = targetGmVal;
    if (gm >= min) return { label: 'Margin Health: Strong', color: 'bg-emerald-500', textColor: 'text-emerald-600', glow: '0 0 8px 2px rgba(16, 185, 129, 0.6)' };
    if (gm >= min - 2) return { label: 'Margin Health: Caution', color: 'bg-amber-500', textColor: 'text-amber-600', glow: '0 0 8px 2px rgba(245, 158, 11, 0.6)' };
    return { label: 'Margin Health: Low', color: 'bg-red-500', textColor: 'text-red-600', glow: '0 0 8px 2px rgba(239, 68, 68, 0.6)' };
  })();
  const fmtCurrency = (v: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(v);

  return (
    <div className="max-w-5xl mx-auto space-y-8 animate-in fade-in duration-500">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-display font-bold text-foreground">Repair GM Calculator</h1>
          <p className="text-muted-foreground mt-1">
            Enter your repair costs — the calculator solves for the price needed to hit your target gross margin.
          </p>
        </div>
        <div className="flex items-center gap-2 flex-wrap justify-end">
          <Button
            variant={afterHours ? "default" : "outline"}
            onClick={() => setAfterHours(v => !v)}
            className={`gap-2 font-bold transition-all ${afterHours ? "bg-red-600 hover:bg-red-700 text-white border-red-600 shadow-lg shadow-red-600/30" : "border-red-600 text-red-600 hover:bg-red-50 dark:hover:bg-red-950"}`}
            data-testid="button-after-hours"
          >
            <Moon size={16} />
            After Hours
          </Button>
          <Button variant="outline" onClick={resetInputs} className="gap-2" data-testid="button-reset">
            <RefreshCw size={16} />
            Reset
          </Button>
          <Dialog open={isSaveOpen} onOpenChange={setIsSaveOpen}>
            {!effectivePriceGated && (
              <DialogTrigger asChild>
                <Button className="gap-2 shadow-lg shadow-primary/20 hover:shadow-primary/30" data-testid="button-save-repair-gm">
                  <Save size={16} />
                  Save Quote
                </Button>
              </DialogTrigger>
            )}
            <DialogContent className="max-w-md">
              <DialogHeader>
                <DialogTitle>Save Quote</DialogTitle>
              </DialogHeader>
              <div className="space-y-4 py-4">
                <div className="space-y-2">
                  <Label>Quote Title</Label>
                  <Input
                    placeholder="e.g. Smith Residence - Repair"
                    value={quoteTitle}
                    onChange={(e) => setQuoteTitle(e.target.value)}
                    data-testid="input-quote-title"
                  />
                </div>
                <div className="bg-muted p-4 rounded-lg space-y-3 text-sm">
                  <div className="pt-2 flex justify-between items-baseline">
                    <span className="text-muted-foreground font-bold">Total Price:</span>
                    <span className="text-xl font-bold text-primary">${results.price.toFixed(2)}</span>
                  </div>
                  <div className="flex justify-between items-baseline border-t border-border/50 pt-2">
                    <span className="text-muted-foreground font-bold">Gross Margin:</span>
                    <span className="text-lg font-bold text-emerald-600">{results.metrics.grossMarginPercent.toFixed(1)}%</span>
                  </div>
                </div>
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={() => setIsSaveOpen(false)}>Cancel</Button>
                <Button onClick={handleSave} disabled={createQuote.isPending}>
                  {createQuote.isPending ? "Saving..." : "Save & Download"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </div>
      </div>

      {/* Target GM% banner */}
      <div className="flex items-center gap-4 bg-primary/5 border border-primary/20 rounded-xl px-5 py-4">
        <Target size={28} className="text-primary shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="text-xs font-bold text-primary uppercase tracking-wider">Target GM</p>
          <p className="text-sm text-muted-foreground">Set your target — the calculator automatically solves for the markup needed to hit this gross margin.</p>
        </div>
        <div className="flex flex-col items-end gap-1 shrink-0">
          <div className="relative group">
            <div className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none text-xs font-mono">%</div>
            <Input
              type="number"
              step="0.5"
              min={isReporting ? "1" : (settings?.grossMarginMinPercent ?? "1")}
              max="99"
              value={targetGm}
              onChange={(e) => setTargetGm(e.target.value)}
              data-testid="input-target-gm"
              aria-invalid={isTargetGmInvalid}
              className={`pl-8 h-10 w-28 text-sm font-bold bg-background ${
                isTargetGmInvalid ? "border-destructive text-destructive" : "text-primary border-primary/30"
              }`}
            />
          </div>
          {targetGmError && (
            <p className="text-xs font-medium text-destructive text-right max-w-xs" data-testid="error-target-gm">
              {targetGmError}
            </p>
          )}
        </div>
      </div>

      <TenantTaxSelector
        selectedTenantId={selectedTenantId}
        onTenantChange={setSelectedTenantId}
        onTaxChange={setSalesTaxPercent}
        testIdSuffix="-repair-gm"
        variant="bar"
      />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Input Column */}
        <div className="lg:col-span-3 space-y-2">
          {/* Parts */}
          <div className="bg-card rounded-lg p-3 shadow-sm border border-border">
            <div className="flex items-center gap-2 mb-3 pb-2 border-b border-border">
              <span className="w-5 h-5 rounded bg-primary/10 text-primary flex items-center justify-center text-[10px] font-bold">1</span>
              <h2 className="font-display font-semibold text-sm">Parts</h2>
            </div>
            <div className="space-y-2">
              <InputMoney
                label="Parts Total"
                placeholder="0.00"
                value={partsCost}
                onChange={(e) => setPartsCost(e.target.value)}
                data-testid="input-parts-cost"
              />
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Sales Tax %</Label>
                <div className="relative group">
                  <div className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none">
                    <span className="text-xs font-mono">%</span>
                  </div>
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    value={salesTaxPercent}
                    onChange={(e) => setSalesTaxPercent(e.target.value)}
                    data-testid="input-sales-tax"
                    className="pl-8 h-9 text-sm font-medium bg-background border-border shadow-sm"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Labor */}
          <div className="bg-card rounded-lg p-3 shadow-sm border border-border">
            <div className="flex items-center gap-2 mb-3 pb-2 border-b border-border">
              <span className="w-5 h-5 rounded bg-blue-500/10 text-blue-600 flex items-center justify-center text-[10px] font-bold">2</span>
              <h2 className="font-display font-semibold text-sm">Labor</h2>
              <div className="ml-auto flex items-center gap-2">
                <Label htmlFor="repair-gm-labor-mode" className="text-xs font-medium cursor-pointer text-muted-foreground">Production Pay</Label>
                <Switch
                  id="repair-gm-labor-mode"
                  checked={laborMode === "percent"}
                  onCheckedChange={(checked) => setLaborMode(checked ? "percent" : "dollars")}
                  data-testid="switch-labor-mode"
                />
              </div>
            </div>
            {laborMode === "percent" ? (
              <p className="text-xs text-muted-foreground">Labor is included in Commission % below</p>
            ) : (
              <div className="space-y-2">
                <InputMoney
                  label="Labor Hours"
                  type="number"
                  placeholder="0"
                  value={laborHours}
                  onChange={(e) => setLaborHours(e.target.value)}
                  data-testid="input-labor-hours"
                />
                <InputMoney
                  label="# of Technicians"
                  type="number"
                  placeholder="0"
                  value={numTechs}
                  onChange={(e) => setNumTechs(e.target.value)}
                  data-testid="input-num-techs"
                />
                <p className="text-xs text-muted-foreground">
                  {highestTechRateVal > 0
                    ? `Tech pay: $${(highestTechRateVal * (afterHours ? afterHoursTechPayMultiplier : 1)).toFixed(2)}/hr (+${workspaceBurdenPct.toFixed(0)}% burden) · Billing: $${parseFloat(laborRate).toFixed(2)}/hr`
                    : `Billing rate: $${parseFloat(laborRate).toFixed(2)}/hr`}
                </p>
                <TechCompensationBanner
                  compensation={techCompensation}
                  tenantId={selectedTenantId}
                  requiresCompensation={laborMode === "dollars" && hoursVal > 0}
                  manualRateValue={highestTechRate}
                  onManualRateChange={setHighestTechRate}
                  onRefresh={refreshTechRate}
                />
              </div>
            )}
          </div>

          {/* Fees & Burden */}
          <div className="bg-card rounded-lg p-3 shadow-sm border border-border">
            <div className="flex items-center gap-2 mb-3 pb-2 border-b border-border">
              <span className="w-5 h-5 rounded bg-amber-500/10 text-amber-600 flex items-center justify-center text-[10px] font-bold">3</span>
              <h2 className="font-display font-semibold text-sm">Fees & Burden</h2>
            </div>
            <div className="space-y-2">
              <InputMoney
                label="Commission %"
                type="percent"
                placeholder="0"
                value={commissionPercent}
                onChange={(e) => setCommissionPercent(e.target.value)}
                data-testid="input-commission"
              />
              <InputMoney
                label="Financing/CC Fee %"
                type="percent"
                placeholder="0"
                value={financingFeePercent}
                onChange={(e) => setFinancingFeePercent(e.target.value)}
                data-testid="input-financing-fee"
              />
            </div>
          </div>
        </div>

        {/* Results Column */}
        <div className="lg:col-span-9 space-y-3" ref={resultsRef}>
          {afterHours && (
            <div className="flex items-center gap-2 px-4 py-2.5 rounded-lg bg-red-600 text-white font-bold text-sm shadow-lg shadow-red-600/30">
              <Moon size={16} />
              After Hours Pricing Active
            </div>
          )}
          <RevealPriceGate locked={locked} onReveal={handleReveal} isSaving={createQuote.isPending}>
            {/* Price + Achieved GM% — same layout as RepairCalculator */}
            <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
              <div className="md:col-span-3 bg-primary text-primary-foreground rounded-xl p-5 shadow-xl shadow-primary/20 relative overflow-hidden group">
                <div className="absolute top-0 right-0 p-3 opacity-10 group-hover:opacity-20 transition-opacity">
                  <DollarSign size={100} />
                </div>
                <div className="relative z-10">
                  <div className="mb-3" data-testid="margin-health-bar">
                    <div className="flex items-center justify-between mb-1.5">
                      <span className="text-sm font-medium text-primary-foreground/90">{gmMarginHealth.label}</span>
                    </div>
                    <div className="h-1.5 w-1/2 bg-primary-foreground/20 rounded-full overflow-visible">
                      <div className={`h-full rounded-full transition-all duration-300 ${gmMarginHealth.color}`} style={{ width: '100%', boxShadow: gmMarginHealth.glow }} />
                    </div>
                  </div>
                  <h2 className="text-5xl font-display font-bold tracking-tight" data-testid="text-total-price">
                    {results.price > 0 ? fmtCurrency(results.price) : "—"}
                  </h2>
                  <p className="text-xs text-primary-foreground/70 mt-1">Target: {targetGm || "—"}% GM</p>
                  <div className="flex items-center gap-2 mt-4 pt-3 border-t border-primary-foreground/20">
                    <Switch
                      id="round-up-toggle-gm"
                      checked={roundUp}
                      onCheckedChange={setRoundUp}
                      data-testid="switch-round-up"
                      className="data-[state=checked]:bg-primary-foreground data-[state=unchecked]:bg-primary-foreground/30"
                    />
                    <Label htmlFor="round-up-toggle-gm" className="text-sm text-primary-foreground/90 cursor-pointer">
                      Round up to whole dollar
                    </Label>
                  </div>
                </div>
              </div>
              <div className="md:col-span-2 bg-card border border-border rounded-xl p-5 shadow-lg shadow-black/5 relative overflow-hidden group">
                <div className="relative z-10">
                  <p className="text-muted-foreground font-medium text-sm mb-1">Gross Margin</p>
                  <h2 className={`text-4xl font-display font-bold tracking-tight ${gmMarginHealth.textColor}`} data-testid="text-achieved-gm">
                    {results.price > 0 ? `${results.metrics.grossMarginPercent.toFixed(2)}%` : "—"}
                  </h2>
                  {results.price > 0 && (
                    <p className="text-sm text-muted-foreground mt-2">{fmtCurrency(results.metrics.grossMarginAmount)} profit</p>
                  )}
                  <p className="text-xs text-muted-foreground mt-2">Target: {targetGm || "—"}%</p>
                </div>
              </div>
            </div>

            {/* 4 stat tiles — same as RepairCalculator */}
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div className="bg-white dark:bg-card rounded-lg p-3 border border-border shadow-sm">
                <p className="text-[10px] text-muted-foreground uppercase font-bold mb-0.5">COGS</p>
                <p className="text-lg font-bold text-foreground" data-testid="text-cogs">
                  {results.price > 0 ? fmtCurrency(results.price - results.metrics.grossMarginAmount) : "—"}
                </p>
              </div>
              <div className="bg-white dark:bg-card rounded-lg p-3 border border-border shadow-sm">
                <p className="text-[10px] text-muted-foreground uppercase font-bold mb-0.5">Labor & Comm.</p>
                <p className="text-lg font-bold text-foreground" data-testid="text-labor-comm">
                  {results.price > 0
                    ? fmtCurrency(results.breakdown.laborCost + results.breakdown.commission)
                    : "—"}
                </p>
              </div>
              <div className="bg-white dark:bg-card rounded-lg p-3 border border-border shadow-sm">
                <p className="text-[10px] text-muted-foreground uppercase font-bold mb-0.5">Parts + Tax</p>
                <p className="text-lg font-bold text-foreground">
                  {fmtCurrency(results.breakdown.materials + results.breakdown.tax)}
                </p>
              </div>
              <div className="bg-white dark:bg-card rounded-lg p-3 border border-border shadow-sm">
                <p className="text-[10px] text-muted-foreground uppercase font-bold mb-0.5">Financing/CC Fee</p>
                <p className="text-lg font-bold text-foreground" data-testid="text-finance-fee">
                  {fmtCurrency(results.breakdown.financing)}
                </p>
              </div>
            </div>

            {/* Cost breakdown only — price/metrics handled above */}
            <ResultsCard
              price={results.price}
              estimatedLabor={results.estimatedLabor}
              breakdown={results.breakdown}
              metrics={results.metrics}
              partsOnly
              breakdownOnly
              salesTaxRate={salesTaxPercent}
              roundUp={roundUp}
              onRoundUpChange={setRoundUp}
              grossMarginMinPercent={targetGmVal}
              laborBreakdown={
                laborMode === "dollars" && hoursVal > 0
                  ? {
                      hours: hoursVal,
                      numTechs: numTechsVal,
                      hourlyRate: (highestTechRateVal > 0 ? highestTechRateVal : 0) * (afterHours ? afterHoursTechPayMultiplier : 1),
                      burdenPercent: workspaceBurdenPct,
                    }
                  : undefined
              }
            />
          </RevealPriceGate>
        </div>
      </div>
    </div>
  );
}
