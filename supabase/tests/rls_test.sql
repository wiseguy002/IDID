-- Run after auth_stub.sql and the migration. Fails loudly on any violated expectation.
\set ON_ERROR_STOP on
insert into auth.users values
  ('00000000-0000-0000-0000-00000000000a', 'alice@example.test'),
  ('00000000-0000-0000-0000-00000000000b', 'bob@example.test'),
  ('00000000-0000-0000-0000-00000000000c', 'carol@example.test');

create function pg_temp.as_user(u text) returns void language plpgsql as $$
begin perform set_config('role', 'authenticated', false); perform set_config('request.jwt.claim.sub', u, false); end $$;
create function pg_temp.expect_error(q text, label text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then raise notice 'ok (blocked): %', label; return; end;
  raise exception 'EXPECTED FAILURE BUT SUCCEEDED: %', label;
end $$;
create function pg_temp.expect(cond boolean, label text) returns void language plpgsql as $$
begin if cond then raise notice 'ok: %', label; else raise exception 'FAILED: %', label; end if; end $$;
-- Refused because a limit is reached.
create function pg_temp.expect_limit(q text, label text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then
    if sqlerrm ~ 'limit reached' then raise notice 'ok (limit): %', label; return; end if;
    raise exception 'REFUSED FOR ANOTHER REASON (%): %', sqlerrm, label;
  end;
  raise exception 'EXPECTED FAILURE BUT SUCCEEDED: %', label;
end $$;
-- Refused, without saying whether anyone is at a limit.
create function pg_temp.expect_quiet_refusal(q text, label text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then
    if sqlerrm ~ 'limit reached' then raise exception 'LIMIT SHOWN TO SOMEONE NOT ALLOWED: %', label; end if;
    raise notice 'ok (blocked quietly): %', label; return;
  end;
  raise exception 'EXPECTED FAILURE BUT SUCCEEDED: %', label;
end $$;

-- Alice: profile + circle + a record
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
insert into public.profiles (id, public_key, wrapped_private_key, key_salt, sealed_personal_key)
  values (auth.uid(), '{"kty":"EC"}', 'v1.x.y', 'salt', 's1.x.y');
select public.create_circle('s1.alice-key') as cid \gset
select pg_temp.expect((select count(*) = 1 from public.circles), 'alice sees her circle');
select pg_temp.expect((select role = 'owner' from public.circle_members where user_id = auth.uid()), 'alice is owner');
insert into public.records (circle_id, rid, ct) values (:'cid', 'rid-0000000000000001', 'v1.iv.ct');
select seq as seq1 from public.records where rid = 'rid-0000000000000001' \gset
update public.records set ct = 'v1.iv.ct2' where rid = 'rid-0000000000000001';
select pg_temp.expect((select seq > :seq1 from public.records where rid = 'rid-0000000000000001'), 'update bumps seq');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct, updated_by) values (%L, 'rid-0000000000000002', 'x', '00000000-0000-0000-0000-00000000000b')$q$, :'cid'), 'cannot write as someone else');
insert into public.invites (circle_id, wrapped_circle_key) values (:'cid', 'v1.wrapped') returning id as inv \gset
insert into public.invites (circle_id, wrapped_circle_key) values (:'cid', 'v1.wrapped') returning id as expired \gset
reset role;
update public.invites set expires_at = now() - interval '1 minute' where id = :'expired';
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key, expires_at) values (%L, 'x', now() + interval '90 days')$q$, :'cid'), 'invite lifetime capped');

-- Bob: outsider
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
select pg_temp.expect((select count(*) = 0 from public.circles), 'outsider sees no circles');
select pg_temp.expect((select count(*) = 0 from public.records), 'outsider sees no records');
select pg_temp.expect((select count(*) = 0 from public.circle_members), 'outsider sees no members');
select pg_temp.expect((select count(*) = 0 from public.profiles), 'cannot read others profiles');
select pg_temp.expect((select count(*) = 0 from public.invites), 'outsider cannot list invites');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, 'rid-0000000000000003', 'x')$q$, :'cid'), 'outsider cannot write records');
select pg_temp.expect_error(format($q$insert into public.circle_members (circle_id, user_id, sealed_circle_key) values (%L, auth.uid(), 'x')$q$, :'cid'), 'cannot add self to circle directly');
update public.records set ct = 'vandal' where circle_id = :'cid';
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect((select ct = 'v1.iv.ct2' from public.records where rid = 'rid-0000000000000001'), 'outsider update had no effect');

-- Bob joins with the invite
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
select pg_temp.expect((select count(*) = 1 from public.get_invite(:'inv')), 'invitee can look up invite');
select pg_temp.expect((select count(*) = 0 from public.get_invite(:'expired')), 'expired invite hidden');
select pg_temp.expect_error(format($q$select public.accept_invite(%L, 's1.bob')$q$, :'expired'), 'expired invite rejected');
select public.accept_invite(:'inv', 's1.bob-key');
select pg_temp.expect((select count(*) = 1 from public.records), 'member reads records');
select pg_temp.expect((select count(*) = 2 from public.circle_members), 'member sees members');
delete from public.circles where id = :'cid';
select pg_temp.expect((select count(*) = 1 from public.circles), 'circle still there');

-- Carol cannot reuse the invite
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect_error(format($q$select public.accept_invite(%L, 's1.carol')$q$, :'inv'), 'used invite rejected');

-- Reminders
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'observation', now(), 'obs-1');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'appointment', now(), 'ap-1')$q$, 'cannot schedule appointment reminders for others');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000c', 'observation', now(), 'obs-2')$q$, 'cannot notify people outside your circles');
insert into public.reminders (user_id, kind, fire_at, tag, minutes_before) values (auth.uid(), 'appointment', now() + interval '1 day', 'ap-own', 60);
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect((select count(*) = 0 from public.reminders), 'cannot see others reminders');

-- ---------- Check on me & medication reminders ----------
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'checkon', now(), 'checkon-1');
insert into public.reminders (user_id, kind, fire_at, tag) values (auth.uid(), 'med', now() + interval '1 hour', 'med-1');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'med', now(), 'med-x')$q$, 'cannot set medication reminders for others');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000c', 'checkon', now(), 'checkon-x')$q$, 'cannot ask people outside your circles to check on you');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values (auth.uid(), 'nonsense', now(), 'z')$q$, 'unknown reminder kinds rejected');

-- Owner removes member; removed member loses access
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
delete from public.circle_members where user_id = '00000000-0000-0000-0000-00000000000b';
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'checkon', now(), 'checkon-after')$q$, 'removed member can no longer send check-on alerts');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
select pg_temp.expect((select count(*) = 0 from public.records), 'removed member loses access');

-- ---------- Kind notes ----------
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect((select public.send_kindness(3, 'sun') = false), 'no recipients yet: nothing sent');
insert into public.kindness_optin (receive) values (true);
select pg_temp.expect((select public.send_kindness(3, 'sun') = false), 'cannot send to yourself');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
insert into public.kindness_optin (receive) values (true);
select pg_temp.expect((select public.send_kindness(7, 'flower')), 'carol sends a kind note');
select pg_temp.expect((select public.send_kindness(8, 'star') = false), 'not the same person twice in a week');
select pg_temp.expect_error($q$select public.send_kindness(500, 'sun')$q$, 'only curated messages');
select pg_temp.expect_error($q$select public.send_kindness(1, 'skull')$q$, 'only curated icons');
select pg_temp.expect((select count(*) = 0 from public.reminders where kind = 'kindness'), 'sender cannot see who received their kind note');
delete from public.reminders where kind = 'kindness';
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect((select count(*) = 1 from public.kind_notes), 'alice received one note');
select pg_temp.expect((select message_id = 7 from public.kind_notes), 'alice reads the message');
select pg_temp.expect_error('select sender_id from public.kind_notes', 'recipient cannot see the sender');
select pg_temp.expect_error('select * from public.kind_notes', 'recipient cannot select all columns');
select pg_temp.expect((select not has_table_privilege('authenticated', 'public.kind_notes', 'select')), 'no table-wide read on kind notes, only the safe columns');
update public.kind_notes set read_at = now();
select pg_temp.expect_error($q$update public.kind_notes set message_id = 1$q$, 'recipient cannot change the note');
select pg_temp.expect((select count(*) = 1 from public.reminders where kind = 'kindness'), 'push queued for recipient (and the sender could not cancel it)');
select pg_temp.expect_error($q$insert into public.kind_notes (recipient_id, message_id, icon) values ('00000000-0000-0000-0000-00000000000c', 1, 'sun')$q$, 'no direct inserts');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect((select count(*) = 0 from public.kind_notes), 'sender cannot read sent notes');
update public.kindness_optin set receive = false;
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect((select public.send_kindness(2, 'leaf') = false), 'opted-out people receive nothing');

