import express, { type Request, Response, NextFunction } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import passport from "passport";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { createServer } from "http";
import { pool } from "./db";
import { configurePassport } from "./auth";
import { clerkMiddleware } from "@clerk/express";
import { publishableKeyFromHost } from "@clerk/shared/keys";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  getClerkProxyHost,
} from "./middlewares/clerkProxyMiddleware";
import { bridgeClerkUser } from "./clerkAuth";
import { attachWorkspace } from "./workspaceAuth";
import { refreshPlatformIdentity } from "./platformSecurity";
import { registerPlatformAdmin } from "./platformAdmin";
import { initializeBillingFoundation, enforceWorkspaceSubscription } from "./billingState";
import { publicInquiryBodyMiddleware, registerSalesInquiries } from "./salesInquiries";
import { registerPromotionalCampaignRoutes } from "./promotionalCampaigns";
import { registerStripeCatalogGovernance } from "./stripeCatalogGovernance";
import { registerNotificationRoutes, registerResendWebhookRoute } from "./notificationService";
import { registerBillingAdmin, registerCustomerBilling } from "./billingRoutes";
import {initializeStripe,WebhookHandlers} from "./stripeRuntime";
import {startBillingReconciler} from "./stripeFulfillment";
import {registerStripeBilling} from "./stripeBillingRoutes";
import {createWebhookTrace} from "./webhookTrace";
import { registerInvitationEntry, registerInvitationAcceptance, registerWorkspaceTeam } from "./invitationRoutes";
import { registerOwnerIdentityDiagnostic } from "./ownerIdentityDiagnostic";
import { pushQueue } from "./pushQueue";

const app = express();
const httpServer = createServer(app);

// The Clerk frontend API proxy must run before body parsers because it streams
// request bodies directly to Clerk in production.
app.use(CLERK_PROXY_PATH, clerkProxyMiddleware());

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

