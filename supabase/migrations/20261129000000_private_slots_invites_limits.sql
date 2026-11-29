-- Own slots for private records, hidden invite links, and count limits (28 November 2026 review).
-- Design: docs/superpowers/specs/2026-11-28-private-rows-invites-limits-design.md. Safe to run with the older app.

-- ---------- 1. Private slots ----------
-- A record id 'p-<account id>-<hash>' is that account's own slot: only it can create or change the row, and the
-- content must be labeled private to it. The circle's owner has no override; deleting a circle still removes its rows.
create function public.guard_record_slot() returns trigger language plpgsql set search_path = public as $$
declare
  me text := auth.uid()::text;
  unchanged boolean := false;
begin
  if tg_op = 'UPDATE' then
    unchanged := new.rid = old.rid and new.ct = old.ct and new.circle_id = old.circle_id;
    -- Deleting an account clears updated_by. The database does that itself (from inside another trigger, so the
    -- depth is over 1), possibly while someone is signed in; it leaves the slot itself alone.
    if unchanged and (me is null or pg_trigger_depth() > 1) then return new; end if;
    -- Anything else, even touching only who changed it or its change number, is for the slot's account alone.
    if old.rid like 'p-%' and substr(old.rid, 3, 36) is distinct from me then
      raise exception 'this private record belongs to another account';
    end if;
    if unchanged then return new; end if;
  end if;
  if new.rid like 'p-%' then
    if substr(new.rid, 3, 36) is distinct from me then
      raise exception 'this private record belongs to another account';
    end if;
    if new.ct not like 'p:' || me || ':%' then
      raise exception 'this private record has the wrong label';
    end if;
  end if;
  return new;
end $$;
revoke execute on function public.guard_record_slot() from public, anon, authenticated;
create trigger records_slot before insert or update on public.records for each row execute function public.guard_record_slot();

-- Who last wrote a record may be cleared ("disowned") but never forged, and only the circle's owner may clear it.
-- A key change re-saves everyone's shared rows with the new key; the owner does that through disown_records, which
-- leaves no id on rows the owner didn't write, so updated_by stays a true "this account wrote it". The owner may
-- also clear it with a plain update. Deleting an account clears it too (the database does that itself). Every
-- other signed-in write carries the writer's own id, whatever it asked for: nobody can set another account's id.
create or replace function public.bump_record() returns trigger language plpgsql set search_path = public as $$
declare
  me uuid := auth.uid();
  clearing boolean := old.updated_by is not null and new.updated_by is null;
begin
  new.seq := nextval('public.records_seq');
  new.updated_at := now();
  if clearing and pg_trigger_depth() > 1 and new.rid = old.rid and new.ct = old.ct and new.circle_id = old.circle_id then
    -- Account deletion: the database clears the id from inside another trigger and changes nothing else.
    new.updated_by := null;
  elsif me is null then
    -- Not a signed-in request (database maintenance): left as given.
    null;
  elsif (clearing or current_setting('idid.disown', true) = 'on') and public.is_circle_owner(new.circle_id) then
    new.updated_by := null;
  else
    new.updated_by := me;
  end if;
  return new;
end $$;
revoke execute on function public.bump_record() from public, anon, authenticated;

-- The owner re-saves existing rows (never creates one), leaving them disowned. Runs with the caller's rights, so
-- the usual rules apply: no slots of others, no keyring. Returns the ids it saved. For anyone who isn't the
-- circle's owner it saves nothing and returns nothing, so a row is never re-saved under the wrong name by mistake.
create function public.disown_records(c uuid, rows jsonb) returns setof text language plpgsql security invoker set search_path = public as $$
begin
  if not public.is_circle_owner(c) then return; end if;
  perform set_config('idid.disown', 'on', true);
  return query update public.records r set ct = x.ct from jsonb_to_recordset(rows) as x(rid text, ct text)
    where r.circle_id = c and r.rid = x.rid returning r.rid;
  perform set_config('idid.disown', '', true);
end $$;
revoke execute on function public.disown_records(uuid, jsonb) from public, anon;
grant execute on function public.disown_records(uuid, jsonb) to authenticated;

-- ---------- 2. Invites ----------
-- SHA-256 of the invite link's secret, so whoever made an invite (and the owner) can match it to a name.
alter table public.invites add column hint_match text check (hint_match ~ '^[0-9a-f]{64}$');
-- One invite per match in a circle, so nobody can copy another invite's (shared) match into their own and have
-- its maker or the owner see, or cancel, the wrong one. Invites from older apps have none.
create unique index invites_circle_hint_match on public.invites (circle_id, hint_match) where hint_match is not null;

