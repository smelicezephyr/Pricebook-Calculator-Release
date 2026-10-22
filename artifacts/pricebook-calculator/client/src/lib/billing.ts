import { paGet, paSend } from "./platformAdmin";
import type { BillingSummary, CustomerBilling } from "@shared/billing";
export * from "@shared/billing";
export const getBillingSummary = () => paGet<BillingSummary>("/billing");
export const savePriceVersion = (body: unknown) => paSend("POST","/billing/prices",body);
export const publishPriceVersion = (id:number,body:unknown) => paSend("POST",`/billing/prices/${id}/publish`,body);
export const retirePriceVersion = (id:number,body:unknown) => paSend("POST",`/billing/prices/${id}/retire`,body);
export const savePricingAgreement = (body:unknown) => paSend("POST","/billing/agreements",body);
export const authorizePricingAgreement = (id:number,body:unknown) => paSend("POST",`/billing/agreements/${id}/authorize`,body);
export const revokePricingAgreement = (id:number,body:unknown) => paSend("POST",`/billing/agreements/${id}/revoke`,body);
const BASE=import.meta.env.BASE_URL.replace(/\/$/,"");
export async function customerBillingRequest<T>(path:string,body?:unknown):Promise<T>{
  const csrf=body===undefined?null:await fetch(`${BASE}/api/billing/csrf`,{credentials:"include"}).then(r=>r.json());
  const response=await fetch(`${BASE}/api/billing${path}`,{method:body===undefined?"GET":"POST",credentials:"include",
    headers:body===undefined?{}:{"Content-Type":"application/json","X-Platform-CSRF":csrf.token},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data=await response.json();
  if(!response.ok)throw new Error(data.message||"Billing request failed.");
  return data;
}
export const getCustomerBilling=()=>customerBillingRequest<CustomerBilling>("");
export const switchBillingWorkspace=(workspaceId:number)=>customerBillingRequest("/workspaces/switch",{workspaceId});
export const createBillingWorkspace=(name:string)=>customerBillingRequest("/workspaces",{name});