-- ---------- Feature requests ----------
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
insert into public.feedback (kind, title, details, app_version) values ('feature', 'Sleep tracking', 'Would help me', '0.7.0') returning id as fb \gset
select pg_temp.expect_error($q$insert into public.feedback (kind, title, status) values ('idea', 'Sneaky', 'done')$q$, 'cannot set own status');
select pg_temp.expect_error($q$insert into public.feedback (kind, title, created_by) values ('idea', 'Spoof', '00000000-0000-0000-0000-00000000000a')$q$, 'cannot submit as someone else');
select pg_temp.expect_error($q$insert into public.feedback (kind, title) values ('idea', 'x')$q$, 'title too short');
update public.feedback set status = 'done';
select pg_temp.expect((select status = 'new' from public.feedback where id = :'fb'), 'submitter cannot change status');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect((select count(*) = 0 from public.feedback), 'others cannot read requests');
select pg_temp.expect((select not public.is_app_admin()), 'carol is not an admin');
reset role;
insert into public.app_admins values ('00000000-0000-0000-0000-00000000000c');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect((select public.is_app_admin()), 'carol is now an admin');
select pg_temp.expect((select count(*) = 1 from public.feedback), 'admin sees all requests');
update public.feedback set status = 'planned', admin_note = 'Great idea, planned for 0.8' where id = :'fb';
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
select pg_temp.expect((select status = 'planned' and admin_note like 'Great%' from public.feedback where id = :'fb'), 'submitter sees the reply');
select pg_temp.expect_error('select * from public.app_admins', 'admin list is private');

-- ---------- Deleting an account ----------
-- Records someone last edited stay in the circle when their account is deleted (by an admin, so no signed-in user).
reset role; select set_config('request.jwt.claim.sub', '', false);
insert into auth.users values ('00000000-0000-0000-0000-00000000000d', 'dee@example.test');
insert into public.records (circle_id, rid, ct, updated_by) values (:'cid', 'rid-dee-0000000000001', 'v1.ciphertext', '00000000-0000-0000-0000-00000000000d');
delete from auth.users where id = '00000000-0000-0000-0000-00000000000d';
select pg_temp.expect((select updated_by is null from public.records where rid = 'rid-dee-0000000000001'), 'deleting an account keeps records it edited');

-- ---------- Per-person access: view-only members ----------
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
insert into public.invites (circle_id, wrapped_circle_key, role) values (:'cid', 'v1.wrapped', 'viewer') returning id as vinv \gset
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select public.accept_invite(:'vinv', 's1.carol-key');
select pg_temp.expect((select role = 'viewer' from public.circle_members where user_id = auth.uid() and circle_id = :'cid'), 'view-only invite makes a viewer');
select pg_temp.expect((select count(*) >= 1 from public.records where circle_id = :'cid'), 'viewer can read records');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, 'rid-viewer-000000001', 'x')$q$, :'cid'), 'viewer cannot add records');
update public.records set ct = 'viewer-edit' where circle_id = :'cid';
select pg_temp.expect((select count(*) = 0 from public.records where ct = 'viewer-edit'), 'viewer cannot change records');
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key) values (%L, 'x')$q$, :'cid'), 'viewer cannot invite');
select pg_temp.expect_error($q$update public.circle_members set role = 'member' where user_id = auth.uid()$q$, 'viewer cannot promote themselves');
select pg_temp.expect_error(format($q$select public.set_member_role(%L, auth.uid(), 'member')$q$, :'cid'), 'only the owner changes access');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'checkon', now(), 'checkon-viewer')$q$, 'viewer cannot send check-on alerts');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'observation', now(), 'obs-viewer')$q$, 'viewer cannot send observation requests');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select public.set_member_role(:'cid', '00000000-0000-0000-0000-00000000000c', 'member');
select pg_temp.expect_error(format($q$select public.set_member_role(%L, auth.uid(), 'viewer')$q$, :'cid'), 'owner role cannot be changed');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
insert into public.records (circle_id, rid, ct) values (:'cid', 'rid-carol-0000000001', 'v1.carol');
select pg_temp.expect((select count(*) = 1 from public.records where rid = 'rid-carol-0000000001'), 'after the owner allows it, carol can add');
insert into public.reminders (user_id, kind, fire_at, tag) values ('00000000-0000-0000-0000-00000000000a', 'checkon', now(), 'checkon-member');
select pg_temp.expect((select count(*) = 1 from public.reminders where tag = 'checkon-member'), 'a member can send check-on alerts');
-- Unused invites: only whoever made one, or the owner, can cancel it.
insert into public.invites (circle_id, wrapped_circle_key) values (:'cid', 'v1.carol-made') returning id as cinv \gset
insert into public.invites (circle_id, wrapped_circle_key) values (:'cid', 'v1.carol-made-2') returning id as cinv2 \gset
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
insert into public.invites (circle_id, wrapped_circle_key) values (:'cid', 'v1.alice-made') returning id as ainv \gset
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
delete from public.invites where id = :'ainv';
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect((select count(*) = 1 from public.invites where id = :'ainv'), 'a member cannot cancel someone else''s invite');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
delete from public.invites where id = :'cinv';
select pg_temp.expect((select count(*) = 0 from public.invites where id = :'cinv'), 'a member can cancel their own invite');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
delete from public.invites where id = :'cinv2';
select pg_temp.expect((select count(*) = 0 from public.invites where id = :'cinv2'), 'the owner can cancel any invite in the circle');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key, role) values (%L, 'x', 'viewer')$q$, :'cid'), 'only the owner makes view-only invites');

-- ---------- Handing the circle to someone else ----------
-- Carol is a member of Alice's circle by now (made a member above).
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect_error(format($q$select public.transfer_ownership(%L, auth.uid())$q$, :'cid'), 'a member cannot take the circle');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect_error(format($q$select public.transfer_ownership(%L, '00000000-0000-0000-0000-00000000000d')$q$, :'cid'), 'cannot hand it to someone outside the circle');
select pg_temp.expect_error(format($q$select public.transfer_ownership(%L, auth.uid())$q$, :'cid'), 'cannot hand it to yourself');
select public.transfer_ownership(:'cid', '00000000-0000-0000-0000-00000000000c');
select pg_temp.expect((select role = 'member' from public.circle_members where circle_id = :'cid' and user_id = auth.uid()), 'previous owner stays as a member');
select pg_temp.expect((select count(*) = 1 from public.records where circle_id = :'cid' and rid = 'rid-0000000000000001'), 'previous owner can still read');
select pg_temp.expect_error(format($q$select public.set_member_role(%L, '00000000-0000-0000-0000-00000000000c', 'viewer')$q$, :'cid'), 'previous owner can no longer change access');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect((select role = 'owner' from public.circle_members where circle_id = :'cid' and user_id = auth.uid()), 'new owner is the owner');
select pg_temp.expect((select count(*) = 1 from public.circle_members where circle_id = :'cid' and role = 'owner'), 'exactly one owner');
select pg_temp.expect((select created_by = auth.uid() from public.circles where id = :'cid'), 'the circle belongs to the new owner');
select public.set_member_role(:'cid', '00000000-0000-0000-0000-00000000000a', 'viewer');
select pg_temp.expect((select role = 'viewer' from public.circle_members where circle_id = :'cid' and user_id = '00000000-0000-0000-0000-00000000000a'), 'new owner manages access');
select public.set_member_role(:'cid', '00000000-0000-0000-0000-00000000000a', 'member');
select public.transfer_ownership(:'cid', '00000000-0000-0000-0000-00000000000a');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');