-- Only whoever made an invite (while still in the circle), or the circle's owner, can list or cancel it: its id
-- alone is enough to join. Someone who left or was removed no longer sees who joined with their invites.
alter policy "members manage invites" on public.invites
  using ((is_circle_owner(circle_id) OR ((created_by = (select auth.uid())) AND is_circle_member(circle_id))));
alter policy "revoke invites" on public.invites
  using ((is_circle_owner(circle_id) OR ((created_by = (select auth.uid())) AND is_circle_member(circle_id))));

-- Ids that others could already see stop working, once.
delete from public.invites where used_by is null;

-- ---------- 3. Count limits ----------
-- Only new items count. Each check first takes a short lock, so two requests at once can't both take the last place.
-- These checks run before row-level security. A signed-in request for a row it may not make is left to row-level
-- security, which refuses it, so it learns nothing about anyone's count (and can't clear anyone's old rows). Requests
-- with no signed-in user (database maintenance) are checked as before.

create function public.limit_circles() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and new.created_by is distinct from auth.uid() then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('limit:circles:' || new.created_by, 0));
  if (select count(*) from public.circles where created_by = new.created_by) >= 10 then
    raise exception 'limit reached';
  end if;
  return new;
end $$;
create trigger circles_limit before insert on public.circles for each row execute function public.limit_circles();

create function public.limit_invites() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and (new.created_by is distinct from auth.uid() or not public.is_circle_writer(new.circle_id)) then
    return new;
  end if;
  -- An invite that starts out expired would never count toward the ceiling, so it is refused.
  if new.expires_at <= now() then raise exception 'invite has already expired'; end if;
  perform pg_advisory_xact_lock(hashtextextended('limit:invites:' || new.circle_id, 0));
  -- Keep the newest twenty expired invites (their status still shows) and clear the older ones.
  delete from public.invites where id in (
    select id from public.invites where circle_id = new.circle_id and used_at is null and expires_at <= now()
    order by created_at desc, id offset 20);
  if (select count(*) from public.invites where circle_id = new.circle_id and used_at is null and expires_at > now()) >= 20 then
    raise exception 'limit reached';
  end if;
  return new;
end $$;
create trigger invites_limit before insert on public.invites for each row execute function public.limit_invites();

-- Kind-note reminders are made only by send_kindness (as the recipient), so they are left out: a person at the
-- ceiling can still be sent one. Nobody can add one directly.
alter policy "schedule reminders" on public.reminders
  with check (((created_by = (select auth.uid())) AND (sent_at IS NULL) AND (kind <> 'kindness') AND ((user_id = (select auth.uid()))
    OR ((kind = ANY (ARRAY['observation'::text, 'checkon'::text])) AND can_wake(user_id)))));

create function public.limit_reminders() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.kind = 'kindness' then return new; end if;
  if auth.uid() is not null and new.created_by is distinct from auth.uid() then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('limit:reminders:' || new.created_by, 0));
  -- Saving a reminder that already exists changes nothing, so it is always allowed.
  if exists (select 1 from public.reminders where user_id = new.user_id and tag = new.tag) then return new; end if;
  if (select count(*) from public.reminders where created_by = new.created_by and sent_at is null and kind <> 'kindness') >= 1000 then
    raise exception 'limit reached';
  end if;
  return new;
end $$;
create trigger reminders_limit before insert on public.reminders for each row execute function public.limit_reminders();

create function public.limit_care_shares() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and new.owner_id is distinct from auth.uid() then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('limit:care_shares:' || new.owner_id, 0));
  if (select count(*) from public.care_shares where owner_id = new.owner_id) >= 25 then
    raise exception 'limit reached';
  end if;
  return new;
end $$;
create trigger care_shares_limit before insert on public.care_shares for each row execute function public.limit_care_shares();

-- An eleventh push device replaces the oldest one.
create function public.limit_push_subscriptions() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and new.user_id is distinct from auth.uid() then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('limit:push:' || new.user_id, 0));
  if exists (select 1 from public.push_subscriptions where endpoint = new.endpoint) then return new; end if;
  delete from public.push_subscriptions where id in (
    select id from public.push_subscriptions where user_id = new.user_id order by created_at desc, id offset 9);
  return new;
