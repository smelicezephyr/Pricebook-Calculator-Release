import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { createWebhookGateway } from "./webhookGateway";

async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as {port:number}).port;
}
test("gateway rejects unrelated routes and forwards only exact signed JSON bytes", async () => {
  const received: {body?:Buffer; signature?:string; cookie?:string} = {};
  let calls = 0;
  const upstream = createServer((req,res) => {
    calls++;
    received.signature = req.headers["stripe-signature"] as string;
    received.cookie = req.headers.cookie;
    const chunks: Buffer[] = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => { received.body = Buffer.concat(chunks); res.writeHead(200).end("ok"); });
  });
  const gateway = createWebhookGateway(await listen(upstream));
  const url = `http://127.0.0.1:${await listen(gateway)}`;
  try {
    for (const path of ["/", "/api/users", "/api/stripe/webhook?x=1", "/api/stripe/webhook/"]) {
      assert.equal((await fetch(url+path)).status, 404);
    }
    assert.equal((await fetch(url+"/api/stripe/webhook")).status, 405);
    assert.equal((await fetch(url+"/api/stripe/webhook", {method:"POST"})).status, 400);
    assert.equal(calls, 0);
    const body = '{ "id": "test", "spaces":  true }\n';
    assert.equal((await fetch(url+"/api/stripe/webhook", {method:"POST", body,
      headers: {"content-type":"application/json", "stripe-signature":"invalid-test-value", cookie:"must-not-forward"}})).status, 200);
    assert.equal(received.body?.toString(), body);
    assert.equal(received.signature, "invalid-test-value");
    assert.equal(received.cookie, undefined);
  } finally { gateway.closeAllConnections(); upstream.closeAllConnections(); gateway.close(); upstream.close(); }
});