-- ---------- Care team shares ----------
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
insert into public.care_shares (ct) values ('') returning id as cs \gset
update public.care_shares set ct = 'v1.iv.summary' where id = :'cs';
select pg_temp.expect((select ct = 'v1.iv.summary' and views = 0 from public.care_shares where id = :'cs'), 'owner reads and updates own share');
select pg_temp.expect_error($q$update public.care_shares set views = 99$q$, 'owner cannot fake view counts');
select pg_temp.expect_error($q$insert into public.care_shares (ct, owner_id) values ('x', '00000000-0000-0000-0000-00000000000b')$q$, 'cannot create a share for someone else');
insert into public.care_shares (ct, expires_at) values ('v1.old', now() - interval '1 day') returning id as cs_old \gset
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
select pg_temp.expect((select count(*) = 0 from public.care_shares), 'others cannot see shares');
update public.care_shares set ct = 'hijack';
delete from public.care_shares;
select pg_temp.as_user('00000000-0000-0000-0000-00000000000a');
select pg_temp.expect((select count(*) = 2 and bool_and(ct <> 'hijack') from public.care_shares), 'others cannot change or delete shares');

-- Anonymous
reset role; select set_config('request.jwt.claim.sub', '', false); set role anon;
select pg_temp.expect_error('select * from public.records', 'anon cannot read records');
select pg_temp.expect_error($q$select public.get_invite(gen_random_uuid())$q$, 'anon cannot call functions');
select pg_temp.expect_error($q$select public.send_kindness(1, 'sun')$q$, 'anon cannot send kind notes');
select pg_temp.expect_error(format($q$select public.is_circle_writer(%L)$q$, :'cid'), 'anon cannot call membership helpers');
select pg_temp.expect_error('select * from public.feedback', 'anon cannot read requests');
select pg_temp.expect_error('select * from public.care_shares', 'anon cannot list care shares');
select pg_temp.expect((select ct = 'v1.iv.summary' from public.get_care_share(:'cs')), 'a care link opens its summary');
select pg_temp.expect((select count(*) = 0 from public.get_care_share(:'cs_old')), 'expired care links show nothing');
select pg_temp.expect((select count(*) = 0 from public.get_care_share(gen_random_uuid())), 'unknown care links show nothing');
reset role;
select pg_temp.expect((select views = 1 and last_viewed_at is not null from public.care_shares where id = :'cs'), 'opening a link is counted');
delete from public.care_shares where id = :'cs';
set role anon;
select pg_temp.expect((select count(*) = 0 from public.get_care_share(:'cs')), 'removed care links stop working');
reset role;

-- ---------- Anonymous feature counts ----------
set role anon;
select pg_temp.expect((select public.add_feature_counts('2026-W46', '{"front": 3, "missed": 1}')), 'anyone can add a weekly tally, signed in or not');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000b');
select pg_temp.expect((select public.add_feature_counts('2026-W46', '{"front": 900, "voice": 0}')), 'signed-in people can add a tally too');
select pg_temp.expect_error($q$select public.add_feature_counts('2026-W46', '{"Bad Name!": 1}')$q$, 'feature names are limited to a safe pattern');
select pg_temp.expect_error($q$select public.add_feature_counts('2026-W46', '{"front": "hello"}')$q$, 'values must be numbers');
select pg_temp.expect_error($q$select public.add_feature_counts('last week', '{"front": 1}')$q$, 'week must look like 2026-W46');
select pg_temp.expect_error($q$select public.add_feature_counts('2026-W46', '["front"]')$q$, 'counts must be an object');
select pg_temp.expect((select count(*) = 0 from public.feature_counts), 'ordinary people cannot read the totals');
select pg_temp.expect_error($q$insert into public.feature_counts values ('2026-W46', 'front', 5, 5)$q$, 'nobody can write totals directly');
select pg_temp.expect_error($q$update public.feature_count_reports set reports = 99$q$, 'nobody can change report counts');
select pg_temp.as_user('00000000-0000-0000-0000-00000000000c');
select pg_temp.expect((select uses = 203 and people = 2 from public.feature_counts where week = '2026-W46' and feature = 'front'), 'admins see totals; each person capped at 200');
select pg_temp.expect((select count(*) = 0 from public.feature_counts where feature = 'voice'), 'zero counts are not stored');
select pg_temp.expect((select reports = 2 from public.feature_count_reports where week = '2026-W46'), 'admins see how many people shared');
reset role;
select pg_temp.expect((select count(*) = 0 from information_schema.columns where table_schema = 'public' and table_name in ('feature_counts', 'feature_count_reports') and column_name ~ 'user|device|ip|created|at$'), 'no column could identify a person or a moment');

-- ---------- Circle key rotation ----------
reset role;
insert into public.profiles (id, public_key, wrapped_private_key, key_salt, sealed_personal_key)
  select m.user_id, '{"kty":"EC","who":"member"}', 'v1.x.y', 'salt', 's1.x.y' from public.circle_members m
  where m.circle_id = :'cid' on conflict (id) do nothing;
select user_id as other from public.circle_members where circle_id = :'cid' and role <> 'owner' limit 1 \gset
select user_id as owner from public.circle_members where circle_id = :'cid' and role = 'owner' \gset
select jsonb_object_agg(user_id::text, 's1.rotated-' || user_id::text) as sealed from public.circle_members where circle_id = :'cid' \gset
select pg_temp.as_user(:'owner');
select pg_temp.expect((select count(*) = (select count(*) from public.circle_members where circle_id = :'cid') from public.circle_public_keys(:'cid')), 'members can list the circle''s public keys');
insert into public.invites (circle_id, wrapped_circle_key) values (:'cid', 'v1.old-key') returning id as pending \gset
select pg_temp.expect_error(format($q$select public.rotate_circle_key(%L, %L::jsonb - %L, 'k:ring')$q$, :'cid', :'sealed', :'other'), 'every member must get the new key');
select pg_temp.expect_error(format($q$select public.rotate_circle_key(%L, %L::jsonb || '{"00000000-0000-0000-0000-0000000000ff":"s1.x"}', 'k:ring')$q$, :'cid', :'sealed'), 'no keys for people outside the circle');
select pg_temp.expect_error(format($q$select public.rotate_circle_key(%L, %L::jsonb, 'c:not-a-keyring')$q$, :'cid', :'sealed'), 'the keyring must look like one');
select pg_temp.expect((select count(*) = 0 from public.records where circle_id = :'cid' and rid = 'keyring-circle-v1'), 'a refused key change saves nothing');
select pg_temp.as_user(:'other');
select pg_temp.expect_error(format($q$select public.rotate_circle_key(%L, %L::jsonb, 'k:ring')$q$, :'cid', :'sealed'), 'only the owner can change the circle key');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000ee');
select pg_temp.expect((select count(*) = 0 from public.circle_public_keys(:'cid')), 'outsiders cannot list public keys');
select pg_temp.as_user(:'owner');
select public.rotate_circle_key(:'cid', :'sealed'::jsonb, 'k:ring-v2') as rotated \gset
select pg_temp.expect((select bool_and(sealed_circle_key = 's1.rotated-' || user_id::text) from public.circle_members where circle_id = :'cid'), 'every member has the new key');
select pg_temp.expect((select count(*) = 0 from public.invites where id = :'pending'), 'unused invites with the old key are cancelled');
select pg_temp.expect((:'rotated'::jsonb ->> 'cancelled')::int >= 1, 'the owner is told how many invites were cancelled');
select pg_temp.expect((select ct = 'k:ring-v2' and seq = (:'rotated'::jsonb ->> 'seq')::bigint from public.records where circle_id = :'cid' and rid = 'keyring-circle-v1'), 'the keyring is saved with the new key');
update public.records set ct = 'k:forged' where circle_id = :'cid' and rid = 'keyring-circle-v1';
select pg_temp.as_user(:'other');
update public.records set ct = 'k:forged' where circle_id = :'cid' and rid = 'keyring-circle-v1';
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, 'keyring-circle-v1', 'k:forged') on conflict (circle_id, rid) do update set ct = excluded.ct$q$, :'cid'), 'members cannot overwrite the keyring');
reset role;
select pg_temp.expect((select ct = 'k:ring-v2' from public.records where circle_id = :'cid' and rid = 'keyring-circle-v1'), 'only rotate_circle_key can change the keyring, not the owner or members directly');
reset role;

