# Design: own slots for private records, hidden invite links, count limits

Date: 2026-11-28. First of the designs closing the open items from the 28 November review. Status: approved by Rob 2026-11-28.

## Intent

A person in a circle should not be able to destroy or block another person's private records, a view-only person should not be able to turn an invite into more access, and one account should not be able to create things without end.

## Goals

- Each account's synced private records live in slots only that account can write.
- View-only people and other members never receive an invite's link or server id.
- Others in the circle still see who an invite was for.
- Counts that a person can create have a ceiling far above normal use.

## Non-goals

A total storage (byte) quota (Rob: counts only for now). Size limits on other text fields. Member key checks, encrypting unsent requests, the deploy token (separate designs, in that order). App file size and hidden website pages (not security).

## Anti-goals

- A person silently losing their own writing, or a device that stops syncing because one row was refused.
- Breaking the older app that is still cached on someone's phone.
- Any private detail in an error message or notification.

## Constraints

- The server can't read records; it sees the `p:`/`c:` label and the author id in it.
- Policies use `(select auth.uid())`. Revoke grants on every new function.
- One new migration, applied after `20261128000000_audit_fixes.sql` (approved, not confirmed applied). Live changes need Rob's OK.
- Gentle American English; update CHANGELOG, `docs/SECURITY.md` and the collateral audit (access change).

## Approaches

**Private records.** (1) Lock the existing row to its labeled author: database only, protects old apps, but accounts share slots (for example `safety:<memberId>`, `body:<memberId>:<date>`), so whoever saved first would block the other. (2) *Own slot per account* (Rob picked, after the reviewer showed the collision): no collisions or squatting; needs an app change, and protection starts when a person's app updates. (3) A separate table: same result, much more migration.

**Invites.** (A) *Hide link and id, share a hint* (Rob picked). (B) Fully private invites: simpler, others lose "who is this for".

**Limits.** *Counts only* (Rob picked) over adding a byte quota.

## 1. Private slots

- A private record's server id is `p-<own user id>-<keyed hash>`. Shared ids are unchanged. The hash uses the same seed, so key changes don't move slots.
- Database: a row with a `p-<id>-` record id can be created or changed (`ct`, `rid`, `circle_id`) only by that account, and its `ct` must start `p:<same id>:`. Others are refused with an error (no honest app writes there). Account deletion clearing `updated_by` still works. The circle owner has no override; deleting a circle still removes its rows.
- On update, the app re-uploads its own private records into their slots once. Old-place rows stay on the server, unused.
- The app accepts its own private rows from either place (newest wins), so changes from a not-yet-updated device still arrive, and moves them to the slot.
- Shared → private: write the private slot, and a deletion at the shared id dated 1 ms earlier, so others drop their copy and the person's other devices keep the private one. Private → shared does the reverse. A record that was never shared writes no shared deletion.
- Deleting a private entry or safety plan is written to the private slot (today it goes up as shared).
- While a device holds a record as private, another account's shared version never replaces it. If one exists, show a plain note.
- Stated limits: an old app stays unprotected, and doesn't receive private changes made by an updated device, until it updates.

## 2. Invites

- New always-private record, keyed by the server invite id: the link and contact.
- New shared hint with its own random id: name, person, access level, who made it, dates, and `match` = SHA-256 of the link's secret (256 random bits, so it reveals nothing).
- New nullable column `invites.hint_match` holds the same value, so the creator and owner can match server rows to names. Old apps leave it empty ("name unknown").
- `invites` can be listed only by its creator or the circle owner. The invite id stays secret, since it alone is enough to join.
- A person joining finds their hint by hashing the secret in their link, which keeps automatic linking.
- Sender: link, status, resend, cancel. Owner: status and cancel for all. Others: "Invite for <name>", no status.
- The migration cancels all unused invites once. Each updated device converts and removes only old invitation records its own account last wrote.
- Remaining gap: an old app still saves links as shared records until it updates.

## 3. Count limits

| What | Ceiling |
|---|---|
| Circles created per account | 10 |
| Unused invites per circle | 20 |
| Unsent reminders made per account | 1,000 |
| Push devices per account | 10 (oldest is replaced) |
| Shared views per account | 25 |
| Shared records per circle | 50,000 |
| Private records per account in each circle | 50,000, counted apart from the shared ones |

- 2026-11-28, owner-approved change: private records (`p-<id>-` slots) count toward their account's own allowance in the circle, not the circle's shared one, so someone filling the circle can't stop another person's private records from saving. Each allowance is still capped; moving a row between shared and private ids is counted where it lands and refused if that place is full.
- Only new items count; updates never do. Over a record ceiling only new rows are skipped, so updates and syncing continue; the app keeps skipped rows queued and shows a note (an old app can't tell).
- Handing circles to another account can get around the circle ceiling; accepted.
- The builder confirms each ceiling is at least twice what normal use creates.

## Checks

- `supabase/tests/rls_test.sql`: slot writable only by its account (including by the owner and after account deletion); invite listing by role; each limit; over-limit batch still saves updates.
- App tests (`fakeRemote` mirrors the rules): two accounts with private plans for one person; move to slots; each shared/private switch on a second device; private delete; forged shared row ignored; hint matching on join; old invitation cleanup.
- `npx tsc -b && npm test && npm run build`, `supabase/tests/run.sh`.

## Left to the builder

Names, note wording, how the one-time move is tracked, release order (the database change is safe first).
