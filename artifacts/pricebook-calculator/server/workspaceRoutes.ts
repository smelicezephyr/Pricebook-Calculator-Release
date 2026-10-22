import type { Express, Request, Response, NextFunction } from "express";
import { z } from "zod";
import { storage } from "./storage";
import { requireWorkspaceOwner } from "./workspaceAuth";
import { decryptCredential, encryptCredential } from "./credentialEncryption";
import { ServiceTitanAPI } from "./servicetitan";
import type { ServiceTitanTenant, WorkspaceTenantDraft } from "@shared/schema";
import { verifyUsZip } from "./zipValidation";
import { ONBOARDING_SEQUENCE_VERSION, ONBOARDING_STEPS, maxAccessibleOnboardingStep, resumableOnboardingStep } from "@shared/onboarding";

const MAX_TENANTS_PER_WORKSPACE = 50;
const TAXJAR_CACHE_TTL_MS = 60 * 60 * 1000;
const taxRateCache = new Map<string, { expiresAt: number; result: TaxJarRate }>();

interface TaxJarRate {
  zip: string;
  state?: string;
  city?: string;
  county?: string;
  state_rate?: string | number;
  county_rate?: string | number;
  city_rate?: string | number;
  district_rate?: string | number;
  combined_rate?: string | number;
}

function rateNumber(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? (parsed * 100).toFixed(4)
    : null;
}

function taxJarPercent(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed * 100 : null;
}

function safeDraft(draft: WorkspaceTenantDraft) {
  const { clientSecretEncrypted, ...safe } = draft;
  return { ...safe, hasClientSecret: !!clientSecretEncrypted };
}

function connectionMessage(status: WorkspaceTenantDraft["connectionStatus"]): string {
  switch (status) {
    case "connected":
      return "Connection verified. ServiceTitan returned pricebook categories for this tenant.";
    case "invalid_credentials":
      return "ServiceTitan rejected the client ID or client secret. Check the credentials and try again.";
    case "tenant_mismatch":
      return "Authentication succeeded, but ServiceTitan could not find this tenant ID for the connected application.";
    case "insufficient_permissions":
      return "ServiceTitan authenticated the application, but it could not read Categories. Confirm the Categories read permission in ServiceTitan API Permissions, then test again. Other scopes are not verified by this check.";
    case "missing_information":
      return "Add the shared application key and this tenant's ID, client ID, and client secret before testing.";
    case "unavailable":
      return "ServiceTitan could not be reached. Check the connection and try again.";
    default:
      return "Connection has not been tested yet.";
  }
}

function workspaceId(req: Request): number {
  if (!req.workspace) throw new Error("Workspace access is unavailable.");
  return req.workspace.id;
}

function requireIncompleteWorkspace(req: Request, res: Response, next: NextFunction) {
  if (!req.workspace) return res.status(403).json({ message: "Workspace access is unavailable." });
  if (req.workspace.onboardingStatus === "complete") {
    return res.status(409).json({ message: "Workspace onboarding is already complete." });
  }
  next();
}

