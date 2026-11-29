/**
 * The online circle, as seen by the UI: sign-in, account keys, joining or creating
 * a circle, invites, the running sync engine, and server-side reminders for push.
 */
import { useSyncExternalStore } from 'react';
import { factsFor, getActivity, getDevice, persist, store, subscribeDevice, updateDevice } from '../db';
import { nextTip } from '../lib/progress';
import { doseTimesBetween } from '../lib/body';
import { unlockVault } from '../data/vault';
import { stopPush } from '../lib/localData';
import { APP_VERSION } from '../version';
import { checkInTimes, remindersBetween } from '../lib/schedule';
import { nudgeTimesBetween } from '../lib/nudges';
import { nudgesFor } from '../lib/useReminders';
import { SyncEngine, type SyncState } from './engine';
import { restoreJournal } from './restore';
import { createAccount, createCircle, rewrapAccount, joinWithInvite, openAccount, openCircle, reencryptCircle, restoreSession, rotateCircleKey, serialiseSession, type CircleSession, type MaybeCircle } from './keys';
import { NOT_CANCELED, type CircleRole, type InviteRow, type Remote, type ReminderRow } from './remote';
import type { CareShare, InviteHint, InviteLink } from '../types';
import { byMatch, createInviteRecords, inviteFor } from './invites';
import { buildCarePayload, careLink, newShareKey, payloadHash, sealPayload, type CareData } from '../lib/careShare';
import { partWords } from '../lib/util';
import { cloudConfigured, supabase, SupabaseRemote } from './supabase';

export type Phase =
  | 'off'            // cloud not configured in this build
  | 'signed-out'
  | 'needs-keys'     // signed in; must unlock (or create) account keys with the passphrase
  | 'needs-circle'   // keys ready; no circle yet
  | 'connected';

interface State { phase: Phase; email: string; circleId: string | null; status: SyncEngine['status']; lastSyncedAt: number; error: string; role: CircleRole | null; newOwner: boolean; heldBack: number; /** Someone else has a shared version of a record kept private here. */ sharedElsewhere: boolean }

let state: State = { phase: cloudConfigured() ? 'signed-out' : 'off', email: '', circleId: null, status: 'idle', lastSyncedAt: 0, error: '', role: null, heldBack: 0, sharedElsewhere: false, newOwner: (() => { try { return localStorage.getItem('idid.newOwner') === '1'; } catch { return false; } })() };
const listeners = new Set<() => void>();
const set = (p: Partial<State>) => { state = { ...state, ...p }; for (const l of listeners) l(); };
export const useAccount = () => useSyncExternalStore((f) => { listeners.add(f); return () => { listeners.delete(f); }; }, () => state);
export const getAccount = () => state;

let remote: Remote | null = null;
let keys: MaybeCircle | null = null;
let engine: SyncEngine | null = null;
let stopEngine: (() => void) | null = null;

const SESSION = 'account';
const syncState = {
  load: async () => (await store.openLocal<SyncState>('sync')) ?? { lastSeq: 0 },
  save: (v: SyncState) => store.sealLocal('sync', v),
};

async function persistKeys() {
  if (keys) await store.sealLocal(SESSION, await serialiseSession(keys, state.email));
}

