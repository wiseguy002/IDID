/**
 * Invites, split in two. The link and the server's invite id (either is enough to join) stay in a private
 * record on its maker's devices (`inviteLinks`). The circle sees only a hint (`inviteHints`): who it's for, and
 * `match`, the SHA-256 of the link's secret, which the server also keeps (`hint_match`) so the maker and the
 * circle's owner can match their invite list to names, and the person joining can find who it was for.
 */
import type { Store } from '../data/store';
import type { Invitation, InviteHint, InviteLink, Member } from '../types';
import { inviteMatch, makeInvite, type CircleSession } from './keys';
import type { InviteRow, Remote } from './remote';

export type InviteStatus = 'waiting' | 'joined' | 'expired' | 'cancelled';

/** How long a link works (the server's rule). */
const LIFETIME = 7 * 86400000;

/** The token after `#invite=` (or the token itself). */
export const tokenOf = (link: string) => (link.includes('#invite=') ? link.split('#invite=')[1] : link.trim());

/** The match of the secret in a token, or null if there is no secret. */
async function matchOf(token: string): Promise<string | null> {
  const secret = token.split('.')[1];
  if (!secret) return null;
  try { return await inviteMatch(secret); } catch { return null; }
}

/** Make an invite: the server row (with its match), this device's private link record, and the shared hint. */
export async function createInviteRecords(
  store: Store, remote: Remote, s: CircleSession,
  o: { name: string; memberId: string | null; role: 'member' | 'viewer'; contact: string }, createdBy: string | null, base: string,
): Promise<{ hint: InviteHint; link: InviteLink }> {
  const token = await makeInvite(remote, s, o.role);
  const hint: InviteHint = { id: crypto.randomUUID(), name: o.name, memberId: o.memberId, role: o.role, createdBy, createdAt: Date.now(), cancelledAt: null, match: await matchOf(token) };
  const link: InviteLink = { id: token.split('.')[0], hintId: hint.id, link: `${base}#invite=${token}`, contact: o.contact };
  await store.put('inviteLinks', link);
  await store.put('inviteHints', hint);
  return { hint, link };
}

/** Who an invite was for, found by the secret in its token, or an older app's record by its id. */
export async function inviteFor(store: Store, token: string): Promise<{ memberId: string | null } | undefined> {
  const match = await matchOf(token);
  const hints = match ? store.all('inviteHints').filter((h) => h.match === match) : [];
  // Two names with one match: someone copied it, so suggest nobody.
  if (hints.length > 1) return undefined;
  return hints[0] ?? store.get('invitations', token.split('.')[0]);
}