export function registerWorkspaceRoutes(app: Express) {
  function requireOnboardingStage(stage: number) {
    return async (req: Request, res: Response, next: NextFunction) => {
      try {
        const workspace = await storage.getWorkspace(workspaceId(req));
        if (!workspace) return res.status(404).json({ message: "Workspace not found." });
        if (workspace.onboardingStatus === "complete") return next();
        const drafts = await storage.getWorkspaceTenantDrafts(workspace.id);
        if (resumableOnboardingStep(workspace, drafts) < stage) {
          return res.status(400).json({ message: `Complete the required onboarding steps before ${ONBOARDING_STEPS[stage - 1]}. Your saved configuration has not been removed.` });
        }
        next();
      } catch (error) { next(error); }
    };
  }

  app.get("/api/onboarding", requireWorkspaceOwner, async (req, res, next) => {
    try {
      const id = workspaceId(req);
      let workspace = await storage.getWorkspace(id);
      if (!workspace) return res.status(404).json({ message: "Workspace not found." });
      const savedDrafts = await storage.getWorkspaceTenantDrafts(id);
      const resumeStep = workspace.onboardingStatus === "complete" ? 8 : resumableOnboardingStep(workspace, savedDrafts);
      if (workspace.onboardingSequenceVersion !== ONBOARDING_SEQUENCE_VERSION || workspace.onboardingStep !== resumeStep) {
        workspace = await storage.updateWorkspace(id, {
          onboardingStep: resumeStep, onboardingSequenceVersion: ONBOARDING_SEQUENCE_VERSION,
        });
      }
      const byPosition = new Map(savedDrafts.map((draft) => [draft.position, draft]));
      const drafts = Array.from({ length: Math.max(workspace.tenantCount, ...savedDrafts.map(d => d.position + 1)) }, (_, position) => {
        const saved = byPosition.get(position);
        if (saved) return safeDraft(saved);
        return {
          id: null,
          workspaceId: id,
          position,
          name: "",
          tenantId: "",
          zipCode: "",
          clientId: "",
          connectionStatus: "not_tested",
          connectionMessage: connectionMessage("not_tested"),
          taxStreet: null,
          taxCity: null,
          taxState: null,
          taxCounty: null,
          taxJurisdiction: null,
          taxStateRate: null,
          taxCountyRate: null,
          taxCityRate: null,
          taxDistrictRate: null,
          combinedTaxRate: null,
          taxRateSource: null,
          taxStatus: "pending",
          taxRetrievedAt: null,
          taxEffectiveDate: null,
          taxManualOverride: false,
          taxLastVerifiedAt: null,
          hasClientSecret: false,
        };
      });

      res.json({
        workspace: {
          id: workspace.id,
          name: workspace.name,
          onboardingStatus: workspace.onboardingStatus,
          onboardingStep: workspace.onboardingStep,
          serviceTitanScopesAcknowledged: workspace.serviceTitanScopesAcknowledged,
          tenantCount: workspace.tenantCount,
          hasServiceTitanAppKey: !!workspace.serviceTitanAppKeyEncrypted,
          hasExternalDataApplicationGuid: !!workspace.externalDataApplicationGuidEncrypted,
        },
        tenants: drafts,
      });
    } catch (error) {
      next(error);
    }
  });

  app.patch("/api/onboarding/progress", requireWorkspaceOwner, requireIncompleteWorkspace, async (req, res, next) => {
    try {
      const input = z.object({
        name: z.string().trim().min(1).max(120).optional(),
        tenantCount: z.number().int().min(1).max(MAX_TENANTS_PER_WORKSPACE).optional(),
        onboardingStep: z.number().int().min(1).max(8).optional(),
        serviceTitanScopesAcknowledged: z.boolean().optional(),
      }).parse(req.body);
      const current = await storage.getWorkspace(workspaceId(req));
      if (!current) return res.status(404).json({ message: "Workspace not found." });
      const drafts = await storage.getWorkspaceTenantDrafts(current.id);
      const currentStep = resumableOnboardingStep(current, drafts);
      const proposed = { ...current, ...input };
      const requestedStep = input.onboardingStep ?? currentStep;
      const maxStep = maxAccessibleOnboardingStep(proposed, drafts);
      if (input.tenantCount !== undefined && input.tenantCount !== current.tenantCount && currentStep < 4) {
        return res.status(400).json({ message: "Review API Permissions and save Application Credentials before selecting the number of tenants." });
      }
      if (requestedStep > currentStep + 1 || requestedStep > maxStep) {
        return res.status(400).json({ message: `Complete ${ONBOARDING_STEPS[Math.min(currentStep, maxStep) - 1]} before continuing. Required permissions, credentials, tenant details, connection tests, and sales tax cannot be skipped.` });
      }
      const workspace = await storage.updateWorkspace(workspaceId(req), {
        ...input, onboardingStep: requestedStep, onboardingSequenceVersion: ONBOARDING_SEQUENCE_VERSION,
      });
      res.json({
        id: workspace.id,
        name: workspace.name,
        onboardingStatus: workspace.onboardingStatus,
        onboardingStep: workspace.onboardingStep,
        serviceTitanScopesAcknowledged: workspace.serviceTitanScopesAcknowledged,
        tenantCount: workspace.tenantCount,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0]?.message ?? "Invalid onboarding progress." });
      }
      next(error);
    }
  });

  app.get("/api/workspace/servicetitan", requireWorkspaceOwner, async (req, res) => {
    res.json({
      hasServiceTitanAppKey: !!req.workspace!.serviceTitanAppKeyEncrypted,
      hasExternalDataApplicationGuid: !!req.workspace!.externalDataApplicationGuidEncrypted,
    });
  });

  app.put(["/api/onboarding/servicetitan", "/api/workspace/servicetitan"], requireWorkspaceOwner, requireOnboardingStage(3), async (req, res, next) => {
    try {
      const input = z.object({
        appKey: z.string().trim().max(500).optional(),
        externalDataApplicationGuid: z.string().trim().max(500).optional(),
      }).parse(req.body);
      const current = await storage.getWorkspace(workspaceId(req));
      if (!current) return res.status(404).json({ message: "Workspace not found." });

      const updates: Record<string, string> = {};
      if (input.appKey) updates.serviceTitanAppKeyEncrypted = encryptCredential(input.appKey);
      if (input.externalDataApplicationGuid) {
        updates.externalDataApplicationGuidEncrypted = encryptCredential(input.externalDataApplicationGuid);
      }
      const updated = await storage.updateWorkspace(workspaceId(req), updates);
      if (input.appKey) {
        for (const draft of await storage.getWorkspaceTenantDrafts(workspaceId(req))) {
          await storage.saveWorkspaceTenantDraft(workspaceId(req), draft.position, {
            connectionStatus: "not_tested",
            connectionMessage: connectionMessage("not_tested"),
          });
        }
      }
      res.json({
        hasServiceTitanAppKey: !!updated.serviceTitanAppKeyEncrypted,
        hasExternalDataApplicationGuid: !!updated.externalDataApplicationGuidEncrypted,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0]?.message ?? "Invalid ServiceTitan settings." });
      }
      if (error instanceof Error && error.message.includes("encryption")) {
        return res.status(503).json({
          code: "credential_encryption_unavailable",
          message: "Secure credential storage is not configured yet. Contact the workspace administrator.",
        });
      }
      next(error);
    }
  });

  app.put("/api/onboarding/tenants/:position", requireWorkspaceOwner, requireIncompleteWorkspace, requireOnboardingStage(5), async (req, res, next) => {
    try {
      const position = Number(req.params.position);
      if (!Number.isInteger(position) || position < 0 || position >= req.workspace!.tenantCount) {
        return res.status(400).json({ message: "Invalid tenant position." });
      }
      const input = z.object({
        name: z.string().trim().max(120).optional(),
        tenantId: z.string().trim().max(80).optional(),
        zipCode: z.string().trim().max(10).optional(),
        clientId: z.string().trim().max(500).optional(),
        clientSecret: z.string().max(2000).optional(),
        taxStreet: z.string().trim().max(200).nullable().optional(),
        taxCity: z.string().trim().max(100).nullable().optional(),
        taxState: z.string().trim().max(80).nullable().optional(),
      }).parse(req.body);

      if (input.tenantId && !/^\d+$/.test(input.tenantId)) {
        return res.status(400).json({ message: "ServiceTitan tenant ID must contain digits only." });
      }
      if (input.zipCode && !/^\d{5}(-\d{4})?$/.test(input.zipCode)) {
        return res.status(400).json({ message: "Enter a valid 5-digit ZIP code, optionally followed by a 4-digit extension." });
      }

      const id = workspaceId(req);
      const drafts = await storage.getWorkspaceTenantDrafts(id);
      const conflictingDraft = drafts.find((draft) =>
        draft.position !== position &&
        input.tenantId &&
        draft.tenantId.trim() &&
        draft.tenantId.trim() === input.tenantId
      );
      if (conflictingDraft) {
        return res.status(409).json({ message: "That ServiceTitan tenant ID is already entered in this workspace." });
      }
      const existingTenants = await storage.getTenants(id);
      if (input.tenantId && existingTenants.some((tenant) => tenant.tenantId === input.tenantId)) {
        return res.status(409).json({ message: "That ServiceTitan tenant ID is already connected to this workspace." });
      }

      const { clientSecret, ...draftInput } = input;
      const values: Partial<WorkspaceTenantDraft> = {
        ...draftInput,
        clientSecretEncrypted: clientSecret
          ? encryptCredential(clientSecret)
          : undefined,
      };
      const currentDraft = drafts.find((draft) => draft.position === position);
      if (currentDraft && input.zipCode !== undefined && input.zipCode !== currentDraft.zipCode) {
        Object.assign(values, {
          taxStatus: "pending", combinedTaxRate: null, taxRateSource: null,
          taxJurisdiction: null, taxStateRate: null, taxCountyRate: null,
          taxCityRate: null, taxDistrictRate: null, taxManualOverride: false,
          taxLastVerifiedAt: null, taxRetrievedAt: null, taxEffectiveDate: null,
        });
      }
      if ((input.clientId !== undefined && input.clientId !== currentDraft?.clientId) ||
          !!clientSecret ||
          (input.tenantId !== undefined && input.tenantId !== currentDraft?.tenantId)) {
        values.connectionStatus = "not_tested";
        values.connectionMessage = connectionMessage("not_tested");
      }
      const draft = await storage.saveWorkspaceTenantDraft(id, position, values);
      res.json(safeDraft(draft));
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0]?.message ?? "Invalid tenant information." });
      }
      if (error instanceof Error && error.message.includes("encryption")) {
        return res.status(503).json({
          code: "credential_encryption_unavailable",
          message: "Secure credential storage is not configured yet. Contact the workspace administrator.",
        });
      }
      next(error);
    }
  });

  app.post("/api/onboarding/tenants/:position/test-connection", requireWorkspaceOwner, requireIncompleteWorkspace, requireOnboardingStage(6), async (req, res, next) => {
    const position = Number(req.params.position);
    if (!Number.isInteger(position) || position < 0 || position >= req.workspace!.tenantCount) {
      return res.status(400).json({ success: false, message: "Invalid tenant position." });
    }
    try {
      const id = workspaceId(req);
      const [workspace, drafts] = await Promise.all([
        storage.getWorkspace(id),
        storage.getWorkspaceTenantDrafts(id),
      ]);
      const draft = drafts.find((item) => item.position === position);
      if (!workspace || !draft) {
        return res.status(400).json({ success: false, status: "missing_information", message: connectionMessage("missing_information") });
      }
      if (
        !draft.tenantId.trim() ||
        !draft.clientId.trim() ||
        !draft.clientSecretEncrypted ||
        !workspace.serviceTitanAppKeyEncrypted
      ) {
        await storage.saveWorkspaceTenantDraft(id, position, {
          connectionStatus: "missing_information",
          connectionMessage: connectionMessage("missing_information"),
          lastConnectionTestAt: new Date(),
        });
        return res.status(400).json({ success: false, status: "missing_information", message: connectionMessage("missing_information") });
      }

      const connection = {
        workspaceId: id,
        tenantId: draft.tenantId,
        clientId: draft.clientId,
        clientSecret: decryptCredential(draft.clientSecretEncrypted),
        appKey: decryptCredential(workspace.serviceTitanAppKeyEncrypted),
      } as ServiceTitanTenant;
      const api = new ServiceTitanAPI(connection);
      await api.testConnection();
      const categories = await api.getCategories();
      await storage.saveWorkspaceTenantDraft(id, position, {
        connectionStatus: "connected",
        connectionMessage: connectionMessage("connected"),
        lastConnectionTestAt: new Date(),
        lastSuccessfulConnectionAt: new Date(),
      });
      res.json({
        success: true,
        status: "connected",
        message: connectionMessage("connected"),
        categoryCount: categories.length,
      });
    } catch (error) {
      const raw = error instanceof Error ? error.message.toLowerCase() : "";
      const status: WorkspaceTenantDraft["connectionStatus"] =
        raw.includes("401") || raw.includes("http 400") || raw.includes("unauthorized")
          ? "invalid_credentials"
          : raw.includes("403") || raw.includes("forbidden") || raw.includes("scope")
            ? "insufficient_permissions"
            : raw.includes("404") || raw.includes("tenant")
              ? "tenant_mismatch"
              : "unavailable";
      const message = connectionMessage(status);
      try {
        await storage.saveWorkspaceTenantDraft(workspaceId(req), position, {
          connectionStatus: status,
          lastConnectionTestAt: new Date(),
          connectionMessage: message,
        });
      } catch {
        // Preserve the original safe connection result.
      }
      res.status(200).json({ success: false, status, message });
    }
  });

  app.post("/api/onboarding/tenants/:position/tax-lookup", requireWorkspaceOwner, requireIncompleteWorkspace, requireOnboardingStage(7), async (req, res, next) => {
    const position = Number(req.params.position);
    if (!Number.isInteger(position) || position < 0 || position >= req.workspace!.tenantCount) {
      return res.status(400).json({ message: "Invalid tenant position." });
    }
    const input = z.object({
      zipCode: z.string().trim().regex(/^\d{5}(-\d{4})?$/),
      street: z.string().trim().max(200).optional(),
      city: z.string().trim().max(100).optional(),
      state: z.string().trim().max(80).optional(),
    }).safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ message: "Enter a valid U.S. ZIP code." });
    }
    const token = process.env.TAXJAR_API_KEY;
    if (!token) {
      return res.status(503).json({
        code: "taxjar_not_configured",
        message: "TaxJar lookups are not enabled for this app. You can continue with manual tax entry or the public calculator.",
      });
    }

    try {
      const params = new URLSearchParams();
      if (input.data.street) params.set("street", input.data.street);
      if (input.data.city) params.set("city", input.data.city);
      if (input.data.state) params.set("state", input.data.state);
      const cacheKey = [input.data.zipCode, input.data.street, input.data.city, input.data.state].join("|").toLowerCase();
      let rateResult = taxRateCache.get(cacheKey)?.result;
      if (!rateResult || taxRateCache.get(cacheKey)!.expiresAt < Date.now()) {
        const query = params.toString();
        const url = `https://api.taxjar.com/v2/rates/${encodeURIComponent(input.data.zipCode)}${query ? `?${query}` : ""}`;
        const response = await fetch(url, {
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) {
          const code = response.status === 401 ? "taxjar_invalid_token" : response.status === 403 ? "taxjar_plan_required" : "taxjar_lookup_failed";
          return res.status(502).json({
            code,
            message: response.status === 401
              ? "TaxJar rejected the configured API token."
              : response.status === 403
                ? "The configured TaxJar account does not have API access for this lookup."
                : "TaxJar could not return a rate for that location.",
          });
        }
        const payload = await response.json() as { rate?: TaxJarRate };
        if (!payload.rate || !payload.rate.combined_rate) {
          return res.status(502).json({ message: "TaxJar did not return a combined rate for this location." });
        }
        rateResult = payload.rate;
        taxRateCache.set(cacheKey, { result: rateResult, expiresAt: Date.now() + TAXJAR_CACHE_TTL_MS });
      }

      if (!rateResult) {
        return res.status(502).json({ message: "TaxJar did not return a rate for this location." });
      }
      const combined = taxJarPercent(rateResult.combined_rate);
      if (combined === null) {
        return res.status(502).json({ message: "TaxJar returned an invalid rate. Use manual entry instead." });
      }
      const status = "ambiguous";
      const now = new Date();
      await storage.saveWorkspaceTenantDraft(workspaceId(req), position, {
        zipCode: input.data.zipCode.slice(0, 5),
        taxStreet: input.data.street || null,
        taxCity: rateResult.city || input.data.city || null,
        taxState: rateResult.state || input.data.state || null,
        taxCounty: rateResult.county || null,
        taxJurisdiction: [rateResult.city, rateResult.county, rateResult.state].filter(Boolean).join(", ") || null,
        taxStateRate: rateNumber(rateResult.state_rate),
        taxCountyRate: rateNumber(rateResult.county_rate),
        taxCityRate: rateNumber(rateResult.city_rate),
        taxDistrictRate: rateNumber(rateResult.district_rate),
        combinedTaxRate: combined.toFixed(4),
        taxRateSource: "taxjar",
        taxStatus: status,
        taxRetrievedAt: now,
        taxLastVerifiedAt: null,
        taxManualOverride: false,
      });
      res.json({
        source: "taxjar",
        status,
        combinedRate: combined,
        jurisdiction: [rateResult.city, rateResult.county, rateResult.state].filter(Boolean).join(", "),
        retrievedAt: now.toISOString(),
        needsConfirmation: true,
        note: input.data.street
          ? "Retrieved from TaxJar using the supplied street address. Confirm that the business address is correct."
          : "This is a ZIP-based reference and may not identify the exact local jurisdiction. Confirm the business address before using it.",
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/onboarding/tenants/:position/tax-confirm", requireWorkspaceOwner, requireIncompleteWorkspace, requireOnboardingStage(7), async (req, res, next) => {
    const position = Number(req.params.position);
    try {
      if (!Number.isInteger(position) || position < 0 || position >= req.workspace!.tenantCount) {
        return res.status(400).json({ message: "Invalid tenant position." });
      }
      const drafts = await storage.getWorkspaceTenantDrafts(workspaceId(req));
      const draft = drafts.find((item) => item.position === position);
      if (!draft?.combinedTaxRate || draft.taxRateSource !== "taxjar") {
        return res.status(400).json({ message: "Look up a TaxJar rate before confirming it." });
      }
      const updated = await storage.saveWorkspaceTenantDraft(workspaceId(req), position, {
        taxStatus: "verified",
        taxLastVerifiedAt: new Date(),
      });
      res.json({ status: updated.taxStatus, combinedRate: Number(updated.combinedTaxRate) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/onboarding/tenants/:position/tax-manual", requireWorkspaceOwner, requireIncompleteWorkspace, requireOnboardingStage(7), async (req, res, next) => {
    const position = Number(req.params.position);
    try {
      if (!Number.isInteger(position) || position < 0 || position >= req.workspace!.tenantCount) {
        return res.status(400).json({ message: "Invalid tenant position." });
      }
      const input = z.object({
        combinedRate: z.number().min(0).max(100),
        jurisdiction: z.string().trim().max(200).optional(),
      }).parse(req.body);
      const updated = await storage.saveWorkspaceTenantDraft(workspaceId(req), position, {
        taxJurisdiction: input.jurisdiction || null,
        combinedTaxRate: input.combinedRate.toFixed(4),
        taxRateSource: "manual",
        taxStatus: "manual",
        taxManualOverride: true,
        taxRetrievedAt: null,
        taxLastVerifiedAt: new Date(),
      });
      res.json({ status: updated.taxStatus, combinedRate: Number(updated.combinedTaxRate) });
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: error.errors[0]?.message ?? "Enter a valid combined tax rate." });
      }
      next(error);
    }
  });

  app.post("/api/onboarding/complete", requireWorkspaceOwner, requireIncompleteWorkspace, requireOnboardingStage(8), async (req, res, next) => {
    try {
      const id = workspaceId(req);
      const workspace = await storage.getWorkspace(id);
      if (!workspace) return res.status(404).json({ message: "Workspace not found." });
      if (!workspace.serviceTitanScopesAcknowledged) {
        return res.status(400).json({ message: "Review and acknowledge the required ServiceTitan API permissions before completing setup." });
      }
      if (!workspace.serviceTitanAppKeyEncrypted || !workspace.externalDataApplicationGuidEncrypted) {
        return res.status(400).json({ message: "Complete the shared ServiceTitan application settings first." });
      }
      const drafts = await storage.getWorkspaceTenantDrafts(id);
      const selected = drafts.filter((draft) => draft.position < workspace.tenantCount);
      if (selected.length !== workspace.tenantCount) {
        return res.status(400).json({ message: "Save each tenant before completing onboarding." });
      }
      const incomplete = selected.find((draft) =>
        !draft.name.trim() ||
        !draft.tenantId.trim() ||
        !draft.clientId.trim() ||
        !draft.clientSecretEncrypted ||
        !draft.zipCode.trim()
      );
      if (incomplete) {
        return res.status(400).json({ message: `Finish the required details for ${incomplete.name || `Tenant ${incomplete.position + 1}`}.` });
      }
      for (const draft of selected) {
        const zipStatus = await verifyUsZip(draft.zipCode);
        if (zipStatus === "invalid") return res.status(400).json({ message: `The ZIP code for ${draft.name} was not found. Check it before finishing.` });
        if (zipStatus === "unavailable") return res.status(503).json({ message: "ZIP code verification is temporarily unavailable. Your progress is saved; try finishing again shortly." });
      }
      const untested = selected.find((draft) => draft.connectionStatus !== "connected");
      if (untested) {
        return res.status(400).json({ message: `Test the ServiceTitan connection for ${untested.name || `Tenant ${untested.position + 1}`} before finishing.` });
      }

      const duplicateIds = new Set<string>();
      for (const draft of selected) {
        const normalized = draft.tenantId.trim();
        if (duplicateIds.has(normalized)) {
          return res.status(409).json({ message: "Each connected tenant must use a different ServiceTitan tenant ID." });
        }
        duplicateIds.add(normalized);
      }

      const result = await storage.completeWorkspaceOnboarding(id);
      res.json({
        workspace: {
          id: result.workspace.id,
          name: result.workspace.name,
          onboardingStatus: result.workspace.onboardingStatus,
        },
        tenantIds: result.tenantIds,
      });
    } catch (error) {
      next(error);
    }
  });
}
