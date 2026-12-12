import { db, pool } from "./db";
import {
  settings,
  quotes,
  tenants,
  locations,
  pushHistory,
  users,
  userTenantAccess,
  workspaces,
  workspaceMemberships,
  workspaceTenantDrafts,
  tenantLaborRates,
  platformConnectionHealth,
  loginEvents,
  NEW_WORKSPACE_FINANCIAL_POLICY_DEFAULTS,
  type Settings,
  type InsertSettings,
  type Quote,
  type InsertQuote,
  type Tenant,
  type InsertTenant,
  type Location,
  type InsertLocation,
  type PushHistory,
  type InsertPushHistory,
  type User,
  type InsertUser,
  type Workspace,
  type WorkspaceTenantDraft,
  type ServiceTitanTenant,
} from "@shared/schema";
import { eq, desc, asc, and, inArray, sql, isNull } from "drizzle-orm";
import { decryptCredential } from "./credentialEncryption";

export class AccountLinkRequiredError extends Error {
  constructor() {
    super("An account with this email already exists, but its verified Google identity does not match. Sign in with the original Google account or contact an administrator. Accounts are never merged by email alone.");
    this.name = "AccountLinkRequiredError";
  }
}

export interface IStorage {
  ensureWorkspaceForUser(userId: number, displayName: string): Promise<Workspace>;
  getWorkspace(workspaceId: number): Promise<Workspace | undefined>;
  getWorkspaceForUser(userId: number): Promise<Workspace | undefined>;
  updateWorkspace(workspaceId: number, updates: Partial<Pick<Workspace, "name" | "onboardingStep" | "onboardingSequenceVersion" | "tenantCount" | "serviceTitanScopesAcknowledged" | "serviceTitanAppKeyEncrypted" | "externalDataApplicationGuidEncrypted">>): Promise<Workspace>;
  getWorkspaceTenantDrafts(workspaceId: number): Promise<WorkspaceTenantDraft[]>;
  saveWorkspaceTenantDraft(workspaceId: number, position: number, values: Partial<WorkspaceTenantDraft>): Promise<WorkspaceTenantDraft>;
  completeWorkspaceOnboarding(workspaceId: number): Promise<{ workspace: Workspace; tenantIds: number[] }>;
  getTenantIdsByWorkspace(workspaceId: number): Promise<number[]>;
  getWorkspaceUserIds(workspaceId: number): Promise<number[]>;
  getTenantWithCredentials(tenantId: number, workspaceId?: number): Promise<ServiceTitanTenant | undefined>;
  getTenantLaborRate(workspaceId: number, tenantId: number): Promise<{
    rate: string;
    updatedAt: Date;
    activeTechCount: number | null;
    missingRateTechCount: number | null;
    zeroRateTechCount: number | null;
  } | undefined>;
  saveTenantLaborRate(
    workspaceId: number,
    tenantId: number,
    rate: number,
    meta?: { activeTechCount?: number | null; missingRateTechCount?: number | null; zeroRateTechCount?: number | null },
  ): Promise<void>;

  getSettings(workspaceId: number): Promise<Settings>;
  updateSettings(workspaceId: number, settings: InsertSettings): Promise<Settings>;
  
  createQuote(quote: InsertQuote, userId: number, workspaceId: number): Promise<Quote>;
  getQuotes(workspaceId: number): Promise<(Quote & { userName: string | null })[]>;
  deleteQuote(id: number, workspaceId: number): Promise<{ ok: boolean; forbidden?: boolean }>;
  clearWorkspaceQuotes(workspaceId: number): Promise<void>;
  clearAllQuotes(): Promise<void>;
  
  getLocations(workspaceId: number): Promise<Location[]>;
  getLocation(id: number): Promise<Location | undefined>;
  createLocation(location: InsertLocation): Promise<Location>;
  updateLocation(id: number, location: Partial<InsertLocation>): Promise<Location>;
  deleteLocation(id: number): Promise<void>;
  
  getTenants(workspaceId?: number): Promise<Tenant[]>;
  getTenant(id: number): Promise<Tenant | undefined>;
  createTenant(tenant: InsertTenant & { workspaceId: number; clientSecretEncrypted?: string; zipCode?: string | null }): Promise<Tenant>;
  updateTenant(id: number, tenant: Partial<InsertTenant>): Promise<Tenant>;
  deleteTenant(id: number): Promise<void>;
  reorderTenants(orderedIds: number[]): Promise<void>;
  