-- ---------- Fixes from the 28 November 2026 review ----------
reset role; select set_config('request.jwt.claim.sub', '', false);
insert into auth.users values ('00000000-0000-0000-0000-0000000000d1', 'd1@example.test'), ('00000000-0000-0000-0000-0000000000d2', 'd2@example.test');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d1');
select public.create_circle('s1.d1') as dcid \gset
insert into public.invites (circle_id, wrapped_circle_key, role) values (:'dcid', 'v1.w', 'viewer') returning id as dv \gset
insert into public.invites (circle_id, wrapped_circle_key) values (:'dcid', 'v1.w') returning id as spare \gset
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d2');
select public.accept_invite(:'dv', 's1.d2');
delete from public.circle_members where circle_id = :'dcid' and user_id = auth.uid();
select pg_temp.expect_error(format($q$select public.accept_invite(%L, 's1.d2')$q$, :'spare'), 'a view-only person cannot leave and come back as a writer with an unused invite');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d1');
insert into public.invites (circle_id, wrapped_circle_key) values (:'dcid', 'v1.w') returning id as m1 \gset
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d2');
select public.accept_invite(:'m1', 's1.d2');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000d1');
insert into public.invites (circle_id, wrapped_circle_key) values (:'dcid', 'v1.w') returning id as spare2 \gset
select public.set_member_role(:'dcid', '00000000-0000-0000-0000-0000000000d2', 'viewer');
select pg_temp.expect((select count(*) = 0 from public.invites where id = :'spare2'), 'making someone view only cancels unused invites');
insert into public.records (circle_id, rid, ct, seq) values (:'dcid', 'rid-00000000000000d1', 'x', 9000000000000);
select pg_temp.expect((select seq < 9000000000000 from public.records where rid = 'rid-00000000000000d1'), 'the server numbers new records itself');
insert into public.feedback (kind, title, created_at) values ('idea', 'backdated', now() - interval '3 days');
select pg_temp.expect((select created_at > now() - interval '1 minute' from public.feedback where title = 'backdated'), 'requests cannot be backdated past the daily limit');
reset role;

-- ---------- Private slots ----------
-- e1 owns the circle; e2 and e4 can add; e5 can only view.
reset role; select set_config('request.jwt.claim.sub', '', false);
insert into auth.users select ('00000000-0000-0000-0000-0000000000' || u)::uuid, u || '@example.test'
  from unnest(array['e1', 'e2', 'e4', 'e5']) u;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select public.create_circle('s1.e1') as pcid \gset
select public.create_circle('s1.e1-second') as pcid2 \gset
reset role;
insert into public.circle_members (circle_id, user_id, role, sealed_circle_key) values
  (:'pcid', '00000000-0000-0000-0000-0000000000e2', 'member', 's1'),
  (:'pcid', '00000000-0000-0000-0000-0000000000e4', 'member', 's1'),
  (:'pcid', '00000000-0000-0000-0000-0000000000e5', 'viewer', 's1');
\set e2 '00000000-0000-0000-0000-0000000000e2'
\set slot 'p-00000000-0000-0000-0000-0000000000e2-0123456789012345678901234567890123456789'
\set slot2 'p-00000000-0000-0000-0000-0000000000e2-9999999999999999999999999999999999999999'
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e4');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'p:%s:x')$q$, :'pcid', :'slot', :'e2'), 'only its account can create a private slot');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'p:%s:x')$q$, :'pcid', :'slot', :'e2'), 'only its account can create a private slot (not even the circle owner)');
select pg_temp.as_user(:'e2');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'c:x')$q$, :'pcid', :'slot'), 'slot content must carry the same account');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'p:00000000-0000-0000-0000-0000000000e4:x')$q$, :'pcid', :'slot'), 'slot content must carry the same account (not another one)');
insert into public.records (circle_id, rid, ct) values (:'pcid', :'slot', 'p:' || :'e2' || ':v1');
insert into public.records (circle_id, rid, ct) values (:'pcid', :'slot', 'p:' || :'e2' || ':v2') on conflict (circle_id, rid) do update set ct = excluded.ct;
select pg_temp.expect((select ct = 'p:' || :'e2' || ':v2' from public.records where rid = :'slot'), 'an account can create and change its own slot');
select pg_temp.expect_error(format($q$update public.records set ct = 'c:x' where rid = %L$q$, :'slot'), 'slot content must carry the same account (on change)');
insert into public.records (circle_id, rid, ct) values (:'pcid', 'rid-shared-00000000e2', 'c:shared');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select pg_temp.expect_error(format($q$update public.records set ct = 'c:vandal' where rid = %L$q$, :'slot'), 'only its account can change or move a slot (content)');
select pg_temp.expect_error(format($q$update public.records set ct = 'p:%s:vandal' where rid = %L$q$, :'e2', :'slot'), 'only its account can change or move a slot (forged content)');
select pg_temp.expect_error(format($q$update public.records set rid = 'rid-moved-000000000e1' where rid = %L$q$, :'slot'), 'only its account can change or move a slot (rid)');
select pg_temp.expect_error(format($q$update public.records set circle_id = %L where rid = %L$q$, :'pcid2', :'slot'), 'only its account can change or move a slot (circle)');
select pg_temp.expect_error(format($q$update public.records set rid = %L where rid = 'rid-shared-00000000e2'$q$, :'slot2'), 'nobody can move a row into someone else''s slot');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'p:%s:x') on conflict (circle_id, rid) do update set ct = excluded.ct$q$, :'pcid', :'slot', :'e2'), 'only its account can change or move a slot (upsert)');
select seq as slot_seq from public.records where rid = :'slot' \gset
select pg_temp.expect_error(format($q$update public.records set updated_by = auth.uid() where rid = %L$q$, :'slot'), 'nobody else can touch a slot row (circle owner, who last changed it)');
select pg_temp.expect_error(format($q$update public.records set ct = ct where rid = %L$q$, :'slot'), 'nobody else can touch a slot row (circle owner, nothing changed)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e4');
select pg_temp.expect_error(format($q$update public.records set seq = 1 where rid = %L$q$, :'slot'), 'nobody else can touch a slot row (another writer, change number)');
select pg_temp.expect_error(format($q$update public.records set updated_by = null where rid = %L$q$, :'slot'), 'nobody else can touch a slot row (another writer, clearing who changed it)');
select pg_temp.expect((select seq = :slot_seq and updated_by = :'e2' from public.records where rid = :'slot'), 'a refused touch changes nothing');
reset role;
select jsonb_object_agg(user_id::text, 's1.slots') as psealed from public.circle_members where circle_id = :'pcid' \gset
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select public.rotate_circle_key(:'pcid', :'psealed'::jsonb, 'k:slots');
select pg_temp.expect((select seq = :slot_seq from public.records where rid = :'slot'), 'a key change works with slot rows and leaves them alone');
-- An account deleted while someone else's sign-in is set on the connection.
reset role;
delete from auth.users where id = :'e2';
select pg_temp.expect((select ct = 'p:' || :'e2' || ':v2' and updated_by is distinct from :'e2' from public.records where rid = :'slot'), 'account deletion still works with slot rows while another sign-in is set');
-- And with nobody signed in.
select set_config('request.jwt.claim.sub', '', false);
insert into auth.users values ('00000000-0000-0000-0000-0000000000e7', 'e7@example.test');
\set slot7 'p-00000000-0000-0000-0000-0000000000e7-0123456789012345678901234567890123456789'
insert into public.circle_members (circle_id, user_id, role, sealed_circle_key) values (:'pcid', '00000000-0000-0000-0000-0000000000e7', 'member', 's1');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e7');
insert into public.records (circle_id, rid, ct) values (:'pcid', :'slot7', 'p:00000000-0000-0000-0000-0000000000e7:v1');
reset role; select set_config('request.jwt.claim.sub', '', false);
delete from auth.users where id = '00000000-0000-0000-0000-0000000000e7';
select pg_temp.expect((select updated_by is null from public.records where rid = :'slot7'), 'account deletion still works with slot rows');

