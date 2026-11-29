/**
 * The app's data store. Everything lives decrypted in memory only while the app
 * is unlocked; on disk each record is a separate AES-GCM ciphertext.
 *
 * Every change is also added to an outbox so the sync engine can upload it.
 * Deletions are kept as tombstones so they can sync too.
 */
import { useSyncExternalStore } from 'react';
import type { Activity, Appointment, BoardNote, BodyDay, CheckIn, CheckOnAlert, ComfortItem, Medication, SafetyPlan, SessionPrep, Entry, Member, Observation, Part, Prefs, SupportContact, Invitation, InviteHint, InviteLink, CareShare, FrontLog, VoiceNote, Reflection } from '../types';
import { decryptJson, encryptJson } from './crypto';
import type { Persist } from './idb';

export interface KindMap {
  members: Member;
  parts: Part;
  entries: Entry;
  observations: Observation;
  appointments: Appointment;
  contacts: SupportContact;
  checkins: CheckIn;
  activity: Activity;
  safety: SafetyPlan;
  board: BoardNote;
  alerts: CheckOnAlert;
  body: BodyDay;
  meds: Medication;
  comfort: ComfortItem;
  prep: SessionPrep;
  prefs: Prefs;
  invitations: Invitation;
  inviteHints: InviteHint;
  inviteLinks: InviteLink;
  careShares: CareShare;
  fronts: FrontLog;
  voice: VoiceNote;
  reflections: Reflection;
}
export type Kind = keyof KindMap;
export const KINDS: Kind[] = ['members', 'parts', 'entries', 'observations', 'appointments', 'contacts', 'checkins', 'activity', 'safety', 'board', 'alerts', 'body', 'meds', 'comfort', 'prep', 'prefs', 'invitations', 'inviteHints', 'inviteLinks', 'careShares', 'fronts', 'voice', 'reflections'];

/** Kinds that are always encrypted with the person's own key when synced (never readable by the circle). */
export const ALWAYS_PRIVATE: Kind[] = ['board', 'body', 'meds', 'comfort', 'prep', 'checkins', 'activity', 'careShares', 'fronts', 'voice', 'reflections', 'inviteLinks'];

export interface Envelope<T = unknown> {
  kind: Kind;
  id: string;
  /** Last change, ms since epoch — used for last-write-wins merges. */
  updatedAt: number;
  deleted: boolean;
  data: T | null;
  /** On a deletion: the record was private, so the deletion is too. */
  priv?: boolean;
}

/** "Only me" entries, private safety plans, personal kinds (board, body, meds…), and deletions of private records. */
export function isPrivate(env: Envelope): boolean {
  if (ALWAYS_PRIVATE.includes(env.kind)) return true;
  if (env.deleted) return !!env.priv;
  const v = (env.data as { visibility?: string } | null)?.visibility;
  return (env.kind === 'entries' || env.kind === 'safety') && v === 'private';
}
const privacy = (env: Envelope): 'private' | 'shared' => (isPrivate(env) ? 'private' : 'shared');
const pick = (q: OutboxItem) => ({ ...(q.was ? { was: q.was } : {}), ...(q.wasAt !== undefined ? { wasAt: q.wasAt } : {}) });

/**
 * A change waiting to be uploaded. `was`: whether the record was private or shared before its first unsent change
 * (unset if it didn't exist here); `wasAt`: that version's change time.
 */
export interface OutboxItem {
  kind: Kind; id: string; at: number; was?: 'private' | 'shared'; wasAt?: number;
  /** Only re-saving someone else's row with a new key: upload it without this account's name. Dropped on any change here. */
  disown?: true;
}
/** Where a record was before, given when queuing it (used only if the queued change doesn't already say). */
export type WasHint = { was: 'private' | 'shared'; wasAt: number };

interface DiskRecord { box: string }

const rkey = (kind: Kind, id: string) => `${kind}:${id}`;

