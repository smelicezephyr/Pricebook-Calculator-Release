# 6G.12F.6C.1A.7D — Withdrawal request integrity (implementation)

## What the browser keeps
Session storage holds one entry per environment, administrator, action and inquiry: an opaque identifier and a time.
No reason, email, name or digest of them. What was typed stays in page memory to tell requests apart. Earlier entries,
which contained the full reason, are deleted when the app next loads in that tab; unrelated storage is untouched.
Storage that is blocked, full or cannot be cleared never stops a request.

## Server check of a reused identifier
A replay is accepted only if inquiry, environment, action, administrator, reason, verification method, effective date
and the address shown all match the first request. Otherwise: `409 request_id_reused`, "NOT recorded", nothing written.
Two values (an address hash prefix and the requested effective date) are added to the existing audit details. No new
table or column. Records made before this are compared on what they hold.

## Screens
The main record and the privacy dialog use the same wording for success, repeat, replay, lapsed replay (reconsent or
reopen), unresolved earlier address, refusal and unknown outcome. The dialog previously showed no outcome.

## Limits
- Duplicate recognition lasts 15 minutes, in one tab. With storage unavailable it does not survive a reload.
- After a reload only the latest unanswered request per record and action is remembered. If a changed request is then
  refused, submit again.
- Entries made by the previous version are discarded, so a retry spanning this update counts as new.
- Expired entries are cleared at the next load or withdrawal, not on a timer; they contain no typed content.
