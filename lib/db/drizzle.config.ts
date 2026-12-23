// Schema synchronization is permanently disabled for this package: its schema is empty, so a push
// would drop every table. See artifacts/pricebook-calculator/docs/database-change-policy.md
throw new Error(
  "drizzle-kit is disabled for @workspace/db. Use reviewed, numbered SQL migrations.",
);