function startEngine() {
  if (!remote || !keys?.circleId || !keys.circleKey) return;
  stopEngine?.();
  engine = new SyncEngine(store, remote, keys as CircleSession, syncState);
  // Until the server confirms the role, go by the last one seen, so a view-only device doesn't try to upload.
  // The same for the owner's re-saves, so ones still queued from last time aren't dropped before the role is known.
  try {
    const last = localStorage.getItem(`idid.role.${keys.circleId}`);
    engine.readOnly = last === 'viewer';
    engine.resaveOld = last === 'owner';
    engine.mayBeOwner = !last || last === 'owner';
  } catch { /* storage unavailable */ }
  engine.myMemberIds = () => store.all('members').filter((m) => m.userId === keys?.userId || !m.userId).map((m) => m.id);
  engine.onStatus = () => set({ status: engine!.status, lastSyncedAt: engine!.lastSyncedAt, heldBack: engine!.heldBack, sharedElsewhere: engine!.sharedElsewhere, error: engine!.status === 'error' ? engine!.lastError : '' });
  engine.onRekey = () => { reopenCircle().catch((e) => set({ status: 'error', error: e instanceof Error ? e.message : String(e) })); };
  const stopSync = engine.start();
  // Refresh server reminder times when appointments or reminder settings change.
  let lastSig = '';
  let t: ReturnType<typeof setTimeout> | null = null;
  const onChange = () => {
    const d = getDevice();
    const sig = JSON.stringify([store.all('appointments').map((a) => [a.id, a.startsAt, a.recurrence, a.until, a.reminderMins, a.memberIds]), d.notifyAppointments, d.checkInTime, d.activeMemberId, d.nudges, d.nudgesPerDay, d.quietStart, d.quietEnd, d.notifyMeds, store.all('meds').map((m) => [m.id, m.times, m.remind, m.active])]);
    if (sig === lastSig) return;
    lastSig = sig;
    if (t) clearTimeout(t);
    t = setTimeout(() => scheduleServerReminders().catch(() => undefined), 3000);
  };
  const unsubStore = store.subscribe(() => { onChange(); scheduleCarePublish(); });
  const unsubDevice = subscribeDevice(onChange);
  stopEngine = () => { stopSync(); unsubStore(); unsubDevice(); if (t) clearTimeout(t); };
  import('./community').then((c) => c.flushRequests()).catch(() => undefined);
  scheduleCarePublish(1000);
  set({ phase: 'connected', circleId: keys.circleId });
  linkMe();
  refreshRole().then(finishRekey).catch(() => undefined);
  scheduleServerReminders().catch(() => undefined);
}

/** What this account may do in the circle. View-only members download but never upload. */
/** Hide the one-time "You now manage this circle" note. */
export function dismissNewOwner() {
  try { localStorage.removeItem('idid.newOwner'); } catch { /* ignore */ }
  set({ newOwner: false });
}

export async function refreshRole() {
  if (!remote || !keys?.circleId) return;
  const mine = (await remote.myMemberships()).find((m) => m.circle_id === keys!.circleId);
  const role = mine?.role ?? null;
  if (engine) { engine.readOnly = role === 'viewer'; engine.resaveOld = role === 'owner'; engine.mayBeOwner = role === 'owner' || !role; }
  // Remember the last role seen, so someone who was just handed the circle gets a one-time note.
  try {
    const key = `idid.role.${keys.circleId}`;
    const before = localStorage.getItem(key);
    if (before && before !== 'owner' && role === 'owner') { localStorage.setItem('idid.newOwner', '1'); set({ newOwner: true }); }
    if (role) localStorage.setItem(key, role);
  } catch { /* storage unavailable */ }
  set({ role });
}

/** Make sure the person using this device is linked to their account in the circle's member list. */
function linkMe() {
  const me = store.get('members', getDevice().activeMemberId ?? '');
  if (keys && me && !me.userId && !store.all('members').some((m) => m.userId === keys!.userId)) store.patch('members', me.id, { userId: keys.userId });
}

/** Called after the journal is unlocked: resume any saved online session. */
export async function resume() {
  if (!cloudConfigured()) return;
  const sb = supabase();
  const { data } = await sb.auth.getSession();
  const user = data.session?.user;
  if (!user) { set({ phase: 'signed-out' }); return; }
  if (keys) return; // already connected (for example, just restored on a new device)
  remote = new SupabaseRemote(sb, user.id);
  set({ email: user.email ?? '' });
  const saved = await store.openLocal<Parameters<typeof restoreSession>[0]>(SESSION);
  if (saved && saved.userId === user.id) {
    keys = await restoreSession(saved);
    if (keys.circleId) { startEngine(); return; }
    set({ phase: 'needs-circle' });
    return;
  }
  set({ phase: 'needs-keys' });
}

export function lockAccount() {
  stopEngine?.(); stopEngine = null; engine = null; keys = null;
  if (state.phase !== 'off') set({ phase: remote ? 'needs-keys' : 'signed-out', status: 'idle', heldBack: 0, sharedElsewhere: false });
}

/**
 * Email a sign-in code. `existingOnly` (signing in on a new device) never creates a new account.
 * `captchaToken` comes from the Turnstile check (see components/Captcha.tsx); each token works once.
 */
