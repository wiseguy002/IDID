import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FakeServer } from './fakeRemote';
import type { Remote } from './remote';

const h = vi.hoisted(() => ({ remote: null as unknown }));
vi.mock('../db', async () => {
  const { memoryPersist } = await import('../data/idb');
  const { Store } = await import('../data/store');
  const persist = memoryPersist();
  return { persist, store: new Store(persist), getDevice: () => ({}), updateDevice: () => undefined, subscribeDevice: () => () => undefined, getActivity: () => ({}), factsFor: () => ({}) };
});
vi.mock('./supabase', () => ({
  cloudConfigured: () => true,
  supabase: () => ({ auth: { getSession: async () => ({ data: { session: { user: { id: 'u-me' } } } }) } }),
  SupabaseRemote: class { constructor() { return h.remote as object; } },
}));

const ITER = 100_000;
let stop: (() => void) | null = null;
afterEach(() => { stop?.(); stop = null; });

/**
 * This device: connected to a circle of its own holding two synced records. A host has another circle,
 * with three records, and has made an invite for it.
 */
async function ready(role: 'member' | 'viewer' = 'member') {
  vi.resetModules();
  const { FakeServer } = await import('./fakeRemote');
  const { createAccount, createCircle, makeInvite, serialiseSession } = await import('./keys');
  const { newAesKey } = await import('../data/crypto');
  const { store } = await import('../db');
  const server: FakeServer = new FakeServer();
  const hostR = server.as('u-host'), meR: Remote = server.as('u-me');
  const host = await createCircle(hostR, await createAccount(hostR, 'host pass phrase', ITER));
  await hostR.push(host.circleId, ['1', '2', '3'].map((n) => ({ rid: n.repeat(40), ct: 'p:u-host:x' })));
  const mine = await createCircle(meR, await createAccount(meR, 'my pass phrase', ITER));
  const token = await makeInvite(hostR, host, role);

  await store.open(await newAesKey());
  await store.put('members', { id: 'me', name: 'Me', userId: 'u-me' } as never);
  await store.put('comfort', { id: 'c1' } as never);
  await store.sealLocal('account', await serialiseSession(mine, 'me@example.test'));
  h.remote = meR;
  const account = await import('./account');
  stop = account.lockAccount;
  await account.resume();
  await account.syncNow();
  const count = (circle: string) => [...server.records.values()].filter((r) => r.circle_id === circle).length;
  expect(count(mine.circleId)).toBe(2);
  const mineKept = () => server.members.some((m) => m.circle_id === mine.circleId && m.user_id === 'u-me');
  return { server, meR, host, mine, token, account, store, count, mineKept };
}

describe('joining from a circle of your own', () => {
  it('removes the old circle once everything is safely in the new one', async () => {
    const t = await ready();
    await t.store.put('comfort', { id: 'c2' } as never); // not uploaded yet
    await t.account.join(t.token);
    expect(t.mineKept()).toBe(false);
    expect(t.count(t.mine.circleId)).toBe(0);
    expect(t.count(t.host.circleId)).toBe(6);
    expect(await t.store.outbox()).toEqual([]);
  }, 30000);

  it('keeps the old circle when the new one holds rows back', async () => {
    const t = await ready();
    t.server.slotLimit = 0; // no room for the private one of the two
    await t.account.join(t.token);
    expect(t.mineKept()).toBe(true);
    expect(t.count(t.mine.circleId)).toBe(2);
    expect(await t.store.outbox()).toHaveLength(1);
    expect(t.account.getAccount()).toMatchObject({ circleId: t.host.circleId, heldBack: 1 });
  }, 30000);

  it('keeps the old circle when joining as view-only', async () => {
    const t = await ready('viewer');
    await t.account.join(t.token);
    expect(t.mineKept()).toBe(true);
    expect(t.count(t.mine.circleId)).toBe(2);
    expect(await t.store.outbox()).not.toHaveLength(0);
    expect(t.store.get('comfort', 'c1')).toBeDefined();
  }, 30000);

  it('keeps the old circle when it could not be brought up to date first', async () => {
    const t = await ready();
    const push = t.meR.push.bind(t.meR);
    t.meR.push = async (c, rows) => { if (c === t.mine.circleId) throw new Error('network'); return push(c, rows); };
    await t.store.put('comfort', { id: 'c2' } as never);
    await t.account.join(t.token);
    expect(t.mineKept()).toBe(true);
    expect(t.count(t.host.circleId)).toBe(6);
  }, 30000);

  it('keeps the old circle when it cannot check who else is in it', async () => {
    const t = await ready();
    const members = t.meR.circleMembers.bind(t.meR);
    t.meR.circleMembers = async (c) => { if (c === t.mine.circleId) throw new Error('network'); return members(c); };
    await t.account.join(t.token);
    expect(t.mineKept()).toBe(true);
  }, 30000);
});

