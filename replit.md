# [Project name]

_Replace the heading above with the project's name, and this line with one sentence describing what this app does for users._

## Run & Operate

- `pnpm --filter @workspace/api-server run dev` — run the API server (port 5000)
- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from the OpenAPI spec
- Database changes: numbered SQL migrations only (see "Database changes"). Schema push is disabled.
- Required env: `DATABASE_URL` — Postgres connection string

## Stack

- pnpm workspaces, Node.js 24, TypeScript 5.9
- API: Express 5
- DB: PostgreSQL + Drizzle ORM
- Validation: Zod (`zod/v4`), `drizzle-zod`
- API codegen: Orval (from OpenAPI spec)
- Build: esbuild (CJS bundle)

## Database changes

Mandatory for everyone, including agents. Full policy: `artifacts/pricebook-calculator/docs/database-change-policy.md`.

- Reviewed, numbered SQL files in `artifacts/pricebook-calculator/migrations/` are the only authoritative way to change the database.
- Never synchronize an incomplete ORM schema against a persistent database, and never use force-push schema commands.
- Never automatically approve destructive schema changes. Preserve manually managed triggers, functions, indexes, constraints and audit protections.
- Verify the target and prepare recovery before any persistent migration; validate on disposable databases first.
- Production requires separate owner authorization. Review every database change Publish proposes.
- `scripts/post-merge.sh` must not touch a database.
- Never include `.local/db-backups` (private dumps) in source archives, downloads, remixes or shares.

## Where things live

_Populate as you build — short repo map plus pointers to the source-of-truth file for DB schema, API contracts, theme files, etc._

## Architecture decisions

_Populate as you build — non-obvious choices a reader couldn't infer from the code (3-5 bullets)._

## Product

_Describe the high-level user-facing capabilities of this app once they exist._

## User preferences

_Populate as you build — explicit user instructions worth remembering across sessions._

## Gotchas

_Populate as you build — sharp edges, "always run X before Y" rules._

## Pointers

- See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details