export class Store {
  private key: CryptoKey | null = null;
  private recs = new Map<string, Envelope>();
  private cache = new Map<Kind, unknown[]>();
  private listeners = new Set<() => void>();
  private version = 0;
  /** The signed-in account, if known: new safety plans remember it as `createdBy`. */
  accountId: string | null = null;
  /** Called after any local change (used to trigger sync). */
  onLocalChange: (() => void) | null = null;

  private persist: Persist;
  constructor(persist: Persist) { this.persist = persist; }

  get unlocked() { return !!this.key; }
  getVersion = () => this.version;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private emit() { this.version++; this.cache.clear(); for (const l of this.listeners) l(); }

  async open(key: CryptoKey) {
    this.key = key;
    this.recs.clear();
    const rows = await this.persist.getAll<DiskRecord & { k: string }>('records');
    for (const r of rows) {
      try {
        const env = await decryptJson<Envelope>(key, r.box, r.k);
        this.recs.set(r.k, env);
      } catch {
        // A record that fails authentication is skipped rather than crashing the app.
        console.warn('Skipped unreadable record');
      }
    }
    this.emit();
  }

  /** Encrypt a small private value with the device data key (e.g. account keys). */
  async sealLocal(name: string, value: unknown) {
    if (!this.key) throw new Error('Store is locked');
    await this.persist.put('kv', `sealed:${name}`, await encryptJson(this.key, value, `sealed:${name}`));
  }
  async openLocal<T>(name: string): Promise<T | null> {
    if (!this.key) return null;
    const box = await this.persist.get<string>('kv', `sealed:${name}`);
    if (!box) return null;
    try { return await decryptJson<T>(this.key, box, `sealed:${name}`); } catch { return null; }
  }
  async dropLocal(name: string) { await this.persist.del('kv', `sealed:${name}`); }

  lock() { this.key = null; this.recs.clear(); this.emit(); }

  all<K extends Kind>(kind: K): KindMap[K][] {
    let c = this.cache.get(kind);
    if (!c) {
      c = [...this.recs.values()].filter((e) => e.kind === kind && !e.deleted).map((e) => e.data);
      this.cache.set(kind, c);
    }
    return c as KindMap[K][];
  }

  get<K extends Kind>(kind: K, id: string): KindMap[K] | undefined {
    const e = this.recs.get(rkey(kind, id));
    return e && !e.deleted ? (e.data as KindMap[K]) : undefined;
  }

  envelope(kind: Kind, id: string) { return this.recs.get(rkey(kind, id)); }
  envelopes() { return [...this.recs.values()]; }

  private async write(env: Envelope, local: boolean) {
    if (!this.key) throw new Error('Store is locked');
    const k = rkey(env.kind, env.id);
    const prev = this.recs.get(k);
    this.recs.set(k, env);
    this.emit();
    await this.persist.put('records', k, { k, box: await encryptJson(this.key, env, k) });
    if (local) {
      // Remember where the record was before the first unsent change, so the sync can clear the other place.
      const queued = await this.persist.get<OutboxItem>('outbox', k);
      const was = queued ? pick(queued) : prev ? { was: privacy(prev), wasAt: prev.updatedAt } : {};
      await this.persist.put('outbox', k, { kind: env.kind, id: env.id, at: env.updatedAt, ...was } satisfies OutboxItem);
      this.onLocalChange?.();
    }
  }

  async put<K extends Kind>(kind: K, value: KindMap[K] & { id: string }) {
    if (kind === 'safety') {
      // Who first saved a plan never changes; a plan new on this device gets the signed-in account.
      const prev = this.recs.get(rkey(kind, value.id));
      const createdBy = prev && !prev.deleted ? (prev.data as SafetyPlan | null)?.createdBy : this.accountId ?? undefined;
      const { createdBy: _given, ...rest } = value as SafetyPlan;
      void _given;
      value = (createdBy ? { ...rest, createdBy } : rest) as unknown as KindMap[K] & { id: string };
    }
    // Always newer than the version here (or its deletion), even one dated ahead by another device's clock. Two
    // after it, so the deletion a switch between private and shared writes, dated one before this version, is
    // still newer than the version it clears.
    const prev = this.recs.get(rkey(kind, value.id));
    await this.write({ kind, id: value.id, updatedAt: Math.max(Date.now(), prev ? prev.updatedAt + 2 : 0), deleted: false, data: value }, true);
  }