-- ---------- Who last wrote a record: may be cleared ("disowned"), never forged ----------
\set e1 '00000000-0000-0000-0000-0000000000e1'
\set e4 '00000000-0000-0000-0000-0000000000e4'
select pg_temp.as_user(:'e4');
insert into public.records (circle_id, rid, ct) values (:'pcid', 'rid-disown-0000000001', 'c:by-e4');
select pg_temp.as_user(:'e1');
-- What the app does when re-saving someone else's row with a new key.
select pg_temp.expect((select array_agg(x) = array['rid-disown-0000000001'] from public.disown_records(:'pcid', jsonb_build_array(jsonb_build_object('rid', 'rid-disown-0000000001', 'ct', 'c:rekeyed'), jsonb_build_object('rid', 'rid-disown-0000000009', 'ct', 'c:new'))) x), 'disowning returns only rows it re-saved');
select pg_temp.expect((select ct = 'c:rekeyed' and updated_by is null from public.records where rid = 'rid-disown-0000000001'), 'a write can disown a row it re-saves');
select pg_temp.expect((select count(*) = 0 from public.records where rid = 'rid-disown-0000000009'), 'disowning never creates a row');
select pg_temp.expect((select count(*) = 1 from public.disown_records(:'pcid', jsonb_build_array(jsonb_build_object('rid', 'rid-disown-0000000001', 'ct', 'c:rekeyed2')))), 'a disowned row can be re-saved again');
select pg_temp.expect((select ct = 'c:rekeyed2' and updated_by is null from public.records where rid = 'rid-disown-0000000001'), 'a disowned row stays disowned when re-saved again');
update public.records set ct = 'c:by-e1' where rid = 'rid-disown-0000000001';
select pg_temp.expect((select updated_by = :'e1' from public.records where rid = 'rid-disown-0000000001'), 'a normal write to a disowned row is the writer''s');
update public.records set ct = 'c:forged', updated_by = :'e4' where rid = 'rid-disown-0000000001';
select pg_temp.expect((select updated_by = :'e1' from public.records where rid = 'rid-disown-0000000001'), 'nobody can put another account''s id on a row');
update public.records set ct = 'c:cleared', updated_by = null where rid = 'rid-disown-0000000001';
select pg_temp.expect((select updated_by is null from public.records where rid = 'rid-disown-0000000001'), 'clearing who wrote a row keeps it cleared');
select pg_temp.as_user(:'e4');
update public.records set ct = 'c:by-e4-again' where rid = 'rid-disown-0000000001';
select pg_temp.expect((select updated_by = :'e4' from public.records where rid = 'rid-disown-0000000001'), 'a later normal write re-attributes it');
-- Only the circle's owner may clear it. Any other writer's write carries that writer's own id, whatever it asks for.
update public.records set ct = 'c:e4-null', updated_by = null where rid = 'rid-disown-0000000001';
select pg_temp.expect((select ct = 'c:e4-null' and updated_by = :'e4' from public.records where rid = 'rid-disown-0000000001'), 'a writer who is not the owner cannot clear who wrote a row');
select pg_temp.expect((select count(*) = 0 from public.disown_records(:'pcid', '[{"rid":"rid-disown-0000000001","ct":"c:e4-disown"}]')), 'a writer who is not the owner re-saves nothing through disown_records');
select pg_temp.expect((select ct = 'c:e4-null' and updated_by = :'e4' from public.records where rid = 'rid-disown-0000000001'), 'a refused disown changes nothing');
-- Even with the switch that disown_records uses set by hand, a non-owner's write is its own.
select set_config('idid.disown', 'on', false);
update public.records set ct = 'c:e4-switch' where rid = 'rid-disown-0000000001';
select pg_temp.expect((select ct = 'c:e4-switch' and updated_by = :'e4' from public.records where rid = 'rid-disown-0000000001'), 'setting the disown switch by hand does nothing for a non-owner');
select set_config('idid.disown', '', false);
update public.records set updated_by = :'e1' where rid = 'rid-disown-0000000001';
select pg_temp.expect((select updated_by = :'e4' from public.records where rid = 'rid-disown-0000000001'), 'a non-owner cannot put the owner''s id on a row');
-- A row the owner wrote: a non-owner can neither clear nor keep the owner's name while changing it.
select pg_temp.as_user(:'e1');
update public.records set ct = 'c:owner-wrote' where rid = 'rid-disown-0000000001';
select pg_temp.as_user(:'e4');
update public.records set updated_by = null where rid = 'rid-disown-0000000001';
select pg_temp.expect((select updated_by = :'e4' from public.records where rid = 'rid-disown-0000000001'), 'a non-owner clearing another account''s row gets its own id on it');
insert into public.records (circle_id, rid, ct) values (:'pcid', 'rid-disown-0000000001', 'c:e4-upsert') on conflict (circle_id, rid) do update set ct = excluded.ct;
select pg_temp.expect((select ct = 'c:e4-upsert' and updated_by = :'e4' from public.records where rid = 'rid-disown-0000000001'), 'the app''s normal save still works and is the writer''s');
-- The owner can still disown it afterwards, and clear it directly.
select pg_temp.as_user(:'e1');
select pg_temp.expect((select count(*) = 1 from public.disown_records(:'pcid', '[{"rid":"rid-disown-0000000001","ct":"c:owner-disowned"}]')), 'the owner re-saves through disown_records');
select pg_temp.expect((select ct = 'c:owner-disowned' and updated_by is null from public.records where rid = 'rid-disown-0000000001'), 'the owner''s disown clears who wrote it');
update public.records set ct = 'c:owner-again' where rid = 'rid-disown-0000000001';
update public.records set updated_by = null where rid = 'rid-disown-0000000001';
select pg_temp.expect((select updated_by is null from public.records where rid = 'rid-disown-0000000001'), 'the owner can clear who wrote a row directly');
select pg_temp.expect_error(format($q$select public.disown_records(%L, jsonb_build_array(jsonb_build_object('rid', %L, 'ct', 'c:x')))$q$, :'pcid', :'slot'), 'not even the owner can disown someone else''s slot row');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e5');
select pg_temp.expect((select count(*) = 0 from public.disown_records(:'pcid', '[{"rid":"rid-disown-0000000001","ct":"c:viewer"}]')), 'a view-only member cannot re-save rows');
select pg_temp.as_user(:'e4');
select pg_temp.expect((select count(*) = 0 from public.disown_records(:'pcid', jsonb_build_array(jsonb_build_object('rid', :'slot', 'ct', 'c:x')))), 'a non-owner disowning someone else''s slot row changes nothing');
select pg_temp.expect((select ct = 'p:' || :'e2' || ':v2' from public.records where rid = :'slot'), 'that slot row is untouched');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct, updated_by) values (%L, 'rid-disown-0000000003', 'c:x', null)$q$, :'pcid'), 'a new row cannot be written as nobody');
-- Deleting an account still clears its name from rows it wrote, also while a non-owner is the one signed in.
reset role; select set_config('request.jwt.claim.sub', '', false);
insert into auth.users values ('00000000-0000-0000-0000-0000000000e8', 'e8@example.test');
insert into public.circle_members (circle_id, user_id, role, sealed_circle_key) values (:'pcid', '00000000-0000-0000-0000-0000000000e8', 'member', 's1');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e8');
insert into public.records (circle_id, rid, ct) values (:'pcid', 'rid-disown-00000000e8', 'c:by-e8');
select pg_temp.as_user(:'e4');
reset role;
delete from auth.users where id = '00000000-0000-0000-0000-0000000000e8';
select pg_temp.expect((select ct = 'c:by-e8' and updated_by is null from public.records where rid = 'rid-disown-00000000e8'), 'account deletion clears who wrote a row while a non-owner is signed in');
select pg_temp.as_user(:'e4');

