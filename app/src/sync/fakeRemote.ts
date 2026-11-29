/** In-memory server with the same access rules as the real schema, for tests. */
import { NOT_CANCELED } from './remote';
import type { CareShareRow, InviteRow, MembershipRow, ProfileRow, PushSub, RecordRow, ReminderRow, Remote } from './remote';

/** The keyring's record id (keys.ts KEYRING_RID). Like the database, only rotateCircleKey may write it. */
const KEYRING = 'keyring-circle-v1';
/** Which count a record belongs to: its account for a private slot ('p-<account id>-<40 hex>'), '' for shared. */
const countSlot = (rid: string) => (rid.startsWith('p-') ? rid.slice(2, -41) : '');

export class FakeServer {
  profiles = new Map<string, ProfileRow>();
  members: MembershipRow[] = [];
  invites = new Map<string, { circle_id: string; wrapped_circle_key: string; used: boolean; used_by: string | null; role: 'member' | 'viewer'; created_by: string; created_at: string; expires_at: string; hint_match: string | null }>();
  careShares = new Map<string, CareShareRow & { owner: string; ct: string }>();
  records = new Map<string, RecordRow & { circle_id: string }>();
  reminders: (ReminderRow & { created_by: string })[] = [];
  subs: (PushSub & { user_id: string })[] = [];
  seq = 0;
  /** Shared records a circle may hold before new ones are skipped (lowered in tests). */
  recordLimit = 50000;
  /** Private records each account may hold in a circle, apart from the shared ones (lowered in tests). */
  slotLimit = 50000;
  listeners = new Map<string, Set<() => void>>();
  as(userId: string): Remote { return new FakeRemote(this, userId); }
  openCareShare(id: string) { return new FakeRemote(this, '').openCareShare(id); }
}

