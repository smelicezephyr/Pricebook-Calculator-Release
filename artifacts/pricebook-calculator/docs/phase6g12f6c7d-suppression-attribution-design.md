# Suppression attribution on email correction — design only

Status: **proposal for review.** No migration, trigger, data or behaviour has been changed for this.

## Problem

`protect_marketing_on_email_change` (migration 0014) suppresses the new address whenever the old one is suppressed.
The database sees only "X became Y". It cannot tell a person moving from X to Y (the opt-out must follow) from a
typing mistake where X is someone else's address (it must not).

The misattribution can start before the correction: if B has withdrawn X, A's record typed as X is given B's
withdrawal date and consent-off state on insert (0013), or when B withdraws (all records at X are updated).

## Principles

1. An address suppression is never deleted, lifted or weakened by a correction. X stays suppressed.
2. Carrying to Y stays the default, including for older application versions and any direct update.
3. Not carrying needs a positive, evidenced statement: "the old address was never this person's".
4. Consent at Y stays off until a fresh, verified, newer request from the person (existing reconsent flow).
5. When ownership is uncertain, carry.
6. No exception without confirmation received from the corrected address itself.
7. Attribution evidence is append-only; it is never edited or deleted, and a later decision is a new row.

## The cases

| # | Case | Proposed outcome |
|---|---|---|
| 1 | Mistyped address belonging to someone who withdrew | With confirmation from Y and the other conditions: X stays suppressed, Y is not suppressed by the correction, consent off until verified |
| 2 | Customer moves to a new address | Carry (default, unchanged) |
| 3 | Two prospects share a mailbox | An opt-out from a shared mailbox cannot be reliably assigned to one person: carry. Not carrying is allowed only if the record qualifies below and the owner holds evidence that the other person withdrew |
| 4 | Y already suppressed before the correction | Y stays suppressed whatever is chosen |
| 5 | Withdrawal and correction at the same time | See "Concurrency" |
| 6 | Corrected address awaiting consent | Unchanged: not marketable; new public submissions do not make it so |
| 7 | Old address later given to a different person | X stays suppressed. The new holder can opt in only through the existing verified reconsent flow, from that address. Record "address reassigned" in the reason. Never automatic |

## Proposed design

**The correction asks one question** when the old address is suppressed:

- "Same person, new address" (default): carry, as today.
- "The old address was entered by mistake and is not theirs": requires **confirmation received from Y** (a message
  sent from that address saying it is theirs and the old one is not), its reference, a reason and the owner's
  confirmation. It shows how many other records use X. Owner knowledge alone, a phone call or a message from another
  address is not enough. The confirmation must be newer than the record and name no other address as theirs.

Confirmation from Y is a condition for the exception only. It is **not** marketing consent: consent still needs the
separate reconsent request.

Until that confirmation arrives, the correction is made the default way (carried). Y is then suppressed, and only the
existing verified reconsent at Y can lift it.

**The second choice is refused** (and only carrying is offered) if any of these is true:

- a withdrawal of X was recorded from this inquiry (suppression source, lifecycle event or privacy request);
- this inquiry is currently withdrawn;
- there is no confirmation from Y, or anything leaves open whether X was theirs;
- an earlier-address review is open on it, or a recovery hold is open.

A withdrawal the owner recorded on this record only because it held the wrong address therefore stays carried. The
remedy for that is the existing verified reconsent at Y.

**Inherited withdrawal on the record.** The withdrawal columns copied onto A stay as history; nothing is erased. The
attribution record marks them as belonging to the previous address, so screens show "Consent required for corrected
address" rather than "Withdrawn", and an access request does not describe them as A's own withdrawal. Exports keep
excluding A, because consent is off.

## Migration requirements

One new additive migration (next free number; 0016 is already proposed for the recovery outbox). 0014 is not edited.

- Append-only table `email_correction_attributions`: environment, inquiry id, old and new address hash, decision,
  request channel (only "email from the corrected address"), request reference,
  confirmation received time, actor, reason, database transaction id, created time. No plaintext email.
- `CREATE OR REPLACE FUNCTION protect_marketing_on_email_change`: skip the carry only when a matching row
  (same inquiry, hashes and current transaction, decision "not theirs", confirmation channel and time present) exists and the refusal conditions above are
  false. An independent suppression of Y is still honoured. Everything else behaves as today, including forcing consent
  off and setting `email_corrected_at`.
- The same append-only protection trigger as the other consent evidence tables (update and delete refused).
- A completion marker, so the application offers the choice only when the migration is fully applied; otherwise it
  carries.
- Apply explicitly to each database (publishing does not copy functions or triggers). Re-running 0014 restores the
  old function, which fails in the protective direction; the marker check must detect that by testing the function
  version, not only the marker.
- Rollback: an older application writes no attribution rows, so it carries.

## Concurrency

The correction already takes the inquiry lock, then both address locks in a fixed order. The new choice keeps that
order and evaluates eligibility after the locks. It also sends the latest withdrawal time the owner saw for this
record; if a withdrawal has arrived since, it is refused with "nothing was changed". A withdrawal that arrives after
the correction, from a screen still showing X, continues to apply to Y and open an earlier-address review.

## Historical impact

- This design changes no existing row. Production data was **not** queried, so the number affected is unknown.
- Candidates can be listed read-only: `email_corrected` lifecycle events with `newAddressSuppressed = true`, and
  suppressions with reason "Suppression carried to corrected email address". The list is incomplete for attribution:
  if Y was already suppressed, no new row was made, and hashes do not say who owned an address.
- A wrongly carried suppression is remedied, after owner review, by the existing verified reconsent at Y. Never by
  deleting or editing suppression rows. Inherited columns remain unless a separately approved attribution entry is
  added for them.
- Recovery files already list carried suppressions; restoring from one keeps them.

## Acceptance tests

1. Mistyped X (B withdrew): with evidence, Y is not suppressed, X is, B's records are unchanged, A is not marketable.
2. Move: carried; Y suppressed; a public submission at Y does not opt in.
3. Shared mailbox, withdrawal recorded from A: "not theirs" refused. Recorded from B: allowed only with evidence.
4. Y suppressed beforehand: stays suppressed under both choices.
5. Withdrawal and correction in both orders and simultaneously: no order loses a withdrawal or applies it to a third
   party; a stale attribution is refused without writing.
6. Without fresh reconsent Y is never in a marketing export; a request older than the correction is refused.
7. Reassigned X: new holder stays suppressed until verified reconsent from X; A's Y is unaffected.
8. Direct SQL update and the old application version still carry.
9. Attribution rows cannot be updated or deleted; a row from another transaction or inquiry has no effect.
10. Migration partly applied or 0014 re-run: the choice is not offered and corrections carry.

11. No exception without confirmation from Y: owner attestation alone, a phone call or a message from X is refused
    and the correction carries.
12. Confirmation from Y alone never makes the record marketable.

## Decided

Confirmation from the corrected address is required (review of 0c8a5ee).

## Decisions needed

- How should the previous-address history be worded in access requests? Needs privacy review.