export async function sendCode(email: string, existingOnly = false, captchaToken?: string) {
  const redirect = location.origin + location.pathname;
  const { error } = await supabase().auth.signInWithOtp({ email, options: { emailRedirectTo: redirect, shouldCreateUser: !existingOnly, captchaToken: captchaToken || undefined } });
  if (error) {
    if (/captcha/i.test(error.message)) throw new Error("The sign-in check didn't go through. Wait a moment for it to finish, then try again.");
    if (/rate limit|too many|security purposes/i.test(error.message)) throw new Error('Too many codes were requested just now. Please wait a few minutes, then try again.');
    if (existingOnly && /signups? not allowed|not found|otp_disabled/i.test(error.message)) throw new Error("We couldn't find an iDID account for that email. Check the spelling, or set up iDID as new.");
    throw new Error(error.message);
  }
  set({ email });
}

export type RestoreResult =
  | { result: 'ok'; recoveryCode: string; entries: number }
  | { result: 'no-account' | 'wrong-passphrase' | 'no-circle' };

/** Returning person on a new device, already signed in with their email code: bring their journal here. */
export async function restoreOnNewDevice(passphrase: string): Promise<RestoreResult> {
  if (!remote) throw new Error('Not signed in');
  const r = await restoreJournal({
    remote, persist, store, passphrase, syncState,
    beforeOpen: (session) => {
      keys = session; // set first, so the app's automatic resume() leaves this session alone
      try { localStorage.setItem('idid.nudge.handled', String(Date.now())); } catch { /* ignore */ }
    },
  });
  if (r.result !== 'ok') return r;
  await persistKeys();
  updateDevice({ activeMemberId: r.meId, lastSeenVersion: APP_VERSION });
  startEngine();
  return { result: 'ok', recoveryCode: r.recoveryCode, entries: r.entries };
}

export async function verifyCode(email: string, code: string) {
  const { data, error } = await supabase().auth.verifyOtp({ email, token: code.trim(), type: 'email' });
  if (error || !data.user) throw new Error(error?.message ?? 'That code did not work.');
  remote = new SupabaseRemote(supabase(), data.user.id);
  set({ email: data.user.email ?? email, phase: 'needs-keys' });
}

/** Open (or first create) account keys. The passphrase must match this device's journal passphrase. */
export async function unlockKeys(passphrase: string): Promise<'ok' | 'wrong-journal' | 'wrong-account'> {
  if (!remote) throw new Error('Not signed in');
  if (!(await unlockVault(persist, passphrase))) return 'wrong-journal';
  const existing = await openAccount(remote, passphrase);
  if (existing === 'wrong') return 'wrong-account';
  const acct = existing ?? (await createAccount(remote, passphrase));
  const circle = await openCircle(remote, acct);
  keys = { ...acct, circleId: circle?.circleId ?? null, circleKey: circle?.circleKey ?? null };
  await persistKeys();
  if (keys.circleId) startEngine(); else set({ phase: 'needs-circle' });
  return 'ok';
}

/** What the app says when the server's ceiling on something a person creates is reached. */
export const LIMIT_MESSAGE = 'You’ve reached the limit for';
async function gently<T>(what: string, work: Promise<T>, then = ''): Promise<T> {
  try { return await work; } catch (e) {
    if (e instanceof Error && /limit reached/i.test(e.message)) throw new Error(`${LIMIT_MESSAGE} ${what} right now.${then}`);
    throw e;
  }
}

export async function startCircle() {
  if (!remote || !keys) throw new Error('Not ready');
  const c = await gently('circles', createCircle(remote, keys));
  keys = { ...keys, circleId: c.circleId, circleKey: c.circleKey };
  await persistKeys();
  await store.queueAll(); // upload everything already on this device
  startEngine();
}

/** Sync now, and say whether both the upload and the download finished. */
async function syncedNow(e: SyncEngine) {
  const since = Date.now();
  await e.sync();
  return e.status === 'idle' && e.lastSyncedAt >= since;
}

/** Whether everything on this device is now saved in the circle just joined. */
async function savedIn(circleId: string, e: SyncEngine) {
  const role = (await remote!.myMemberships().catch(() => [])).find((m) => m.circle_id === circleId)?.role;
  // An idle status alone isn't enough: a circle key change also ends idle, with changes still waiting.
  return !!role && role !== 'viewer' && e.status === 'idle' && e.lastSyncedAt > 0 && e.heldBack === 0 && !(await store.outbox()).length;
}

/**
 * Join a circle from an invite. Everything on this device is uploaded to it. If this account had a
 * circle of its own that nobody else is in, that old copy is deleted from the server, but only once
 * it was brought up to date here and everything is saved in the circle joined; otherwise it's kept.
 * If others are in the old circle, this account leaves it. Returns who the invite was made for, if
 * the inviter said.
 */
