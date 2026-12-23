---
name: Database change governance
description: Why schema push is disabled and numbered SQL migrations are the only way to change the database
---

Change the database only with reviewed, numbered SQL migrations; never with an ORM schema push. The rules are in `replit.md`.

**Why:** both ORM schemas are incomplete (one is an empty starter package). A push, including one once wired into the post-merge hook, can drop live tables, and publishing does not copy triggers or functions.

**How to apply:** do not "repair" drift by pushing, and do not re-add a push or automatic migration to any hook or script.