  // Push History
  getPushHistory(tenantId?: number, workspaceId?: number): Promise<PushHistory[]>;
  getPushHistoryItem(id: number): Promise<PushHistory | undefined>;
  createPushHistory(item: InsertPushHistory): Promise<PushHistory>;
  updatePushHistory(id: number, updates: Partial<PushHistory>): Promise<PushHistory>;
  deletePushHistory(id: number): Promise<void>;
  getPendingPushes(tenantId: number): Promise<PushHistory[]>;
  getInProgressPushes(): Promise<PushHistory[]>;
  cleanupStalePushes(): Promise<number>;

  // Users
  getUserByGoogleId(googleId: string): Promise<User | undefined>;
  getUserByClerkId(clerkUserId: string): Promise<User | undefined>;
  getUserById(id: number): Promise<User | undefined>;
  upsertUser(userData: { googleId: string; email: string; name: string; avatarUrl?: string }): Promise<User>;
  upsertClerkUser(userData: {
    clerkUserId: string;
    googleId: string | null;
    email: string;
    name: string;
    avatarUrl?: string;
  }): Promise<User>;
  listUsers(): Promise<User[]>;
  updateUserRole(id: number, role: "everyone" | "user" | "manager" | "admin"): Promise<User>;
  updateUserPushPermission(id: number, pushPermission: "both" | "reprice_only" | "add_new_only" | "none"): Promise<User>;
  deleteUser(id: number): Promise<void>;
  getUserTenantIds(userId: number): Promise<number[]>;
  setUserTenantAccess(userId: number, tenantIds: number[]): Promise<void>;
  grantTenantAccess(userId: number, tenantId: number): Promise<void>;
  getUsersByTenant(tenantId: number): Promise<User[]>;
  getQuotesByUserIds(userIds: number[]): Promise<Quote[]>;

  // Login Events
  logLoginEvent(userId: number, email: string, name: string): Promise<void>;
  listLoginEvents(limit?: number): Promise<{ id: number; userId: number | null; userEmail: string; userName: string; createdAt: Date | null }[]>;

  // Admin Email Notifications
  getAdminEmailSubscribers(): Promise<User[]>;
  setEmailNotifications(userId: number, enabled: boolean): Promise<void>;
}

