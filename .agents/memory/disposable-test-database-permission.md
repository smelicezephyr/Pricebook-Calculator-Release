---
name: Disposable test database permission
description: What the owner allows on the development PostgreSQL server during authorized regression testing
---

Granted by the owner on 2026-12-29, for future **authorized** regression testing: isolated disposable test databases
and temporary test roles on the development PostgreSQL server, including catalog checks strictly necessary for test
cleanup.

Still prohibited without separate authorization: actual development application data and any production database access.

**Why:** the regression runner needs that server, and a phase restriction of "no development database access" had
been read as excluding it.

**How to apply:** this does not itself authorize running tests, and it does not cover pushes, publishing or restarts.