export async function join(token: string): Promise<{ suggestedMemberId: string | null }> {
  if (!remote || !keys) throw new Error('Not ready');
  const old = keys.circleId;
  const c = await joinWithInvite(remote, keys, token);
  // Bring the old circle up to date before switching, since it may be removed below.
  const before = old && old !== c.circleId ? engine : null;
  if (before) before.onRekey = null; // we're leaving it, so don't reopen it
  const oldSynced = !!before && (await syncedNow(before));
  stopEngine?.(); stopEngine = null; engine = null;
  keys = { ...keys, circleId: c.circleId, circleKey: c.circleKey };
  await persistKeys();
  await store.dropLocal('sync'); // start reading the new circle from the beginning
  await store.queueAll();
  startEngine();
  const next = engine as SyncEngine | null;
  await next?.sync();
  if (old && old !== c.circleId) {
    // null: couldn't check who else is there, so leave the old circle as it is.
    const members = await remote.circleMembers(old).catch(() => null);
    if (members?.some((m) => m.user_id !== keys!.userId)) await remote.removeMember(old, keys.userId).catch(() => undefined);
    else if (members && oldSynced && next && (await savedIn(c.circleId, next))) await remote.deleteCircle(old).catch(() => undefined);
  }
  // Found by the secret in the link (or an older app's record by its id).
  const inv = await inviteFor(store, token);
  return { suggestedMemberId: inv?.memberId ?? null };
}

export async function invite(): Promise<string> {
  return (await invitePerson({ name: '', memberId: null, role: 'member', contact: '' })).link.link;
}

/**
 * Make a one-time invite link for someone. The link stays private to this account (`inviteLinks`); the circle
 * sees only who it's for (`inviteHints`), so its status can be shown to the maker and the owner.
 */
export async function invitePerson(o: { name: string; memberId: string | null; role: 'member' | 'viewer'; contact: string }): Promise<{ hint: InviteHint; link: InviteLink }> {
  if (!remote || !keys?.circleKey) throw new Error('Connect a circle first.');
  const base = typeof location === 'undefined' ? '' : `${location.origin}${location.pathname}`;
  return gently('invites', createInviteRecords(store, remote, keys as CircleSession, o, getDevice().activeMemberId ?? null, base));
}

export type { InviteStatus } from './invites';
export { statusOf } from './invites';
/** The server's view of this circle's invites (only the ones this account made, or all for the owner), by `hint_match`. */
export async function inviteStatuses(): Promise<Map<string, InviteRow>> {
  if (!remote || !keys?.circleId) return new Map();
  return byMatch(await remote.listInvites(keys.circleId));
}

/**
 * Stop an invite's link from working (its maker, or the circle's owner, who finds it by its match). It is marked
 * canceled only once the server deleted it, or when the maker's own list no longer has it (it already stopped).
 */
export async function cancelInvitation(hintId: string) {
  const hint = store.get('inviteHints', hintId);
  if (!hint) throw new Error('Invite not found.');
  const link = store.all('inviteLinks').find((l) => l.hintId === hintId);
  const rows = await inviteStatuses();
  // Shared hints can be edited by anyone who can add to the circle, so a match may point at another invite. With
  // this device's own link record, only its id counts. Without one (the owner), the match counts only if the row
  // was made by the account linked to the profile the hint names as its maker.
  let row: InviteRow | undefined;
  if (link) row = [...rows.values()].find((r) => r.id === link.id);
  else if (hint.match) {
    row = rows.get(hint.match);
    const maker = hint.createdBy ? store.get('members', hint.createdBy)?.userId : undefined;
    if (row && (!maker || row.created_by !== maker)) throw new Error(NOT_CANCELED);
  }
  if (row) await cancelInviteRow(row.id);
  // Not listed: for the maker, who lists all of their own, it already stopped working. Anyone else can't tell.
  else if (!link) throw new Error('Only whoever made this invite, or the circle’s owner, can cancel it.');
  await store.patch('inviteHints', hintId, { cancelledAt: Date.now() });
}

/** Stop a link by its server id: an invite whose name isn't known (made by an older app), or an older app's record. */
export async function cancelInviteRow(id: string) {
  if (!remote) throw new Error('Connect a circle first.');
  await remote.revokeInvite(id);
}

