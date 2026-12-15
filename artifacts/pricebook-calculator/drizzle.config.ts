import { defineConfig } from "drizzle-kit";
import { assertSafeDatabaseTarget } from "./server/testDbGuard";

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL, ensure the database is provisioned");
}

assertSafeDatabaseTarget(process.env.DATABASE_URL);

export default defineConfig({
  out: "./migrations",
  schema: ["./shared/schema.ts", "./shared/billingSchema.ts"],
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL,
  },
});