end $$;
create trigger push_subscriptions_limit before insert on public.push_subscriptions
  for each row execute function public.limit_push_subscriptions();

revoke execute on function public.limit_circles(), public.limit_invites(), public.limit_reminders(),
  public.limit_care_shares(), public.limit_push_subscriptions() from public, anon, authenticated;

-- ---------- Records per circle ----------
-- Counting 50,000 rows on every save would be slow, so the count is kept alongside. Shared records count toward the
-- circle's 50,000; each account's private slots in the circle count toward that account's own 50,000, so nobody
-- filling the circle can stop someone else's private records from saving.
create table public.circle_record_counts (
  circle_id uuid not null references public.circles (id) on delete cascade,
  -- '' for the circle's shared records, otherwise the account whose private slots these are.
  slot text not null default '',
  n integer not null default 0,
  primary key (circle_id, slot)
);
alter table public.circle_record_counts enable row level security;
revoke all on public.circle_record_counts from public, anon, authenticated;

-- Which count a record id belongs to: its account for a private slot ('p-<account id>-...'), '' for shared.
create function public.record_count_slot(rid text) returns text language sql immutable set search_path = public as $$
  select case when rid like 'p-%' then substr(rid, 3, 36) else '' end
$$;

-- New records are counted before they are saved: after-insert triggers run only once the whole request is in, so
-- one large request would get past the ceiling. Over it, a new row is skipped (not refused), so the rest of the
-- request, including changes to existing rows, still saves.
create function public.count_record() returns trigger language plpgsql security definer set search_path = public as $$
declare
  have integer;
  k text := public.record_count_slot(new.rid);
begin
  if tg_op = 'UPDATE' then
    if new.circle_id = old.circle_id and k = public.record_count_slot(old.rid) then return new; end if;
  elsif exists (select 1 from public.records where circle_id = new.circle_id and rid = new.rid) then
    return new;
  end if;
  -- Someone who can't write here, or who writes into another account's slot, is left to row-level security and the
  -- slot check, which refuse them. So only a writer, for the shared count or their own slots, ever adds a count.
  if auth.uid() is not null and (not public.is_circle_writer(new.circle_id) or (k <> '' and k <> auth.uid()::text)) then
    return new;
  end if;

  -- Lock this count, so requests arriving together take turns.
  insert into public.circle_record_counts (circle_id, slot, n) values (new.circle_id, k, 0) on conflict (circle_id, slot) do nothing;
  select n into have from public.circle_record_counts where circle_id = new.circle_id and slot = k for update;

  if tg_op = 'UPDATE' then
    -- No honest app moves a record between circles or between shared and private ids, but a move must not get
    -- around a ceiling.
    if have >= 50000 then raise exception 'limit reached'; end if;
    update public.circle_record_counts set n = n - 1
      where circle_id = old.circle_id and slot = public.record_count_slot(old.rid);
  else
    -- Look again: the same record may have been saved while we waited.
    if exists (select 1 from public.records where circle_id = new.circle_id and rid = new.rid) then return new; end if;
    -- A key change must always be able to save its keyring.
    if have >= 50000 and new.rid <> 'keyring-circle-v1' then return null; end if;
  end if;
  update public.circle_record_counts set n = n + 1 where circle_id = new.circle_id and slot = k;
  return new;
end $$;
-- If the row is refused afterwards (wrong slot, or row-level security), its count is undone with it.
create trigger records_limit before insert or update of circle_id, rid on public.records
  for each row execute function public.count_record();

create function public.uncount_record() returns trigger language plpgsql security definer set search_path = public as $$
begin
  -- When a whole circle is being deleted, its counts go with it.
  update public.circle_record_counts set n = n - 1
    where circle_id = old.circle_id and slot = public.record_count_slot(old.rid)
    and exists (select 1 from public.circles where id = old.circle_id);
  return null;
end $$;
create trigger records_uncount after delete on public.records for each row execute function public.uncount_record();

revoke execute on function public.count_record(), public.uncount_record(), public.record_count_slot(text)
  from public, anon, authenticated;

-- Count what is already there (the triggers above are in place first, so nothing is missed).
insert into public.circle_record_counts (circle_id, slot, n)
  select circle_id, public.record_count_slot(rid), count(*) from public.records group by 1, 2
  on conflict (circle_id, slot) do update set n = excluded.n;