/** Cancel an invite and make a fresh link for the same person (only where this device has the link). */
export async function renewInvitation(hintId: string): Promise<{ hint: InviteHint; link: InviteLink }> {
  const hint = store.get('inviteHints', hintId);
  const link = store.all('inviteLinks').find((l) => l.hintId === hintId);
  if (!hint || !link) throw new Error('Invite not found.');
  await cancelInvitation(hintId);
  return invitePerson({ name: hint.name, memberId: hint.memberId, role: hint.role, contact: link.contact });
}

/** Owner only: hand the circle to someone already in it. You stay in the circle and can view and add. */
export async function transferCircle(userId: string) {
  if (!remote || !keys?.circleId) throw new Error('Connect a circle first.');
  await remote.transferOwnership(keys.circleId, userId);
  await refreshRole();
}

/** Owner only: let someone add and change things, or only view. */
export async function setAccess(userId: string, role: 'member' | 'viewer') {
  if (!remote || !keys?.circleId) throw new Error('Connect a circle first.');
  await remote.setMemberRole(keys.circleId, userId, role);
}

export async function circleAccounts() {
  if (!remote || !keys?.circleId) return [];
  return remote.circleMembers(keys.circleId);
}

/**
 * Remove someone's access. If you own the circle, its key is changed straight after, so even with their old
 * copy of the key they can't read anything written from now on. If the key change doesn't finish, it's
 * remembered and tried again the next time this device connects (`rekeyError` says why it stopped).
 */
export async function removeAccount(userId: string): Promise<{ rotated: boolean; cancelled: number; rekeyError?: string }> {
  if (!remote || !keys?.circleId) return { rotated: false, cancelled: 0 };
  // Count unused invites first: the server cancels them as soon as someone is removed.
  const unused = state.role === 'owner' ? (await inviteStatuses().catch(() => new Map<string, InviteRow>())) : new Map<string, InviteRow>();
  const waiting = [...unused.values()].filter((i) => !i.used_by).length;
  await remote.removeMember(keys.circleId, userId);
  if (state.role !== 'owner') return { rotated: false, cancelled: 0 };
  try {
    const { cancelled } = await changeCircleKey();
    return { rotated: true, cancelled: Math.max(cancelled, waiting) };
  } catch (e) {
    return { rotated: false, cancelled: 0, rekeyError: e instanceof Error ? e.message : String(e) };
  }
}

/** A key change that hasn't finished yet, kept on this device so it can be completed later. */
const REKEY = 'rekey';
interface PendingRekey { circleId: string; step: 'rotate' | 'reencrypt' }
let rekeyBusy = false;
/** Finishing an interrupted key change is tried once per app start, so a lasting problem can't loop. */
let rekeyTried = false;

/** Owner only: switch the circle to a new key and re-encrypt what's shared (see keys.ts rotateCircleKey). */
export async function changeCircleKey(): Promise<{ cancelled: number }> {
  if (!remote || !keys?.circleId || !keys.circleKey) throw new Error('Connect a circle first.');
  return runRekey('rotate');
}

async function runRekey(step: PendingRekey['step']): Promise<{ cancelled: number }> {
  if (!remote || !keys?.circleId || !keys.circleKey) return { cancelled: 0 };
  if (rekeyBusy) throw new Error('The circle key is already being changed.');
  const circleId = keys.circleId;
  rekeyBusy = true; rekeyTried = true;
  let cancelled = 0;
  try {
    await store.sealLocal(REKEY, { circleId, step } satisfies PendingRekey);
    await engine?.sync(); // upload anything waiting first, with the current key
    // Stop syncing while records are re-encrypted, so this device doesn't write over them halfway.
    stopEngine?.(); stopEngine = null; engine = null;
    if (step === 'rotate') {
      const r = await rotateCircleKey(remote, keys as CircleSession);
      // The server now has the new key and keyring (saved together), so keep the new key before anything else.
      keys = { ...keys, ...r.session }; cancelled = r.cancelled;
      await persistKeys();
      await store.sealLocal(REKEY, { circleId, step: 'reencrypt' } satisfies PendingRekey);
    }
    await reencryptCircle(remote, keys as CircleSession);
    await store.dropLocal(REKEY);
  } finally {
    rekeyBusy = false;
    startEngine();
  }
  return { cancelled };
}

/** Finish a key change that was interrupted (for example, the connection dropped or the app was closed). */
async function finishRekey() {
  if (rekeyBusy || rekeyTried || !keys?.circleId || state.role !== 'owner') return;
  const p = await store.openLocal<PendingRekey>(REKEY);
  if (!p) return;
  if (p.circleId !== keys.circleId) { await store.dropLocal(REKEY); return; }
  await runRekey(p.step);
}

