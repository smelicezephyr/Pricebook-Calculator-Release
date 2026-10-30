import { readFile, writeFile } from "node:fs/promises";
const escape=(s:string)=>s.replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
const inline=(s:string)=>escape(s).replace(/\*\*([^*]+)\*\*/g,"<strong>$1</strong>").replace(/`([^`]+)`/g,"<code>$1</code>");
function render(markdown:string) {
  return markdown.trim().split(/\n\s*\n/).map(block=>{
    const lines=block.split("\n");
    if(lines[0].startsWith("|")) {
      const rows=lines.filter(line=>line.startsWith("|")&&!/^\|[- :|]+\|$/.test(line));
      return `<div class="table"><table>${rows.map((row,i)=>`<tr>${row.split("|").slice(1,-1).map(cell=>`<${i?"td":"th"}>${inline(cell.trim())}</${i?"td":"th"}>`).join("")}</tr>`).join("")}</table></div>`;
    }
    if(/^#{1,3} /.test(block)){
      const m=block.match(/^(#{1,3}) ([^\n]+)([\s\S]*)$/)!;
      return `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>${m[3]?`<p>${inline(m[3].trim())}</p>`:""}`;
    }
    if(lines.every(line=>line.startsWith("- ")))return `<ul>${lines.map(l=>`<li>${inline(l.slice(2))}</li>`).join("")}</ul>`;
    return `<p>${inline(block).replaceAll("\n","<br>")}</p>`;
  }).join("\n");
}
(async()=>{
  const report=await readFile("docs/saas-blockers-acceptance.md","utf8");
  const manual=await readFile("docs/saas-manual-acceptance-checklist.md","utf8");
  const browser=await readFile("docs/authenticated-saas-ui-evidence.md","utf8");
  const ledger=JSON.parse(await readFile("docs/remaining-billing-evidence.json","utf8"));
  const proofRows=ledger.cases.filter((c:any)=>c.workspaceId>=76&&c.workspaceId<=82).flatMap((c:any)=>
    ledger.receipts.filter((r:any)=>r.customer_id===c.customerId&&["checkout.session.completed","invoice.paid"].includes(r.type))
      .map((r:any)=>`|${c.workspaceId}|${r.id}|${r.type}|${r.processed_at??"not processed"}|${r.last_error??"none"}|`));
  const proof=render(`## Retained signed delivery evidence\n\n|Workspace|Actual event ID|Event type|Processed timestamp|Receipt error|\n|---|---|---|---|---|\n${proofRows.join("\n")}`);
  await writeFile("docs/saas-blockers-acceptance.html",`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pricebook Calc — SaaS acceptance readiness</title><style>
  *{box-sizing:border-box}body{font:15px/1.6 system-ui,sans-serif;background:#f3f5fa;color:#172036;margin:0}main{max-width:1200px;margin:32px auto;background:white;padding:40px;border:1px solid #dde3ef;border-radius:16px}h1{font-size:29px;line-height:1.2}h2{margin-top:36px;border-top:1px solid #dde3ef;padding-top:24px}h3{margin-top:24px}code{font:12px ui-monospace,monospace;overflow-wrap:anywhere}p,td{overflow-wrap:anywhere}.table{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:13px}th,td{padding:12px;border:1px solid #dde3ef;text-align:left;vertical-align:top}th{background:#e9eefb}tr:nth-child(even){background:#f8faff}details{margin-top:40px;border-top:2px solid #becbec;padding-top:20px}summary{font-size:20px;font-weight:700;cursor:pointer}@media(max-width:700px){main{margin:0;padding:20px;border-radius:0}h1{font-size:24px}}@media print{body{background:white}main{border:0;margin:0;padding:0}details{display:block}}
  </style><main>${render(report)}${proof}<details><summary>Actual authenticated browser evidence and historical correction</summary>${render(browser)}</details><details open><summary>Reproducible manual acceptance checklist</summary>${render(manual)}</details></main></html>`);
  console.log("Self-contained acceptance report rendered; no external assets or private login/payment links.");
})();
