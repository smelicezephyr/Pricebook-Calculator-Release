export const ONBOARDING_SEQUENCE_VERSION = 2;
export const ONBOARDING_STEPS = [
  "Workspace", "API Permissions", "Application Credentials", "Number of Tenants",
  "Tenant Details", "Connection Test", "Sales Tax", "Review",
] as const;

type Progress = {
  name: string;
  onboardingStep: number;
  onboardingSequenceVersion: number;
  serviceTitanScopesAcknowledged: boolean;
  serviceTitanAppKeyEncrypted: string | null;
  externalDataApplicationGuidEncrypted: string | null;
  tenantCount: number;
};
type Draft = {
  position: number; name: string; tenantId: string; zipCode: string;
  clientId: string; clientSecretEncrypted: string | null;
  connectionStatus: string; taxStatus: string; combinedTaxRate: string | null;
};

export function savedOnboardingStep(step: number, version: number) {
  const legacy: Record<number, number> = { 2: 4, 3: 2, 4: 3 };
  return Math.min(8, Math.max(1, version < ONBOARDING_SEQUENCE_VERSION ? legacy[step] ?? step : step));
}

export function maxAccessibleOnboardingStep(workspace: Progress, drafts: Draft[]) {
  if (!workspace.name.trim()) return 1;
  if (!workspace.serviceTitanScopesAcknowledged) return 2;
  if (!workspace.serviceTitanAppKeyEncrypted || !workspace.externalDataApplicationGuidEncrypted) return 3;
  if (!Number.isInteger(workspace.tenantCount) || workspace.tenantCount < 1 || workspace.tenantCount > 50) return 4;
  const selected = drafts.filter(d => d.position < workspace.tenantCount);
  if (selected.length !== workspace.tenantCount || selected.some(d =>
    !d.name.trim() || !d.tenantId.trim() || !d.clientId.trim() ||
    !d.clientSecretEncrypted || !/^\d{5}(-\d{4})?$/.test(d.zipCode)
  ) || new Set(selected.map(d => d.tenantId.trim())).size !== selected.length) return 5;
  if (selected.some(d => d.connectionStatus !== "connected")) return 6;
  if (selected.some(d => !["verified", "manual"].includes(d.taxStatus) ||
    d.combinedTaxRate === null || !Number.isFinite(Number(d.combinedTaxRate)) ||
    Number(d.combinedTaxRate) < 0 || Number(d.combinedTaxRate) > 100)) return 7;
  return 8;
}

export function resumableOnboardingStep(workspace: Progress, drafts: Draft[]) {
  return Math.min(
    savedOnboardingStep(workspace.onboardingStep, workspace.onboardingSequenceVersion),
    maxAccessibleOnboardingStep(workspace, drafts),
  );
}
