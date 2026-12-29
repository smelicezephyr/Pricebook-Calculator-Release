# 6G.12F.6C.1A.7C — Application corrections

## Held-submission screen test

**Cause: a test assumption, exposed by CPU contention.** The held contents are a second request made after the
record opens. One lookup used the testing library's 1-second default; the rest of the file waits on the app's state
with the harness bound (8 s).

Evidence (measurements from a temporary copy of the test):

- Idle: contents appeared 180–430 ms after the record heading. Four copies at once: 340–570 ms.
- Under heavier load the lookup failed. At that moment the right record was open, the screen said
  "Loading repeat submissions…", there was no error, and the request was still pending. Contents arrived 0.5–0.7 s later.
- Old and new test side by side under the same load: old failed this test in 8 of 9 completed runs (one run did not
  start), new failed it in 0 of 10. No application defect was found.

Correction: the test waits for that request to be answered and the loading text to go, then makes the same
assertion at once. The upper bound is therefore longer than 1 s. A new test forces the slow path every run and
checks the loading message, draft preservation, record switching, a late answer for another record, another
environment's record, and that nothing is written.

**Not changed:** under the same artificial load, other lookups in this file using the 1-second default also failed
sometimes (list row in the "REPRO" test, with the new file as well as the old; the edit-conflict message once).
They have not failed in normal runs.

## Withdrawals without a request identifier

Both withdrawal actions now answer `409 refresh_required` before reading or changing anything:
"The withdrawal was NOT recorded. This page is out of date. Reload the page, then submit the withdrawal again."
Earlier screens already show server messages. Evidence, suppressions, privacy requests and audit rows are untouched.
This replaces the 1A.7B behaviour of treating such a request as deliberate, and the 6c7 observation that recorded it.
Tests of other behaviour now send an identifier, as current screens do; their assertions are unchanged.

Remaining: a retry is recognised within one browser tab, for the same record, action and reason, for 15 minutes.
Another tab, changed wording or a later retry is treated as a new deliberate withdrawal.