/** The id of the hint made from an older app's record, the same on every device (a one-way hash of the invite id). */
async function oldHintId(inviteId: string) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`idid-old-invite:${inviteId}`)));
  return `old-${[...d].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/** Turn an older app's shared invitation into a private link record and a shared hint, then delete it. */
export async function convertOld(store: Store, inv: Invitation) {
  const hintId = await oldHintId(inv.id);
  const hint: InviteHint = { id: hintId, name: inv.name, memberId: inv.memberId, role: inv.role, createdBy: inv.createdBy, createdAt: inv.createdAt, cancelledAt: inv.cancelledAt, match: await matchOf(tokenOf(inv.link)) };
  await store.put('inviteLinks', { id: inv.id, hintId, link: inv.link, contact: inv.contact });
  await store.put('inviteHints', hint);
  await store.remove('invitations', inv.id);
}

/**
 * The server's invite list by `hint_match` (by id for rows without one, from older apps or an older server). A
 * match listed more than once (copied from another invite's shared hint, before the server refused that) matches
 * no name: those rows are listed by id, so they show as unknown and can't be canceled by name.
 */
export function byMatch(rows: InviteRow[]): Map<string, InviteRow> {
  const count = new Map<string, number>();
  for (const r of rows) if (r.hint_match) count.set(r.hint_match, (count.get(r.hint_match) ?? 0) + 1);
  return new Map(rows.map((r) => [r.hint_match && count.get(r.hint_match) === 1 ? r.hint_match : r.id, r]));
}

/**
 * An invite's status from the server row. Without a row (the server lists invites only to their maker and the
 * owner, and drops old expired ones) only what is certain is said: canceled, or past its 7 days; otherwise null.
 */
export function statusOf(hint: Pick<InviteHint, 'cancelledAt' | 'createdAt'>, row: InviteRow | undefined, now = Date.now()): InviteStatus | null {
  if (row?.used_by) return 'joined';
  if (hint.cancelledAt) return 'cancelled';
  if (row) return Date.parse(row.expires_at) < now ? 'expired' : 'waiting';
  return hint.createdAt + LIFETIME < now ? 'expired' : null;
}

/** One invite as this account sees it. */
export interface InviteItem {
  key: string;
  /** Who it's for; '' when unknown (an invite made by an older app). */
  name: string;
  role: 'member' | 'viewer';
  memberId: string | null;
  createdAt: number;
  hint: InviteHint | null;
  /** The private link: only on its maker's devices. Sending and new links need it. */
  link: InviteLink | null;
  /** The server's row: only for its maker and the circle's owner. */
  row: InviteRow | undefined;
  /** null: this account can't see it (it shows as "Invite for <name>"), or the statuses aren't loaded. */
  status: InviteStatus | null;
}

/**
 * Every invite this account can see, newest first: hints (with the link if this device has it), older apps'
 * records, and server rows that match no name. `rows` is null until the server's list has been read.
 */
export function inviteItems(
  d: { hints: InviteHint[]; links: InviteLink[]; old: Invitation[]; members: Member[] },
  rows: Map<string, InviteRow> | null, o: { me: string | null; isOwner: boolean; now?: number },
): InviteItem[] {
  const now = o.now ?? Date.now();
  const mine = (memberId: string | null) => !!o.me && !!memberId && d.members.find((m) => m.id === memberId)?.userId === o.me;
  const used = new Set<InviteRow>();
  const out: InviteItem[] = [];
  for (const h of d.hints) {
    const link = d.links.find((l) => l.hintId === h.id) ?? null;
    // With this device's link, only its own row (a shared hint's match can be edited to point elsewhere).
    const row = !rows ? undefined : link ? [...rows.values()].find((r) => r.id === link.id) : h.match ? rows.get(h.match) : undefined;
    if (row) used.add(row);
    const sees = !!rows && (!!link || o.isOwner || mine(h.createdBy));
    // The maker lists all of their own invites, so for them a missing row means it no longer works.
    const st = sees ? statusOf(h, row, now) ?? (link ? 'cancelled' : null) : null;
    out.push({ key: `h:${h.id}`, name: h.name, role: h.role, memberId: h.memberId, createdAt: h.createdAt, hint: h, link, row, status: st });
  }
  for (const inv of d.old) {
    const row = rows?.get(inv.id);
    if (row) used.add(row);
    const sees = !!rows && (!!row || o.isOwner || mine(inv.createdBy));
    out.push({ key: `o:${inv.id}`, name: inv.name, role: inv.role, memberId: inv.memberId, createdAt: inv.createdAt, hint: null, link: null, row, status: sees ? statusOf(inv, row, now) : null });
  }
  for (const row of rows?.values() ?? []) {
    // Unmatched rows still waiting: only the maker's and the owner's (a server without the new rules lists more).
    if (used.has(row) || row.used_by || Date.parse(row.expires_at) < now || !(o.isOwner || row.created_by === o.me)) continue;
    out.push({ key: `r:${row.id}`, name: '', role: row.role, memberId: null, createdAt: Date.parse(row.created_at), hint: null, link: null, row, status: 'waiting' });
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

/** Shown in lists: waiting, expired, or (for people who can't see the status) still within its 7 days. */
export function isOpen(i: InviteItem, now = Date.now()) {
  if (i.status) return i.status === 'waiting' || i.status === 'expired';
  return !i.hint?.cancelledAt && i.createdAt + LIFETIME > now;
}
