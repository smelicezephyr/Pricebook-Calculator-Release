import { defineConfig } from "drizzle-kit";
import { assertSchemaPushTarget } from "./server/testDbGuard";

// drizzle-kit is permitted ONLY against disposable regression-test databases. This ORM schema is
// incomplete: a push elsewhere would drop tables, columns, and protections owned by SQL migrations.
// Fails closed before any connection is opened. See docs/database-change-policy.md
assertSchemaPushTarget(process.env.DATABASE_URL);

export default defineConfig({
  out: "./migrations",
  schema: ["./shared/schema.ts", "./shared/billingSchema.ts"],
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL!,
  },
});