export class DatabaseStorage implements IStorage {
  async ensureWorkspaceForUser(userId: number, displayName: string): Promise<Workspace> {
    return db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(91741, ${userId})`);
      const [ownedWorkspace] = await tx.select().from(workspaces)
        .where(eq(workspaces.ownerUserId, userId))
        .limit(1);

      if (ownedWorkspace) {
        await tx.insert(workspaceMemberships)
          .values({ workspaceId: ownedWorkspace.id, userId, role: "owner" })
          .onConflictDoNothing();
        await this.ensureWorkspaceSettings(tx, ownedWorkspace.id, userId);
        return ownedWorkspace;
      }

      const [membership] = await tx.select({ workspace: workspaces })
        .from(workspaceMemberships)
        .innerJoin(workspaces, eq(workspaceMemberships.workspaceId, workspaces.id))
        .where(eq(workspaceMemberships.userId, userId))
        .limit(1);
      if (membership?.workspace) {
        await this.ensureWorkspaceSettings(tx, membership.workspace.id, userId);
        return membership.workspace;
      }

      const [created] = await tx.insert(workspaces).values({
        ownerUserId: userId,
        name: `${displayName.trim() || "My"}'s Workspace`,
        onboardingStatus: "in_progress",
        onboardingStep: 1,
        onboardingSequenceVersion: 2,
        tenantCount: 1,
      }).returning();
      await tx.insert(workspaceMemberships)
        .values({ workspaceId: created.id, userId, role: "owner" })
        .onConflictDoNothing();
      await this.ensureWorkspaceSettings(tx, created.id, userId);
      return created;
    });
  }

  private async ensureWorkspaceSettings(tx: any, workspaceId: number, userId: number): Promise<void> {
    const [existing] = await tx.select().from(settings)
      .where(eq(settings.workspaceId, workspaceId))
      .limit(1);
    if (existing) return;

    const [userSettings] = await tx.select().from(settings)
      .where(and(eq(settings.userId, userId), isNull(settings.workspaceId)))
      .limit(1);
    if (userSettings) {
      await tx.update(settings)
        .set({ workspaceId })
        .where(eq(settings.id, userSettings.id));
    } else {
      await tx.insert(settings).values({ workspaceId, userId, ...NEW_WORKSPACE_FINANCIAL_POLICY_DEFAULTS });
    }
  }

  async getWorkspace(workspaceId: number): Promise<Workspace | undefined> {
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId));
    return workspace;
  }

  async getWorkspaceForUser(userId: number): Promise<Workspace | undefined> {
    const [owned] = await db.select().from(workspaces)
      .where(eq(workspaces.ownerUserId, userId))
      .limit(1);
    if (owned) return owned;
    const [member] = await db.select({ workspace: workspaces })
      .from(workspaceMemberships)
      .innerJoin(workspaces, eq(workspaceMemberships.workspaceId, workspaces.id))
      .where(eq(workspaceMemberships.userId, userId))
      .limit(1);
    return member?.workspace;
  }

  async updateWorkspace(
    workspaceId: number,
    updates: Partial<Pick<Workspace, "name" | "onboardingStep" | "onboardingSequenceVersion" | "tenantCount" | "serviceTitanScopesAcknowledged" | "serviceTitanAppKeyEncrypted" | "externalDataApplicationGuidEncrypted">>,
  ): Promise<Workspace> {
    const [updated] = await db.update(workspaces)
      .set({ ...updates, updatedAt: new Date() })
      .where(eq(workspaces.id, workspaceId))
      .returning();
    return updated;
  }

  async getWorkspaceTenantDrafts(workspaceId: number): Promise<WorkspaceTenantDraft[]> {
    return db.select().from(workspaceTenantDrafts)
      .where(eq(workspaceTenantDrafts.workspaceId, workspaceId))
      .orderBy(asc(workspaceTenantDrafts.position));
  }

  async saveWorkspaceTenantDraft(
    workspaceId: number,
    position: number,
    values: Partial<WorkspaceTenantDraft>,
  ): Promise<WorkspaceTenantDraft> {
    const {
      id: _id,
      workspaceId: _workspaceId,
      position: _position,
      createdAt: _createdAt,
      updatedAt: _updatedAt,
      ...safeValues
    } = values;
    const [existing] = await db.select().from(workspaceTenantDrafts)
      .where(and(
        eq(workspaceTenantDrafts.workspaceId, workspaceId),
        eq(workspaceTenantDrafts.position, position),
      ))
      .limit(1);

    if (existing) {
      const [updated] = await db.update(workspaceTenantDrafts)
        .set({ ...safeValues, updatedAt: new Date() })
        .where(eq(workspaceTenantDrafts.id, existing.id))
        .returning();
      return updated;
    }

    const [created] = await db.insert(workspaceTenantDrafts)
      .values({ ...safeValues, workspaceId, position })
      .returning();
    return created;
  }

  async completeWorkspaceOnboarding(workspaceId: number): Promise<{ workspace: Workspace; tenantIds: number[] }> {
    return db.transaction(async (tx) => {
      const [workspace] = await tx.select().from(workspaces)
        .where(eq(workspaces.id, workspaceId))
        .limit(1).for("update");
      if (!workspace) throw new Error("Workspace not found.");

      const existingTenants = await tx.select({ id: tenants.id }).from(tenants)
        .where(eq(tenants.workspaceId, workspaceId));
      if (workspace.onboardingStatus === "complete") {
        return { workspace, tenantIds: existingTenants.map((tenant) => tenant.id) };
      }

      const drafts = await tx.select().from(workspaceTenantDrafts)
        .where(eq(workspaceTenantDrafts.workspaceId, workspaceId))
        .orderBy(asc(workspaceTenantDrafts.position));
      const selectedDrafts = drafts.filter((draft) => draft.position < workspace.tenantCount);
      if (selectedDrafts.length !== workspace.tenantCount) {
        throw new Error("Finish setting up each ServiceTitan tenant before completing onboarding.");
      }

      const tenantIds: number[] = [];
      for (const draft of selectedDrafts) {
        if (!draft.name.trim() || !draft.tenantId.trim() || !draft.clientId.trim() || !draft.clientSecretEncrypted) {
          throw new Error("Each tenant needs a name, tenant ID, client ID, and client secret.");
        }
        const [created] = await tx.insert(tenants).values({
          workspaceId,
          name: draft.name.trim(),
          tenantId: draft.tenantId.trim(),
          clientId: draft.clientId.trim(),
          clientSecret: "",
          clientSecretEncrypted: draft.clientSecretEncrypted,
          appKey: "",
          zipCode: draft.zipCode || null,
          taxJurisdiction: draft.taxJurisdiction,
          taxCity: draft.taxCity,
          taxState: draft.taxState,
          taxCounty: draft.taxCounty,
          taxStateRate: draft.taxStateRate,
          taxCountyRate: draft.taxCountyRate,
          taxCityRate: draft.taxCityRate,
          taxDistrictRate: draft.taxDistrictRate,
          combinedTaxRate: draft.combinedTaxRate,
          taxRateSource: draft.taxRateSource,
          taxStatus: draft.taxStatus,
          taxRetrievedAt: draft.taxRetrievedAt,
          taxEffectiveDate: draft.taxEffectiveDate,
          taxManualOverride: draft.taxManualOverride,
          taxLastVerifiedAt: draft.taxLastVerifiedAt,
          isActive: true,
          sortOrder: draft.position,
        }).returning({ id: tenants.id });
        tenantIds.push(created.id);
        await tx.insert(platformConnectionHealth).values({
          tenantId: created.id,
          status: draft.connectionStatus,
          lastTestAt: draft.lastConnectionTestAt,
          lastSuccessAt: draft.lastSuccessfulConnectionAt,
        });
        await tx.insert(userTenantAccess).values({
          userId: workspace.ownerUserId,
          tenantId: created.id,
        }).onConflictDoNothing();
      }

      await tx.update(settings)
        .set({ defaultTenantId: tenantIds[0] ?? null })
        .where(eq(settings.workspaceId, workspaceId));
      await tx.delete(workspaceTenantDrafts)
        .where(eq(workspaceTenantDrafts.workspaceId, workspaceId));
      const [completed] = await tx.update(workspaces)
        .set({ onboardingStatus: "complete", onboardingStep: 8, updatedAt: new Date() })
        .where(eq(workspaces.id, workspaceId))
        .returning();
      return { workspace: completed, tenantIds };
    });
  }

  async getTenantIdsByWorkspace(workspaceId: number): Promise<number[]> {
    const rows = await db.select({ id: tenants.id }).from(tenants)
      .where(eq(tenants.workspaceId, workspaceId))
      .orderBy(asc(tenants.sortOrder), asc(tenants.id));
    return rows.map((row) => row.id);
  }

  async getWorkspaceUserIds(workspaceId: number): Promise<number[]> {
    const members = await db.select({ id: workspaceMemberships.userId }).from(workspaceMemberships)
      .where(eq(workspaceMemberships.workspaceId, workspaceId));
    return members.map((member) => member.id);
  }

  async getTenantWithCredentials(tenantId: number, workspaceId?: number): Promise<ServiceTitanTenant | undefined> {
    const tenant = await this.getTenant(tenantId);
    if (!tenant || !tenant.workspaceId || (workspaceId !== undefined && tenant.workspaceId !== workspaceId)) {
      return undefined;
    }
    const workspace = await this.getWorkspace(tenant.workspaceId);
    if (!workspace) return undefined;
    const clientSecret = decryptCredential(tenant.clientSecretEncrypted);
    const appKey = decryptCredential(workspace.serviceTitanAppKeyEncrypted);
    if (!tenant.clientId || !clientSecret || !appKey) {
      throw new Error("ServiceTitan credentials are incomplete. Re-enter them in workspace settings.");
    }
    return { ...tenant, clientSecret, appKey };
  }

  async getTenantLaborRate(workspaceId: number, tenantId: number): Promise<{
    rate: string;
    updatedAt: Date;
    activeTechCount: number | null;
    missingRateTechCount: number | null;
    zeroRateTechCount: number | null;
  } | undefined> {
    const [row] = await db.select({
      rate: tenantLaborRates.highestTechRate,
      updatedAt: tenantLaborRates.updatedAt,
      activeTechCount: tenantLaborRates.activeTechCount,
      missingRateTechCount: tenantLaborRates.missingRateTechCount,
      zeroRateTechCount: tenantLaborRates.zeroRateTechCount,
    }).from(tenantLaborRates)
      .where(and(
        eq(tenantLaborRates.workspaceId, workspaceId),
        eq(tenantLaborRates.tenantId, tenantId),
      ))
      .limit(1);
    return row;
  }

  async saveTenantLaborRate(
    workspaceId: number,
    tenantId: number,
    rate: number,
    meta?: { activeTechCount?: number | null; missingRateTechCount?: number | null; zeroRateTechCount?: number | null },
  ): Promise<void> {
    const [tenant] = await db.select({ id: tenants.id }).from(tenants)
      .where(and(
        eq(tenants.id, tenantId),
        eq(tenants.workspaceId, workspaceId),
      ))
      .limit(1);
    if (!tenant) throw new Error("Tenant not found in this workspace.");

    const now = new Date();
    await db.insert(tenantLaborRates)
      .values({
        workspaceId,
        tenantId,
        highestTechRate: String(rate),
        activeTechCount: meta?.activeTechCount ?? null,
        missingRateTechCount: meta?.missingRateTechCount ?? null,
        zeroRateTechCount: meta?.zeroRateTechCount ?? null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [tenantLaborRates.workspaceId, tenantLaborRates.tenantId],
        set: {
          highestTechRate: String(rate),
          activeTechCount: meta?.activeTechCount ?? null,
          missingRateTechCount: meta?.missingRateTechCount ?? null,
          zeroRateTechCount: meta?.zeroRateTechCount ?? null,
          updatedAt: now,
        },
      });
  }

  async getSettings(workspaceId: number): Promise<Settings> {
    const [workspaceSettings] = await db.select().from(settings)
      .where(eq(settings.workspaceId, workspaceId))
      .limit(1);
    if (workspaceSettings) return workspaceSettings;
    const [workspace] = await db.select({ ownerUserId: workspaces.ownerUserId })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    if (!workspace) throw new Error("Workspace not found.");
    const [created] = await db.insert(settings)
      .values({ workspaceId, userId: workspace.ownerUserId, ...NEW_WORKSPACE_FINANCIAL_POLICY_DEFAULTS })
      .returning();
    return created;
  }

  async updateSettings(workspaceId: number, newSettings: InsertSettings): Promise<Settings> {
    const current = await this.getSettings(workspaceId);
    const [updated] = await db.update(settings)
      .set({ ...newSettings, workspaceId })
      .where(eq(settings.id, current.id))
      .returning();
    return updated;
  }

  async createQuote(quote: InsertQuote, userId: number, workspaceId: number): Promise<Quote> {
    const currentSettings = await this.getSettings(workspaceId);
    const tenant = quote.tenantId ? await this.getTenant(quote.tenantId) : undefined;
    const taxAssumptions = JSON.stringify({
      calculatorSalesTaxPercent: quote.taxRateUsedPercent ?? currentSettings.salesTaxPercent,
      rateSource: quote.taxRateUsedPercent == null ? "settings_default_legacy_client" : "calculation_input",
      method: "existing_calculator_settings",
      tenantReferenceOnly: true,
      tenantZip: tenant?.zipCode ?? null,
      tenantReferenceRate: tenant?.combinedTaxRate ?? null,
      tenantReferenceSource: tenant?.taxRateSource ?? null,
      tenantReferenceStatus: tenant?.taxStatus ?? "pending",
      note: "Tenant tax reference does not change existing calculator taxability or formulas.",
    });
    const [created] = await db.insert(quotes).values({ ...quote, userId, workspaceId, taxAssumptions }).returning();
    return created;
  }

  async getQuotes(workspaceId: number): Promise<(Quote & { userName: string | null })[]> {
    const rows = await db.select({
      quote: quotes,
      userName: users.name,
    }).from(quotes)
      .leftJoin(users, eq(quotes.userId, users.id))
      .where(eq(quotes.workspaceId, workspaceId))
      .orderBy(desc(quotes.createdAt));
    return rows.map(({ quote, userName }) => ({ ...quote, userName: userName ?? null }));
  }

  async deleteQuote(id: number, workspaceId: number): Promise<{ ok: boolean; forbidden?: boolean }> {
    const [item] = await db.select().from(quotes).where(eq(quotes.id, id));
    if (!item) return { ok: false };
    if (item.workspaceId !== workspaceId) return { ok: false, forbidden: true };
    await db.delete(quotes).where(and(eq(quotes.id, id), eq(quotes.workspaceId, workspaceId)));
    return { ok: true };
  }

  async clearWorkspaceQuotes(workspaceId: number): Promise<void> {
    await db.delete(quotes).where(eq(quotes.workspaceId, workspaceId));
  }

  async clearAllQuotes(): Promise<void> {
    await db.delete(quotes);
  }

  async getLocations(workspaceId: number): Promise<Location[]> {
    return await db.select().from(locations).where(eq(locations.workspaceId, workspaceId)).orderBy(asc(locations.name));
  }

  async getLocation(id: number): Promise<Location | undefined> {
    const [location] = await db.select().from(locations).where(eq(locations.id, id));
    return location;
  }

  async createLocation(location: InsertLocation): Promise<Location> {
    const [created] = await db.insert(locations).values(location).returning();
    return created;
  }

  async updateLocation(id: number, location: Partial<InsertLocation>): Promise<Location> {
    const [updated] = await db
      .update(locations)
      .set(location)
      .where(eq(locations.id, id))
      .returning();
    return updated;
  }

  async deleteLocation(id: number): Promise<void> {
    await db.update(tenants).set({ locationId: null }).where(eq(tenants.locationId, id));
    await db.delete(locations).where(eq(locations.id, id));
  }

  async getTenants(workspaceId?: number): Promise<Tenant[]> {
    if (workspaceId !== undefined) {
      return await db.select().from(tenants)
        .where(eq(tenants.workspaceId, workspaceId))
        .orderBy(asc(tenants.sortOrder), asc(tenants.id));
    }
    return await db.select().from(tenants).orderBy(asc(tenants.sortOrder), asc(tenants.id));
  }

  async getTenant(id: number): Promise<Tenant | undefined> {
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, id));
    return tenant;
  }

  async createTenant(tenant: InsertTenant & { workspaceId: number; clientSecretEncrypted?: string; zipCode?: string | null }): Promise<Tenant> {
    return db.transaction(async (tx) => {
      const [workspace] = await tx.select().from(workspaces).where(eq(workspaces.id, tenant.workspaceId));
      if (!workspace) throw new Error("Workspace not found.");
      const [created] = await tx.insert(tenants).values(tenant).returning();
      await tx.insert(userTenantAccess).values({
        userId: workspace.ownerUserId, tenantId: created.id,
      }).onConflictDoNothing();
      return created;
    });
  }

  async updateTenant(id: number, tenant: Partial<InsertTenant>): Promise<Tenant> {
    const [updated] = await db
      .update(tenants)
      .set({ ...tenant, updatedAt: new Date() })
      .where(eq(tenants.id, id))
      .returning();
    return updated;
  }

  async deleteTenant(id: number): Promise<void> {
    await db.delete(tenants).where(eq(tenants.id, id));
  }

  async reorderTenants(orderedIds: number[]): Promise<void> {
    for (let i = 0; i < orderedIds.length; i++) {
      await db
        .update(tenants)
        .set({ sortOrder: i, updatedAt: new Date() })
        .where(eq(tenants.id, orderedIds[i]));
    }
  }

  async getPushHistory(tenantId?: number, workspaceId?: number): Promise<PushHistory[]> {
    const filters = [];
    if (tenantId !== undefined) filters.push(eq(pushHistory.tenantId, tenantId));
    if (workspaceId !== undefined) filters.push(eq(pushHistory.workspaceId, workspaceId));
    const query = db.select().from(pushHistory);
    return filters.length
      ? await query.where(and(...filters)).orderBy(desc(pushHistory.createdAt))
      : await query.orderBy(desc(pushHistory.createdAt));
  }

  async getPushHistoryItem(id: number): Promise<PushHistory | undefined> {
    const [item] = await db.select().from(pushHistory).where(eq(pushHistory.id, id));
    return item;
  }

  async createPushHistory(item: InsertPushHistory): Promise<PushHistory> {
    const [tenant] = await db.select({ workspaceId: tenants.workspaceId })
      .from(tenants)
      .where(eq(tenants.id, item.tenantId))
      .limit(1);
    const [created] = await db.insert(pushHistory)
      .values({ ...item, workspaceId: tenant?.workspaceId ?? null })
      .returning();
    return created;
  }

  async updatePushHistory(id: number, updates: Partial<PushHistory>): Promise<PushHistory> {
    const [updated] = await db
      .update(pushHistory)
      .set(updates)
      .where(eq(pushHistory.id, id))
      .returning();
    return updated;
  }

  async deletePushHistory(id: number): Promise<void> {
    await db.delete(pushHistory).where(eq(pushHistory.id, id));
  }

  async getPendingPushes(tenantId: number): Promise<PushHistory[]> {
    return await db.select().from(pushHistory)
      .where(and(
        eq(pushHistory.tenantId, tenantId),
        eq(pushHistory.status, "pending")
      ))
      .orderBy(asc(pushHistory.createdAt));
  }

  async getInProgressPushes(): Promise<PushHistory[]> {
    return await db.select().from(pushHistory)
      .where(eq(pushHistory.status, "in_progress"))
      .orderBy(asc(pushHistory.createdAt));
  }

  async cleanupStalePushes(): Promise<number> {
    const stalePushes = await db.select().from(pushHistory)
      .where(eq(pushHistory.status, "in_progress"));
    
    let cleanedUp = 0;
    for (const push of stalePushes) {
      await db.update(pushHistory)
        .set({
          status: "failed",
          completedAt: new Date(),
          errorMessages: JSON.stringify(["Push interrupted by server restart"]),
          errorCount: 1,
        })
        .where(eq(pushHistory.id, push.id));
      cleanedUp++;
    }
    
    const pendingPushes = await db.select().from(pushHistory)
      .where(eq(pushHistory.status, "pending"));
    
    for (const push of pendingPushes) {
      await db.update(pushHistory)
        .set({
          status: "cancelled",
          completedAt: new Date(),
          errorMessages: JSON.stringify(["Queued push cancelled by server restart"]),
        })
        .where(eq(pushHistory.id, push.id));
      cleanedUp++;
    }
    
    return cleanedUp;
  }

  // ── Users ──────────────────────────────────────────────────────────────────

  async getUserByGoogleId(googleId: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.googleId, googleId));
    return user;
  }

  async getUserByClerkId(clerkUserId: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.clerkUserId, clerkUserId));
    return user;
  }

  async getUserById(id: number): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user;
  }

  async upsertClerkUser(userData: {
    clerkUserId: string;
    googleId: string | null;
    email: string;
    name: string;
    avatarUrl?: string;
  }): Promise<User> {
    const email = userData.email.trim().toLowerCase();
    if (!email) throw new Error("A verified email is required to create a Pricebook account.");

    return db.transaction(async (tx) => {
      // Serialize first-time logins for the same email so concurrent sign-ins
      // cannot create duplicate local accounts. Email is only a conflict check,
      // never an identity-linking key.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${email}))`);

      const [byClerkId] = await tx
        .select()
        .from(users)
        .where(eq(users.clerkUserId, userData.clerkUserId))
        .limit(1);

      if (byClerkId) {
        if (userData.googleId && byClerkId.googleId && byClerkId.googleId !== userData.googleId) {
          throw new AccountLinkRequiredError();
        }
        if (userData.googleId && !byClerkId.googleId) {
          const [googleOwner] = await tx
            .select()
            .from(users)
            .where(eq(users.googleId, userData.googleId))
            .limit(1);
          if (googleOwner && googleOwner.id !== byClerkId.id) {
            throw new AccountLinkRequiredError();
          }
        }

        const [updated] = await tx
          .update(users)
          .set({
            name: userData.name,
            avatarUrl: userData.avatarUrl ?? null,
            ...(userData.googleId && !byClerkId.googleId ? { googleId: userData.googleId } : {}),
          })
          .where(eq(users.id, byClerkId.id))
          .returning();
        return updated;
      }

      if (userData.googleId) {
        const [byGoogleId] = await tx
          .select()
          .from(users)
          .where(eq(users.googleId, userData.googleId))
          .limit(1);

        if (byGoogleId) {
          if (byGoogleId.clerkUserId && byGoogleId.clerkUserId !== userData.clerkUserId) {
            throw new AccountLinkRequiredError();
          }
          const [linked] = await tx
            .update(users)
            .set({
              clerkUserId: userData.clerkUserId,
              name: userData.name,
              avatarUrl: userData.avatarUrl ?? null,
            })
            .where(eq(users.id, byGoogleId.id))
            .returning();
          return linked;
        }
      }

      const [emailOwner] = await tx
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${email}`)
        .limit(1);

      if (emailOwner) throw new AccountLinkRequiredError();

      const [created] = await tx
        .insert(users)
        .values({
          clerkUserId: userData.clerkUserId,
          googleId: userData.googleId,
          email,
          name: userData.name,
          avatarUrl: userData.avatarUrl ?? null,
          role: "user",
        })
        .onConflictDoNothing()
        .returning();

      if (!created) {
        // A concurrent request may have inserted the same provider identity.
        const [raced] = await tx
          .select()
          .from(users)
          .where(eq(users.clerkUserId, userData.clerkUserId))
          .limit(1);
        if (raced) return raced;
        throw new AccountLinkRequiredError();
      }

      await tx.insert(settings).values({ userId: created.id, ...NEW_WORKSPACE_FINANCIAL_POLICY_DEFAULTS });
      return created;
    });
  }

  async upsertUser(userData: { googleId: string; email: string; name: string; avatarUrl?: string }): Promise<User> {
    const existing = await this.getUserByGoogleId(userData.googleId);
    if (existing) {
      const [updated] = await db.update(users)
        .set({ email: userData.email, name: userData.name, avatarUrl: userData.avatarUrl ?? null })
        .where(eq(users.googleId, userData.googleId))
        .returning();
      return updated;
    }

    return await db.transaction(async (tx) => {
      const [created] = await tx.insert(users)
        .values({ ...userData, role: "user" })
        .returning();

      // Give each new account its own settings row instead of exposing a
      // legacy global settings row as its initial calculator configuration.
      await tx.insert(settings).values({ userId: created.id, ...NEW_WORKSPACE_FINANCIAL_POLICY_DEFAULTS });
      return created;
    });
  }

  async listUsers(): Promise<User[]> {
    return await db.select().from(users).orderBy(asc(users.createdAt));
  }

  async updateUserRole(id: number, role: "everyone" | "user" | "manager" | "admin"): Promise<User> {
    const [updated] = await db.update(users)
      .set({ role })
      .where(eq(users.id, id))
      .returning();
    return updated;
  }

  async updateUserPushPermission(id: number, pushPermission: "both" | "reprice_only" | "add_new_only" | "none"): Promise<User> {
    const [updated] = await db.update(users)
      .set({ pushPermission })
      .where(eq(users.id, id))
      .returning();
    return updated;
  }

  async deleteUser(id: number): Promise<void> {
    // Deleting the user cascades to user_tenant_access.
    // Also wipe their sessions so they can't keep using an active cookie.
    await db.delete(users).where(eq(users.id, id));
    await pool.query(`DELETE FROM session WHERE sess->>'passport' IS NOT NULL AND (sess->'passport'->>'user')::int = $1`, [id]);
  }

  async getUserTenantIds(userId: number): Promise<number[]> {
    const rows = await db.select().from(userTenantAccess)
      .where(eq(userTenantAccess.userId, userId));
    return rows.map(r => r.tenantId);
  }

  async setUserTenantAccess(userId: number, tenantIds: number[]): Promise<void> {
    await db.delete(userTenantAccess).where(eq(userTenantAccess.userId, userId));
    if (tenantIds.length > 0) {
      await db.insert(userTenantAccess)
        .values(tenantIds.map(tid => ({ userId, tenantId: tid })));
    }
  }

  async grantTenantAccess(userId: number, tenantId: number): Promise<void> {
    await db.insert(userTenantAccess)
      .values({ userId, tenantId })
      .onConflictDoNothing();
  }

  async getUsersByTenant(tenantId: number): Promise<User[]> {
    const rows = await db.select().from(userTenantAccess)
      .where(eq(userTenantAccess.tenantId, tenantId));
    const userIds = rows.map(r => r.userId);
    if (userIds.length === 0) return [];
    return await db.select().from(users)
      .where(inArray(users.id, userIds))
      .orderBy(asc(users.name));
  }

  async getQuotesByUserIds(userIds: number[]): Promise<Quote[]> {
    if (userIds.length === 0) return [];
    return await db.select().from(quotes)
      .where(inArray(quotes.userId, userIds))
      .orderBy(desc(quotes.createdAt));
  }

  async logLoginEvent(userId: number, email: string, name: string): Promise<void> {
    await db.insert(loginEvents).values({ userId, userEmail: email, userName: name });
  }

  async listLoginEvents(limit = 200) {
    return await db.select().from(loginEvents)
      .orderBy(desc(loginEvents.createdAt))
      .limit(limit);
  }

  async getAdminEmailSubscribers(): Promise<User[]> {
    return await db.select().from(users)
      .where(and(eq(users.role, "admin"), eq(users.emailNotifications, true)));
  }

  async setEmailNotifications(userId: number, enabled: boolean): Promise<void> {
    await db.update(users).set({ emailNotifications: enabled }).where(eq(users.id, userId));
  }
}


export const storage = new DatabaseStorage();
