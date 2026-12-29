# 6G.12F.6C.1A.8 — Production health-check and development startup review

Read-only. Sources: deployment logs, deployment metrics and build list, workflow logs, configuration and source.
No request was made to the published app, no production database was touched, nothing was restarted or changed.
Times are UTC, 2026. Request contents and personal data are omitted.

## Production health checks

**Conclusion (inference from timing):** the failures are platform probes that arrive while a new instance is still
starting, before the servers listen. No evidence was found that they affect customer requests.

| Question | Observed |
|---|---|
| First in retained logs | Dec 1 02:29:08. Retention is about 30 days, so earlier ones may exist. |
| Most recent | Dec 29 13:56:11.978 |
| Volume | 1,932 entries in 154 bursts (entries under 60 s apart). Median burst 2.4 s and 10 entries; longest 34 s (Dec 1, 62 entries). |
| Codes | 1,919 HTTP 500 (`/` 1,472, `/internal-api` 447); 13 connection refused. No probe timeout entry. |
| When | Every burst is next to a process startup (cold start, scale-out or publish). None found during steady operation. |
| Current build (published Dec 24 18:21) | 189 entries, 16 bursts, each within about 5 s of starting. |
| Startup time | Current build: about 3–4 s to listen in most starts. 30-day p95 startup latency: 8.1 s. |

**Restarts.** Instances are regularly stopped (`signal=terminated`) and started again. In the current build each logged
stop came at least 6 minutes after the last logged API request, consistent with autoscale idling down (inference; only
`/api` requests are logged). No crash entry in the current build.

**Customer impact (30 days).** 49,375 requests, nine 5xx. `/` had 1,666 requests and no 5xx. Seven of the nine were on a
platform-admin diagnostics endpoint; their count matches a `Cannot read properties of null (reading 'tokenType')` error
in Clerk authentication on Dec 23, under an earlier build. The other two were not attributed. A visitor who triggers a cold start
waits for it; per-request latency during cold starts was not measured.

**Implicated components.**
- Startup work: yes. Before listening, the app creates the session table if missing, runs additive `ALTER TABLE`
  statements and the billing foundation setup. The share of startup time this takes was not measured.
- Database connectivity: no connection errors found by text search in current logs. One crash on Dec 15 18:19
  (exit code 1 after 216 s, earlier build) printed a database connection object; the error message itself was not found,
  so the cause is unconfirmed.
- Authentication middleware: not for probes (`/` is served without it). It caused the Dec 23 errors above.
- Background workers: no evidence. The push worker starts after the server is listening.
- Development restart: unrelated. Development and production are separate, and the last failure (13:56) preceded the
  restart (19:36).

**Not available.** Instance count, CPU and memory queries failed (observability service unavailable).

**Side observations.**
- `[Stripe] Initialization incomplete: Production Stripe activation requires explicit launch approval` is logged as an
  error at every start. It is the intended block, and adds noise.
- Production runs schema statements at every start, which sits awkwardly with the numbered-migrations-only policy.
- Autoscale can stop an instance with no traffic. A queued push runs in the background, so a long one could be
  interrupted (findings F15, F7). Not observed.
- The published build predates later work. By commit time it matches `c7e9af1`, which contains the cost-test route and
  the history delete, reversal and retry routes. The deployed bundle itself was not inspected, so treat the push findings
  as likely live.
- Logs include automated probing of paths such as `/api/.env`; those seen were answered 401.

## Development restart of Dec 29 19:36

Log evidence: legacy OAuth notice, synthetic ServiceTitan mock listening, "serving on port", "StripeSync initialized".

| Activity started (from source) | External contact | Mutation |
|---|---|---|
| Session table, additive columns/tables, billing setup and permission backfill | Development database | Idempotent writes to development data. Rows changed: unknown. |
| Stripe startup, read-only mode (mutation flag unset) | Stripe test: reads balance and account | None at Stripe, by code. |
| Billing reconciler, every 15 s | None: it returns immediately in read-only mode | None |
| Push worker, every 2 s | ServiceTitan only if a job is queued | No push log lines appear, so none appears to have run. Queue contents were not inspected. |
| Synthetic ServiceTitan mock | Local only | None |
| Email | No startup or timed sender found | None found |

**Later, not caused by the restart:** at 20:11 a browser page load called the technician-rate prefetch (202). It can
authenticate with and read from ServiceTitan for connected tenants. Whether it contacted a real tenant, and the result,
are **unknown**; it does not write to ServiceTitan by code.

**Confirmed:** no log evidence of any ServiceTitan, Stripe or Resend mutation. **Not provable from logs:** successful
provider calls are not all logged, and provider-side records were not queried.
