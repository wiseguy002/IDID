# Private slots, hidden invite links, count limits: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Private records get slots only their account can write, invite links stop being visible to the circle, and creatable counts get ceilings.

**Architecture:** One migration adds the slot guard, invite visibility and limits. The sync engine writes private envelopes to `p-<uid>-<hmac>` ids and keeps anything the server skipped. Invitations split into a private link record and a shared hint.

**Tech Stack:** Supabase/Postgres, React + TypeScript, Vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-private-rows-invites-limits-design.md`

## Global Constraints

- Migration `supabase/migrations/20261129000000_private_slots_invites_limits.sql`; never apply to live without Rob's OK. Never merge without Rob saying "merge".
- Every new function/table: revoke from `public, anon, authenticated` unless needed. Policies use `(select auth.uid())`.
- Ceilings: 10 circles created, 20 unused invites per circle, 1,000 unsent reminders made, 10 push devices (oldest replaced), 25 shared views, 50,000 records per circle. Updates never count.
- Gentle American English; `<strong>` not `<b>` in new text; nothing private in errors.
- Checks: `cd app && npx tsc -b && npm test && npm run build`; database command from `docs/history.md` (`supabase/tests/run.sh`, outside the sandbox).

## Review Focus

- A not-yet-updated device runs the one-time move: it must pull before re-uploading, so older data never replaces newer (Task 3).
- Private → shared → private before syncing: no deletion written to the other slot (Task 3).
- A fresh private safety plan, never shared: must not delete someone else's shared plan (Task 3).
- View-only person: private records and invite cleanup are skipped without errors (Tasks 3, 4).
- Daily reminder rescheduling near the ceiling: existing tags don't count (Task 1).

---

### Task 1: Database rules

**Files:** Create the migration; Modify `supabase/tests/rls_test.sql` (new section before "Policy performance").

**Interfaces — Produces:** column `invites.hint_match text` (null or 64 hex chars); record ids `p-<uuid>-<40 hex>`; an over-limit new record is skipped (absent from upsert's returned rows); other limits raise `limit reached`.

- [ ] **Step 1: Failing tests** (use `pg_temp.expect` / `expect_error`, fresh users). Labels and assertions:
  - "only its account can create a private slot" (other writer and circle owner both error); "slot content must carry the same account"; "only its account can change or move a slot" (`ct`, `rid`); "account deletion still works with slot rows" (delete the auth user as superuser).
  - "view-only and other members cannot list invites"; "creator and owner can"; creator who is not owner sees only their own.
  - One test per ceiling: Nth succeeds, N+1 errors; existing reminder `(user_id, tag)` and existing push endpoint upsert at the ceiling succeed; 11th push device leaves 10; at 50,000 (set the counter directly as superuser) an upsert of one new + one existing row returns only the existing row and updates it.
- [ ] **Step 2:** Run database tests. Expected: FAIL on the first new label.
- [ ] **Step 3: Write the migration**
  - `guard_record_slot()` trigger `records_slot`, before insert or update. Return unchanged if update leaves `rid`, `ct`, `circle_id` alone. For each of old/new `rid like 'p-%'`: slot account = `substr(rid, 3, 36)`; raise unless it equals `auth.uid()::text`; a new slot `ct` must be `like 'p:' || account || ':%'`.
  - `invites`: add `hint_match`; `alter policy "members manage invites"` to `using (created_by = (select auth.uid()) or is_circle_owner(circle_id))`; `delete from public.invites where used_by is null`.
  - Before-insert limit triggers on `circles`, `invites` (unused and unexpired), `reminders` (unsent by `created_by`; ignore `kind = 'kindness'` and existing `(user_id, tag)`), `care_shares`, `push_subscriptions` (ignore existing endpoint; delete oldest). Security definer so counts see all rows.
  - `circle_record_counts(circle_id uuid primary key references circles on delete cascade, n int)`: backfilled, RLS on, all grants revoked, kept by after insert/delete triggers; before-insert returns null when the `(circle_id, rid)` is new, `rid <> 'keyring-circle-v1'` and `n >= 50000`.
- [ ] **Step 4:** Run database tests. Expected: `ALL RLS TESTS PASSED`.
- [ ] **Step 5:** Confirm in `app/src/lib/useReminders.ts` that normal use stays under 500 unsent reminders; if not, stop and ask Rob. Commit.

### Task 2: Remote reports what was saved

**Files:** Modify `app/src/sync/{remote,supabase,fakeRemote,engine}.ts`, `app/src/screens/Account.tsx`; Test `app/src/sync/engine.test.ts`.

**Interfaces — Produces:** `Remote.push(circleId, rows): Promise<string[]>` (accepted rids); `createInvite(circleId, wrappedKey, role?, hintMatch?)`; `InviteRow.hint_match: string | null`; `FakeServer.recordLimit` (default 50000); `SyncEngine.heldBack: number`.

- [ ] **Step 1: Failing tests:** "keeps skipped rows queued": `recordLimit = 1`, push two new entries → `heldBack === 1`, outbox length 1, status `idle`; raise limit, sync → outbox empty. "fake server guards slots": push to another user's `p-` rid rejects. "fake invites visible to creator and owner only".
- [ ] **Step 2:** `npx vitest run src/sync` → FAIL.
- [ ] **Step 3:** Supabase push adds `.select('rid')`. Fake mirrors Task 1's slot, invite and record rules. `pushOnce` clears only items whose rows were all accepted. Account screen shows when `heldBack > 0`: "Some changes are saved on this device but haven’t been backed up to your circle."
- [ ] **Step 4:** Tests pass. Commit.

### Task 3: Private slots in sync

**Files:** Modify `app/src/data/store.ts`, `app/src/sync/engine.ts`, `app/src/screens/Account.tsx`; check `app/src/sync/restore.ts`; Test `engine.test.ts`.

**Interfaces — Produces:**
- `Envelope.priv?: boolean`; `isPrivate(env: Envelope): boolean` exported from `store.ts` (ALWAYS_PRIVATE, or `entries`/`safety` with private visibility, or deleted with `priv`). `Store.remove` sets `priv` from the previous version.
- Outbox item gains `was?: 'private' | 'shared'`: privacy before the first unsent change, kept across further edits.
- `SyncEngine.rid(kind, id, private?: boolean)`; private = `p-${userId}-${hmac40}`.
- `SyncState.slots?: boolean`; `SyncEngine.sharedElsewhere: boolean`.

- [ ] **Step 1: Failing tests:**
  - "two accounts keep private plans for one person": both sync; each second device reads its own.
  - "legacy private row moves to the slot": seed a `p:` row at the plain rid; after sync a slot row exists.
  - "stale device pulls before moving": newer slot row on server, older local copy → newer survives.
  - "shared to private": other member loses it, own second device holds the private version, in either arrival order. "private to shared": both see it.
  - "toggle before sync writes no deletion"; "new private plan does not delete another's shared plan".
  - "private deletion goes to the slot only"; "another account's shared version never replaces mine" → local unchanged, `sharedElsewhere === true`.
  - "view-only device completes sync without uploading".
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** In `pushOnce`, if `was` differs from current privacy (and `was` is set), also write `{deleted: true, data: null, updatedAt: env.updatedAt - 1}` to the other id, marked `priv` for a private target; encrypt it for that target. In pull, accept own `p:` rows at slot or plain rid; skip another account's `c:` row when the local record is private. First sync with no `slots`: reset `lastSeq` to 0, pull everything, requeue all private envelopes, set `slots`, then push. A legacy plain-rid row that applies is requeued.
- [ ] **Step 4:** Account note when `sharedElsewhere`: "Someone in your circle has a shared version of something you keep private. Yours stays private."
- [ ] **Step 5:** All app tests pass. Commit.

### Task 4: Invite split

**Files:** Modify `app/src/types.ts`, `data/store.ts`, `sync/{keys,account,engine}.ts`, `components/Invites.tsx`, `screens/{Circle,Account}.tsx`, `db.ts`, `lib/help.ts`; Test `sync/join.test.ts`.

**Interfaces — Consumes:** Task 2 `createInvite`, `hint_match`; Task 3 move pass.
**Produces:**
- Kind `inviteLinks` (add to ALWAYS_PRIVATE): `{ id /* server invite id */, hintId, link, contact }`.
- Kind `inviteHints`: `{ id /* random */, name, memberId, role, createdBy, createdAt, cancelledAt, match }`.
- `inviteMatch(secretB64: string): Promise<string>` (hex SHA-256 of the secret bytes) in `keys.ts`; `makeInvite` returns the same token and passes the match.
- `statusOf(hint, row | undefined)`; `inviteStatuses()` keyed by `hint_match`. `cancelInvitation(hintId)`, `renewInvitation(hintId)`.
- `Invitation`/`invitations` remain only for reading old records.

- [ ] **Step 1: Failing tests:** "viewer receives neither link nor invite id" (search the viewer's store for both); "joiner is linked to the right person by match"; "owner sees status for a member's invite by name"; "old record converts only on the writer's device" (other device leaves it; writer ends with hint + link, old one deleted); "old-app invite with no match shows name unknown" for owner.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. `join` looks up the hint by match, falling back to the old record. Convert during the move pass and later pulls, only rows whose `updated_by` is the user, never when view-only.
- [ ] **Step 4:** UI: link/send/new link only where a private link record exists; status and cancel for creator or owner; others see "Invite for <name>" with no status. `db.ts` `invitesSent` counts hints. A `limit reached` error shows "You’ve reached the limit for invites right now." Update the invites help text.
- [ ] **Step 5:** `npx tsc -b && npm test && npm run build` pass. Commit.

### Task 5: Docs and release readiness

**Files:** `docs/SECURITY.md`, `CHANGELOG.md`, `docs/capabilities.md`, `docs/COLLATERAL.md` (log row), `CLAUDE.md`.

- [ ] **Step 1:** Rewrite SECURITY's "Not yet closed" line and sharing sections; state the old-app limits and count-only limits. Add one plain line under `## [Unreleased]`. Run the collateral audit; `node scripts/check-collateral.mjs` passes. Show other limit errors (circles, shared views) as a gentle toast if they aren't already.
- [ ] **Step 2:** `gitleaks git . --no-banner --redact` clean; all checks pass; commit; fresh security review. Report and ask Rob before PR merge or live migration.
