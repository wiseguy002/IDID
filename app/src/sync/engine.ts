/**
 * Two-way sync between the local encrypted store and the circle's server records.
 * Each record is re-encrypted for the server: circle key for shared data,
 * personal key for "only me" entries. The server sees opaque ids and ciphertext.
 *
 * Private records live in this account's own slots (`p-<account id>-<hash>`), which only this account can
 * write, so no one else in the circle can overwrite or block them. Shared records use the plain hash.
 */
import { decryptJson, encryptJson } from '../data/crypto';
import { ALWAYS_PRIVATE, isPrivate, type Envelope, type OutboxItem, type Store, type WasHint } from '../data/store';
import type { Entry, SafetyPlan } from '../types';
import type { CheckOnAlert, Invitation, Observation } from '../types';
import { convertOld } from './invites';
import { KEYRING_RID, readKeyring, type CircleSession } from './keys';
import type { RecordRow, Remote, ReminderRow } from './remote';

/** The circle's key changed; reopen the circle to get the new one. */
export class RekeyNeeded extends Error { constructor() { super('The circle key changed.'); } }

const PAGE = 200;

export interface SyncState {
  lastSeq: number;
  /** Change number of the first shared row that no known key could open and was skipped. Reading starts again from here once a newer key arrives. */
  skippedFrom?: number;
  /** How many changes the server didn't save on the last completed upload, kept so a restart still says so. */
  heldBack?: number;
  /** This device has moved its private records to this account's own slots (done once per circle). */
  slots?: boolean;
}
export type SyncStatus = 'idle' | 'syncing' | 'offline' | 'error';

export class SyncEngine {
  private macKey: Promise<CryptoKey>;
  private running: Promise<void> | null = null;
  private again = false;
  private unsub: (() => void) | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  status: SyncStatus = 'idle';
  lastError = '';
  lastSyncedAt = 0;
  /** Changes the server didn't save on the last upload (the circle's shared records, or this account's private ones there, are at their limit). They stay queued. */
  heldBack = 0;
  /** Someone else in the circle has a shared version of a record this device keeps private (it stays private). */
  get sharedElsewhere() { return this.noted.size > 0; }
  /** The records that note is about (`kind:id`). */
  private noted = new Set<string>();
  private note(env: Envelope) { this.noted.add(`${env.kind}:${env.id}`); }
  /** Rows read per request. */
  pageSize = PAGE;
  private restored = false;
  onStatus: (() => void) | null = null;
  /** Called with the ids of members on this device so observation requests notify the right accounts. */
  myMemberIds: () => string[] = () => [];

  private store: Store;
  private remote: Remote;
  private s: CircleSession;
  private state: { load(): Promise<SyncState>; save(v: SyncState): Promise<void> };

