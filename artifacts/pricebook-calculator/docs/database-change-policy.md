# Database change policy

**Reviewed, numbered SQL files in `migrations/` are the only way application database changes are made.**
The ORM schema (`shared/schema.ts`, `shared/billingSchema.ts`) is deliberately incomplete and is not a
description of the database. `lib/db` has an empty schema.

## Rules
1. Never synchronize an ORM schema against a persistent database (development or production).
2. Never use force-push schema commands. `drizzle.config.ts` accepts only disposable regression-test
   databases; do not loosen, bypass, or override it with `--url`/`--schema` command-line flags.
3. Never automatically approve destructive schema changes, in a hook, script, or publish dialog.
4. Preserve manually managed triggers, functions, indexes, constraints, and audit protections.
5. Before a persistent migration: verify the target, and prepare and confirm a recovery point.
6. Validate every migration on disposable databases first (`pnpm run test:regression`).
7. Production needs separate, explicit owner authorization.
8. Review every database change proposed by Publish. Stop on any drop, truncate, rename, or type change
   you did not expect. Publish does not copy triggers or functions.
9. Hooks, startup, build, and deployment must not run schema pushes or migration files. The idempotent,
   additive startup statements already in the server are existing behavior; do not add destructive ones.

`server/schema-sync-safety.test.ts` enforces the command and guard rules
(`pnpm run test:schema-safety`, and as part of the regression suite). It does not run on its own.

## Private database backups
Dumps in `.local/db-backups/` contain personal data. `.local/` is excluded from Git (`.gitignore`) and from
publishing (`.replitignore`). Those exclusions do **not** apply to a manual `zip -r`, and Replit does not
document whether "Download as zip" or Remix copy it. Before archiving, downloading, remixing, or sharing
the project, make sure `.local/db-backups` is not included. Never commit or upload a dump.
For a manual archive: `zip -r project.zip . -x '.local/*'`.
