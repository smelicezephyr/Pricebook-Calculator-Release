import { createServer, request } from "node:http";

/** Development-only ingress. Never proxy arbitrary URLs, headers, or routes. */
export function createWebhookGateway(targetPort: number) {
  return createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url !== "/api/stripe/webhook") { res.writeHead(404).end(); return; }
    if (req.method !== "POST") { res.writeHead(405, { Allow: "POST" }).end(); return; }
    const signature = req.headers["stripe-signature"];
    if (typeof signature !== "string" || signature.length > 4096) {
      res.writeHead(400).end("Stripe signature required"); return;
    }
    if (req.headers["content-encoding"] ||
        req.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
      res.writeHead(415).end(); return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        if (!res.writableEnded) res.writeHead(413).end();
        chunks.length = 0;
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      if (res.writableEnded) return;
      const body = Buffer.concat(chunks);
      const upstream = request({
        hostname: "127.0.0.1", port: targetPort, path: "/api/stripe/webhook",
        method: "POST", timeout: 30_000,
        headers: { "content-type": "application/json",
          "content-length": body.length, "stripe-signature": signature },
      }, response => {
        // No cookies, redirects, or arbitrary upstream headers pass through.
        const status = response.statusCode ?? 502;
        res.writeHead(status >= 300 && status < 400 ? 502 : status);
        response.pipe(res);
      });
      upstream.on("timeout", () => upstream.destroy());
      upstream.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      upstream.end(body);
    });
    req.on("error", () => { if (!res.writableEnded) res.end(); });
  });
}