// Signature verification requires the untouched bytes, before any body parser.
app.post("/api/stripe/webhook",createWebhookTrace(),express.raw({type:"application/json",limit:"1mb"}),async(req,res)=>{
  const signature=req.get("stripe-signature");
  if(!signature||!Buffer.isBuffer(req.body))return res.status(400).json({message:"Stripe signature and raw body required."});
  try{await WebhookHandlers.processWebhook(req.body,signature);res.json({received:true});}
  catch(error:any){
    const invalid=error?.type==="StripeSignatureVerificationError";
    await pool.query("INSERT INTO billing_webhook_failures(code) VALUES($1)",[invalid?"invalid_signature":"webhook_processing_failed"]).catch(()=>{});
    res.status(invalid?400:503).json({message:invalid?"Invalid Stripe signature.":"Webhook processing failed; Stripe may safely retry."});
  }
});
// Resend webhook mounted before global express.json() and Clerk middleware with 100,000-byte raw body enforcement.
registerResendWebhookRoute(app);
// Public inquiry pre-parser mounted before global 25 MB express.json() so oversized
// (>16 KB) or malformed payloads are rejected at the HTTP middleware boundary before parsing.
app.use("/api/public/inquiries", publicInquiryBodyMiddleware());
app.use(
  express.json({
    limit: "25mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

// Trust the Replit proxy so secure cookies and redirect URLs work correctly
app.set("trust proxy", 1);

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${path} ${res.statusCode} in ${duration}ms`;
      log(logLine);
    }
  });

  next();
});

(async () => {
  // Ensure the session table exists — done inside the async IIFE so esbuild
  // can bundle this as CJS without top-level await errors.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS "session" (
      "sid" varchar NOT NULL,
      "sess" json NOT NULL,
      "expire" timestamp(6) NOT NULL,
      CONSTRAINT "session_pkey" PRIMARY KEY ("sid") NOT DEFERRABLE INITIALLY IMMEDIATE
    );
    CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON "session" ("expire");
  `);

  // Schema migrations — safe to run on every startup
  await pool.query(`
    ALTER TABLE tenants ADD COLUMN IF NOT EXISTS after_hours_multiplier REAL NOT NULL DEFAULT 1.5;
    ALTER TABLE quotes ADD COLUMN IF NOT EXISTS after_hours BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  // Session store backed by PostgreSQL
  const PgSession = connectPgSimple(session);
  app.use(
    session({
      store: new PgSession({
        pool,
        tableName: "session",
      }),
      secret: (() => {
        const s = process.env.SESSION_SECRET;
        if (!s) {
          if (process.env.NODE_ENV === "production") {
            throw new Error("SESSION_SECRET must be set in production");
          }
          console.warn("[Auth] SESSION_SECRET not set — using insecure dev fallback");
          return "dev-only-insecure-fallback";
        }
        return s;
      })(),
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
        sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
      },
    })
  );

  await initializeBillingFoundation();
  void initializeStripe().then(()=>startBillingReconciler());
  app.get("/api/launch-status",async(_req,res)=>{
    res.setHeader("Cache-Control","no-store");
    const {rows:[state]}=await pool.query("SELECT public_registration_open FROM billing_launch_state WHERE id=1");
    res.json({publicRegistrationOpen:state?.public_registration_open===true});
  });

  // Passport auth
  configurePassport();
  app.use(passport.initialize());
  app.use(passport.session());

  app.use(
    "/api",
    clerkMiddleware((req) => ({
      publishableKey: publishableKeyFromHost(
        getClerkProxyHost(req) ?? "",
        process.env.CLERK_PUBLISHABLE_KEY,
      ),
    })),
  );
  // Temporary, disabled-by-default production owner identity verification diagnostic.
  // Mounted after clerkMiddleware (always requires valid Clerk auth) and before bridgeClerkUser
  // (read-only verification never creates app sessions or grants access to protected routes).
  registerOwnerIdentityDiagnostic(app);
  registerInvitationEntry(app);
  app.use("/api", bridgeClerkUser);
  app.use("/api", refreshPlatformIdentity);
  registerInvitationAcceptance(app);
  // Platform authorization is independent of workspace membership and setup.
  registerBillingAdmin(app);
  registerStripeBilling(app,"admin");
  registerPlatformAdmin(app);
  registerSalesInquiries(app);
  registerPromotionalCampaignRoutes(app);
  registerStripeCatalogGovernance(app);
  registerNotificationRoutes(app);
  app.use("/api", attachWorkspace);
  app.use("/api", (req, res, next) => {
    const publicApiPaths = new Set([
      "/version",
      "/config/smtp-status",
      "/auth/me",
      "/public/pricing",
      "/public/pricing/intent",
      "/public/inquiries",
    ]);
    if (publicApiPaths.has(req.path) || req.path.startsWith("/__clerk")) return next();
    if (!req.isAuthenticated()) {
      return res.status(401).json({ message: "Not authenticated" });
    }
    if (req.user?.appStatus === "suspended") {
      return res.status(403).json({ message: "Application access has been suspended." });
    }
    if (!req.workspace) {
      return res.status(403).json({ message: "Workspace access is unavailable." });
    }
    if (req.workspace.status === "suspended" && !req.path.startsWith("/billing")) {
      return res.status(403).json({ message: "Workspace access has been suspended. Customer data has not been deleted." });
    }
    next();
  });

  // Management remains reachable for paid recovery/removal, but invitation
  // creation and acceptance independently require real workspace coverage.
  registerWorkspaceTeam(app);
  app.use("/api",enforceWorkspaceSubscription);
  registerCustomerBilling(app);
  registerStripeBilling(app,"customer");
  await registerRoutes(httpServer, app);

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    console.error("Internal Server Error:", err);

    if (res.headersSent) {
      return next(err);
    }

    return res.status(status).json({ message });
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    if (process.env.NODE_ENV === "development" && process.env.REPLIT_DEPLOYMENT !== "1") {
      const { ensureDevSyntheticServiceTitanServer } = await import("./devSyntheticServiceTitan");
      await ensureDevSyntheticServiceTitanServer();
    }
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Other ports are firewalled. Default to 5000 if not specified.
  // this serves both the API and the client.
  // It is the only port that is not firewalled.
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(
    {
      port,
      host: "0.0.0.0",
      reusePort: true,
    },
    () => {
      log(`serving on port ${port}`);
      pushQueue.startWorkerLoop();
    },
  );
})();