/** The circle's key changed on another device (or this account was removed): pick up the new key. */
async function reopenCircle() {
  if (!remote || !keys?.circleId) return;
  const circleId = keys.circleId;
  const c = await openCircle(remote, keys, circleId);
  if (!c || c.circleId !== circleId) {
    // No longer in this circle: stop syncing. The journal stays on this device.
    stopEngine?.(); stopEngine = null; engine = null;
    keys = { ...keys, circleId: null, circleKey: null, oldKeys: undefined, ridSeed: undefined, keyVersion: undefined };
    await persistKeys(); await store.dropLocal('sync'); await store.dropLocal(REKEY);
    set({ phase: 'needs-circle', circleId: null, role: null, heldBack: 0, sharedElsewhere: false });
    return;
  }
  if ((c.keyVersion ?? 1) > (keys.keyVersion ?? 1)) {
    keys = { ...keys, ...c };
    await persistKeys();
    // Read again from the first row that was skipped because no key we had could open it.
    const st = await syncState.load();
    if (st.skippedFrom !== undefined) { const { skippedFrom, ...rest } = st; await syncState.save({ ...rest, lastSeq: Math.min(st.lastSeq, skippedFrom - 1) }); }
    startEngine();
  } else if (engine) {
    // Nothing newer: skip rows no key can open for now (they're remembered and read again once a newer key arrives).
    engine.skipUnreadable = true;
    engine.sync();
  }
}

export function syncNow() { return engine?.sync(); }

export async function signOut() {
  stopEngine?.(); stopEngine = null; engine = null; keys = null; remote = null;
  store.accountId = null; // new safety plans no longer belong to this account
  await store.dropLocal(SESSION); await store.dropLocal('sync');
  // Nothing waiting for this account may reach the next one: its notifications and unsent requests.
  await stopPush();
  try { localStorage.removeItem('idid.requests.queue'); } catch { /* ignore */ }
  if (cloudConfigured()) await supabase().auth.signOut().catch(() => undefined);
  set({ phase: cloudConfigured() ? 'signed-out' : 'off', circleId: null, email: '', status: 'idle', heldBack: 0, sharedElsewhere: false });
}

/** Keep the server copy of account keys in step with a new passphrase. */
export async function passphraseChanged(newPassphrase: string) {
  if (remote && keys) await rewrapAccount(remote, keys, newPassphrase);
}

export function currentUserId() { return keys?.userId ?? null; }
export function currentRemote() { return remote; }

/**
 * Tell the server when to send push reminders for the next two weeks.
 * Only times and generic kinds go to the server; never titles, places or notes.
 */
export async function scheduleServerReminders() {
  if (!remote || !keys) return;
  const d = getDevice();
  const me = store.get('members', d.activeMemberId ?? '') ?? store.all('members').find((m) => m.userId === keys!.userId);
  const now = Date.now(), until = now + 14 * 86400000;
  const rows: ReminderRow[] = [];
  if (d.notifyAppointments && me) {
    const mine = store.all('appointments').filter((a) => !a.memberIds.length || a.memberIds.includes(me.id));
    for (const r of remindersBetween(mine, now, until)) {
      rows.push({ user_id: keys.userId, kind: 'appointment', fire_at: new Date(r.fireAt).toISOString(), tag: `appt-${r.appointmentId}-${r.fireAt}`, minutes_before: r.minutesBefore });
    }
  }
  for (const t of checkInTimes(d.checkInTime, now, until)) rows.push({ user_id: keys.userId, kind: 'checkin', fire_at: new Date(t).toISOString(), tag: `checkin-${t}` });
  // At most one generic "something might help" push a week, if there are untried helpful features.
  if (me && d.featureTips) {
    const a = getActivity(me.id);
    const f = factsFor(me.id, { online: true, notifications: true });
    const lastTip = a.lastTipAt ?? me.createdAt;
    const due = Math.max(now + 3600000, lastTip + 7 * 86400000);
    if (due < until && nextTip(f, a, me.createdAt, due)) {
      const [t] = nudgeTimesBetween(`tip-${me.id}`, due, due + 86400000, 1, d.quietStart, d.quietEnd);
      if (t) rows.push({ user_id: keys.userId, kind: 'tip', fire_at: new Date(t).toISOString(), tag: `tip-${t}` });
    }
  }
  if (me && d.notifyMeds) {
    for (const r of doseTimesBetween(store.all('meds').filter((m) => m.memberId === me.id && m.remind), now, until)) {
      rows.push({ user_id: keys.userId, kind: 'med', fire_at: new Date(r.at).toISOString(), tag: `med-${r.medId}-${r.at}` });
    }
  }
  if (me && nudgesFor(me, d)) {
    for (const t of nudgeTimesBetween(me.id, now, until, d.nudgesPerDay, d.quietStart, d.quietEnd)) rows.push({ user_id: keys.userId, kind: 'checkin', fire_at: new Date(t).toISOString(), tag: `nudge-${t}` });
  }
  await gently('reminders', remote.replaceOwnReminders(rows));
}

