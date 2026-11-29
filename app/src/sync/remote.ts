/** What revokeInvite says when nothing was canceled. */
export const NOT_CANCELED = 'This invite wasn’t canceled. It may already be used or gone, or only whoever made it, or the circle’s owner, can cancel it.';

/** Everything the sync engine needs from the server. Implemented by Supabase (and a fake for tests). */
export interface ProfileRow {
  id: string;
  public_key: JsonWebKey;
  wrapped_private_key: string;
  key_salt: string;
  key_iterations: number;
  sealed_personal_key: string;
}
export type CircleRole = 'owner' | 'member' | 'viewer';
export interface MembershipRow { circle_id: string; user_id: string; role: CircleRole; sealed_circle_key: string; created_at?: string }
/** An invite as the circle sees it: whether it has been used, by whom, and when it expires. */
export interface InviteRow { id: string; created_at: string; expires_at: string; used_by: string | null; used_at: string | null; role: 'member' | 'viewer'; created_by: string; /** SHA-256 of the link's secret, to match it to a name; null from an older app. */ hint_match: string | null }
/** A care-team share as its owner sees it (the summary itself is ciphertext). */
export interface CareShareRow { id: string; views: number; last_viewed_at: string | null; updated_at: string; expires_at: string | null }
export interface RecordRow { rid: string; ct: string; seq: number; /** The account that last wrote it (set by the server). */ updated_by?: string }
export interface ReminderRow { user_id: string; kind: 'appointment' | 'checkin' | 'observation' | 'kindness' | 'tip' | 'checkon' | 'med'; fire_at: string; tag: string; minutes_before?: number | null }
export interface PushSub { endpoint: string; p256dh: string; auth: string }

export interface Remote {
  userId(): string | null;
  getProfile(): Promise<ProfileRow | null>;
  putProfile(p: ProfileRow): Promise<void>;
  myMemberships(): Promise<MembershipRow[]>;
  circleMembers(circleId: string): Promise<MembershipRow[]>;
  createCircle(sealedKey: string): Promise<string>;
  createInvite(circleId: string, wrappedKey: string, role?: 'member' | 'viewer', hintMatch?: string): Promise<string>;
  /** Only invites this account made, or all of them for the circle's owner. */
  listInvites(circleId: string): Promise<InviteRow[]>;
  /** Throws NOT_CANCELED if no invite was deleted (already gone, or not this account's to cancel). */
  revokeInvite(inviteId: string): Promise<void>;
  /** Owner only: let someone add and change things ('member') or only view ('viewer'). */
  setMemberRole(circleId: string, userId: string, role: 'member' | 'viewer'): Promise<void>;
  /** Owner only: make someone already in the circle its owner; the caller stays as a member. */
  transferOwnership(circleId: string, newOwner: string): Promise<void>;
  getInvite(inviteId: string): Promise<{ circle_id: string; wrapped_circle_key: string } | null>;
  acceptInvite(inviteId: string, sealedKey: string): Promise<string>;
  removeMember(circleId: string, userId: string): Promise<void>;
  /** Owner only: delete a circle and everything stored in it. */
  deleteCircle(circleId: string): Promise<void>;
  pull(circleId: string, afterSeq: number, limit: number): Promise<RecordRow[]>;
  /** One record by its id (with who last wrote it), or null. */
  getRecord(circleId: string, rid: string): Promise<RecordRow | null>;
  /** Public keys of everyone in the circle (members only). */
  circlePublicKeys(circleId: string): Promise<{ user_id: string; public_key: JsonWebKey }[]>;
  /**
   * Owner only, in one step: replace every member's sealed circle key, save the keyring record and cancel unused
   * invites. Returns how many invites were cancelled and the keyring's change number.
   */
  rotateCircleKey(circleId: string, sealed: Record<string, string>, keyring: string): Promise<{ cancelled: number; seq: number }>;
  /**
   * Save records, returning the ids of those saved. Over a record limit (the circle's shared records, or this
   * account's own private ones in the circle) new records are skipped (they're missing from the result) while
   * changes to existing ones still save.
   */
  push(circleId: string, rows: { rid: string; ct: string }[]): Promise<string[]>;
  /**
   * Owner only: save existing records again (for a new key) without putting this account's name on them: "who
   * last wrote it" is cleared. Never creates a record. Returns the ids saved; for anyone but the owner nothing is
   * saved. A server without this writes nothing and returns every id (the rows stay on the earlier key).
   */
  disown(circleId: string, rows: { rid: string; ct: string }[]): Promise<string[]>;
  subscribe(circleId: string, onChange: () => void): () => void;
  /** Replace this user's unsent appointment, check-in and suggestion reminders. */
  replaceOwnReminders(rows: ReminderRow[]): Promise<void>;
  addReminder(row: ReminderRow): Promise<void>;
  savePushSubscription(s: PushSub): Promise<void>;
  createCareShare(expiresAt: string | null): Promise<string>;
  updateCareShare(id: string, ct: string, expiresAt: string | null): Promise<void>;
  deleteCareShare(id: string): Promise<void>;
  listCareShares(): Promise<CareShareRow[]>;
}