  async putMany<K extends Kind>(kind: K, values: (KindMap[K] & { id: string })[]) {
    for (const v of values) await this.put(kind, v);
  }

  async patch<K extends Kind>(kind: K, id: string, changes: Partial<KindMap[K]>) {
    const cur = this.get(kind, id);
    if (!cur) return;
    await this.put(kind, { ...cur, ...changes } as KindMap[K] & { id: string });
  }

  async remove(kind: Kind, id: string) {
    const prev = this.recs.get(rkey(kind, id));
    if (!prev) return;
    // Always newer than the version it deletes (in the same millisecond, or one dated ahead by another device's clock).
    await this.write({ kind, id, updatedAt: Math.max(Date.now(), prev.updatedAt + 1), deleted: true, data: null, ...(isPrivate(prev) ? { priv: true } : {}) }, true);
  }

  /** Merge a change that came from another device. Last write wins. Returns true if applied. */
  async applyRemote(env: Envelope): Promise<boolean> {
    const cur = this.recs.get(rkey(env.kind, env.id));
    if (cur && cur.updatedAt >= env.updatedAt) return false;
    await this.write(env, false);
    return true;
  }

  /** Take a change from another device even though this one looks newer (see SyncEngine: own private slot rows). */
  async replaceRemote(env: Envelope) { await this.write(env, false); }

  async outbox(): Promise<OutboxItem[]> {
    return this.persist.getAll('outbox');
  }

  /**
   * Remove an outbox item, unless the record changed again after `at`. If it did, and `uploaded` says what the
   * server now has (private or shared, and its change time), the newer change remembers that as where the record was.
   */
  async clearOutbox(kind: Kind, id: string, at: number, uploaded?: WasHint) {
    const k = rkey(kind, id);
    const cur = await this.persist.get<OutboxItem>('outbox', k);
    if (!cur) return;
    if (cur.at <= at) await this.persist.del('outbox', k);
    else if (uploaded) await this.persist.put('outbox', k, { ...cur, ...uploaded } satisfies OutboxItem);
  }

  /** The queued change for a record, if any. */
  async queued(kind: Kind, id: string) { return this.persist.get<OutboxItem>('outbox', rkey(kind, id)); }

  /** Forget a queued re-save of someone else's row (`disown`). A change of this account's own stays queued. */
  async dropDisown(kind: Kind, id: string) {
    const k = rkey(kind, id);
    if ((await this.persist.get<OutboxItem>('outbox', k))?.disown) await this.persist.del('outbox', k);
  }

  /**
   * Queue one record to be uploaded again (for example, to re-encrypt it with a new circle key). `wake: false`
   * doesn't start a sync (the caller uploads it itself).
   */
  async requeue(kind: Kind, id: string, hint?: WasHint, disown = false, wake = true) {
    const e = this.recs.get(rkey(kind, id));
    if (!e) return;
    await this.queue(e, hint, disown);
    if (wake) this.onLocalChange?.();
  }

  /** Queue a record as it is now. A change already waiting keeps where the record was before it. */
  private async queue(e: Envelope, hint?: WasHint, disown = false) {
    const k = rkey(e.kind, e.id);
    const queued = await this.persist.get<OutboxItem>('outbox', k);
    const was = hint && !queued?.was ? hint : queued ? pick(queued) : { was: privacy(e), wasAt: e.updatedAt };
    // A change already waiting here is this account's own: it is never uploaded without its name.
    const off = queued ? queued.disown : disown || undefined;
    await this.persist.put('outbox', k, { kind: e.kind, id: e.id, at: e.updatedAt, ...was, ...(off ? { disown: true as const } : {}) } satisfies OutboxItem);
  }

  /** Queue every record for upload (used when a circle is first connected). */
  async queueAll() {
    for (const e of this.recs.values()) await this.queue(e);
    this.onLocalChange?.();
  }
}

export function useStoreVersion(store: Store) {
  return useSyncExternalStore(store.subscribe, store.getVersion);
}
