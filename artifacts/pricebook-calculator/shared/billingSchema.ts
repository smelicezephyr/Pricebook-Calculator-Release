import { pgTable, text, integer, serial, boolean, jsonb, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { users, workspaces } from "./schema";
import type { PriceDefinition } from "./billing";

export const billingPlans = pgTable("billing_plans", {
  id: text("id").primaryKey(), label: text("label").notNull(),
  available: boolean("available").notNull().default(false),
  tierOrder: integer("tier_order").notNull().default(100),
  isLegacy: boolean("is_legacy").notNull().default(false),
});
export const billingPriceVersions = pgTable("billing_price_versions", {
  id: serial("id").primaryKey(), planId: text("plan_id").notNull().references(()=>billingPlans.id),
  revision: integer("revision").notNull(), state: text("state").notNull().default("draft"),
  pricing: jsonb("pricing").$type<PriceDefinition>().notNull(),
   pricingMode: text("pricing_mode").notNull().default("unscoped"),
  effectiveAt: timestamp("effective_at",{withTimezone:true}),
  syncStatus: text("sync_status").notNull().default("pending_stripe"),
  createdBy: integer("created_by").references(()=>users.id),
  createdAt: timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
},t=>({version:uniqueIndex("billing_price_version_unique").on(t.planId,t.revision)}));
export const billingPricingAgreements = pgTable("billing_pricing_agreements", {
  id: serial("id").primaryKey(),
  workspaceId: integer("workspace_id").notNull().references(()=>workspaces.id,{onDelete:"cascade"}),
  planId: text("plan_id").notNull().references(()=>billingPlans.id),
  kind: text("kind").notNull(), state: text("state").notNull().default("draft"),
  pricing: jsonb("pricing").$type<PriceDefinition>().notNull(),
   pricingMode: text("pricing_mode").notNull().default("unscoped"),
  fixedDiscountCents: integer("fixed_discount_cents"), percentDiscountBps: integer("percent_discount_bps"),
  startsAt: timestamp("starts_at",{withTimezone:true}).notNull().defaultNow(),
  expiresAt: timestamp("expires_at",{withTimezone:true}), priceLockUntil: timestamp("price_lock_until",{withTimezone:true}),
  indefinitePriceLock: boolean("indefinite_price_lock").notNull().default(false),
  returnPriceVersionId: integer("return_price_version_id").references(()=>billingPriceVersions.id),
  reason: text("reason").notNull(), createdBy: integer("created_by").references(()=>users.id),
  createdAt: timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
});
export const billingWorkspaceSubscriptions = pgTable("billing_workspace_subscriptions", {
  workspaceId: integer("workspace_id").primaryKey().references(()=>workspaces.id,{onDelete:"cascade"}),
  planId: text("plan_id").references(()=>billingPlans.id), status: text("status").notNull().default("none"),
  stripeCustomerId: text("stripe_customer_id").unique(), stripeSubscriptionId: text("stripe_subscription_id").unique(),
  stripeMode: text("stripe_mode").notNull().default("test"), billingInterval: text("billing_interval"),
  priceVersionId: integer("price_version_id").references(()=>billingPriceVersions.id),
  agreementId: integer("agreement_id").references(()=>billingPricingAgreements.id),
  contractedPricing: jsonb("contracted_pricing").$type<PriceDefinition>(),
  additionalSeats: integer("additional_seats").notNull().default(0),
  additionalTenants: integer("additional_tenants").notNull().default(0),
  currentPeriodStart: timestamp("current_period_start",{withTimezone:true}),
  currentPeriodEnd: timestamp("current_period_end",{withTimezone:true}),
  paidThrough: timestamp("paid_through",{withTimezone:true}),
  stripeVerifiedAt: timestamp("stripe_verified_at",{withTimezone:true}),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  updatedAt: timestamp("updated_at",{withTimezone:true}).notNull().defaultNow(),
});
export const billingAuditLogs = pgTable("billing_audit_logs", {
  id: serial("id").primaryKey(), actorUserId: integer("actor_user_id").references(()=>users.id,{onDelete:"set null"}),
  workspaceId: integer("workspace_id").references(()=>workspaces.id,{onDelete:"set null"}),
  action: text("action").notNull(), reason: text("reason").notNull(),
  before: jsonb("before"), after: jsonb("after"),
  createdAt: timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
  archivedActorUserId: integer("archived_actor_user_id"),
  archivedActorHash: text("archived_actor_hash"),
  archivedWorkspaceId: integer("archived_workspace_id"),
  archivedWorkspaceName: text("archived_workspace_name"),
});
export const billingLaunchState = pgTable("billing_launch_state", {
  id: integer("id").primaryKey(),
  publicRegistrationOpen: boolean("public_registration_open").notNull().default(false),
  publicWaitlistOpen: boolean("public_waitlist_open").notNull().default(false),
  customerCheckoutEnabled: boolean("customer_checkout_enabled").notNull().default(false),
  liveBillingEnabled: boolean("live_billing_enabled").notNull().default(false),
  productionEnforcementEnabled: boolean("production_enforcement_enabled").notNull().default(false),
});

// Application contract relationships only. Provider objects remain in stripe.*.
export const billingStripePrices=pgTable("billing_stripe_prices",{
  id:serial("id").primaryKey(),termsKey:text("terms_key").notNull(),
  interval:text("interval").notNull(),component:text("component").notNull(),
  stripePriceId:text("stripe_price_id").notNull().unique(),
   pricingMode:text("pricing_mode").notNull().default("unscoped"),
   stripeAccountId:text("stripe_account_id").notNull().default("unscoped"),
},t=>({terms:uniqueIndex("billing_stripe_terms_unique").on(t.pricingMode,t.stripeAccountId,t.termsKey,t.interval,t.component)}));
export const billingCheckoutIntents=pgTable("billing_checkout_intents",{
  workspaceId:integer("workspace_id").primaryKey().references(()=>workspaces.id,{onDelete:"cascade"}),
  intentId:text("intent_id").notNull(),sessionId:text("session_id"),
  state:text("state").notNull().default("creating"),
  selection:jsonb("selection").notNull(),createdAt:timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
});
export const billingOperations=pgTable("billing_operations",{
  id:text("id").primaryKey(),workspaceId:integer("workspace_id").notNull().references(()=>workspaces.id,{onDelete:"cascade"}),
  kind:text("kind").notNull(),selection:jsonb("selection").notNull(),state:text("state").notNull().default("preview"),
  createdAt:timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
});
export const billingReconciliation=pgTable("billing_reconciliation",{
  workspaceId:integer("workspace_id").primaryKey().references(()=>workspaces.id,{onDelete:"cascade"}),
  checkedAt:timestamp("checked_at",{withTimezone:true}),lastError:text("last_error"),attempts:integer("attempts").notNull().default(0),
});
export const billingProviderEvents=pgTable("billing_provider_events",{
  id:text("id").primaryKey(),type:text("type").notNull(),customerId:text("customer_id"),subscriptionId:text("subscription_id"),
  receivedAt:timestamp("received_at",{withTimezone:true}).notNull().defaultNow(),
  processedAt:timestamp("processed_at",{withTimezone:true}),attempts:integer("attempts").notNull().default(0),lastError:text("last_error"),
});
export const billingWebhookFailures=pgTable("billing_webhook_failures",{
  id:serial("id").primaryKey(),code:text("code").notNull(),createdAt:timestamp("created_at",{withTimezone:true}).notNull().defaultNow(),
});
export const billingSandboxWorkspaces=pgTable("billing_sandbox_workspaces",{
  workspaceId:integer("workspace_id").primaryKey().references(()=>workspaces.id,{onDelete:"cascade"}),
  ownerUserId:integer("owner_user_id").notNull().references(()=>users.id),
  fixtureTag:text("fixture_tag").notNull(),
  authorizedUntil:timestamp("authorized_until",{withTimezone:true}).notNull(),
});