-- ---------- Who can list invites ----------
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e4');
insert into public.invites (circle_id, wrapped_circle_key, hint_match) values (:'pcid', 'v1.w', repeat('ab', 32)) returning id as e4inv \gset
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key, hint_match) values (%L, 'x', 'not-a-hash')$q$, :'pcid'), 'an invite hint is a 64-character hash or nothing');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key, hint_match) values (%L, 'v1.w', repeat('ab', 32))$q$, :'pcid'), 'an invite match is used once per circle (not even the owner can copy one)');
insert into public.invites (circle_id, wrapped_circle_key) values (:'pcid', 'v1.w') returning id as e1inv \gset
select pg_temp.expect((select count(*) = 2 from public.invites where circle_id = :'pcid'), 'creator and owner can list invites (owner sees all)');
-- Invites without a match (older apps) are never refused for it.
insert into public.invites (circle_id, wrapped_circle_key) values (:'pcid', 'v1.w') returning id as e1inv2 \gset
delete from public.invites where id = :'e1inv2';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e4');
select pg_temp.expect((select count(*) = 1 and bool_and(id = :'e4inv') from public.invites where circle_id = :'pcid'), 'creator and owner can list invites (a creator sees only their own)');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e5');
select pg_temp.expect((select count(*) = 0 from public.invites), 'view-only and other members cannot list invites (view only)');
reset role;
insert into auth.users values ('00000000-0000-0000-0000-0000000000e6', 'e6@example.test');
insert into public.circle_members (circle_id, user_id, role, sealed_circle_key) values (:'pcid', '00000000-0000-0000-0000-0000000000e6', 'member', 's1');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e6');
select pg_temp.expect((select count(*) = 0 from public.invites), 'view-only and other members cannot list invites (another member)');

-- Someone who leaves or is removed no longer lists or cancels the invites they made (used ones show who joined).
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e6');
insert into public.invites (circle_id, wrapped_circle_key) values (:'pcid', 'v1.w') returning id as e6inv \gset
reset role;
insert into auth.users values ('00000000-0000-0000-0000-0000000000e9', 'e9@example.test');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e9');
select public.accept_invite(:'e6inv', 's1.e9');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e6');
select pg_temp.expect((select count(*) = 1 from public.invites where id = :'e6inv'), 'a member still lists a used invite they made');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
delete from public.circle_members where circle_id = :'pcid' and user_id = '00000000-0000-0000-0000-0000000000e6';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e6');
select pg_temp.expect((select count(*) = 0 from public.invites where id = :'e6inv'), 'a removed member cannot list invites they made');
delete from public.invites where id = :'e6inv';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
select pg_temp.expect((select count(*) = 1 from public.invites where id = :'e6inv'), 'a removed member cannot cancel invites they made; the owner still sees them');

select pg_temp.as_user('00000000-0000-0000-0000-0000000000e1');
delete from public.circles where id = :'pcid';
reset role;
select pg_temp.expect((select count(*) = 0 from public.records where rid in (:'slot', :'slot7')), 'deleting a circle removes its slot rows');

-- ---------- Ceilings ----------
reset role; select set_config('request.jwt.claim.sub', '', false);
insert into auth.users select ('00000000-0000-0000-0000-0000000000' || u)::uuid, u || '@example.test'
  from unnest(array['f1', 'f2', 'f3', 'f4', 'f5', 'f6']) u;

-- Circles
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
select count(public.create_circle('s1.f1')) from generate_series(1, 10);
select pg_temp.expect((select count(*) = 10 from public.circles), 'ten circles can be created');
select pg_temp.expect_error($q$select public.create_circle('s1.f1')$q$, 'an eleventh circle is refused');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
select pg_temp.expect_quiet_refusal($q$insert into public.circles (created_by) values ('00000000-0000-0000-0000-0000000000f1')$q$, 'a circle made in another account''s name says nothing about its limit');

-- Unused invites
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
select public.create_circle('s1.f2') as icid \gset
insert into public.invites (circle_id, wrapped_circle_key) values (:'icid', 'x') returning id as old_inv \gset
reset role;
update public.invites set expires_at = now() - interval '1 minute' where id = :'old_inv';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
insert into public.invites (circle_id, wrapped_circle_key) select :'icid', 'x' from generate_series(1, 19);
insert into public.invites (circle_id, wrapped_circle_key) values (:'icid', 'x') returning id as last_inv \gset
select pg_temp.expect((select count(*) = 20 from public.invites where circle_id = :'icid' and expires_at > now()), 'twenty unused invites per circle (expired ones do not count)');
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key) values (%L, 'x')$q$, :'icid'), 'a twenty-first unused invite is refused');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f3');
select pg_temp.expect_quiet_refusal(format($q$insert into public.invites (circle_id, wrapped_circle_key) values (%L, 'x')$q$, :'icid'), 'an outsider''s invite to a full circle says nothing about its limit');
select pg_temp.expect_quiet_refusal(format($q$insert into public.invites (circle_id, wrapped_circle_key, created_by) values (%L, 'x', '00000000-0000-0000-0000-0000000000f2')$q$, :'icid'), 'an invite in the maker''s name from someone else says nothing about the limit');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
select pg_temp.expect_quiet_refusal(format($q$insert into public.invites (circle_id, wrapped_circle_key, created_by) values (%L, 'x', '00000000-0000-0000-0000-0000000000f3')$q$, :'icid'), 'even the owner cannot make an invite in someone else''s name');
select pg_temp.expect((select count(*) = 20 from public.invites where circle_id = :'icid' and expires_at > now()), 'refused invites leave the twenty in place');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f4');
select public.accept_invite(:'last_inv', 's1.f4');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
insert into public.invites (circle_id, wrapped_circle_key) values (:'icid', 'x');
select pg_temp.expect((select count(*) = 20 from public.invites where circle_id = :'icid' and used_at is null and expires_at > now()), 'a used invite frees its place');

-- Old expired invites are cleared as new ones are made; the newest twenty stay.
reset role;
delete from public.invites where circle_id = :'icid' and used_at is null;
update public.invites set created_at = now() - interval '90 days', expires_at = now() - interval '80 days' where id = :'last_inv';
alter table public.invites disable trigger user;
insert into public.invites (circle_id, created_by, wrapped_circle_key, created_at, expires_at)
  select :'icid', '00000000-0000-0000-0000-0000000000f2', 'age-' || g, now() - make_interval(days => 10 + g), now() - make_interval(days => g)
  from generate_series(1, 25) g;
alter table public.invites enable trigger user;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key, expires_at) values (%L, 'x', now() - interval '1 minute')$q$, :'icid'), 'an invite that has already expired is refused');
insert into public.invites (circle_id, wrapped_circle_key) values (:'icid', 'fresh');
select pg_temp.expect((select count(*) = 20 and max(substr(wrapped_circle_key, 5)::int) = 20 from public.invites where circle_id = :'icid' and used_at is null and expires_at <= now()), 'only the newest twenty expired invites are kept');
select pg_temp.expect((select count(*) = 1 from public.invites where circle_id = :'icid' and wrapped_circle_key = 'fresh'), 'the new invite is saved');
select pg_temp.expect((select count(*) = 1 from public.invites where id = :'last_inv'), 'used invites are not cleared');
insert into public.invites (circle_id, wrapped_circle_key) select :'icid', 'x' from generate_series(1, 19);
select pg_temp.expect_error(format($q$insert into public.invites (circle_id, wrapped_circle_key) values (%L, 'x')$q$, :'icid'), 'expired invites do not change the ceiling of twenty unused');

