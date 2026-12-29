# 6G.12F.6C.1A.7D — Withdrawal request integrity (implementation)

## What the browser keeps
Session storage holds one entry per environment, administrator, action and inquiry: an opaque identifier and a time.
No reason, email, name or digest of them. What was typed stays in page memory to tell requests apart. Earlier entries,
which contained the full reason in their names, are removed when the app next loads in that tab, if the browser allows
removal; unrelated storage is untouched. Storage that is blocked, full or cannot be cleared never stops a request.

**6C.1A.7E.** If removal of an old entry is refused, its text **remains in that tab's storage**: overwriting the value
would not remove a name. A console warning (without the text) is written and removal is retried later. A finished
identifier is removed or, failing that, overwritten. After a reload a stored identifier is reused only if storage still
allows it to be retired. If the browser allows neither removal nor writing, an unanswered request is not recognised
after a reload and may be recorded as a repeat. If both failed only briefly, at the moment a request finished, and the
page was reloaded before its next withdrawal, the same request sent again is answered "already recorded"; the one
after that is new.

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
