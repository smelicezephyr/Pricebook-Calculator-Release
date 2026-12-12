import { useState, useEffect } from "react";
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
import { RefreshCw, Target, Save } from "lucide-react";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { calculateSystemPrice, PRICING_FORMULA_VERSION } from "@shared/pricing";

const formatCurrency = (val: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(val);

const formatPercent = (val: number) => `${val.toFixed(2)}%`;

export default function AutoMECalculator() {
  const { isPriceGated, isReporting, isAdmin } = useAuth();
  const { setSystemGmSnapshot } = useCalculatorState();
  const createQuote = useCreateQuote();
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [isSaveOpen, setIsSaveOpen] = useState(false);
  const [quoteTitle, setQuoteTitle] = useState("");

  const [materials, setMaterials] = useState("");
  const [equipment, setEquipment] = useState("");
  const [salesTaxPercent, setSalesTaxPercent] = useState("6.35");
  const [selectedTenantId, setSelectedTenantId] = useState<number | null>(null);
  const { settings, techCompensation, refreshTechRate, isLoading: settingsLoading } = useSettings(selectedTenantId);
  const [manualTechRate, setManualTechRate] = useState("");
  const [laborMode, setLaborMode] = useState<"hours" | "percent">("percent");
  const [laborHours, setLaborHours] = useState("");
  const [numTechs, setNumTechs] = useState("1");
  const [laborPercent, setLaborPercent] = useState("");
  const [subcontractor, setSubcontractor] = useState("");
  const [crane, setCrane] = useState("");
  const [permit, setPermit] = useState("");
  const [oemRebate, setOemRebate] = useState("");
  const [utilityRebate, setUtilityRebate] = useState("");
  const [targetGm, setTargetGm] = useState("");
  const [commissionPercent, setCommissionPercent] = useState("");
  const [financingFeePercent, setFinancingFeePercent] = useState("");
  const [roundUp, setRoundUp] = useState(true);
  const [hasInitialized, setHasInitialized] = useState(false);

  useEffect(() => {
    if (settings && !hasInitialized) {
      setSalesTaxPercent(settings.salesTaxPercent || "6.35");
      setLaborMode((settings.laborMode as "hours" | "percent") || "percent");
      setLaborPercent(settings.laborPercent || "");
      setTargetGm(parseFloat(settings.grossMarginMinPercent || "52").toFixed(1));
      setCommissionPercent(parseFloat(settings.commissionPercent).toFixed(2));
      setFinancingFeePercent(parseFloat(settings.financingFeePercent).toFixed(2));
      setHasInitialized(true);
    }
  }, [settings, hasInitialized]);

  const resetInputs = () => {
    setMaterials("");
    setEquipment("");
    setSubcontractor("");
    setCrane("");
    setPermit("");
    setOemRebate("");
    setUtilityRebate("");
    setLaborHours("");
    setNumTechs("1");
    setLaborPercent(settings?.laborPercent || "");
    setSalesTaxPercent(settings?.salesTaxPercent || "6.35");
    setLaborMode((settings?.laborMode as "hours" | "percent") || "percent");
    setTargetGm(parseFloat(settings?.grossMarginMinPercent || "52").toFixed(1));
    setCommissionPercent(parseFloat(settings?.commissionPercent || "10").toFixed(2));
    setFinancingFeePercent(parseFloat(settings?.financingFeePercent || "4").toFixed(2));
    setRoundUp(true);
  };

  const matVal = parseFloat(materials) || 0;
  const equipVal = parseFloat(equipment) || 0;
  const hoursVal = parseFloat(laborHours) || 0;
  const numTechsVal = Math.max(1, parseFloat(numTechs) || 1);
  const subVal = parseFloat(subcontractor) || 0;
  const craneVal = parseFloat(crane) || 0;
  const permitVal = parseFloat(permit) || 0;
  const oemRebateVal = parseFloat(oemRebate) || 0;
  const utilityRebateVal = parseFloat(utilityRebate) || 0;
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

  const [results, setResults] = useState({
    price: 0,
    estimatedLabor: 0,
    directLaborCost: 0,
    laborRate: 0,
    computedMePercent: 0,
    breakdown: {
      materials: 0,
      equipment: 0,
      tax: 0,
      commission: 0,
      financing: 0,
      laborCost: 0,
      subcontractor: 0,
      crane: 0,
      permit: 0,
    },
    metrics: {
      grossMarginPercent: 0,
      grossMarginAmount: 0,
      mePercent: 0,
    },
  });

  useEffect(() => {
    if (!settings) return;
    if (isTargetGmInvalid) {
      setResults({
        price: 0,
        estimatedLabor: 0,
        directLaborCost: 0,
        laborRate: 0,
        computedMePercent: 0,
        breakdown: {
          materials: matVal,
          equipment: equipVal,
          tax: 0,
          commission: 0,
          financing: 0,
          laborCost: 0,
          subcontractor: subVal,
          crane: craneVal,
          permit: permitVal,
        },
        metrics: { grossMarginPercent: 0, grossMarginAmount: 0, mePercent: 0 },
      });
      return;
    }

    const otherCogs = subVal + craneVal + permitVal;
    const rebates = oemRebateVal + utilityRebateVal;
    const stTechVal = parseFloat(settings.highestTechRate || "0") || 0;
    const manualTechVal = parseFloat(manualTechRate) || 0;
    const highestTechVal = stTechVal > 0 ? stTechVal : manualTechVal;
    const res = calculateSystemPrice({
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationMode: "gm",
      materialsCost: matVal,
      equipmentCost: equipVal,
      targetGmPercent: targetGmVal,
      salesTaxPercent: parseFloat(salesTaxPercent) || 0,
      laborMode,
      laborHours: hoursVal,
      laborHourlyRate: parseFloat(settings.laborHourlyRate) || 0,
      highestTechRate: highestTechVal > 0 ? highestTechVal : undefined,
      numTechs: numTechsVal,
      laborPercent: parseFloat(laborPercent) || 0,
      laborBurdenPercent: parseFloat(settings.laborBurdenPercent) || 0,
      commissionPercent: parseFloat(commissionPercent) || 0,
      commissionBurdenPercent: parseFloat(settings.commissionBurdenPercent) || 0,
      financingFeePercent: parseFloat(financingFeePercent) || 0,
      otherCogs,
      rebates,
      additionalCostPolicy: settings.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: settings.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: settings.financingReportingPolicy ?? "legacy",
      roundUp,
    });

    const displayPrice = roundUp ? res.roundedPrice : res.price;
    const totalHours = hoursVal * numTechsVal;
    const laborRate = laborMode === "hours" && totalHours > 0
      ? (res.laborCost + res.commissionCost) / totalHours
      : 0;

    setResults({
      price: displayPrice,
      estimatedLabor: res.estimatedLabor,
      directLaborCost: res.directLabor,
      laborRate,
      computedMePercent: res.mePercent,
      breakdown: {
        materials: matVal,
        equipment: equipVal,
        tax: res.tax,
        commission: res.commissionCost,
        financing: res.financingCost,
        laborCost: res.laborCost,
        subcontractor: subVal,
        crane: craneVal,
        permit: permitVal,
      },
      metrics: {
        grossMarginPercent: res.grossMarginPercent,
        grossMarginAmount: res.grossMarginAmount,
        mePercent: res.mePercent,
      },
    });

    if (displayPrice > 0 || matVal > 0 || equipVal > 0) {
      setSystemGmSnapshot({
        source: "system_gm",
        sellingPrice: displayPrice > 0 ? displayPrice.toFixed(2) : "",
        materials,
        equipment,
        salesTaxPercent,
        laborMode,
        laborHours,
        numTechs,
        laborPercent,
        laborHourlyRate: settings.laborHourlyRate,
        highestTechRate: settings.highestTechRate,
        laborBurdenPercent: settings.laborBurdenPercent,
        commissionPercent,
        commissionBurdenPercent: settings.commissionBurdenPercent,
        financingFeePercent,
        targetGm,
        discount: "",
        discountMode: "dollar",
        subcontractor,
        crane,
        permit,
        roundUp,
        oemRebate,
        utilityRebate,
        tenantId: selectedTenantId,
        additionalCostPolicy: settings.additionalCostPolicy ?? "pass_through",
        financingRecoveryPolicy: settings.financingRecoveryPolicy ?? "legacy",
        financingReportingPolicy: settings.financingReportingPolicy ?? "legacy",
        updatedAt: Date.now(),
      });
    }
  }, [
    matVal, equipVal, salesTaxPercent, laborMode, hoursVal, numTechsVal,
    laborPercent, subVal, craneVal, permitVal, oemRebateVal, utilityRebateVal,
    targetGmVal, isTargetGmInvalid, settings, roundUp, commissionPercent, financingFeePercent,
  ]);

  if (settingsLoading || !settings) return null;

  const priceKey = results.price.toFixed(2);
  const effectivePriceGated = Boolean(settings?.requirePriceReveal && !isAdmin);
  const locked = effectivePriceGated && revealedKey !== priceKey;

  const buildSystemGmSnapshot = () =>
    JSON.stringify({
      calculationMode: "system_gm",
      formulaVersion: PRICING_FORMULA_VERSION,
      additionalCostPolicy: settings.additionalCostPolicy ?? "pass_through",
      financingRecoveryPolicy: settings.financingRecoveryPolicy ?? "legacy",
      financingReportingPolicy: settings.financingReportingPolicy ?? "legacy",
      inputs: {
        matVal,
        equipVal,
        targetGm: targetGmVal,
        salesTaxPercent,
        laborMode,
        hoursVal,
        laborPercent,
        numTechs: numTechsVal,
        commissionPercent,
        financingFeePercent,
        subVal,
        craneVal,
        permitVal,
        oemRebate: oemRebateVal,
        utilityRebate: utilityRebateVal,
        roundUp,
      },
      breakdown: {
        materials: results.breakdown.materials,
        equipment: results.breakdown.equipment,
        tax: results.breakdown.tax,
        taxedMeCost: results.breakdown.materials + results.breakdown.equipment + results.breakdown.tax,
        laborCost: results.breakdown.laborCost,
        commission: results.breakdown.commission,
        financing: results.breakdown.financing,
        subcontractor: results.breakdown.subcontractor,
        crane: results.breakdown.crane,
        permit: results.breakdown.permit,
      },
      outputs: {
        price: results.price,
        grossMarginPercent: results.metrics.grossMarginPercent,
        grossMarginAmount: results.metrics.grossMarginAmount,
        estimatedLabor: results.estimatedLabor,
        directLaborCost: results.directLaborCost,
        mePercent: results.computedMePercent,
      },
    });

  const handleReveal = async (jobNumber: string, customerName: string) => {
    await createQuote.mutateAsync({
      taxRateUsedPercent: salesTaxPercent,
      title: jobNumber,
      customerName: customerName || null,
      tenantId: selectedTenantId,
      materialsCost: matVal.toString(),
      equipmentCost: equipVal.toString(),
      laborHoursInput: laborMode === "hours" ? hoursVal.toString() : "0",
      calculatedPrice: results.price.toFixed(2),
      calculatedGrossMargin: results.metrics.grossMarginPercent.toFixed(2),
      calculatedEstimatedLabor: results.estimatedLabor.toFixed(2),
      calculatedMePercent: results.computedMePercent.toFixed(2),
      calculatedLaborRate: results.laborRate > 0 ? results.laborRate.toFixed(2) : null,
      subcontractorCost: subVal.toString(),
      craneCost: craneVal.toString(),
      permitCost: permitVal.toString(),
      calculationMode: "system_gm",
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationSnapshot: buildSystemGmSnapshot(),
    });
    setRevealedKey(priceKey);
  };

  const handleSave = () => {
    createQuote.mutate({
      taxRateUsedPercent: salesTaxPercent,
      title: quoteTitle || "Untitled System Quote",
      tenantId: selectedTenantId,
      materialsCost: matVal.toString(),
      equipmentCost: equipVal.toString(),
      laborHoursInput: laborMode === "hours" ? hoursVal.toString() : "0",
      calculatedPrice: results.price.toFixed(2),
      calculatedGrossMargin: results.metrics.grossMarginPercent.toFixed(2),
      calculatedEstimatedLabor: results.estimatedLabor.toFixed(2),
      calculatedMePercent: results.computedMePercent.toFixed(2),
      calculatedLaborRate: results.laborRate > 0 ? results.laborRate.toFixed(2) : null,
      subcontractorCost: subVal.toString(),
      craneCost: craneVal.toString(),
      permitCost: permitVal.toString(),
      calculationMode: "system_gm",
      formulaVersion: PRICING_FORMULA_VERSION,
      calculationSnapshot: buildSystemGmSnapshot(),
    }, {
      onSuccess: () => {
        setIsSaveOpen(false);
        setQuoteTitle("");
      },
    });
  };

  return (
    <div className="max-w-5xl mx-auto space-y-8 animate-in fade-in duration-500">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h1 className="text-3xl font-display font-bold text-foreground">System GM Calculator</h1>
          <p className="text-muted-foreground mt-1">
            Enter your costs — the calculator finds the M&E% needed to hit your target gross margin.
          </p>
        </div>
        <div className="flex items-center gap-2 self-start md:self-auto">
          <Button variant="outline" onClick={resetInputs} className="gap-2">
            <RefreshCw size={16} />
            Reset
          </Button>
          <Dialog open={isSaveOpen} onOpenChange={setIsSaveOpen}>
            {!effectivePriceGated && (
              <DialogTrigger asChild>
                <Button className="gap-2 shadow-lg shadow-primary/20 hover:shadow-primary/30" data-testid="button-save-system-gm">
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
                    placeholder="e.g. Smith Residence - 3 Ton Unit"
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
                  {createQuote.isPending ? "Saving..." : "Save Quote"}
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
          <p className="text-sm text-muted-foreground">From your Settings — all prices are solved to hit this margin exactly.</p>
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
        testIdSuffix="-auto-me"
        variant="bar"
      />

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Input Column */}
        <div className="lg:col-span-3 space-y-2">

          {/* Job Costs */}
          <div className="bg-card rounded-lg p-3 shadow-sm border border-border">
            <div className="flex items-center gap-2 mb-3 pb-2 border-b border-border">
              <span className="w-5 h-5 rounded bg-primary/10 text-primary flex items-center justify-center text-[10px] font-bold">1</span>
              <h2 className="font-display font-semibold text-sm">Job Costs</h2>
            </div>
            <div className="space-y-2">
              <InputMoney
                label="Materials Cost"
                placeholder="0.00"
                value={materials}
                onChange={(e) => setMaterials(e.target.value)}
                data-testid="input-materials"
              />
              <InputMoney
                label="Equipment Cost"
                placeholder="0.00"
                value={equipment}
                onChange={(e) => setEquipment(e.target.value)}
                data-testid="input-equipment"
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
                <Label htmlFor="auto-labor-mode" className="text-xs font-medium cursor-pointer text-muted-foreground">Hourly</Label>
                <Switch
                  id="auto-labor-mode"
                  checked={laborMode === "hours"}
                  onCheckedChange={(checked) => setLaborMode(checked ? "hours" : "percent")}
                  data-testid="switch-labor-mode"
                />
              </div>
            </div>
            {laborMode === "hours" ? (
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
                  {parseFloat(settings.highestTechRate || "0") > 0
                    ? `Tech pay: $${parseFloat(settings.highestTechRate).toFixed(2)}/hr (+${parseFloat(settings.laborBurdenPercent).toFixed(0)}% burden)`
                    : parseFloat(manualTechRate) > 0
                      ? `Temp tech pay: $${parseFloat(manualTechRate).toFixed(2)}/hr (+${parseFloat(settings.laborBurdenPercent).toFixed(0)}% burden)`
                      : `Billing rate: $${parseFloat(settings.laborHourlyRate).toFixed(2)}/hr per technician`}
                </p>
                <TechCompensationBanner
                  compensation={techCompensation}
                  tenantId={selectedTenantId}
                  requiresCompensation={laborMode === "hours" && hoursVal > 0}
                  manualRateValue={manualTechRate}
                  onManualRateChange={setManualTechRate}
                  onRefresh={refreshTechRate}
                />
              </div>
            ) : (
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Labor %</Label>
                <div className="relative group">
                  <div className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none">
                    <span className="text-xs font-mono">%</span>
                  </div>
                  <Input
                    type="number"
                    step="0.01"
                    value={laborPercent}
                    onChange={(e) => setLaborPercent(e.target.value)}
                    data-testid="input-labor-percent"
                    className="pl-8 h-9 text-sm font-medium bg-background border-border shadow-sm"
                  />
                </div>
              </div>
            )}
          </div>

          {/* Other COGS */}
          <div className="bg-card rounded-lg p-3 shadow-sm border border-border">
            <div className="flex items-center gap-2 mb-3 pb-2 border-b border-border">
              <span className="w-5 h-5 rounded bg-amber-500/10 text-amber-600 flex items-center justify-center text-[10px] font-bold">3</span>
              <h2 className="font-display font-semibold text-sm">Other COGS</h2>
            </div>
            <div className="space-y-2">
              <InputMoney label="Subcontractor" placeholder="0.00" value={subcontractor}
                onChange={(e) => setSubcontractor(e.target.value)} data-testid="input-subcontractor" />
              <InputMoney label="Crane" placeholder="0.00" value={crane}
                onChange={(e) => setCrane(e.target.value)} data-testid="input-crane" />
              <InputMoney label="Permit" placeholder="0.00" value={permit}
                onChange={(e) => setPermit(e.target.value)} data-testid="input-permit" />
            </div>
          </div>

          {/* Fees */}
          <div className="bg-card rounded-lg p-3 shadow-sm border border-border">
            <div className="flex items-center gap-2 mb-3 pb-2 border-b border-border">
              <span className="w-5 h-5 rounded bg-violet-500/10 text-violet-600 flex items-center justify-center text-[10px] font-bold">4</span>
              <h2 className="font-display font-semibold text-sm">Fees</h2>
            </div>
            <div className="space-y-2">
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Commission %</Label>
                <div className="relative group">
                  <div className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"><span className="text-xs font-mono">%</span></div>
                  <Input type="number" step="0.01" min="0" value={commissionPercent} onChange={(e) => setCommissionPercent(e.target.value)} data-testid="input-commission-percent" className="pl-8 h-9 text-sm font-medium bg-background border-border shadow-sm" />
                </div>
              </div>
              <div className="space-y-1">
                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wide">Financing/CC Fee %</Label>
                <div className="relative group">
                  <div className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"><span className="text-xs font-mono">%</span></div>
                  <Input type="number" step="0.01" min="0" value={financingFeePercent} onChange={(e) => setFinancingFeePercent(e.target.value)} data-testid="input-financing-fee-percent" className="pl-8 h-9 text-sm font-medium bg-background border-border shadow-sm" />
                </div>
              </div>
              <p className="text-[10px] text-muted-foreground">Burden % stays in Settings</p>
            </div>
          </div>

          {/* Rebates */}
          <div className="bg-card rounded-lg p-3 shadow-sm border border-border">
            <div className="flex items-center gap-2 mb-3 pb-2 border-b border-border">
              <span className="w-5 h-5 rounded bg-teal-500/10 text-teal-600 flex items-center justify-center text-[10px] font-bold">5</span>
              <h2 className="font-display font-semibold text-sm">Rebates</h2>
            </div>
            <div className="space-y-2">
              <InputMoney label="OEM Rebate" placeholder="0.00" value={oemRebate}
                onChange={(e) => setOemRebate(e.target.value)} data-testid="input-oem-rebate" />
              <InputMoney label="Utility Rebate" placeholder="0.00" value={utilityRebate}
                onChange={(e) => setUtilityRebate(e.target.value)} data-testid="input-utility-rebate" />
            </div>
          </div>
        </div>

        {/* Results Column */}
        <div className="lg:col-span-9 space-y-3">
          <RevealPriceGate locked={locked} onReveal={handleReveal} isSaving={createQuote.isPending}>
            {/* Computed M&E% callout */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="col-span-2 bg-primary/5 border border-primary/20 rounded-xl p-4 flex flex-col justify-center">
                <p className="text-[10px] font-bold text-primary uppercase tracking-wider mb-1">Computed M&E %</p>
                <p className="text-3xl font-bold text-primary" data-testid="text-computed-me-percent">
                  {results.price > 0 ? formatPercent(results.computedMePercent) : "—"}
                </p>
                <p className="text-xs text-muted-foreground mt-1">Target: {targetGm || "—"}% GM</p>
              </div>
              <div className="bg-card border border-border rounded-xl p-4 flex flex-col justify-center">
                <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-1">Selling Price</p>
                <p className="text-2xl font-bold text-foreground" data-testid="text-selling-price">
                  {results.price > 0 ? formatCurrency(results.price) : "—"}
                </p>
              </div>
              <div className="bg-card border border-border rounded-xl p-4 flex flex-col justify-center">
                <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-1">M&E Cost</p>
                <p className="text-2xl font-bold text-foreground">
                  {formatCurrency(
                    (parseFloat(materials) || 0) +
                    (parseFloat(equipment) || 0) +
                    ((parseFloat(materials) || 0) + (parseFloat(equipment) || 0)) * (parseFloat(salesTaxPercent) / 100)
                  )}
                </p>
              </div>
            </div>

            {/* Full breakdown */}
            <ResultsCard
              price={results.price}
              estimatedLabor={results.estimatedLabor}
              breakdown={results.breakdown}
              metrics={results.metrics}
              salesTaxRate={salesTaxPercent}
              roundUp={roundUp}
              onRoundUpChange={setRoundUp}
              grossMarginMinPercent={targetGmVal}
              oemRebate={oemRebateVal}
              utilityRebate={utilityRebateVal}
              laborBreakdown={
                laborMode === "hours" && hoursVal > 0
                  ? {
                      hours: hoursVal,
                      numTechs: numTechsVal,
                      hourlyRate: parseFloat(settings.laborHourlyRate),
                      burdenPercent: parseFloat(settings.laborBurdenPercent),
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