describe('invites from this account', () => {
  it('join suggests the person the invite was for, found by the secret in the link', async () => {
    const t = await ready();
    const { Store } = await import('../data/store');
    const { memoryPersist } = await import('../data/idb');
    const { newAesKey } = await import('../data/crypto');
    const { SyncEngine } = await import('./engine');
    const { createInviteRecords } = await import('./invites');
    const hostStore = new Store(memoryPersist());
    await hostStore.open(await newAesKey());
    const hostR = t.server.as('u-host');
    await createInviteRecords(hostStore, hostR, t.host, { name: 'Someone else', memberId: 'other', role: 'member', contact: '' }, null, 'https://app.example/');
    const { link } = await createInviteRecords(hostStore, hostR, t.host, { name: 'Me', memberId: 'me-there', role: 'member', contact: '' }, null, 'https://app.example/');
    let v = { lastSeq: 0 };
    await new SyncEngine(hostStore, hostR, t.host, { load: async () => v, save: async (x) => { v = x; } }).sync();
    const r = await t.account.join(link.link.split('#invite=')[1]);
    expect(r.suggestedMemberId).toBe('me-there');
    expect(t.store.all('inviteLinks')).toEqual([]); // the host's link never reaches this device
  }, 30000);

  it('says so gently when the circle has reached its limit for invites', async () => {
    const t = await ready();
    for (let i = 0; i < 20; i++) await t.account.invitePerson({ name: `P${i}`, memberId: null, role: 'member', contact: '' });
    await expect(t.account.invitePerson({ name: 'One more', memberId: null, role: 'member', contact: '' })).rejects.toThrow('You’ve reached the limit for invites right now.');
    expect(t.store.all('inviteHints')).toHaveLength(20);
    expect(t.store.all('inviteLinks')).toHaveLength(20);
  }, 30000);

  it('the maker can cancel and renew; the owner cancels a member\'s invite by its match', async () => {
    const t = await ready();
    const made = await t.account.invitePerson({ name: 'Cam', memberId: null, role: 'member', contact: 'cam@example.test' });
    const renewed = await t.account.renewInvitation(made.hint.id);
    expect(t.server.invites.has(made.link.id)).toBe(false);
    expect(t.store.get('inviteHints', made.hint.id)?.cancelledAt).toBeTruthy();
    expect(renewed.link.contact).toBe('cam@example.test');
    expect(t.server.invites.has(renewed.link.id)).toBe(true);
    // Without this device's link record (as on the owner's device for someone else's invite): found by its match,
    // only when the row's maker is the account linked to the profile the hint names.
    await t.store.remove('inviteLinks', renewed.link.id);
    await t.store.patch('inviteHints', renewed.hint.id, { createdBy: 'me' });
    await t.account.cancelInvitation(renewed.hint.id);
    expect(t.server.invites.has(renewed.link.id)).toBe(false);
    // Nowhere to find its link (not the maker, and not listed): never shown as canceled while it may still work.
    const other = await t.account.invitePerson({ name: 'Tia', memberId: null, role: 'member', contact: '' });
    await t.store.remove('inviteLinks', other.link.id);
    t.server.invites.get(other.link.id)!.hint_match = null;
    await expect(t.account.cancelInvitation(other.hint.id)).rejects.toThrow(/Only whoever made this invite/);
    expect(t.store.get('inviteHints', other.hint.id)?.cancelledAt).toBeNull();
    // The server deletes nothing (someone else's invite, or already gone): not marked canceled either.
    const third = await t.account.invitePerson({ name: 'Uma', memberId: null, role: 'member', contact: '' });
    const revoke = t.meR.revokeInvite.bind(t.meR);
    t.meR.revokeInvite = async () => { throw new Error('This invite wasn’t canceled.'); };
    await expect(t.account.cancelInvitation(third.hint.id)).rejects.toThrow(/wasn’t canceled/);
    expect(t.store.get('inviteHints', third.hint.id)?.cancelledAt).toBeNull();
    t.meR.revokeInvite = revoke;
    // A link that already stopped working (gone from the maker's own list) is marked canceled, and can be renewed.
    t.server.invites.delete(third.link.id);
    const again = await t.account.renewInvitation(third.hint.id);
    expect(t.store.get('inviteHints', third.hint.id)?.cancelledAt).toBeTruthy();
    expect(t.server.invites.has(again.link.id)).toBe(true);
  }, 30000);

  it('a repointed match: the maker cancels their own invite, never the one the match now names', async () => {
    const t = await ready();
    const a = await t.account.invitePerson({ name: 'Cam', memberId: null, role: 'member', contact: '' });
    const b = await t.account.invitePerson({ name: 'Tia', memberId: null, role: 'member', contact: '' });
    // Anyone who can add to the circle can edit a shared hint: Cam's now carries Tia's match.
    await t.store.patch('inviteHints', a.hint.id, { match: b.hint.match });
    await t.account.cancelInvitation(a.hint.id);
    expect(t.server.invites.has(a.link.id)).toBe(false);
    expect(t.server.invites.has(b.link.id)).toBe(true);
    // Renewing goes by the link too.
    await t.store.patch('inviteHints', b.hint.id, { match: a.hint.match });
    const c = await t.account.invitePerson({ name: 'Uma', memberId: null, role: 'member', contact: '' });
    await t.store.patch('inviteHints', b.hint.id, { match: c.hint.match });
    await t.account.renewInvitation(b.hint.id);
    expect(t.server.invites.has(b.link.id)).toBe(false);
    expect(t.server.invites.has(c.link.id)).toBe(true);
  }, 30000);

  it('without the link (the owner), a match is used only if the row was made by the account the hint names', async () => {
    const t = await ready();
    await t.store.put('members', { id: 'bo', name: 'Bo', userId: 'u-bo' } as never);
    const inv = await t.account.invitePerson({ name: 'Cam', memberId: null, role: 'member', contact: '' });
    await t.store.remove('inviteLinks', inv.link.id);
    // The hint names someone else as its maker (or nobody linked): refused, and not marked canceled.
    for (const createdBy of ['bo', null, 'not-a-profile']) {
      await t.store.patch('inviteHints', inv.hint.id, { createdBy });
      await expect(t.account.cancelInvitation(inv.hint.id)).rejects.toThrow(/wasn’t canceled/);
      expect(t.server.invites.has(inv.link.id)).toBe(true);
      expect(t.store.get('inviteHints', inv.hint.id)?.cancelledAt).toBeNull();
    }
    await t.store.patch('inviteHints', inv.hint.id, { createdBy: 'me' });
    await t.account.cancelInvitation(inv.hint.id);
    expect(t.server.invites.has(inv.link.id)).toBe(false);
  }, 30000);
});

describe('server limits', () => {
  const full = async () => { throw new Error('limit reached'); };

  it('says so gently for circles, shared views and reminders, and keeps other errors as they are', async () => {
    const t = await ready();
    const before = t.account.getAccount().circleId;
    t.meR.createCircle = full;
    await expect(t.account.startCircle()).rejects.toThrow('You’ve reached the limit for circles right now.');
    expect(t.account.getAccount().circleId).toBe(before);
    t.meR.createCareShare = full;
    await expect(t.account.createCareShare({ consentedAt: 1, expiresAt: null } as never)).rejects.toThrow('You’ve reached the limit for shared views right now. Remove one you no longer need, then try again.');
    expect(t.store.all('careShares')).toEqual([]);
    t.meR.replaceOwnReminders = full;
    await expect(t.account.scheduleServerReminders()).rejects.toThrow('You’ve reached the limit for reminders right now.');
    t.meR.createCircle = async () => { throw new Error('offline'); };
    await expect(t.account.startCircle()).rejects.toThrow('offline');
  }, 30000);
});
