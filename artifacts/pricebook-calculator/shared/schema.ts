import { pgTable, text, serial, bigserial, numeric, real, timestamp, boolean, integer, uniqueIndex, varchar, json, check } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";

// Existing Passport sessions remain intact when applying schema changes.
export const sessions = pgTable("session", {
  sid: varchar("sid").primaryKey(),
  sess: json("sess").notNull(),
  expire: timestamp("expire", { precision: 6 }).notNull(),
});

// Locations (reference library for sales tax rates)
export const locations = pgTable("locations", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  salesTaxPercent: numeric("sales_tax_percent").notNull().default("0.00"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ServiceTitan Tenants
export const tenants = pgTable("tenants", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  tenantId: text("tenant_id").notNull(),
  clientId: text("client_id").notNull(),
  clientSecret: text("client_secret").notNull(),
  clientSecretEncrypted: text("client_secret_encrypted"),
  appKey: text("app_key").notNull().default(""),
  zipCode: text("zip_code"),
  taxJurisdiction: text("tax_jurisdiction"),
  taxCity: text("tax_city"),
  taxState: text("tax_state"),
  taxCounty: text("tax_county"),
  taxStateRate: numeric("tax_state_rate"),
  taxCountyRate: numeric("tax_county_rate"),
  taxCityRate: numeric("tax_city_rate"),
  taxDistrictRate: numeric("tax_district_rate"),
  combinedTaxRate: numeric("combined_tax_rate"),
  taxRateSource: text("tax_rate_source", { enum: ["taxjar", "manual", "servicetitan"] }),
  taxStatus: text("tax_status", { enum: ["pending", "verified", "manual", "ambiguous", "unavailable"] }).notNull().default("pending"),
  taxRetrievedAt: timestamp("tax_retrieved_at"),
  taxEffectiveDate: text("tax_effective_date"),
  taxManualOverride: boolean("tax_manual_override").notNull().default(false),
  taxLastVerifiedAt: timestamp("tax_last_verified_at"),
  locationId: integer("location_id"),
  isActive: boolean("is_active").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  afterHoursMultiplier: real("after_hours_multiplier").notNull().default(1.5),
  afterHoursTechPayMultiplier: real("after_hours_tech_pay_multiplier").notNull().default(1.5),
  manualTechRateFallback: numeric("manual_tech_rate_fallback"),
  manualTechRateUpdatedAt: timestamp("manual_tech_rate_updated_at"),
  manualTechRateUpdatedByUserId: integer("manual_tech_rate_updated_by_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Users (Google OAuth)
export const users = pgTable("users", {
  id: serial("id").primaryKey(),
  googleId: text("google_id").unique(),
  clerkUserId: text("clerk_user_id").unique(),
  platformRole: text("platform_role", { enum: ["none", "super_admin"] }).notNull().default("none"),
  appStatus: text("app_status", { enum: ["active", "suspended"] }).notNull().default("active"),
  lastLoginAt: timestamp("last_login_at"),
  email: text("email").notNull(),
  name: text("name").notNull(),
  avatarUrl: text("avatar_url"),
  role: text("role", { enum: ["everyone", "user", "manager", "admin"] }).notNull().default("everyone"),
  pushPermission: text("push_permission", { enum: ["both", "reprice_only", "add_new_only", "none"] }).notNull().default("both"),
  emailNotifications: boolean("email_notifications").notNull().default(false),
  createdAt: timestamp("created_at").defaultNow(),
});

// Private workspace owned by a Pricebook Calc account. Memberships support
// future collaboration without implementing invitations or billing now.
export const workspaces = pgTable("workspaces", {
  id: serial("id").primaryKey(),
  status: text("status", { enum: ["active", "suspended"] }).notNull().default("active"),
  name: text("name").notNull(),
  ownerUserId: integer("owner_user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  onboardingStatus: text("onboarding_status", { enum: ["not_started", "in_progress", "complete"] }).notNull().default("in_progress"),
  onboardingStep: integer("onboarding_step").notNull().default(1),
  onboardingSequenceVersion: integer("onboarding_sequence_version").notNull().default(1),
  serviceTitanScopesAcknowledged: boolean("service_titan_scopes_acknowledged").notNull().default(false),
  tenantCount: integer("tenant_count").notNull().default(1),
  serviceTitanAppKeyEncrypted: text("service_titan_app_key_encrypted"),
  externalDataApplicationGuidEncrypted: text("external_data_application_guid_encrypted"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const workspaceMemberships = pgTable("workspace_memberships", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  role: text("role", { enum: ["owner", "admin", "member"] }).notNull().default("owner"),
  appRole: text("app_role", { enum: ["everyone", "user", "manager", "admin"] }),
  pushPermission: text("push_permission", { enum: ["both", "reprice_only", "add_new_only", "none"] }).notNull().default("reprice_only"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => ({
  uniqueWorkspaceUser: uniqueIndex("unique_workspace_user").on(table.workspaceId, table.userId),
}));

export const workspaceInvitations = pgTable("workspace_invitations", {
  id: bigserial("id",{mode:"number"}).primaryKey(),
  workspaceId: integer("workspace_id").notNull().references(()=>workspaces.id),
  email: text("email").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdBy: integer("created_by").notNull().references(()=>users.id),
  createdAt: timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
  expiresAt: timestamp("expires_at",{withTimezone:true}).notNull(),
  status: text("status",{enum:["pending","accepted","revoked"]}).notNull().default("pending"),
  acceptedBy: integer("accepted_by").references(()=>users.id),
  acceptedAt: timestamp("accepted_at",{withTimezone:true}),
},table=>({
  pendingEmail: uniqueIndex("workspace_invitation_pending_email").on(table.workspaceId,table.email).where(sql`${table.status}='pending'`),
  validStatus: check("workspace_invitations_status_check",sql`${table.status} IN ('pending','accepted','revoked')`),
}));

export const platformAuditLogs = pgTable("platform_audit_logs", {
  id: serial("id").primaryKey(),
  actorUserId: integer("actor_user_id").references(() => users.id, { onDelete: "set null" }),
  action: text("action").notNull(),
  workspaceId: integer("workspace_id").references(() => workspaces.id, { onDelete: "set null" }),
  targetUserId: integer("target_user_id").references(() => users.id, { onDelete: "set null" }),
  reason: text("reason"),
  outcome: text("outcome").notNull().default("success"),
  details: json("details"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  archivedActorUserId: integer("archived_actor_user_id"),
  archivedActorHash: text("archived_actor_hash"),
  archivedTargetUserId: integer("archived_target_user_id"),
  archivedTargetHash: text("archived_target_hash"),
  archivedWorkspaceId: integer("archived_workspace_id"),
  archivedWorkspaceName: text("archived_workspace_name"),
});

export const platformBootstrapGrants = pgTable("platform_bootstrap_grants", {
  providerUserId: text("provider_user_id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const platformSupportSessions = pgTable("platform_support_sessions", {
  id: text("id").primaryKey(),
  actorUserId: integer("actor_user_id").notNull().references(() => users.id),
  workspaceId: integer("workspace_id").notNull().references(() => workspaces.id),
  reason: text("reason").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  endedAt: timestamp("ended_at", { withTimezone: true }),
});

export const platformSettings = pgTable("platform_settings", {
  key: text("key").primaryKey(),
  value: json("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const platformConnectionHealth = pgTable("platform_connection_health", {
  tenantId: integer("tenant_id").primaryKey().references(() => tenants.id, { onDelete: "cascade" }),
  status: text("status").notNull().default("not_tested"),
  lastTestAt: timestamp("last_test_at", { withTimezone: true }),
  lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
});

// Draft credentials remain encrypted while onboarding is incomplete; completed
// drafts are moved into the workspace-scoped tenants table.
export const workspaceTenantDrafts = pgTable("workspace_tenant_drafts", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  position: integer("position").notNull().default(0),
  name: text("name").notNull().default(""),
  tenantId: text("tenant_id").notNull().default(""),
  zipCode: text("zip_code").notNull().default(""),
  clientId: text("client_id").notNull().default(""),
  clientSecretEncrypted: text("client_secret_encrypted"),
  connectionStatus: text("connection_status", { enum: ["not_tested", "connected", "invalid_credentials", "tenant_mismatch", "missing_information", "insufficient_permissions", "unavailable"] }).notNull().default("not_tested"),
  connectionMessage: text("connection_message"),
  lastConnectionTestAt: timestamp("last_connection_test_at", { withTimezone: true }),
  lastSuccessfulConnectionAt: timestamp("last_successful_connection_at", { withTimezone: true }),
  taxStreet: text("tax_street"),
  taxCity: text("tax_city"),
  taxState: text("tax_state"),
  taxCounty: text("tax_county"),
  taxJurisdiction: text("tax_jurisdiction"),
  taxStateRate: numeric("tax_state_rate"),
  taxCountyRate: numeric("tax_county_rate"),
  taxCityRate: numeric("tax_city_rate"),
  taxDistrictRate: numeric("tax_district_rate"),
  combinedTaxRate: numeric("combined_tax_rate"),
  taxRateSource: text("tax_rate_source", { enum: ["taxjar", "manual", "servicetitan"] }),
  taxStatus: text("tax_status", { enum: ["pending", "verified", "manual", "ambiguous", "unavailable"] }).notNull().default("pending"),
  taxRetrievedAt: timestamp("tax_retrieved_at"),
  taxEffectiveDate: text("tax_effective_date"),
  taxManualOverride: boolean("tax_manual_override").notNull().default(false),
  taxLastVerifiedAt: timestamp("tax_last_verified_at"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => ({
  uniqueWorkspacePosition: uniqueIndex("unique_workspace_tenant_draft_position").on(table.workspaceId, table.position),
}));

// Stores only the highest technician hourly rate needed by the calculator,
// isolated to its owning workspace and ServiceTitan tenant.
export const tenantLaborRates = pgTable("tenant_labor_rates", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  tenantId: integer("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
  highestTechRate: numeric("highest_tech_rate").notNull(),
  activeTechCount: integer("active_tech_count"),
  missingRateTechCount: integer("missing_rate_tech_count"),
  zeroRateTechCount: integer("zero_rate_tech_count"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  uniqueWorkspaceTenantRate: uniqueIndex("unique_workspace_tenant_labor_rate").on(table.workspaceId, table.tenantId),
}));

// Which tenants a "user"-role account can access
export const userTenantAccess = pgTable("user_tenant_access", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tenantId: integer("tenant_id").notNull().references(() => tenants.id, { onDelete: "cascade" }),
}, (table) => ({
  uniqueUserTenant: uniqueIndex("unique_user_tenant").on(table.userId, table.tenantId),
}));

// Settings for the calculator (defaults based on the sheet)
export const settings = pgTable("settings", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id, { onDelete: "cascade" }),
  workspaceId: integer("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  targetMePercent: numeric("target_me_percent").notNull().default("23.00"),
  salesTaxPercent: numeric("sales_tax_percent").notNull().default("6.35"),
  defaultTenantId: integer("default_tenant_id"),
  
  // Labor Settings
  laborMode: text("labor_mode", { enum: ["hours", "percent"] }).notNull().default("percent"),
  laborHourlyRate: numeric("labor_hourly_rate").notNull().default("0.00"),
  laborPercent: numeric("labor_percent").notNull().default("7.00"),
  laborBurdenPercent: numeric("labor_burden_percent").notNull().default("20.00"),
  highestTechRate: numeric("highest_tech_rate").notNull().default("0.00"),
  
  // Commission Settings
  commissionPercent: numeric("commission_percent").notNull().default("10.00"),
  commissionBurdenPercent: numeric("commission_burden_percent").notNull().default("20.00"),
  
  // Financing Settings
  financingFeePercent: numeric("financing_fee_percent").notNull().default("6.00"),
  
  // Margin Health Settings
  grossMarginMinPercent: numeric("gross_margin_min_percent").notNull().default("52.00"),
  
  // Legacy unused columns retained only for backwards database compatibility
  serviceTitanPassword: text("servicetitan_password").notNull().default(""),
  adminPin: text("admin_pin").notNull().default(""),

  // Labor Rate Standards (cost-buildup formula inputs)
  annualPaidHours: numeric("annual_paid_hours").notNull().default("2080"),
  billableUtilizationPercent: numeric("billable_utilization_percent").notNull().default("65.00"),
  annualTruckFieldCost: numeric("annual_truck_field_cost").notNull().default("0.00"),
  targetOverheadPercent: numeric("target_overhead_percent").notNull().default("35.00"),
  targetOperatingProfitPercent: numeric("target_operating_profit_percent").notNull().default("14.00"),
  laborRateRoundingIncrement: numeric("labor_rate_rounding_increment").notNull().default("5"),

  // Phase 2 Configurable Financial Policies (DB defaults preserve existing workspaces' historical behavior;
  // newly created workspaces explicitly receive margin_inclusive / recover / include_in_cogs)
  additionalCostPolicy: text("additional_cost_policy", { enum: ["margin_inclusive", "pass_through"] }).notNull().default("pass_through"),
  financingRecoveryPolicy: text("financing_recovery_policy", { enum: ["legacy", "recover", "exclude"] }).notNull().default("legacy"),
  financingReportingPolicy: text("financing_reporting_policy", { enum: ["legacy", "include_in_cogs", "separate_expense"] }).notNull().default("legacy"),

  // Optional workspace workflow preferences
  serviceCodePrefix: text("service_code_prefix").notNull().default(""),
  requirePriceReveal: boolean("require_price_reveal").notNull().default(false),
  allowManualTechRateOverride: boolean("allow_manual_tech_rate_override").notNull().default(false),
}, (table) => ({
  uniqueWorkspaceSettings: uniqueIndex("unique_workspace_settings").on(table.workspaceId),
}));

// Push History for ServiceTitan
export const pushHistory = pgTable("push_history", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  tenantId: integer("tenant_id").notNull(),
  status: text("status", { enum: ["pending", "in_progress", "completed", "failed", "cancelled", "reverted"] }).notNull().default("pending"),
  
  // Settings snapshot used for this push
  categoryIds: text("category_ids").notNull(),
  targetMePercent: numeric("target_me_percent").notNull(),
  salesTaxPercent: numeric("sales_tax_percent").notNull(),
  laborMode: text("labor_mode").notNull(),
  laborHourlyRate: numeric("labor_hourly_rate").notNull(),
  laborHours: numeric("labor_hours").notNull().default("8"),
  laborPercent: numeric("labor_percent").notNull(),
  laborBurdenPercent: numeric("labor_burden_percent").notNull(),
  commissionPercent: numeric("commission_percent").notNull(),
  commissionBurdenPercent: numeric("commission_burden_percent").notNull(),
  financingFeePercent: numeric("financing_fee_percent").notNull(),
  roundUp: boolean("round_up").notNull().default(false),
  skipZeroEquipment: boolean("skip_zero_equipment").notNull().default(false),
  
  // Results
  processedCount: integer("processed_count").default(0),
  updatedCount: integer("updated_count").default(0),
  skippedCount: integer("skipped_count").default(0),
  errorCount: integer("error_count").default(0),
  errorMessages: text("error_messages"),
  
  // Original values for revert functionality (JSON: [{serviceId, serviceName, originalPrice, originalCost, newPrice, updatedAt}])
  originalValues: text("original_values"),

  // Push type — update (bulk reprice), update_repair, new_system (new install task), new_repair (new repair task)
  pushType: text("push_type").default("update"),

  // Durable job parameters (JSON: numTechs, zeroEquipmentSetZeroPrice, afterHours, afterHoursPricingMultiplier, concurrency, etc.)
  jobParams: text("job_params"),

  // Durable queue / worker lease coordination
  workerId: text("worker_id"),
  leaseExpiresAt: timestamp("lease_expires_at"),
  heartbeatAt: timestamp("heartbeat_at"),
  cancelRequestedAt: timestamp("cancel_requested_at"),
  attemptCount: integer("attempt_count").notNull().default(0),
  ambiguousCount: integer("ambiguous_count").notNull().default(0),
  externalWritesStarted: boolean("external_writes_started").notNull().default(false),

  // Structured non-sensitive performance observability metrics (JSON)
  metrics: text("metrics"),

  // Revert audit metadata
  revertedAt: timestamp("reverted_at"),
  revertedByUserId: integer("reverted_by_user_id"),
  revertAudit: text("revert_audit"),

  // Attribution — who initiated this push
  pushedByUserId: integer("pushed_by_user_id"),
  pushedByName: text("pushed_by_name"),

  // Timestamps
  createdAt: timestamp("created_at").defaultNow(),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
});

// Saved Quotes/Calculations
export const quotes = pgTable("quotes", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").references(() => users.id, { onDelete: "set null" }),
  workspaceId: integer("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
  tenantId: integer("tenant_id").references(() => tenants.id, { onDelete: "set null" }),
  title: text("title").notNull().default("Untitled Quote"),
  customerName: text("customer_name"),
  materialsCost: numeric("materials_cost").notNull(),
  equipmentCost: numeric("equipment_cost").notNull(),
  laborHoursInput: numeric("labor_hours_input").default("10"),
  
  // Snapshotted results (to keep history even if settings change)
  calculatedPrice: numeric("calculated_price").notNull(),
  calculatedGrossMargin: numeric("calculated_gross_margin").notNull(),
  calculatedEstimatedLabor: numeric("calculated_estimated_labor").notNull(),
  calculatedMePercent: numeric("calculated_me_percent").notNull(),
  calculatedLaborRate: numeric("calculated_labor_rate"),
  taxRateUsedPercent: numeric("tax_rate_used_percent"),
  taxAssumptions: text("tax_assumptions"),
  
  // Other COGS
  subcontractorCost: numeric("subcontractor_cost").notNull().default("0.00"),
  craneCost: numeric("crane_cost").notNull().default("0.00"),
  permitCost: numeric("permit_cost").notNull().default("0.00"),

  // After Hours flag — set when the repair was priced with After Hours mode on
  afterHours: boolean("after_hours").notNull().default(false),

  // Immutable Phase 2 calculation snapshot & versioning (prevents silent recalculation of historical quotes)
  calculationMode: text("calculation_mode"),
  formulaVersion: text("formula_version"),
  calculationSnapshot: text("calculation_snapshot"),

  // Quote duplication & recalculation lineage (non-destructive)
  sourceQuoteId: integer("source_quote_id"),
  lineageAction: text("lineage_action"),

  createdAt: timestamp("created_at").defaultNow(),
});

export const insertLocationSchema = createInsertSchema(locations).omit({
  id: true,
  createdAt: true,
});

// Neutral initial defaults for commercial workspace pricing and labor-rate settings.
// These are starting defaults only (not universal industry standards); workspaces can configure their own values in Settings.
export const PRICING_DEFAULTS = {
  ANNUAL_PAID_HOURS: 2080,
  BILLABLE_UTILIZATION_PCT: 65,    // initial default percentage (65 = 65%)
  ANNUAL_TRUCK_FIELD_COST: 20000,  // initial default annual vehicle/field cost
  ROUNDING_INCREMENT: 5,           // initial default dollar rounding increment
  TARGET_OVERHEAD_PCT: 35,         // initial default percentage (35 = 35%)
  TARGET_OPERATING_PROFIT_PCT: 14, // initial default percentage (14 = 14%)
  LABOR_BURDEN_PCT: 20,            // initial default percentage (20 = 20%)
} as const;

// Initial financial policy defaults applied explicitly when creating new commercial workspaces.
// Existing workspaces retain their DB defaults (pass_through / legacy) until an administrator updates them.
export const NEW_WORKSPACE_FINANCIAL_POLICY_DEFAULTS = {
  additionalCostPolicy: "margin_inclusive" as const,
  financingRecoveryPolicy: "recover" as const,
  financingReportingPolicy: "include_in_cogs" as const,
};

export const insertSettingsSchema = createInsertSchema(settings).omit({
  id: true,
  userId: true,
  workspaceId: true,
}).superRefine((data, ctx) => {
  const toNum = (v: unknown, fallback = 0) => {
    const n = parseFloat(String(v ?? ""));
    return Number.isNaN(n) ? fallback : n;
  };

  if (toNum(data.highestTechRate) <= 0) {
    ctx.addIssue({ code: "custom", path: ["highestTechRate"], message: "Highest tech pay rate must be greater than 0 to use the labor rate formula" });
  }
  if (toNum(data.laborBurdenPercent) < 0) {
    ctx.addIssue({ code: "custom", path: ["laborBurdenPercent"], message: "Payroll burden cannot be negative" });
  }
  const overhead = toNum(data.targetOverheadPercent);
  const opProfit = toNum(data.targetOperatingProfitPercent);
  if (overhead + opProfit >= 100) {
    ctx.addIssue({ code: "custom", path: ["targetOperatingProfitPercent"], message: "Target Overhead + Target Operating Profit must be less than 100%" });
  }
});
export const insertQuoteSchema = createInsertSchema(quotes).omit({ 
  id: true,
  userId: true,
  workspaceId: true,
  taxAssumptions: true,
  createdAt: true 
});
export const insertTenantSchema = createInsertSchema(tenants).omit({
  id: true,
  workspaceId: true,
  clientSecretEncrypted: true,
  zipCode: true,
  taxJurisdiction: true,
  taxCity: true,
  taxState: true,
  taxCounty: true,
  taxStateRate: true,
  taxCountyRate: true,
  taxCityRate: true,
  taxDistrictRate: true,
  combinedTaxRate: true,
  taxRateSource: true,
  taxStatus: true,
  taxRetrievedAt: true,
  taxEffectiveDate: true,
  taxManualOverride: true,
  taxLastVerifiedAt: true,
  createdAt: true,
  updatedAt: true,
});

// Update schema makes credentials optional (keep existing if not provided)
export const updateTenantSchema = createInsertSchema(tenants).omit({
  id: true,
  workspaceId: true,
  clientSecretEncrypted: true,
  zipCode: true,
  taxJurisdiction: true,
  taxCity: true,
  taxState: true,
  taxCounty: true,
  taxStateRate: true,
  taxCountyRate: true,
  taxCityRate: true,
  taxDistrictRate: true,
  combinedTaxRate: true,
  taxRateSource: true,
  taxStatus: true,
  taxRetrievedAt: true,
  taxEffectiveDate: true,
  taxManualOverride: true,
  taxLastVerifiedAt: true,
  createdAt: true,
  updatedAt: true,
}).partial({
  clientId: true,
  clientSecret: true,
  appKey: true,
});

export const insertPushHistorySchema = createInsertSchema(pushHistory).omit({
  id: true,
  workspaceId: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  processedCount: true,
  updatedCount: true,
  skippedCount: true,
  errorCount: true,
  errorMessages: true,
  originalValues: true,
});

export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
  platformRole: true,
  appStatus: true,
  lastLoginAt: true,
});

export type Location = typeof locations.$inferSelect;
export type InsertLocation = z.infer<typeof insertLocationSchema>;
export type Settings = typeof settings.$inferSelect;
export type InsertSettings = z.infer<typeof insertSettingsSchema>;
export type Quote = typeof quotes.$inferSelect;
export type InsertQuote = z.infer<typeof insertQuoteSchema>;
export type Tenant = typeof tenants.$inferSelect;
export type InsertTenant = z.infer<typeof insertTenantSchema>;
export type PushHistory = typeof pushHistory.$inferSelect;
export type InsertPushHistory = z.infer<typeof insertPushHistorySchema>;
export type User = typeof users.$inferSelect;
export type InsertUser = z.infer<typeof insertUserSchema>;
export type UserTenantAccess = typeof userTenantAccess.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;
export type WorkspaceMembership = typeof workspaceMemberships.$inferSelect;
export type WorkspaceTenantDraft = typeof workspaceTenantDrafts.$inferSelect;
export type ServiceTitanTenant = Omit<Tenant, "clientSecret" | "appKey"> & {
  clientSecret: string;
  appKey: string;
};

// Login event log
export const loginEvents = pgTable("login_events", {
  id: serial("id").primaryKey(),
  userId: integer("user_id"),
  userEmail: text("user_email").notNull(),
  userName: text("user_name").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});
export type LoginEvent = typeof loginEvents.$inferSelect;
