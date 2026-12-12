import { createContext, useContext, useState, useEffect, ReactNode } from "react";
import { useAuth } from "@/contexts/AuthContext";
import type { AdditionalCostPolicy, FinancingRecoveryPolicy, FinancingReportingPolicy } from "@shared/pricing";

export interface SystemCopySnapshot {
  source: "system_gm" | "system_me";
  sellingPrice: string;
  materials: string;
  equipment: string;
  salesTaxPercent: string;
  laborMode: "hours" | "percent";
  laborHours: string;
  numTechs: string;
  laborPercent: string;
  laborHourlyRate?: string;
  highestTechRate?: string;
  laborBurdenPercent?: string;
  commissionPercent?: string;
  commissionBurdenPercent?: string;
  financingFeePercent?: string;
  targetMe?: string;
  targetGm?: string;
  discount: string;
  discountMode: "dollar" | "percent";
  subcontractor: string;
  crane: string;
  permit: string;
  roundUp: boolean;
  oemRebate: string;
  utilityRebate: string;
  tenantId?: number | null;
  additionalCostPolicy?: AdditionalCostPolicy;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
  updatedAt: number;
}

export interface RepairCopySnapshot {
  source: "repair_gm" | "repair_markup";
  sellingPrice: string;
  partsCost: string;
  materialMarkup: string;
  targetGm?: string;
  laborRate: string;
  laborHours: string;
  numTechs: string;
  burdenPercent: string;
  salesTaxPercent: string;
  commissionPercent: string;
  financingFeePercent: string;
  highestTechRate: string;
  laborMode: "dollars" | "percent";
  afterHours: boolean;
  afterHoursPricingMultiplier?: number;
  afterHoursTechPayMultiplier?: number;
  compensationSource?: string;
  roundUp: boolean;
  tenantId?: number | null;
  financingRecoveryPolicy?: FinancingRecoveryPolicy;
  financingReportingPolicy?: FinancingReportingPolicy;
  updatedAt: number;
}

interface CalculatorState {
  materials: string;
  equipment: string;
  salesTaxPercent: string;
  laborMode: "hours" | "percent";
  laborHours: string;
  numTechs: string;
  laborPercent: string;
  targetMe: string;
  discount: string;
  discountMode: "dollar" | "percent";
  subcontractor: string;
  crane: string;
  permit: string;
  roundUp: boolean;
  oemRebate: string;
  utilityRebate: string;
}

interface RepairCalculatorState {
  partsCost: string;
  materialMarkup: string;
  laborRate: string;
  laborHours: string;
  numTechs: string;
  burdenPercent: string;
  salesTaxPercent: string;
  commissionPercent: string;
  financingFeePercent: string;
  highestTechRate: string;
  laborMode: "dollars" | "percent";
}

interface CalculatorContextType {
  state: CalculatorState;
  setState: (state: Partial<CalculatorState>) => void;
  resetState: (defaults: { targetMe: string; salesTaxPercent: string; laborPercent: string; laborMode: "hours" | "percent" }) => void;
  repairState: RepairCalculatorState;
  setRepairState: (state: Partial<RepairCalculatorState>) => void;
  systemGmSnapshot: SystemCopySnapshot | null;
  setSystemGmSnapshot: (snap: SystemCopySnapshot | null) => void;
  systemMeSnapshot: SystemCopySnapshot | null;
  setSystemMeSnapshot: (snap: SystemCopySnapshot | null) => void;
  repairGmSnapshot: RepairCopySnapshot | null;
  setRepairGmSnapshot: (snap: RepairCopySnapshot | null) => void;
  repairMarkupSnapshot: RepairCopySnapshot | null;
  setRepairMarkupSnapshot: (snap: RepairCopySnapshot | null) => void;
}

const defaultState: CalculatorState = {
  materials: "",
  equipment: "",
  salesTaxPercent: "6.35",
  laborMode: "percent",
  laborHours: "",
  numTechs: "1",
  laborPercent: "",
  targetMe: "23.0",
  discount: "",
  discountMode: "dollar",
  subcontractor: "",
  crane: "",
  permit: "",
  roundUp: true,
  oemRebate: "",
  utilityRebate: "",
};

const defaultRepairState: RepairCalculatorState = {
  partsCost: "",
  materialMarkup: "200",
  laborRate: "175.00",
  laborHours: "",
  numTechs: "1",
  burdenPercent: "20.00",
  salesTaxPercent: "6.35",
  commissionPercent: "10.00",
  financingFeePercent: "4.00",
  highestTechRate: "",
  laborMode: "dollars",
};

const CalculatorContext = createContext<CalculatorContextType | null>(null);

export function CalculatorProvider({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const scopeKey = `${user?.id ?? "anon"}:${user?.workspace?.id ?? "none"}`;

  const [state, setStateInternal] = useState<CalculatorState>(defaultState);
  const [repairState, setRepairStateInternal] = useState<RepairCalculatorState>(defaultRepairState);
  const [systemGmSnapshot, setSystemGmSnapshot] = useState<SystemCopySnapshot | null>(null);
  const [systemMeSnapshot, setSystemMeSnapshot] = useState<SystemCopySnapshot | null>(null);
  const [repairGmSnapshot, setRepairGmSnapshot] = useState<RepairCopySnapshot | null>(null);
  const [repairMarkupSnapshot, setRepairMarkupSnapshot] = useState<RepairCopySnapshot | null>(null);

  // Isolate retained calculator state by user and workspace
  useEffect(() => {
    setStateInternal(defaultState);
    setRepairStateInternal(defaultRepairState);
    setSystemGmSnapshot(null);
    setSystemMeSnapshot(null);
    setRepairGmSnapshot(null);
    setRepairMarkupSnapshot(null);
  }, [scopeKey]);

  const setState = (newState: Partial<CalculatorState>) => {
    setStateInternal(prev => ({ ...prev, ...newState }));
  };

  const resetState = (defaults: { targetMe: string; salesTaxPercent: string; laborPercent: string; laborMode: "hours" | "percent" }) => {
    setStateInternal({
      ...defaultState,
      targetMe: defaults.targetMe,
      salesTaxPercent: defaults.salesTaxPercent,
      laborPercent: defaults.laborPercent,
      laborMode: defaults.laborMode,
    });
  };

  const setRepairState = (newState: Partial<RepairCalculatorState>) => {
    setRepairStateInternal(prev => ({ ...prev, ...newState }));
  };

  return (
    <CalculatorContext.Provider
      value={{
        state,
        setState,
        resetState,
        repairState,
        setRepairState,
        systemGmSnapshot,
        setSystemGmSnapshot,
        systemMeSnapshot,
        setSystemMeSnapshot,
        repairGmSnapshot,
        setRepairGmSnapshot,
        repairMarkupSnapshot,
        setRepairMarkupSnapshot,
      }}
    >
      {children}
    </CalculatorContext.Provider>
  );
}

export function useCalculatorState() {
  const context = useContext(CalculatorContext);
  if (!context) {
    throw new Error("useCalculatorState must be used within a CalculatorProvider");
  }
  return context;
}