-- Unsent reminders
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f3');
insert into public.reminders (user_id, kind, fire_at, tag) select auth.uid(), 'med', now() + interval '1 day', 'cap-' || g from generate_series(1, 999) g;
insert into public.reminders (user_id, kind, fire_at, tag) values (auth.uid(), 'med', now() + interval '1 day', 'cap-1000');
select pg_temp.expect((select count(*) = 1000 from public.reminders), 'a thousand unsent reminders can be made');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values (auth.uid(), 'med', now(), 'cap-1001')$q$, 'reminder 1,001 is refused');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f5');
select pg_temp.expect_quiet_refusal($q$insert into public.reminders (user_id, created_by, kind, fire_at, tag) values (auth.uid(), '00000000-0000-0000-0000-0000000000f3', 'med', now(), 'forged')$q$, 'a reminder in another account''s name says nothing about its limit');
reset role; select set_config('request.jwt.claim.sub', '', false);
select pg_temp.expect_error($q$insert into public.reminders (user_id, created_by, kind, fire_at, tag) values ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-0000000000f3', 'med', now(), 'maint-1001')$q$, 'with nobody signed in, the reminder limit still holds');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f3');
insert into public.reminders (user_id, kind, fire_at, tag) values (auth.uid(), 'med', now(), 'cap-1'), (auth.uid(), 'med', now(), 'cap-1000') on conflict (user_id, tag) do nothing;
select pg_temp.expect((select count(*) = 1000 from public.reminders), 'existing reminder tags can be saved again at the ceiling');
select pg_temp.expect_error($q$insert into public.reminders (user_id, kind, fire_at, tag) values (auth.uid(), 'kindness', now(), 'self-kind')$q$, 'people cannot make kind-note reminders directly');
reset role;
update public.kindness_optin set receive = false;
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f3');
insert into public.kindness_optin (receive) values (true);
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f5');
select pg_temp.expect((select public.send_kindness(1, 'sun')), 'a kind note still reaches someone at the reminder ceiling');
reset role;
update public.reminders set sent_at = now() where user_id = '00000000-0000-0000-0000-0000000000f3' and tag = 'cap-1';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f3');
insert into public.reminders (user_id, kind, fire_at, tag) values (auth.uid(), 'med', now(), 'cap-after-sent');
select pg_temp.expect((select count(*) = 1 from public.reminders where tag = 'cap-after-sent'), 'sent reminders and kind notes do not count');

-- Shared views
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f4');
insert into public.care_shares (ct) select '' from generate_series(1, 24);
insert into public.care_shares (ct) values ('') returning id as cs25 \gset
select pg_temp.expect((select count(*) = 25 from public.care_shares), 'twenty-five shared views can be made');
select pg_temp.expect_error($q$insert into public.care_shares (ct) values ('')$q$, 'a twenty-sixth shared view is refused');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f5');
select pg_temp.expect_quiet_refusal($q$insert into public.care_shares (ct, owner_id) values ('', '00000000-0000-0000-0000-0000000000f4')$q$, 'a shared view in another account''s name says nothing about its limit');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f4');
update public.care_shares set ct = 'v1.updated' where id = :'cs25';
select pg_temp.expect((select ct = 'v1.updated' from public.care_shares where id = :'cs25'), 'shared views can still be updated at the ceiling');

-- Push devices
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f6');
select format($q$insert into public.push_subscriptions (endpoint, p256dh, auth) values ('https://push.example.test/%s', 'k', 'a')$q$, g) from generate_series(1, 10) g \gexec
select pg_temp.expect((select count(*) = 10 from public.push_subscriptions), 'ten push devices can be saved');
insert into public.push_subscriptions (endpoint, p256dh, auth) values ('https://push.example.test/1', 'k2', 'a')
  on conflict (endpoint) do update set p256dh = excluded.p256dh;
select pg_temp.expect((select count(*) = 10 and bool_or(p256dh = 'k2') from public.push_subscriptions), 'an existing push device can be saved again at the ceiling');
insert into public.push_subscriptions (endpoint, p256dh, auth) values ('https://push.example.test/11', 'k', 'a');
select pg_temp.expect((select count(*) = 10 and not bool_or(endpoint like '%/1') and bool_or(endpoint like '%/11') from public.push_subscriptions), 'an eleventh push device replaces the oldest');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f5');
select pg_temp.expect_quiet_refusal($q$insert into public.push_subscriptions (endpoint, p256dh, auth, user_id) values ('https://push.example.test/forged', 'k', 'a', '00000000-0000-0000-0000-0000000000f6')$q$, 'a push device in another account''s name is refused');
reset role;
select pg_temp.expect((select count(*) = 10 and bool_or(endpoint like '%/11') from public.push_subscriptions where user_id = '00000000-0000-0000-0000-0000000000f6'), 'and replaces none of that account''s devices');

-- Records
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
select id as rcid from public.circles order by id limit 1 \gset
select id as rcid2 from public.circles order by id offset 1 limit 1 \gset
insert into public.records (circle_id, rid, ct) values (:'rcid', 'rid-cap-existing-0001', 'c:old');
select pg_temp.expect_error('select * from public.circle_record_counts', 'record counts are private');
reset role;
select pg_temp.expect((select n = 1 from public.circle_record_counts where circle_id = :'rcid'), 'new records are counted');
update public.circle_record_counts set n = 50000 where circle_id = :'rcid' and slot = '';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
with saved as (
  insert into public.records (circle_id, rid, ct) values (:'rcid', 'rid-cap-new-000000001', 'c:new'), (:'rcid', 'rid-cap-existing-0001', 'c:updated')
  on conflict (circle_id, rid) do update set ct = excluded.ct returning rid
) select string_agg(rid, ',') as saved from saved \gset
select pg_temp.expect(:'saved' = 'rid-cap-existing-0001', 'over the record ceiling only the existing row is returned');
select pg_temp.expect((select count(*) = 1 and bool_and(ct = 'c:updated') from public.records where circle_id = :'rcid'), 'over the record ceiling updates still save and new rows are skipped');
update public.records set ct = 'c:updated-again' where circle_id = :'rcid';
select pg_temp.expect((select ct = 'c:updated-again' from public.records where circle_id = :'rcid'), 'a full circle can still change records');
select public.rotate_circle_key(:'rcid', jsonb_build_object(auth.uid()::text, 's1.new'), 'k:ring');
select pg_temp.expect((select count(*) = 1 from public.records where circle_id = :'rcid' and rid = 'keyring-circle-v1'), 'a full circle can still change its key');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f2');
select pg_temp.expect_error(format($q$insert into public.records (circle_id, rid, ct) values (%L, 'rid-cap-outsider-0001', 'x')$q$, :'rcid'), 'an outsider is still refused by a full circle');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
insert into public.records (circle_id, rid, ct) values (:'rcid2', 'rid-cap-mover-0000001', 'c:m');
select pg_temp.expect_error(format($q$update public.records set circle_id = %L where rid = 'rid-cap-mover-0000001'$q$, :'rcid'), 'a record cannot be moved into a full circle');
reset role;
update public.circle_record_counts set n = 49999 where circle_id = :'rcid' and slot = '';
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
insert into public.records (circle_id, rid, ct) select :'rcid', 'rid-cap-batch-000000' || g, 'c:b' from generate_series(1, 3) g;
select pg_temp.expect((select count(*) = 1 from public.records where rid like 'rid-cap-batch-%'), 'record 50,000 saves, and one batch cannot pass the ceiling');
reset role;
select pg_temp.expect((select n = 50000 from public.circle_record_counts where circle_id = :'rcid'), 'the count stops at the ceiling');
delete from public.records where rid like 'rid-cap-batch-%';
select pg_temp.expect((select n = 49999 from public.circle_record_counts where circle_id = :'rcid'), 'removed records are uncounted');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
update public.records set circle_id = :'rcid' where rid = 'rid-cap-mover-0000001';
reset role;
select pg_temp.expect((select n = 50000 from public.circle_record_counts where circle_id = :'rcid')
  and (select n = 0 from public.circle_record_counts where circle_id = :'rcid2'), 'a moved record is counted where it lands');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f1');
delete from public.circles where id = :'rcid';
reset role;
select pg_temp.expect((select count(*) = 0 from public.records where circle_id = :'rcid')
  and (select count(*) = 0 from public.circle_record_counts where circle_id = :'rcid'), 'deleting a circle with records removes its count');