class FakeRemote implements Remote {
  private s: FakeServer;
  private uid: string;
  constructor(s: FakeServer, uid: string) { this.s = s; this.uid = uid; }
  private member(c: string) { if (!this.s.members.some((m) => m.circle_id === c && m.user_id === this.uid)) throw new Error('not a member'); }
  private writer(c: string) { if (!this.s.members.some((m) => m.circle_id === c && m.user_id === this.uid && m.role !== 'viewer')) throw new Error('rls: view only'); }
  private owner(c: string) { if (!this.s.members.some((m) => m.circle_id === c && m.user_id === this.uid && m.role === 'owner')) throw new Error('only the circle owner can change access'); }
  userId() { return this.uid; }
  async getProfile() { return structuredClone(this.s.profiles.get(this.uid) ?? null); }
  async putProfile(p: ProfileRow) { if (p.id !== this.uid) throw new Error('rls'); this.s.profiles.set(p.id, structuredClone(p)); }
  async myMemberships() { return this.s.members.filter((m) => m.user_id === this.uid).map((m) => ({ ...m })); }
  async circleMembers(c: string) { this.member(c); return this.s.members.filter((m) => m.circle_id === c).map((m) => ({ ...m })); }
  async createCircle(sealed: string) {
    const id = crypto.randomUUID();
    this.s.members.push({ circle_id: id, user_id: this.uid, role: 'owner', sealed_circle_key: sealed, created_at: new Date(Date.now() + this.s.members.length).toISOString() });
    return id;
  }
  async createInvite(c: string, wrapped: string, role: 'member' | 'viewer' = 'member', hintMatch?: string) {
    this.writer(c); if (role === 'viewer') this.owner(c);
    if (hintMatch !== undefined && !/^[0-9a-f]{64}$/.test(hintMatch)) throw new Error('invalid hint_match');
    // Like the unique index: a match is used once per circle (so nobody can copy another invite's).
    if (hintMatch !== undefined && [...this.s.invites.values()].some((i) => i.circle_id === c && i.hint_match === hintMatch)) throw new Error('duplicate key value violates unique constraint "invites_circle_hint_match"');
    // Every invite made here expires in the future, as the server requires.
    if ([...this.s.invites.values()].filter((i) => i.circle_id === c && !i.used && Date.parse(i.expires_at) > Date.now()).length >= 20) throw new Error('limit reached');
    const id = crypto.randomUUID();
    this.s.invites.set(id, { circle_id: c, wrapped_circle_key: wrapped, used: false, used_by: null, role, created_by: this.uid, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 7 * 86400000).toISOString(), hint_match: hintMatch ?? null });
    return id;
  }
  async listInvites(c: string): Promise<InviteRow[]> {
    this.member(c);
    const owner = this.s.members.some((m) => m.circle_id === c && m.user_id === this.uid && m.role === 'owner');
    return [...this.s.invites.entries()].filter(([, i]) => i.circle_id === c && (owner || i.created_by === this.uid)).map(([id, i]) => ({ id, created_at: i.created_at, expires_at: i.expires_at, used_by: i.used_by, used_at: i.used ? new Date().toISOString() : null, role: i.role, created_by: i.created_by, hint_match: i.hint_match }));
  }
  /** Like the server: whoever made the invite, or the owner, can cancel it; anyone else's attempt does nothing. */
  async revokeInvite(id: string) {
    const i = this.s.invites.get(id);
    const owner = i && this.s.members.some((m) => m.circle_id === i.circle_id && m.user_id === this.uid && m.role === 'owner');
    if (i && (i.created_by === this.uid || owner)) this.s.invites.delete(id);
    else throw new Error(NOT_CANCELED);
  }
  async transferOwnership(c: string, u: string) {
    this.owner(c);
    if (u === this.uid) throw new Error('you already own this circle');
    const next = this.s.members.find((x) => x.circle_id === c && x.user_id === u);
    if (!next) throw new Error('they need to join the circle first');
    this.s.members.find((x) => x.circle_id === c && x.user_id === this.uid)!.role = 'member';
    next.role = 'owner';
  }
  async setMemberRole(c: string, u: string, role: 'member' | 'viewer') {
    this.owner(c);
    const m = this.s.members.find((x) => x.circle_id === c && x.user_id === u && x.role !== 'owner');
    if (!m) throw new Error('no such person in this circle');
    m.role = role;
  }
  async getInvite(id: string) { const i = this.s.invites.get(id); return i && !i.used ? { circle_id: i.circle_id, wrapped_circle_key: i.wrapped_circle_key } : null; }
  async acceptInvite(id: string, sealed: string) {
    const i = this.s.invites.get(id);
    if (!i || i.used) throw new Error('invite is invalid, used or expired');
    i.used = true; i.used_by = this.uid;
    this.s.members.push({ circle_id: i.circle_id, user_id: this.uid, role: i.role, sealed_circle_key: sealed, created_at: new Date(Date.now() + this.s.members.length).toISOString() });
    return i.circle_id;
  }
  async deleteCircle(c: string) {
    this.owner(c);
    this.s.members = this.s.members.filter((m) => m.circle_id !== c);
    for (const [k, r] of this.s.records) if (r.circle_id === c) this.s.records.delete(k);
  }
  async removeMember(c: string, u: string) { this.s.members = this.s.members.filter((m) => !(m.circle_id === c && m.user_id === u)); }
  async pull(c: string, after: number, limit: number) {
    this.member(c);
    return [...this.s.records.values()].filter((r) => r.circle_id === c && r.seq > after).sort((a, b) => a.seq - b.seq).slice(0, limit).map(({ rid, ct, seq, updated_by }) => ({ rid, ct, seq, updated_by }));
  }
  async getRecord(c: string, rid: string) {
    this.member(c);
    const r = this.s.records.get(`${c}:${rid}`);
    return r ? { rid: r.rid, ct: r.ct, seq: r.seq, updated_by: r.updated_by } : null;
  }
  async circlePublicKeys(c: string) {
    if (!this.s.members.some((m) => m.circle_id === c && m.user_id === this.uid)) return [];
    return this.s.members.filter((m) => m.circle_id === c && this.s.profiles.has(m.user_id)).map((m) => ({ user_id: m.user_id, public_key: this.s.profiles.get(m.user_id)!.public_key }));
  }
  /** Set to make the next rotateCircleKey fail before changing anything (tests). */
  failNextRotation = false;
  async rotateCircleKey(c: string, sealed: Record<string, string>, keyring: string) {
    this.owner(c);
    if (this.failNextRotation) { this.failNextRotation = false; throw new Error('network'); }
    if (!keyring.startsWith('k:')) throw new Error('bad keyring');
    const ms = this.s.members.filter((m) => m.circle_id === c);
    if (ms.some((m) => !(m.user_id in sealed))) throw new Error('every member needs a copy of the new key');
    if (Object.keys(sealed).some((u) => !ms.some((m) => m.user_id === u))) throw new Error('keys must be for current members only');
    // All at once, like the database function.
    for (const m of ms) m.sealed_circle_key = sealed[m.user_id];
    const seq = ++this.s.seq;
    this.s.records.set(`${c}:${KEYRING}`, { circle_id: c, rid: KEYRING, ct: keyring, seq });
    let cancelled = 0;
    for (const [id, i] of this.s.invites) if (i.circle_id === c && !i.used) { this.s.invites.delete(id); cancelled++; }
    for (const l of this.s.listeners.get(c) ?? []) l();
    return { cancelled, seq };
  }
  async push(c: string, rows: { rid: string; ct: string }[]) {
    if (!rows.length) return [];
    this.writer(c);
    if (rows.some((r) => r.rid === KEYRING)) throw new Error('rls: only the owner can change the keyring');
    // An account's own slot ('p-<account id>-<40 hex>'). One refused row refuses the whole request.
    for (const r of rows.filter((x) => x.rid.startsWith('p-'))) {
      if (r.rid.slice(2, -41) !== this.uid) throw new Error('this private record belongs to another account');
      if (!r.ct.startsWith(`p:${this.uid}:`)) throw new Error('this private record has the wrong label');
    }
    // Like the database: shared records count toward the circle's limit, and each account's private slots toward
    // that account's own limit in the circle.
    const have = new Map<string, number>();
    for (const r of this.s.records.values()) if (r.circle_id === c) have.set(countSlot(r.rid), (have.get(countSlot(r.rid)) ?? 0) + 1);
    const saved: string[] = [];
    for (const r of rows) {
      const key = `${c}:${r.rid}`;
      if (!this.s.records.has(key)) {
        const n = have.get(countSlot(r.rid)) ?? 0;
        if (n >= (countSlot(r.rid) ? this.s.slotLimit : this.s.recordLimit)) continue; // skipped, not refused
        have.set(countSlot(r.rid), n + 1);
      }
      this.s.records.set(key, { circle_id: c, rid: r.rid, ct: r.ct, seq: ++this.s.seq, updated_by: this.uid });
      saved.push(r.rid);
    }
    if (saved.length) for (const l of this.s.listeners.get(c) ?? []) l();
    return saved;
  }
  /** Like disown_records: the owner only (anyone else saves nothing), existing rows only, never a slot of someone else; who wrote it is cleared. */
  async disown(c: string, rows: { rid: string; ct: string }[]) {
    if (!rows.length) return [];
    if (!this.s.members.some((m) => m.circle_id === c && m.user_id === this.uid && m.role === 'owner')) return [];
    for (const r of rows) {
      const cur = this.s.records.get(`${c}:${r.rid}`);
      if (cur && r.rid.startsWith('p-') && r.rid.slice(2, -41) !== this.uid) throw new Error('this private record belongs to another account');
      if (cur && r.rid.startsWith('p-') && !r.ct.startsWith(`p:${this.uid}:`)) throw new Error('this private record has the wrong label');
    }
    const saved: string[] = [];
    for (const r of rows) {
      const cur = this.s.records.get(`${c}:${r.rid}`);
      if (!cur || r.rid === KEYRING) continue;
      this.s.records.set(`${c}:${r.rid}`, { ...cur, ct: r.ct, seq: ++this.s.seq, updated_by: undefined });
      saved.push(r.rid);
    }
    if (saved.length) for (const l of this.s.listeners.get(c) ?? []) l();
    return saved;
  }
  subscribe(c: string, fn: () => void) {
    const set = this.s.listeners.get(c) ?? new Set();
    set.add(fn); this.s.listeners.set(c, set);
    return () => { set.delete(fn); };
  }
  async replaceOwnReminders(rows: ReminderRow[]) {
    this.s.reminders = this.s.reminders.filter((r) => !(r.user_id === this.uid && r.kind !== 'observation'));
    for (const r of rows) await this.addReminder(r);
  }
  async addReminder(r: ReminderRow) {
    // Only someone who can add to a shared circle may wake another member (view-only members can't).
    const canWake = this.s.members.some((a) => a.user_id === this.uid && a.role !== 'viewer' && this.s.members.some((b) => b.circle_id === a.circle_id && b.user_id === r.user_id));
    if (r.user_id !== this.uid && !((r.kind === 'observation' || r.kind === 'checkon') && canWake)) throw new Error('rls');
    if (!this.s.reminders.some((x) => x.user_id === r.user_id && x.tag === r.tag)) this.s.reminders.push({ ...r, created_by: this.uid });
  }
  async savePushSubscription(s: PushSub) { this.s.subs.push({ ...s, user_id: this.uid }); }
  async createCareShare(expiresAt: string | null) {
    const id = crypto.randomUUID();
    this.s.careShares.set(id, { id, owner: this.uid, ct: '', views: 0, last_viewed_at: null, updated_at: new Date().toISOString(), expires_at: expiresAt });
    return id;
  }
  async updateCareShare(id: string, ct: string, expiresAt: string | null) {
    const c = this.s.careShares.get(id);
    if (c && c.owner === this.uid) Object.assign(c, { ct, expires_at: expiresAt, updated_at: new Date().toISOString() });
  }
  async deleteCareShare(id: string) { const c = this.s.careShares.get(id); if (c && c.owner === this.uid) this.s.careShares.delete(id); }
  async listCareShares() { return [...this.s.careShares.values()].filter((c) => c.owner === this.uid).map(({ id, views, last_viewed_at, updated_at, expires_at }) => ({ id, views, last_viewed_at, updated_at, expires_at })); }
  /** What a care-team link sees (anyone holding the link; no account). */
  openCareShare(id: string) {
    const c = this.s.careShares.get(id);
    if (!c || !c.ct || (c.expires_at && Date.parse(c.expires_at) < Date.now())) return null;
    c.views++; c.last_viewed_at = new Date().toISOString();
    return { ct: c.ct, updated_at: c.updated_at };
  }
}