  constructor(store: Store, remote: Remote, s: CircleSession, state: { load(): Promise<SyncState>; save(v: SyncState): Promise<void> }) {
    this.store = store; this.remote = remote; this.s = s; this.state = state;
    store.accountId = s.userId;
    // Record ids come from the circle's first key (kept in the keyring after a key change), so they never change.
    this.macKey = (s.ridSeed ? Promise.resolve(s.ridSeed) : crypto.subtle.exportKey('raw', s.circleKey)).then(async (raw) => {
      const ikm = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new TextEncoder().encode('idid-rid') }, ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']);
    });
  }

  /** A record's server id: the plain hash for shared records, or this account's own slot for private ones. */
  async rid(kind: string, id: string, priv = false) {
    const sig = await crypto.subtle.sign('HMAC', await this.macKey, new TextEncoder().encode(`${kind}:${id}`));
    const hash = [...new Uint8Array(sig).slice(0, 20)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return priv ? `p-${this.s.userId}-${hash}` : hash;
  }

  /** Private records (see isPrivate) use the personal key and this account's slot; the rest the circle key. */
  async encode(env: Envelope): Promise<{ rid: string; ct: string }> {
    const priv = isPrivate(env);
    const rid = await this.rid(env.kind, env.id, priv);
    const aad = `${this.s.circleId}:${rid}`;
    const ct = priv ? `p:${this.s.userId}:${await encryptJson(this.s.personalKey, env, aad)}` : `c:${await encryptJson(this.s.circleKey, env, aad)}`;
    return { rid, ct };
  }

  async decode(rid: string, ct: string): Promise<Envelope | null> {
    return (await this.open(rid, ct)).env;
  }

  /** Decrypt a server row. `old` = it opened only with an earlier circle key; `unreadable` = a shared row no known key opens. */
  private async open(rid: string, ct: string): Promise<{ env: Envelope | null; old?: boolean; unreadable?: boolean }> {
    const aad = `${this.s.circleId}:${rid}`;
    if (ct.startsWith('c:')) {
      const keys = [this.s.circleKey, ...(this.s.oldKeys ?? [])];
      for (let i = 0; i < keys.length; i++) {
        try { return { env: await decryptJson<Envelope>(keys[i], ct.slice(2), aad), old: i > 0 }; } catch { /* try an older key */ }
      }
      return { env: null, unreadable: true };
    }
    try {
      if (ct.startsWith(`p:${this.s.userId}:`)) return { env: await decryptJson<Envelope>(this.s.personalKey, ct.slice(3 + this.s.userId.length), aad) };
    } catch { /* fall through */ }
    return { env: null }; // someone else's private entry
  }

  /**
   * Someone else's row under the shared key may never touch an always-private kind. (Your own rows may: older
   * versions of the app saved private deletions that way.)
   */
  private forged(row: RecordRow, env: Envelope) {
    return row.ct.startsWith('c:') && row.updated_by !== this.s.userId && ALWAYS_PRIVATE.includes(env.kind);
  }

  /**
   * This account's own private version from its slot loses to a newer-looking copy here that isn't private (for
   * example, on a new device that read another account's shared version first, with any date on it). Mine wins
   * unless that copy is this account's own unsent change, or (if this account can't be the owner) its own shared
   * version at the plain id. A queued
   * re-save of someone else's row (`disown`) is not a change of this account's, so it doesn't count.
   */
  private async slotWins(env: Envelope) {
    const cur = this.store.envelope(env.kind, env.id);
    if (env.deleted || !isPrivate(env) || !cur || isPrivate(cur)) return false;
    const queued = await this.store.queued(env.kind, env.id);
    if (queued && !queued.disown) return false;
    const plain = await this.remote.getRecord(this.s.circleId, await this.rid(env.kind, env.id));
    // This account's own id on it means its own switch to shared on an older app, except for a possible owner
    // (an older app's key change re-stamps everyone's rows with the owner's id; see mayBeOwner).
    if (!plain || !plain.ct.startsWith('c:') || (plain.updated_by === this.s.userId && !this.mayBeOwner)) return false;
    this.note(env);
    return true;
  }

  /** This device has the record, not deleted, as private. */
  private holdsPrivate(env: Envelope) {
    const cur = this.store.envelope(env.kind, env.id);
    return !!cur && !cur.deleted && isPrivate(cur);
  }

  /**
   * Called when the circle's key has changed (someone was removed). The owner of this engine should reopen
   * the circle with the new key and start a fresh engine. Until then, this engine stops reading.
   */
  onRekey: (() => void) | null = null;
  /** After a reopen found no newer key: skip rows nothing can open, rather than asking again. */
  skipUnreadable = false;
  /**
   * Re-save rows written with an earlier key. Only the owner's devices do this: only the owner can save someone
   * else's row without putting a name on it, and it isn't repeated by everyone.
   */
  resaveOld = false;

  /**
   * This account may be the circle's owner: true unless its role is known and isn't owner. An older app on the
   * owner's account re-saves everyone's shared rows under the owner's id when it changes the key, so for an owner
   * "this account last wrote it" proves nothing about a shared row.
   */
  mayBeOwner = true;

  /** Run push+pull, coalescing overlapping calls. */
  sync(): Promise<void> {
    if (this.running) { this.again = true; return this.running; }
    this.running = (async () => {
      do {
        this.again = false;
        if (!this.restored) {
          // Until an upload completes, what the last one held back still stands.
          this.heldBack = await this.state.load().then((st) => st.heldBack ?? 0, () => 0);
          this.restored = true;
        }
        this.setStatus('syncing');
        try {
          if (this.readOnly) this.heldBack = 0;
          else {
            if (!(await this.state.load()).slots) await this.moveToSlots();
            await this.pushOnce();
          }
          await this.pullOnce();
          this.lastSyncedAt = Date.now();
          this.setStatus('idle');
        } catch (e) {
          if (e instanceof RekeyNeeded) { this.setStatus('idle'); this.onRekey?.(); break; }
          this.lastError = e instanceof Error ? e.message : String(e);
          this.setStatus(typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error');
          break;
        }
      } while (this.again);
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /** View-only members: download, never upload (the server would refuse it anyway). */
  readOnly = false;

  private setStatus(s: SyncStatus) { this.status = s; this.onStatus?.(); }

  /**
   * Once per circle on each device: upload every private record to this account's slots. Everything is read
   * again first (an older version of the app skipped slot rows), so an older copy here never replaces a newer
   * one from another device. It's marked done only after the upload went through, so an interruption anywhere
   * starts it again from the beginning. A private record whose plain id still holds a shared version (made
   * private on an older app before it synced) also clears that version, by the same rules as a switch. What the
   * move queues doesn't wake the engine: a failed move is tried again at the next normal sync, not straight away.
   */
  private async moveToSlots() {
    const shared = new Map<string, number>();
    this.sharedSeen = shared;
    try { await this.pullOnce(0); } finally { this.sharedSeen = null; }
    for (const e of this.store.envelopes()) {
      if (!isPrivate(e)) continue;
      const at = shared.get(`${e.kind}:${e.id}`);
      await this.store.requeue(e.kind, e.id, at === undefined ? undefined : { was: 'shared', wasAt: at }, false, false);
    }
    await this.pushOnce();
    await this.state.save({ ...(await this.state.load()), slots: true });
  }
  /** During the move: change times of readable shared versions at plain ids, by record. */
  private sharedSeen: Map<string, number> | null = null;

  /**
   * Whose record a version is, by what it says: an entry by its author, a safety plan by the account that first
   * saved it (or, on older plans, the person it's for). `mine`/`theirs` only for people linked to an account here;
   * otherwise it falls back to who last wrote the row (which a circle key change re-stamps as the owner).
   */
  private ownerOf(env: Envelope, updatedBy: string | undefined): 'mine' | 'theirs' {
    const me = this.s.userId;
    const person = (id: string | undefined) => {
      const u = id ? this.store.get('members', id)?.userId : undefined;
      return u ? (u === me ? 'mine' : 'theirs') : undefined;
    };
    let who: 'mine' | 'theirs' | undefined;
    if (env.kind === 'entries') who = person((env.data as Entry | null)?.authorId);
    if (env.kind === 'safety') {
      const p = env.data as SafetyPlan | null;
      who = p?.createdBy ? (p.createdBy === me ? 'mine' : 'theirs') : person(p?.memberId);
    }
    return who ?? (updatedBy === me ? 'mine' : 'theirs');
  }

  /**
   * After a record switched between private and shared: a deletion for the place it was, dated just before the
   * change, so other people drop a shared copy and this account's other devices keep the new version. Nothing is
   * written if that place is empty or already newer. For the shared place, only a shared version that is this
   * account's and no newer than the one this device had at the switch is cleared: making a record private never
   * removes another person's shared version (the note about a shared version shows instead). A shared version no
   * key here opens keeps the change queued ('hold') until it can be checked.
   */
  private async clearOld(env: Envelope, it: OutboxItem): Promise<{ rid: string; ct: string } | null | 'hold'> {
    const was = it.was!;
    const del: Envelope = { kind: env.kind, id: env.id, updatedAt: env.updatedAt - 1, deleted: true, data: null, ...(was === 'private' ? { priv: true } : {}) };
    const row = await this.encode(del);
    const cur = await this.remote.getRecord(this.s.circleId, row.rid);
    if (!cur) return null;
    const got = await this.open(cur.rid, cur.ct);
    if (got.unreadable) { if (!this.skipUnreadable) throw new RekeyNeeded(); return 'hold'; }
    const there = got.env;
    if (!there || there.deleted) return null;
    if (was === 'private') return there.updatedAt < del.updatedAt ? row : null;
    if (!cur.ct.startsWith('c:') || isPrivate(there)) return null; // another account's private row, or not shared
    // Changed after this device last saw it: someone has a newer shared version, which stays.
    if (there.updatedAt >= del.updatedAt || there.updatedAt > (it.wasAt ?? del.updatedAt)) { this.note(env); return null; }
    if (this.ownerOf(there, cur.updated_by) !== 'mine') { this.note(env); return null; }
    return row;
  }

  async pushOnce() {
    const items = await this.store.outbox();
    const mine = new Set(this.myMemberIds());
    let held = 0;
    for (let i = 0; i < items.length; i += 50) {
      const batch = items.slice(i, i + 50);
      const rows: { rid: string; ct: string }[] = [];
      /** Someone else's rows saved again with the new key, without this account's name. */
      const theirs: { rid: string; ct: string }[] = [];
      /** Each queued change: its row, the deletion clearing where it was (if any), and who to wake once saved. */
      const sent: { it: OutboxItem; rid: string | null; clear: { rid: string; ct: string } | null | 'hold'; notify: ReminderRow[]; up?: WasHint }[] = [];
      for (const it of batch) {
        const env = this.store.envelope(it.kind, it.id);
        const notify: ReminderRow[] = [];
        if (!env) { sent.push({ it, rid: null, clear: null, notify }); continue; }
        // A re-save of someone else's row goes up only from the owner's devices (nobody else can save a row
        // without a name on it), and never for a record this device now keeps private. Otherwise it is dropped:
        // the row is already on the server, readable with the earlier key.
        if (it.disown && (!this.resaveOld || isPrivate(env))) { sent.push({ it, rid: null, clear: null, notify }); continue; }
        const row = await this.encode(env);
        (it.disown ? theirs : rows).push(row);
        const clear = it.was && it.was !== (isPrivate(env) ? 'private' : 'shared') ? await this.clearOld(env, it) : null;
        sent.push({ it, rid: row.rid, clear, notify, up: { was: isPrivate(env) ? 'private' : 'shared', wasAt: env.updatedAt } });
        // A new observation request: wake the person it's for (if they have an account).
        if (env.kind === 'observations' && !env.deleted) {
          const o = env.data as Observation;
          const target = this.store.get('members', o.memberId);
          const entry = this.store.get('entries', o.entryId);
          if (o.status === 'requested' && target?.userId && target.userId !== this.s.userId && entry && mine.has(entry.authorId)) {
            notify.push({ user_id: target.userId, kind: 'observation', fire_at: new Date().toISOString(), tag: `obs-${o.id}` });
          }
        }
        // A new "Check on me": wake each chosen person who has an account.
        if (env.kind === 'alerts' && !env.deleted) {
          const al = env.data as CheckOnAlert;
          if (!al.resolvedAt && mine.has(al.fromMemberId) && Date.now() - al.createdAt < 3600000) {
            for (const mid of al.toMemberIds) {
              const t = this.store.get('members', mid);
              if (t?.userId && t.userId !== this.s.userId) notify.push({ user_id: t.userId, kind: 'checkon', fire_at: new Date().toISOString(), tag: `checkon-${al.id}-${mid}` });
            }
          }
        }
      }
      const saved = new Set([...(await this.remote.push(this.s.circleId, rows)), ...(await this.remote.disown(this.s.circleId, theirs))]);
      // Clearing deletions go up only once the change itself is saved, so a skipped row never leaves just the deletion.
      const clears = sent.flatMap((x) => (x.rid && saved.has(x.rid) && x.clear && x.clear !== 'hold' ? [x.clear] : []));
      const cleared = new Set(clears.length ? await this.remote.push(this.s.circleId, clears) : []);
      for (const { it, rid, clear, notify, up } of sent) {
        const ok = !rid || (saved.has(rid) && clear !== 'hold' && (!clear || cleared.has(clear.rid)));
        if (!ok) { held++; continue; }
        // Changed again while uploading: the newer change now replaces the version just saved.
        await this.store.clearOutbox(it.kind, it.id, it.at, up);
        for (const n of notify) await this.remote.addReminder(n).catch(() => undefined);
      }
    }
    this.heldBack = held;
    await this.state.save({ ...(await this.state.load()), heldBack: held });
  }

  /** Read changes since the last one read (or since `from`). */
  async pullOnce(from?: number) {
    const st = await this.state.load();
    let last = from ?? st.lastSeq;
    let skippedFrom = st.skippedFrom;
    const keep: SyncState = { ...st };
    delete keep.skippedFrom; delete keep.heldBack;
    const save = () => this.state.save({ ...keep, lastSeq: last, ...(skippedFrom === undefined ? {} : { skippedFrom }), ...(this.heldBack ? { heldBack: this.heldBack } : {}) });
    for (;;) {
      const rows = await this.remote.pull(this.s.circleId, last, this.pageSize);
      for (const r of rows) {
        if (r.rid === KEYRING_RID) {
          // A newer keyring means the circle key changed. If it no longer opens with our key, we need the new one.
          const ring = await readKeyring(this.s.circleId, this.s.circleKey, r.ct).catch(() => null);
          if (!ring || ring.v > (this.s.keyVersion ?? 1)) { await save(); throw new RekeyNeeded(); }
          last = Math.max(last, r.seq);
          continue;
        }
        const got = await this.open(r.rid, r.ct);
        if (got.unreadable) {
          if (!this.skipUnreadable) { await save(); throw new RekeyNeeded(); }
          skippedFrom = Math.min(skippedFrom ?? r.seq, r.seq);
        }
        const env = got.env;
        // Only this account's own private rows open with the personal key: from its slot, or from the plain id
        // where older versions of the app kept them.
        const own = r.ct.startsWith('p:');
        const atSlot = !!env && own && r.rid === (await this.rid(env.kind, env.id, true));
        if (!env || this.forged(r, env) || (!own && isPrivate(env) && !(ALWAYS_PRIVATE.includes(env.kind) && env.deleted))) {
          // Not readable here; someone else's shared-key write to a private kind; or a shared row that says it is
          // private, which no honest app writes (only this account's older apps saved private-kind deletions so).
        } else if (!atSlot && r.rid !== (await this.rid(env.kind, env.id))) {
          // Moved from another record's id: ignored.
        } else if (!own && this.holdsPrivate(env) && (env.deleted || r.updated_by !== this.s.userId || this.mayBeOwner)) {
          // A shared-key deletion never removes a record kept private here (not even this account's: an older
          // app saved private deletions that way, and a key change could re-save anyone's). Nor does another
          // account's shared version replace it; for a possible owner, that is any shared version (see
          // mayBeOwner). This device's copy stays. This account's own switch to shared on an updated app still
          // arrives: it also deletes the slot row, handled below.
          if (!env.deleted) this.note(env);
          // As before: this account's own shared row counts for the one-time move (see moveToSlots).
          if (this.sharedSeen && !env.deleted && r.updated_by === this.s.userId) this.sharedSeen.set(`${env.kind}:${env.id}`, env.updatedAt);
        } else {
          if (this.sharedSeen && !own && !env.deleted) this.sharedSeen.set(`${env.kind}:${env.id}`, env.updatedAt);
          const before = this.store.envelope(env.kind, env.id);
          const wasPrivate = !!before && !before.deleted && isPrivate(before);
          // This account's own slot deletion over a private copy here: if it was a switch to shared, the shared
          // version was read, and passed over, before this row. Read it first, so a failed read applies nothing
          // and the retry repeats the whole step.
          let pub: Envelope | null = null;
          if (atSlot && env.deleted && wasPrivate) {
            const plain = await this.remote.getRecord(this.s.circleId, await this.rid(env.kind, env.id));
            const o = plain?.ct.startsWith('c:') ? await this.open(plain.rid, plain.ct) : null;
            if (o?.unreadable) {
              // A shared version no key here opens: apply nothing. Ask for the newer key, or (if there is none yet)
              // skip this row like any unreadable one: it is read again from here once a newer key arrives.
              if (!this.skipUnreadable) { await save(); throw new RekeyNeeded(); }
              skippedFrom = Math.min(skippedFrom ?? r.seq, r.seq);
              last = Math.max(last, r.seq);
              continue;
            }
            pub = o?.env ?? null;
          }
          let applied = await this.store.applyRemote(env);
          if (!applied && atSlot && (await this.slotWins(env))) {
            await this.store.replaceRemote(env);
            // The shared version this replaced may have been queued for a re-save: that is off, the record is private.
            await this.store.dropDisown(env.kind, env.id);
            applied = true;
          }
          // Take that shared version only if it is the one the switch wrote: a switch dates the slot deletion exactly
          // one before it (see clearOld). A real private deletion is never replaced by any other shared row.
          // That shared version was this account's own switch, so the note it set (passed over above) goes.
          if (applied && pub && pub.kind === env.kind && pub.id === env.id && !pub.deleted && !isPrivate(pub) && pub.updatedAt === env.updatedAt + 1 && (await this.store.applyRemote(pub))) this.noted.delete(`${env.kind}:${env.id}`);
          // During the one-time move, nothing queued here wakes the engine (the move uploads it itself).
          const wake = !this.sharedSeen;
          // From an older version of the app: move it to the slot.
          if (applied && own && !atSlot && !this.readOnly) await this.store.requeue(env.kind, env.id, undefined, false, wake);
          // This account made a private record shared on an older app: clear the slot too, so the older private
          // copy there can never win on another device (see slotWins).
          if (applied && !own && wasPrivate && !this.readOnly) await this.store.requeue(env.kind, env.id, { was: 'private', wasAt: before!.updatedAt }, false, wake);
          // Written with an earlier key (by a device that hadn't caught up yet): save it again with the current key,
          // without this account's name unless it wrote it. Only while this device's copy is that shared version.
          const now = this.store.envelope(env.kind, env.id);
          if (got.old && this.resaveOld && !this.readOnly && !env.deleted && now && !isPrivate(now)) await this.store.requeue(env.kind, env.id, undefined, r.updated_by !== this.s.userId, wake);
          // An older app's invitation (the whole link, shared): noted, and converted once the pull is read.
          if (env.kind === 'invitations' && !own) {
            if (env.deleted) this.oldInvites.delete(env.id);
            else this.oldInvites.set(env.id, { by: r.updated_by, at: env.updatedAt });
          }
        }
        last = Math.max(last, r.seq);
      }
      await save();
      if (rows.length < this.pageSize) break;
    }
    await this.convertInvites();
  }

  /** Older apps' invitation records read since the last conversion, with who last wrote each and its version. */
  private oldInvites = new Map<string, { by?: string; at: number }>();

  /**
   * Each updated device turns the older app's invitations that its own account made into a private link record
   * and a shared hint, and deletes the old record (which shared the link with the whole circle). Never on a
   * view-only device, and never someone else's: the row must be this account's, and so must the profile it
   * names as its maker (an older owner app's key change re-saves everyone's rows under the owner's id, so a
   * possible owner also needs that profile to be linked to this account).
   */
  private async convertInvites() {
    for (const [id, { by, at }] of [...this.oldInvites]) {
      this.oldInvites.delete(id);
      if (this.readOnly || by !== this.s.userId) continue;
      const cur = this.store.envelope('invitations', id);
      if (!cur || cur.deleted || cur.updatedAt !== at) continue; // changed here since: read again once uploaded
      const inv = cur.data as Invitation;
      const maker = inv.createdBy ? this.store.get('members', inv.createdBy)?.userId : undefined;
      if (maker ? maker !== this.s.userId : this.mayBeOwner) continue;
      await convertOld(this.store, inv);
    }
  }

  start() {
    this.unsub = this.remote.subscribe(this.s.circleId, () => this.soon(300));
    this.store.onLocalChange = () => this.soon(1500);
    const iv = setInterval(() => this.sync(), 60000);
    const online = () => this.sync();
    if (typeof window !== 'undefined') window.addEventListener('online', online);
    this.sync();
    return () => {
      this.unsub?.(); clearInterval(iv); if (this.timer) clearTimeout(this.timer);
      this.store.onLocalChange = null;
      if (typeof window !== 'undefined') window.removeEventListener('online', online);
    };
  }

  private soon(ms: number) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sync(), ms);
  }
}
