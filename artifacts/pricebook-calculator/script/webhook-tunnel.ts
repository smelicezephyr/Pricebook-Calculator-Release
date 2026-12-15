import { spawn } from "node:child_process";
import { createWebhookGateway } from "../server/webhookGateway";
import { assertExternalServiceAllowed } from "../server/testDbGuard";

assertExternalServiceAllowed("public_tunnel");
if (process.env.NODE_ENV === "production") throw new Error("Test tunnel is development-only.");
const server = createWebhookGateway(24997);
server.requestTimeout = 35_000;
server.headersTimeout = 10_000;
server.listen(24998, "127.0.0.1", () => {
  console.info("Webhook-only gateway listening on loopback port 24998.");
  const child = spawn("cloudflared", ["tunnel", "--url", "http://127.0.0.1:24998",
    "--protocol", "http2", "--no-autoupdate"], { stdio: ["ignore", "inherit", "inherit"] });
  child.on("error", error => { console.error(error.message); server.close(); process.exitCode = 1; });
  child.on("exit", code => { server.close(); process.exitCode = code ?? 1; });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => { child.kill(signal); server.close(); });
  }
});
