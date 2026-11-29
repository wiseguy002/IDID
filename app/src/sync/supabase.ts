import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { NOT_CANCELED } from './remote';
import type { CareShareRow, InviteRow, MembershipRow, ProfileRow, PushSub, RecordRow, ReminderRow, Remote } from './remote';

const URL_ = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const ANON = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;
export const VAPID_PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined;

export function cloudConfigured() { return !!(URL_ && ANON); }

let client: SupabaseClient | null = null;
export function supabase(): SupabaseClient {
  if (!cloudConfigured()) throw new Error('The online circle is not set up for this copy of iDID.');
  return (client ??= createClient(URL_!, ANON!, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'pkce' } }));
}

/**
 * Call a database function as an anonymous visitor, never with the signed-in person's session,
 * so the request carries nothing that identifies them (used for opt-in anonymous counts).
 */
export async function anonRpc(name: string, args: Record<string, unknown>, fetcher: typeof fetch = fetch, url = URL_, key = ANON): Promise<void> {
  if (!url || !key) throw new Error('not configured');
  const r = await fetcher(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST', credentials: 'omit', referrerPolicy: 'no-referrer', keepalive: true,
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`counts not sent (${r.status})`);
}

const MAX_REMINDERS = 900;

const check = <T>(r: { data: T; error: { message: string } | null }) => { if (r.error) throw new Error(r.error.message); return r.data; };

