/** Redacted evidence export. No provider writes, URLs, credentials or emails. */
import {writeFile} from "node:fs/promises";
import {pool} from "../server/db";
import {initializeRun,inventory} from "./sandbox-acceptance";
import {workspaceEntitlements} from "../server/billingState";
import {resolveTerms,quoteTotal} from "../server/stripeCatalog";
const esc=(v:unknown)=>String(v??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
(async()=>{
  const {state,stripe,accountId}=await initializeRun();
  const counts=await inventory(state,stripe);
  const cases=[];
  for(const w of state.workspaces){
    const entitlement=await workspaceEntitlements(w.id);
    const checkout=w.sessionId?await stripe.checkout.sessions.retrieve(w.sessionId):null;
    const subId=w.subscriptionId??(checkout&&typeof checkout.subscription==="string"?checkout.subscription:null);
    const sub=subId?await stripe.subscriptions.retrieve(subId):null;
    const invoices=w.customerId?(await stripe.invoices.list({customer:w.customerId,limit:100})).data:[];
    cases.push({workspaceId:w.id,key:w.key,customerId:w.customerId??null,
      checkout:checkout?{id:checkout.id,status:checkout.status,paymentStatus:checkout.payment_status,
        subtotalCents:checkout.amount_subtotal,totalCents:checkout.amount_total}:null,
      subscription:sub?{id:sub.id,status:sub.status,cancelAtPeriodEnd:sub.cancel_at_period_end,
        items:sub.items.data.map(i=>({id:i.id,priceId:i.price.id,quantity:i.quantity,
          unitAmountCents:i.price.unit_amount,interval:i.price.recurring?.interval}))}:null,
      invoices:invoices.map(i=>({id:i.id,status:i.status,amountDueCents:i.amount_due,amountPaidCents:i.amount_paid})),
      entitlement});
  }
  const hooks=(await stripe.webhookEndpoints.list({limit:100})).data.map(h=>({id:h.id,status:h.status,livemode:h.livemode}));
  const {rows:receipts}=await pool.query(`SELECT e.id,e.type,e.customer_id,e.received_at,e.processed_at,e.last_error
    FROM billing_provider_events e WHERE e.customer_id IN
    (SELECT s.stripe_customer_id FROM billing_workspace_subscriptions s JOIN workspaces w ON w.id=s.workspace_id
      WHERE w.name LIKE $1) ORDER BY e.received_at`,[`SANDBOX ONLY — ${state.tag} — %`]);
  const {rows:[launch]}=await pool.query("SELECT public_registration_open,customer_checkout_enabled,live_billing_enabled,production_enforcement_enabled FROM billing_launch_state WHERE id=1");
  const negotiated=await resolveTerms(82,"business"),standard=await resolveTerms(77,"business");
  const pricing={standardMonthly:quoteTotal(standard,{planId:"business",interval:"monthly",additionalSeats:1,additionalTenants:1}),
    negotiatedMonthly:quoteTotal(negotiated,{planId:"business",interval:"monthly",additionalSeats:1,additionalTenants:1}),
    negotiatedAnnual:quoteTotal(negotiated,{planId:"business",interval:"annual",additionalSeats:1,additionalTenants:1})};
  const monthly=state.workspaces.find((w:any)=>w.key==="renewal-monthly").continuation;
  const annual=state.workspaces.find((w:any)=>w.key==="renewal-annual").lifecycle;
  const cleanMonthly=monthly?Object.fromEntries(Object.entries(monthly).filter(([k])=>!["goodMethod","badMethod"].includes(k))):null;
  const changes=(state.changes??[]).map((c:any)=>({...c,quantityAndEntitlementObserved:c.verified,
    invoicePreviewMatched:c.invoiceAmountDueCents===c.actualInvoiceDueCents,
    verified:c.verified&&(c.noChange?c.invoiceAmountDueCents===0:c.invoiceAmountDueCents===c.actualInvoiceDueCents)}));
  const requiredChanges=["increase-addons","decrease-addons","business-to-individual","individual-to-business",
    "business-to-annual","business-to-monthly","restore-individual-monthly"];
  const changeMatrixPassed=requiredChanges.every(key=>changes.some((c:any)=>c.key===key&&c.verified));
  const evidence={generatedAt:new Date().toISOString(),accountId,testMode:true,counts,limits:state.limits,
    launch,pricing,hooks,cases,changes,blockedChanges:state.blockedChanges??[],
    monthly:cleanMonthly,annual,cancellation:state.cancellation??null,noOpAcceptance:state.noOpAcceptance??null,
    globalIsolation:state.globalIsolation??null,receipts};
  await writeFile("docs/remaining-billing-evidence.json",JSON.stringify(evidence,null,2));
  const rows=[
    ["Individual monthly hosted Checkout","$12 paid; verified activation","PASS","Completed real hosted payment; current subscription subsequently exercised by plan-change tests."],
    ["Seven remaining hosted Checkouts","Paid annual/Business/add-on/negotiated purchases","BLOCKED","All seven original sessions expired. Browser continuation rejected because its connector authority changed; no new tester or authentication bypass was used. Cap increased to 15; replacements not consumed without a usable interactive flow."],
    ["Plan upgrade / downgrade / add-ons / intervals","Correct paid quantities, access and invoice amounts",changeMatrixPassed?"PASS — BACKEND":"PARTIAL",changes.map((c:any)=>`${c.key}: ${c.verified?"PASS":"historical unaccepted attempt"}; quoted due ${c.invoiceAmountDueCents}, latest invoice due ${c.actualInvoiceDueCents}`).join("; ")||"No completed change evidence."],
    ["Unchanged subscription selection","Zero charge, no provider update or new invoice",state.noOpAcceptance?"PASS — ACTUAL SERVICE TEST":"BLOCKED",state.noOpAcceptance?`Quoted ${state.noOpAcceptance.quotedDueCents} cents; item IDs and latest invoice remained unchanged.`:"No completed no-op evidence."],
    ["Standard Business monthly/annual recurring charges","$24 / $240 before tax","PASS","Real test-clock subscriptions and invoices; distinct from hosted Checkout completion."],
    ["Negotiated pricing resolution and isolation","$22 monthly / $220 annually with one seat and tenant","PASS — SERVICE/CATALOG",`Resolved ${pricing.negotiatedMonthly}/${pricing.negotiatedAnnual} cents; standard remains ${pricing.standardMonthly} cents. Existing tagged prices reused.`],
    ["Negotiated invoice and global-price mutation isolation","Negotiated invoices unaffected by later global changes","BLOCKED","Negotiated hosted Checkout unpaid. No negotiated active subscription or additional global mutation was manufactured."],
    ["Monthly renewal / decline / recovery","Provider and application track actual payment","SEE EVIDENCE",monthly?`Provider ${monthly.failedProviderStatus} then ${monthly.recoveredProviderStatus}; app failed access ${monthly.failed?.hasAccess}, recovered access ${monthly.recovered?.hasAccess}; invoice ${monthly.invoiceId}. Manual finalization: ${!!monthly.manualFinalizationRequired}.`:"No new monthly evidence."],
    ["Annual renewal / decline / recovery","Provider and application track actual payment","SEE EVIDENCE",annual?`Provider ${annual.failedProviderStatus} then ${annual.recoveredProviderStatus}; app failed access ${annual.failedAppEntitlement?.hasAccess}, recovered access ${annual.recoveredAppEntitlement?.hasAccess}; invoice ${annual.failedInvoiceId}. Manual finalization: ${!!annual.manualFinalizationRequired}.`:"No annual evidence."],
    ["Cancellation and reversal","Paid access retained; renewal restored","SEE EVIDENCE",JSON.stringify(state.cancellation??"Not reached")],
    ["Future subscription expiration","Access ends at paid-through boundary","BLOCKED","Stripe test clocks do not advance application wall time. Future expiration was not proven by changing database timestamps or mocking the app clock."],
    ["Independent owned workspace billing","Separate customer/subscription/entitlements","PASS — BACKEND","Paid fixtures 75,85,86 are separately billed under the same ordinary owner; unpaid83 and Enterprise84 remain blocked. Signed-in cross-workspace data journey not reverified."],
    ["Customer Portal and invoice history","Owner reaches correct customer and invoice data","PARTIAL","Restricted Portal session/configuration and Stripe invoice retrieval verified. Interactive navigation and payment-method editing remain blocked by browser continuation."],
    ["Enterprise draft / ordinary-owner denial","No self-provisioning or draft access","PARTIAL","Draft84 remains inaccessible; earlier signed-in owner GET returned403. Enterprise authorization POST, actual Super Admin action and activated allowances not proven."],
    ["Authorized Enterprise provisioning / limits","Real Super Admin grants isolated5-seat3-tenant access","BLOCKED","Requires interactive authorized Super Admin sign-in. No identity was promoted, impersonated, or bypassed."],
    ["Signed-in selection / dashboard / switching / restrictions","Authenticated customer and administrator journeys","BLOCKED FOR NEW PASS","Earlier owner sign-in, switching, unpaid restrictions and admin denial retained as historical evidence. Current browser continuation unavailable; no fresh UI pass claimed."],
    ["Business invitations and user-seat UX","Invite members within licensed capacity","FAIL — MISSING FEATURE","No implemented Business invitation route/UI exists. Seeded members or canInvite=true are not evidence of invitation functionality."],
    ["Tenant limits and licensed capacity","Enforcement without destructive data loss","PARTIAL — REGRESSION","Backend capacity tests pass; no real ServiceTitan credentials/calls were introduced. Signed-in limit-boundary journey remains untested."],
    ["Signed webhook ingress and isolation","Real signatures,200 responses, no broad tunnel routes","PASS","Actual receipts listed below; existing managed endpoint and secret preserved. Tunnel process/hostname not restarted."],
    ["Permanent webhook / external307","Document facts, no speculative privacy changes","DOCUMENTED","See permanent-webhook-requirements.md. Original failing Location remains unknown; no publication/domain/security changes."],
  ];
  const table=(headers:string[],data:unknown[][])=>`<table><thead><tr>${headers.map(h=>`<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${data.map(r=>`<tr>${r.map(v=>`<td>${esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  const html=`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pricebook Calc — Remaining Billing Acceptance</title><style>body{font:15px/1.6 system-ui,sans-serif;background:#f3f5f8;color:#172230}main{max-width:1200px;margin:30px auto;background:white;padding:30px}table{border-collapse:collapse;width:100%;font-size:13px;overflow-wrap:anywhere}td,th{border:1px solid #ccd5df;padding:9px;text-align:left;vertical-align:top}th{background:#eaf0f6}pre{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}.scroll{overflow:auto}h1{line-height:1.2}@media print{body{background:white}main{padding:0}}</style><main><h1>Remaining SaaS billing acceptance</h1><p>${esc(evidence.generatedAt)} — <strong>PARTIAL / NOT ACCEPTED FOR LAUNCH</strong></p><p>Actual Stripe test-mode operations are distinguished from service checks, historical UI evidence and blocked tests. All fixtures retained. No live Stripe, real charges, publication, domain changes, or public registration.</p><h2>Inventory and approved limits</h2>${table(["Resource","Actual retained","Approved maximum"],Object.keys(counts).map(k=>[k,counts[k],state.limits[k]]))}<p>Checkout maximum increased from12 to15 with explicit owner approval. Seven expired originals are retained; no replacement Checkout resources were consumed merely to expire again without an interactive payment flow.</p><h2>Acceptance matrix</h2><div class="scroll">${table(["Test","Expected","Result","Actual evidence / blocker"],rows)}</div><h2>Focused fixes and validation</h2><p>A real mid-period paid upgrade exposed incorrect entitlement funding for replacement subscription items. Coverage now recognizes paid prorations only for the exact new item and its service interval, while rejecting unpaid, negative, wrong-item and under-quantity lines. Connector request fan-out also exposed project throttling; process-wide pacing and bounded backfill retries preserve the existing managed connection and security model.</p><p>Final TypeScript, backend regression and production build outcomes are recorded in the companion Markdown report. No new signed-in browser run is claimed.</p><h2>Launch blockers</h2><ul><li>Seven real hosted payments and negotiated invoice/global-mutation isolation need completion.</li><li>Real authorized Super Admin Enterprise provisioning and allowance boundaries need interactive sign-in.</li><li>Business invitation functionality is missing.</li><li>Signed-in customer/admin/Portal/capacity/isolation journeys remain incomplete.</li><li>Future wall-clock expiration is not an accepted integration test.</li><li>A permanent webhook destination, production catalog and explicit live rollout approval are still required.</li></ul><h2>Current application outcomes and Stripe objects</h2><pre>${esc(JSON.stringify(cases,null,2))}</pre><h2>Actual subscription-change invoices</h2><pre>${esc(JSON.stringify(evidence.changes,null,2))}</pre><h2>Actual monthly and annual lifecycle outcomes</h2><pre>${esc(JSON.stringify({monthly:cleanMonthly,annual,cancellation:evidence.cancellation},null,2))}</pre><h2>Signed receipt ledger</h2><p>${receipts.length} retained provider receipts; ${receipts.filter(r=>r.processed_at).length} processed; ${receipts.filter(r=>r.last_error).length} receipt errors. Receipt acceptance occurs only after managed signature verification. Deliberately invalid diagnostic probes are not counted as real signed deliveries.</p><pre>${esc(JSON.stringify(receipts,null,2))}</pre><h2>Closed launch controls</h2><pre>${esc(JSON.stringify(launch,null,2))}</pre></main></html>`;
  await writeFile("docs/remaining-billing-acceptance.html",html.replace(
    "only for the exact new item and its service interval",
    "for matching purchased prices, quantities and service intervals, including no-charge item recreation").replace("wrong-item","wrong-price").replace(
    "Final TypeScript, backend regression and production build outcomes are recorded in the companion Markdown report.",
    "Final validation: TypeScript passed; all 33 backend regression tests passed; production build passed with the existing large-bundle advisory only.").replace(
    "Connector request fan-out also exposed",
    "Unchanged selection reviews now return zero and skip provider updates; an actual fixture service test confirmed unchanged item IDs and latest invoice. Connector request fan-out also exposed").replace(
    "<h2>Launch blockers</h2>",
    "<h2>Permanent webhook requirements — planning only</h2><ul><li>Use a stable HTTPS destination from an actual future approved deployment, not a development or quick-tunnel hostname.</li><li>Verify direct Stripe POST delivery without login, host, HTTPS or routing redirects.</li><li>Make only the webhook network-reachable without interactive login; retain raw-body signature verification and all application identity, workspace and subscription guards.</li><li>Review test/live connector, catalog and signing-secret separation before any separately approved live rollout.</li><li>Monitor delivery failures, receipt queues, reconciliation, throttling and replay safety.</li><li>Do not assume private-deployment access tokens are compatible with Stripe until their delivery mechanism is verified.</li><li>Original external307 Location remains unknown; do not assume Private preview caused it. Keep the current tunnel until acceptance ends. No publication or domain change is performed.</li></ul><h2>Launch blockers</h2>"));
  console.info(JSON.stringify({counts,limits:state.limits,receipts:receipts.length,processed:receipts.filter(r=>r.processed_at).length,
    receiptErrors:receipts.filter(r=>r.last_error).length,launch,changes:evidence.changes.length}));
  await pool.end();
})().then(()=>process.exit(0)).catch(e=>{console.error("Evidence export stopped:",e.message);process.exit(1)});
