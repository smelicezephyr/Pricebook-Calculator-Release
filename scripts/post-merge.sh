#!/bin/bash
# Runs automatically after a task merges. It must NEVER touch a database: no schema push and
# no automatic migrations. Database changes are reviewed, numbered SQL migrations applied by hand.
# See artifacts/pricebook-calculator/docs/database-change-policy.md
set -e
pnpm install --frozen-lockfile
