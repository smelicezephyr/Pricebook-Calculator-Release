import type { PriceDefinition,PlanId } from "./billing";
export interface BillingSelection{
  planId:PlanId;interval:"monthly"|"annual";additionalSeats:number;additionalTenants:number;
}
export interface ProviderBilling{
  ready:boolean;webhookReady:boolean;mode:"test";message:string;
  plans:{planId:PlanId;label:string;pricing:PriceDefinition;termsKey:string}[];
  subscription:null|{id:string;status:string;planId:PlanId;interval:"monthly"|"annual";additionalSeats:number;additionalTenants:number;
    recurringTotalCents:number;cancelAtPeriodEnd:boolean;periodEnd:string|null;paidThrough:string|null;latestInvoiceUrl:string|null};
  invoices:{id:string;status:string|null;amountDueCents:number;amountPaidCents:number;currency:string;createdAt:string;url:string|null;pdf:string|null}[];
  pendingCheckout:boolean;lastReconciliationError:string|null;
}
export interface BillingQuote{
  /** Set on workspace-owner quotes. */
  workspaceId?:number;workspaceName?:string;
  operationId:string;mode:"checkout"|"change";selection:BillingSelection;
  recurringTotalCents:number;amountDueCents:number;currency:"USD";termsKey:string;
  expiresAt:string;message:string;
}
export interface BillingConfirmation{url?:string;awaitingVerification?:boolean;message:string}
export interface ProviderAdminStatus{
  connected:boolean;mode:"test";webhookReady:boolean;syncReady:boolean;message:string;
  mappedPrices:{termsKey:string;interval:string;component:string;stripePriceId:string;pricingMode:string;stripeAccountId:string}[];
  failures:{id:number;code:string;createdAt:string}[];
  reconciliation:{workspaceId:number;lastError:string|null;attempts:number;checkedAt:string|null}[];
}