-- Private slots: each account has its own allowance in a circle, apart from the circle's shared records.
\set f1 '00000000-0000-0000-0000-0000000000f1'
\set f3 '00000000-0000-0000-0000-0000000000f3'
\set f3slot1 'p-00000000-0000-0000-0000-0000000000f3-0000000000000000000000000000000000000001'
\set f3slot2 'p-00000000-0000-0000-0000-0000000000f3-0000000000000000000000000000000000000002'
\set f3slot3 'p-00000000-0000-0000-0000-0000000000f3-0000000000000000000000000000000000000003'
\set f1slot1 'p-00000000-0000-0000-0000-0000000000f1-0000000000000000000000000000000000000001'
\set f4slot1 'p-00000000-0000-0000-0000-0000000000f4-0000000000000000000000000000000000000001'
\set f5slot1 'p-00000000-0000-0000-0000-0000000000f5-0000000000000000000000000000000000000001'
reset role;
insert into public.circle_members (circle_id, user_id, role, sealed_circle_key)
  values (:'rcid2', :'f3', 'member', 's1'), (:'rcid2', '00000000-0000-0000-0000-0000000000f4', 'viewer', 's1');
select pg_temp.as_user(:'f3');
insert into public.records (circle_id, rid, ct) values (:'rcid2', 'rid-slotcap-shared-01', 'c:f3');
insert into public.records (circle_id, rid, ct) values (:'rcid2', :'f3slot1', 'p:' || :'f3' || ':v1');
reset role;
select pg_temp.expect((select n = 1 from public.circle_record_counts where circle_id = :'rcid2' and slot = '')
  and (select n = 1 from public.circle_record_counts where circle_id = :'rcid2' and slot = :'f3'), 'private records are counted per account, apart from shared ones');
-- A writer fills the circle's shared records.
update public.circle_record_counts set n = 50000 where circle_id = :'rcid2' and slot = '';
select pg_temp.as_user(:'f3');
insert into public.records (circle_id, rid, ct) values (:'rcid2', :'f3slot2', 'p:' || :'f3' || ':v1');
select pg_temp.expect((select count(*) = 1 from public.records where rid = :'f3slot2'), 'when shared records are full, another member can still save a new private record');
insert into public.records (circle_id, rid, ct) values (:'rcid2', 'rid-slotcap-shared-02', 'c:f3');
select pg_temp.expect((select count(*) = 0 from public.records where rid = 'rid-slotcap-shared-02'), 'when shared records are full, new shared records are still skipped');
reset role;
select pg_temp.expect((select n = 50000 from public.circle_record_counts where circle_id = :'rcid2' and slot = '')
  and (select n = 2 from public.circle_record_counts where circle_id = :'rcid2' and slot = :'f3'), 'private records do not count toward the shared limit');
-- One account's private allowance is full.
update public.circle_record_counts set n = 1 where circle_id = :'rcid2' and slot = '';
update public.circle_record_counts set n = 50000 where circle_id = :'rcid2' and slot = :'f3';
select pg_temp.as_user(:'f3');
with saved as (
  insert into public.records (circle_id, rid, ct) values (:'rcid2', :'f3slot3', 'p:' || :'f3' || ':new'), (:'rcid2', :'f3slot1', 'p:' || :'f3' || ':v2')
  on conflict (circle_id, rid) do update set ct = excluded.ct returning rid
) select string_agg(rid, ',') as slotsaved from saved \gset
select pg_temp.expect(:'slotsaved' = :'f3slot1', 'over its private allowance an account''s new private records are skipped and changes still save');
select pg_temp.expect((select ct = 'p:' || :'f3' || ':v2' from public.records where rid = :'f3slot1'), 'a full private allowance still saves changes to existing private records');
insert into public.records (circle_id, rid, ct) values (:'rcid2', 'rid-slotcap-shared-03', 'c:f3');
select pg_temp.expect((select count(*) = 1 from public.records where rid = 'rid-slotcap-shared-03'), 'a full private allowance leaves shared records alone');
select pg_temp.as_user(:'f1');
insert into public.records (circle_id, rid, ct) values (:'rcid2', :'f1slot1', 'p:' || :'f1' || ':v1');
select pg_temp.expect((select count(*) = 1 from public.records where rid = :'f1slot1'), 'a full private allowance leaves other accounts'' private records alone');
-- Renaming between shared and private ids never gets around a ceiling.
select pg_temp.as_user(:'f3');
select pg_temp.expect_limit(format($q$update public.records set rid = %L, ct = %L where rid = 'rid-slotcap-shared-01'$q$, :'f3slot3', 'p:' || :'f3' || ':moved'), 'a shared record cannot be renamed into a full private allowance');
reset role;
update public.circle_record_counts set n = 2 where circle_id = :'rcid2' and slot = :'f3';
update public.circle_record_counts set n = 50000 where circle_id = :'rcid2' and slot = '';
select pg_temp.as_user(:'f3');
select pg_temp.expect_limit(format($q$update public.records set rid = 'rid-slotcap-renamed-1', ct = 'c:moved' where rid = %L$q$, :'f3slot2'), 'a private record cannot be renamed into full shared records');
reset role;
update public.circle_record_counts set n = 2 where circle_id = :'rcid2' and slot = '';
select pg_temp.as_user(:'f3');
update public.records set rid = :'f3slot3', ct = 'p:' || :'f3' || ':moved' where rid = 'rid-slotcap-shared-01';
reset role;
select pg_temp.expect((select n = 1 from public.circle_record_counts where circle_id = :'rcid2' and slot = '')
  and (select n = 3 from public.circle_record_counts where circle_id = :'rcid2' and slot = :'f3'), 'a record renamed from shared to private is counted where it lands');
-- Only a writer, for their own slots, ever adds a count.
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f4');
select pg_temp.expect_quiet_refusal(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'p:00000000-0000-0000-0000-0000000000f4:x')$q$, :'rcid2', :'f4slot1'), 'a viewer''s private record is refused');
select pg_temp.as_user('00000000-0000-0000-0000-0000000000f5');
select pg_temp.expect_quiet_refusal(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'p:00000000-0000-0000-0000-0000000000f5:x')$q$, :'rcid2', :'f5slot1'), 'an outsider''s private record is refused');
select pg_temp.as_user(:'f3');
select pg_temp.expect_quiet_refusal(format($q$insert into public.records (circle_id, rid, ct) values (%L, %L, 'p:00000000-0000-0000-0000-0000000000f4:x')$q$, :'rcid2', :'f4slot1'), 'a private record in another account''s slot is refused');
reset role;
select pg_temp.expect((select count(*) = 0 from public.circle_record_counts where slot in ('00000000-0000-0000-0000-0000000000f4', '00000000-0000-0000-0000-0000000000f5')), 'refused private records leave no count behind');
-- Removing (only the database itself removes rows, as when a circle goes) and account deletion.
reset role;
delete from public.records where rid = :'f3slot3';
select pg_temp.expect((select n = 2 from public.circle_record_counts where circle_id = :'rcid2' and slot = :'f3'), 'removed private records are uncounted');
select set_config('request.jwt.claim.sub', '', false);
delete from auth.users where id = :'f3';
select pg_temp.expect((select count(*) = 2 from public.records where circle_id = :'rcid2' and rid like 'p-' || :'f3' || '-%'), 'account deletion leaves its private rows (and their count) in place');
select pg_temp.expect((select bool_and(c.n = (select count(*) from public.records r where r.circle_id = c.circle_id and public.record_count_slot(r.rid) = c.slot)) from public.circle_record_counts c)
  and not exists (select 1 from public.records r where not exists (select 1 from public.circle_record_counts c where c.circle_id = r.circle_id and c.slot = public.record_count_slot(r.rid))),
  'every count matches its records');
select pg_temp.expect((select count(*) = 0 from pg_proc p where p.pronamespace = 'public'::regnamespace
  and p.proname in ('guard_record_slot', 'limit_circles', 'limit_invites', 'limit_reminders', 'limit_care_shares', 'limit_push_subscriptions', 'count_record', 'uncount_record', 'record_count_slot')
  and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))), 'the new trigger functions cannot be called directly');
reset role;

-- ---------- Policy performance ----------
select pg_temp.expect((select count(*) = 0 from pg_policies where schemaname = 'public'
  and (coalesce(qual, '') || ' ' || coalesce(with_check, '')) ~ '(?<!SELECT )auth\.uid\(\)'),
  'policies call (select auth.uid()) so the user is looked up once per query');
\echo ALL RLS TESTS PASSED