// ---------- Care team: read-only shared views ----------

function careData(): CareData {
  const pw = partWords(store.get('prefs', 'prefs')?.partWord ?? 'parts');
  return {
    members: store.all('members'), parts: store.all('parts'), entries: store.all('entries'), observations: store.all('observations'),
    checkins: store.all('checkins'), safety: store.all('safety'), meds: store.all('meds'), appointments: store.all('appointments'),
    prep: store.all('prep'), contacts: store.all('contacts'), partWord: { one: pw.one, many: pw.many },
  };
}

export function careSharingAvailable() { return !!remote && !!keys; }

/** Re-upload one view if what it shows has changed (or always, with `force`). */
export async function publishCareShare(id: string, force = false) {
  const share = store.get('careShares', id);
  if (!remote || !share) return;
  if (share.expiresAt && share.expiresAt < Date.now()) return;
  const payload = buildCarePayload(careData(), share);
  const hash = payloadHash(payload);
  if (!force && hash === share.publishedHash) return;
  await remote.updateCareShare(id, await sealPayload(payload, share.key, id), share.expiresAt ? new Date(share.expiresAt).toISOString() : null);
  await store.patch('careShares', id, { publishedAt: Date.now(), publishedHash: hash });
}

let careTimer: ReturnType<typeof setTimeout> | null = null;
let publishing = false;
/** Keep shared views current: after changes settle, refresh any whose content changed. */
export function scheduleCarePublish(ms = 8000) {
  if (careTimer) clearTimeout(careTimer);
  careTimer = setTimeout(async () => {
    if (publishing || !remote) return;
    publishing = true;
    try { for (const s of store.all('careShares')) await publishCareShare(s.id).catch(() => undefined); } finally { publishing = false; }
  }, ms);
}

/** Share a read-only view after the person has explicitly agreed. Returns the link to give. */
export async function createCareShare(o: Omit<CareShare, 'id' | 'key' | 'createdAt' | 'updatedAt' | 'publishedAt' | 'publishedHash'>): Promise<{ share: CareShare; link: string }> {
  if (!remote) throw new Error('Sign in to your online account first.');
  if (!o.consentedAt) throw new Error('Sharing needs your agreement first.');
  const id = await gently('shared views', remote.createCareShare(o.expiresAt ? new Date(o.expiresAt).toISOString() : null), ' Remove one you no longer need, then try again.');
  const now = Date.now();
  const share: CareShare = { ...o, id, key: newShareKey(), createdAt: now, updatedAt: now, publishedAt: null, publishedHash: '' };
  await store.put('careShares', share);
  try { await publishCareShare(id, true); } catch (e) { await remote.deleteCareShare(id).catch(() => undefined); await store.remove('careShares', id); throw e; }
  return { share: store.get('careShares', id)!, link: careLink(share) };
}

/** Change what a view shows (after the person agrees again) or who it's for. */
export async function updateCareShare(id: string, changes: Partial<Pick<CareShare, 'name' | 'role' | 'contact' | 'scope' | 'range' | 'expiresAt' | 'consentedAt'>>) {
  await store.patch('careShares', id, { ...changes, updatedAt: Date.now() });
  await publishCareShare(id, true);
}

/** Remove someone's access: the view is deleted from the server and its link stops working. */
export async function removeCareShare(id: string) {
  if (remote) await remote.deleteCareShare(id);
  await store.remove('careShares', id);
}

export async function careShareStats() {
  if (!remote) return new Map<string, { views: number; last_viewed_at: string | null }>();
  return new Map((await remote.listCareShares()).map((r) => [r.id, r]));
}