export class SupabaseRemote implements Remote {
  private uid: string | null = null;
  private sb: SupabaseClient;
  constructor(sb: SupabaseClient, userId: string) { this.sb = sb; this.uid = userId; }
  userId() { return this.uid; }
  async getProfile() {
    return check(await this.sb.from('profiles').select('*').eq('id', this.uid!).maybeSingle()) as ProfileRow | null;
  }
  async putProfile(p: ProfileRow) { check(await this.sb.from('profiles').upsert(p)); }
  async myMemberships() {
    return check(await this.sb.from('circle_members').select('circle_id,user_id,role,sealed_circle_key,created_at').eq('user_id', this.uid!)) as MembershipRow[];
  }
  async circleMembers(circleId: string) {
    return check(await this.sb.from('circle_members').select('circle_id,user_id,role,sealed_circle_key').eq('circle_id', circleId)) as MembershipRow[];
  }
  async createCircle(sealedKey: string) { return check(await this.sb.rpc('create_circle', { sealed_key: sealedKey })) as string; }
  async createInvite(circleId: string, wrapped: string, role: 'member' | 'viewer' = 'member', hintMatch?: string) {
    const row = { circle_id: circleId, wrapped_circle_key: wrapped, role };
    const insert = (r: object) => this.sb.from('invites').insert(r).select('id').single();
    let res = await insert(hintMatch ? { ...row, hint_match: hintMatch } : row);
    // A server that doesn't have the hint column yet.
    if (hintMatch && res.error?.code === 'PGRST204') res = await insert(row);
    return (check(res) as { id: string }).id;
  }
  async listInvites(circleId: string) {
    const cols = 'id,created_at,expires_at,used_by,used_at,role,created_by';
    const list = (c: string) => this.sb.from('invites').select(c).eq('circle_id', circleId);
    let res = await list(`${cols},hint_match`);
    if (res.error?.code === '42703') res = await list(cols); // no hint column yet
    return (check(res) as unknown as InviteRow[]).map((r) => ({ ...r, hint_match: r.hint_match ?? null }));
  }
  async revokeInvite(id: string) {
    // Row-level security makes a delete of someone else's invite remove nothing, without an error: check.
    const rows = check(await this.sb.from('invites').delete().eq('id', id).select('id')) as { id: string }[] | null;
    if (!rows?.length) throw new Error(NOT_CANCELED);
  }
  async transferOwnership(circleId: string, newOwner: string) {
    check(await this.sb.rpc('transfer_ownership', { c: circleId, new_owner: newOwner }));
  }
  async setMemberRole(circleId: string, userId: string, role: 'member' | 'viewer') {
    check(await this.sb.rpc('set_member_role', { c: circleId, member: userId, new_role: role }));
  }
  async getInvite(id: string) {
    const rows = check(await this.sb.rpc('get_invite', { invite_id: id })) as { circle_id: string; wrapped_circle_key: string }[];
    return rows[0] ?? null;
  }
  async acceptInvite(id: string, sealed: string) { return check(await this.sb.rpc('accept_invite', { invite_id: id, sealed_key: sealed })) as string; }
  async deleteCircle(circleId: string) { check(await this.sb.from('circles').delete().eq('id', circleId)); }
  async removeMember(circleId: string, userId: string) { check(await this.sb.from('circle_members').delete().eq('circle_id', circleId).eq('user_id', userId)); }
  async pull(circleId: string, afterSeq: number, limit: number) {
    return check(await this.sb.from('records').select('rid,ct,seq,updated_by').eq('circle_id', circleId).gt('seq', afterSeq).order('seq').limit(limit)) as RecordRow[];
  }
  async getRecord(circleId: string, rid: string) {
    const rows = check(await this.sb.from('records').select('rid,ct,seq,updated_by').eq('circle_id', circleId).eq('rid', rid).limit(1)) as RecordRow[];
    return rows[0] ?? null;
  }
  async circlePublicKeys(circleId: string) {
    return check(await this.sb.rpc('circle_public_keys', { c: circleId })) as { user_id: string; public_key: JsonWebKey }[];
  }
  async rotateCircleKey(circleId: string, sealed: Record<string, string>, keyring: string) {
    return check(await this.sb.rpc('rotate_circle_key', { c: circleId, sealed, keyring })) as { cancelled: number; seq: number };
  }
  async push(circleId: string, rows: { rid: string; ct: string }[]) {
    if (!rows.length) return [];
    const saved = check(await this.sb.from('records').upsert(rows.map((r) => ({ circle_id: circleId, ...r })), { onConflict: 'circle_id,rid' }).select('rid'));
    return (saved as { rid: string }[]).map((r) => r.rid);
  }
  async disown(circleId: string, rows: { rid: string; ct: string }[]) {
    if (!rows.length) return [];
    const r = await this.sb.rpc('disown_records', { c: circleId, rows });
    // A server without the function (before the 29 November migration) can't save a row without putting this
    // account's name on it, and that name would make someone else's shared version look like this account's own
    // (and so replace a private record). So nothing is written: the rows stay on the earlier key, which everyone
    // in the circle keeps. They count as dealt with, so nothing waits on them.
    if (r.error && (r.error.code === 'PGRST202' || r.error.code === '42883')) return rows.map((x) => x.rid);
    return (check(r) as string[] | null) ?? [];
  }
  subscribe(circleId: string, onChange: () => void) {
    const ch = this.sb.channel(`records-${circleId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'records', filter: `circle_id=eq.${circleId}` }, () => onChange())
      .subscribe();
    return () => { this.sb.removeChannel(ch); };
  }
  async replaceOwnReminders(rows: ReminderRow[]) {
    check(await this.sb.from('reminders').delete().eq('user_id', this.uid!).in('kind', ['appointment', 'checkin', 'tip', 'med']).is('sent_at', null));
    // The server refuses more than 1,000 unsent reminders per account, and with them the whole upload. Send the
    // soonest, leaving room for the ones made one at a time; later ones go up on a later refresh.
    const soonest = [...rows].sort((a, b) => Date.parse(a.fire_at) - Date.parse(b.fire_at)).slice(0, MAX_REMINDERS);
    if (soonest.length) check(await this.sb.from('reminders').upsert(soonest, { onConflict: 'user_id,tag', ignoreDuplicates: true }));
  }
  async addReminder(row: ReminderRow) {
    check(await this.sb.from('reminders').upsert(row, { onConflict: 'user_id,tag', ignoreDuplicates: true }));
  }
  async createCareShare(expiresAt: string | null) {
    return (check(await this.sb.from('care_shares').insert({ ct: '', expires_at: expiresAt }).select('id').single()) as { id: string }).id;
  }
  async updateCareShare(id: string, ct: string, expiresAt: string | null) {
    check(await this.sb.from('care_shares').update({ ct, expires_at: expiresAt }).eq('id', id));
  }
  async deleteCareShare(id: string) { check(await this.sb.from('care_shares').delete().eq('id', id)); }
  async listCareShares() {
    return check(await this.sb.from('care_shares').select('id,views,last_viewed_at,updated_at,expires_at')) as CareShareRow[];
  }
  async savePushSubscription(s: PushSub) {
    check(await this.sb.from('push_subscriptions').upsert({ ...s, user_id: this.uid }, { onConflict: 'endpoint' }));
  }
}

/** Open a care-team link's encrypted summary. Works without signing in. */
export async function fetchCareShare(id: string): Promise<{ ct: string; updated_at: string } | null> {
  const rows = check(await supabase().rpc('get_care_share', { share_id: id })) as { ct: string; updated_at: string }[];
  return rows[0] ?? null;
}
