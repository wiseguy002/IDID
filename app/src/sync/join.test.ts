import { describe, expect, it } from 'vitest';
import { memoryPersist } from '../data/idb';
import { KINDS, Store } from '../data/store';
import { fromB64, newAesKey } from '../data/crypto';
import { FakeServer } from './fakeRemote';
import { SyncEngine } from './engine';
import { createAccount, createCircle, inviteMatch, joinWithInvite, makeInvite, openCircle } from './keys';
import { byMatch, createInviteRecords, inviteFor, inviteItems, statusOf } from './invites';
import { mergeMember } from '../lib/merge';
import type { Entry, Member } from '../types';

const ITER = 100_000;
const person = (id: string, over: Partial<Member> = {}): Member => ({ id, name: id, role: 'self', tracked: true, canView: true, canObserve: true, color: '', createdAt: 0, ...over });
const entry = (id: string, over: Partial<Entry>): Entry => ({
  id, subjectId: '', authorId: '', occurredAt: 1, loggedAt: 1, updatedAt: 1, timeApprox: false, location: '', triggers: [], mood: null, feelings: [],
  frontingPartIds: [], frontingUnknown: false, coFronting: false, coFrontPartIds: [], lostTime: false, possibleCause: '', duration: null,
  noticedByIds: [], noticedByOthers: '', intensity: null, notes: '', visibility: 'circle', followUps: [], ...over,
});
const mem = () => { let v = { lastSeq: 0 }; return { load: async () => v, save: async (x: typeof v) => { v = x; } }; };
async function device() { const s = new Store(memoryPersist()); await s.open(await newAesKey()); return s; }

describe('a family member joins after starting on their own', () => {
  it('moves their own circle into the family circle with one profile, private entries still private', async () => {
    const server = new FakeServer();
    const momR = server.as('u-mom'), samR = server.as('u-sam');

    // Mom's circle, with a profile she made for Sam and an invite for him.
    const mom = await createAccount(momR, 'mom pass phrase', ITER);
    const momCircle = await createCircle(momR, mom);
    const m = await device();
    await m.put('members', person('mom', { role: 'family', tracked: false, userId: 'u-mom' }));
    await m.put('members', person('sam', { name: 'Sam' }));
    await m.put('entries', entry('mom-saw', { subjectId: 'sam', authorId: 'mom', notes: 'from mom' }));
    const token = await makeInvite(momR, momCircle);
    await m.put('invitations', { id: token.split('.')[0], name: 'Sam', memberId: 'sam', role: 'member', link: '', contact: '', createdBy: 'mom', createdAt: 1, cancelledAt: null });
    const mEng = new SyncEngine(m, momR, momCircle, mem());
    mEng.myMemberIds = () => ['mom'];
    await mEng.sync();

    // Sam started on his own, with his own circle and journal. Lots of records, so his sync cursor is high.
    const sam = await createAccount(samR, 'sam pass phrase', ITER);
    const samSolo = await createCircle(samR, sam);
    const s = await device();
    await s.put('members', person('me', { name: 'Sam', userId: 'u-sam' }));
    for (let i = 0; i < 30; i++) await s.put('entries', entry(`own-${i}`, { subjectId: 'me', authorId: 'me', notes: `mine ${i}` }));
    await s.put('entries', entry('secret', { subjectId: 'me', authorId: 'me', visibility: 'private', notes: 'only sam' }));
    const soloState = mem();
    await new SyncEngine(s, samR, samSolo, soloState).sync();
    expect((await soloState.load()).lastSeq).toBeGreaterThan(0);

    // Sam joins Mom's circle: fresh cursor, upload everything, pull, then merge into Mom's profile for him.
    const joined = await joinWithInvite(samR, sam, token);
    await s.queueAll();
    const sEng = new SyncEngine(s, samR, joined, mem());
    sEng.myMemberIds = () => ['me', 'sam'];
    await sEng.sync();
    expect(s.get('entries', 'mom-saw')?.notes).toBe('from mom'); // pulled from the new circle
    expect(s.get('invitations', token.split('.')[0])?.memberId).toBe('sam'); // the invite says who it was for
    await mergeMember(s, 'me', 'sam');
    await s.patch('members', 'sam', { userId: 'u-sam' });
    await sEng.sync();
    await server.as('u-sam').deleteCircle(samSolo.circleId); // his old solo circle

    // Mom sees one Sam, with his entries, but not his private one.
    await mEng.sync();
    expect(m.all('members').map((x) => x.id).sort()).toEqual(['mom', 'sam']);
    expect(m.get('members', 'sam')?.userId).toBe('u-sam');
    expect(m.all('entries').filter((e) => e.subjectId === 'sam')).toHaveLength(31);
    expect(m.get('entries', 'secret')).toBeUndefined();
    expect(JSON.stringify(KINDS.map((k) => m.all(k)))).not.toContain('"me"');
    // Sam still has his private entry, now on his merged profile; his old circle is gone.
    expect(s.get('entries', 'secret')).toMatchObject({ subjectId: 'sam', notes: 'only sam' });
    expect((await samR.myMemberships()).map((x) => x.circle_id)).toEqual([momCircle.circleId]);
    // A new device for Sam opens the family circle.
    expect((await openCircle(samR, sam))?.circleId).toBe(momCircle.circleId);
  }, 30000);

  it('view-only members can read but their device never uploads', async () => {
    const server = new FakeServer();
    const ownerR = server.as('u-a'), viewR = server.as('u-v');
    const owner = await createAccount(ownerR, 'owner pass phrase', ITER);
    const circle = await createCircle(ownerR, owner);
    const a = await device();
    await a.put('entries', entry('e1', { subjectId: 'x', authorId: 'x', notes: 'shared' }));
    await new SyncEngine(a, ownerR, circle, mem()).sync();

    const viewer = await joinWithInvite(viewR, await createAccount(viewR, 'viewer pass phrase', ITER), await makeInvite(ownerR, circle, 'viewer'));
    const v = await device();
    await v.put('entries', entry('v1', { subjectId: 'x', authorId: 'y', notes: 'viewer wrote this' }));
    const vEng = new SyncEngine(v, viewR, viewer, mem());
    vEng.readOnly = true;
    await vEng.sync();
    expect(vEng.status).toBe('idle');
    expect(v.get('entries', 'e1')?.notes).toBe('shared');
    await expect(viewR.push(circle.circleId, [{ rid: 'r'.repeat(20), ct: 'x' }])).rejects.toThrow(/view only/);
    const b = await device();
    await new SyncEngine(b, ownerR, circle, mem()).sync();
    expect(b.get('entries', 'v1')).toBeUndefined();
  }, 30000);

  it('view-only people cannot wake others, and invites are canceled only by their maker or the owner', async () => {
    const server = new FakeServer();
    const ownerR = server.as('u-a'), memR = server.as('u-m'), viewR = server.as('u-v');
    const circle = await createCircle(ownerR, await createAccount(ownerR, 'owner pass phrase', ITER));
    await joinWithInvite(memR, await createAccount(memR, 'member pass phrase', ITER), await makeInvite(ownerR, circle));
    await joinWithInvite(viewR, await createAccount(viewR, 'viewer pass phrase', ITER), await makeInvite(ownerR, circle, 'viewer'));
    const wake = { user_id: 'u-a', kind: 'checkon' as const, fire_at: new Date().toISOString(), tag: 'checkon-1' };
    await expect(viewR.addReminder(wake)).rejects.toThrow(/rls/);
    await memR.addReminder(wake);
    expect(server.reminders.some((r) => r.tag === 'checkon-1' && r.created_by === 'u-m')).toBe(true);

    const ownerInvite = (await makeInvite(ownerR, circle)).split('.')[0];
    const memberInvite = (await makeInvite(memR, circle)).split('.')[0];
    const memberInvite2 = (await makeInvite(memR, circle)).split('.')[0];
    await expect(memR.revokeInvite(ownerInvite)).rejects.toThrow(/wasn’t canceled/);
    expect(server.invites.has(ownerInvite)).toBe(true);
    await memR.revokeInvite(memberInvite);
    expect(server.invites.has(memberInvite)).toBe(false);
    await ownerR.revokeInvite(memberInvite2);
    expect(server.invites.has(memberInvite2)).toBe(false);
    expect((await ownerR.listInvites(circle.circleId)).find((i) => i.id === ownerInvite)?.created_by).toBe('u-a');
  }, 30000);

  it('the owner can hand the circle to someone in it, and stays as a member', async () => {
    const server = new FakeServer();
    const momR = server.as('u-mom'), samR = server.as('u-sam');
    const mom = await createAccount(momR, 'mom pass phrase', ITER);
    const circle = await createCircle(momR, mom);
    await joinWithInvite(samR, await createAccount(samR, 'sam pass phrase', ITER), await makeInvite(momR, circle));
    await expect(samR.transferOwnership(circle.circleId, 'u-sam')).rejects.toThrow(/owner/);
    await expect(momR.transferOwnership(circle.circleId, 'u-stranger')).rejects.toThrow(/join the circle first/);
    await momR.transferOwnership(circle.circleId, 'u-sam');
    const roles = Object.fromEntries((await samR.circleMembers(circle.circleId)).map((m) => [m.user_id, m.role]));
    expect(roles).toEqual({ 'u-mom': 'member', 'u-sam': 'owner' });
    await expect(momR.setMemberRole(circle.circleId, 'u-sam', 'viewer')).rejects.toThrow(/owner/);
    await samR.setMemberRole(circle.circleId, 'u-mom', 'viewer');
    expect((await samR.circleMembers(circle.circleId)).find((m) => m.user_id === 'u-mom')?.role).toBe('viewer');
  }, 30000);
});

describe('invites: the link stays with whoever made it, the name is shared', () => {
  /** Alex owns the circle; Bo can view and add; Vi can only view. Each has a linked profile on every device. */
  async function circle() {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b'), vR = server.as('u-v');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    const bC = await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), await makeInvite(aR, aC));
    const vC = await joinWithInvite(vR, await createAccount(vR, 'viewer pass phrase', ITER), await makeInvite(aR, aC, 'viewer'));
    const sess = { a: aC, b: bC, v: vC }, rem = { a: aR, b: bR, v: vR };
    const dev = async (who: 'a' | 'b' | 'v') => {
      const st = await device();
      const eng = new SyncEngine(st, rem[who], sess[who], mem());
      eng.readOnly = who === 'v';
      eng.mayBeOwner = who === 'a';
      return { st, eng, r: rem[who], s: sess[who] };
    };
    const a1 = await dev('a');
    await a1.st.put('members', person('ma', { name: 'Alex', userId: 'u-a' }));
    await a1.st.put('members', person('mb', { name: 'Bo', userId: 'u-b' }));
    await a1.st.put('members', person('cam', { name: 'Cam' }));
    await a1.st.put('members', person('tia', { name: 'Tia' }));
    await a1.eng.sync();
    return { server, aR, bR, vR, aC, bC, vC, dev, a1 };
  }
  const everything = (st: Store) => JSON.stringify(st.envelopes());

  it('makeInvite sends the server the match of the secret in the link', async () => {
    const c = await circle();
    const token = await makeInvite(c.aR, c.aC);
    const [id, secret] = token.split('.');
    const match = await inviteMatch(secret);
    expect(match).toMatch(/^[0-9a-f]{64}$/);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', fromB64(secret)));
    expect(match).toBe([...digest].map((b) => b.toString(16).padStart(2, '0')).join(''));
    expect(c.server.invites.get(id)?.hint_match).toBe(match);
  }, 30000);

  it('viewer receives neither link nor invite id', async () => {
    const c = await circle();
    const { hint, link } = await createInviteRecords(c.a1.st, c.aR, c.aC, { name: 'Cam', memberId: 'cam', role: 'member', contact: 'cam@example.test' }, 'ma', 'https://app.example/');
    await c.a1.eng.sync();
    const v = await c.dev('v'), b = await c.dev('b');
    await v.eng.sync(); await b.eng.sync();
    for (const d of [v, b]) {
      expect(d.st.get('inviteHints', hint.id)).toMatchObject({ name: 'Cam', memberId: 'cam' });
      expect(d.st.all('inviteLinks')).toEqual([]);
      const all = everything(d.st);
      expect(all).not.toContain(link.id);
      expect(all).not.toContain(link.link.split('#invite=')[1].split('.')[1]);
      expect(all).not.toContain('cam@example.test');
    }
    // Alex's other device has both halves.
    const a2 = await c.dev('a');
    await a2.eng.sync();
    expect(a2.st.get('inviteLinks', link.id)).toMatchObject({ hintId: hint.id, link: link.link });
  }, 30000);

  it('joiner is linked to the right person by match', async () => {
    const c = await circle();
    const tia = await createInviteRecords(c.a1.st, c.aR, c.aC, { name: 'Tia', memberId: 'tia', role: 'member', contact: '' }, 'ma', 'https://app.example/');
    const cam = await createInviteRecords(c.a1.st, c.aR, c.aC, { name: 'Cam', memberId: 'cam', role: 'member', contact: '' }, 'ma', 'https://app.example/');
    await c.a1.eng.sync();
    const camR = c.server.as('u-cam');
    const token = cam.link.link.split('#invite=')[1];
    const joined = await joinWithInvite(camR, await createAccount(camR, 'cam pass phrase', ITER), token);
    const st = await device();
    await new SyncEngine(st, camR, joined, mem()).sync();
    expect((await inviteFor(st, token))?.memberId).toBe('cam');
    expect((await inviteFor(st, tia.link.link.split('#invite=')[1]))?.memberId).toBe('tia');
    // An old record (from an older app) is still found by its id.
    await st.put('invitations', { id: 'old-id', name: 'Old', memberId: 'ma', role: 'member', link: '', contact: '', createdBy: 'ma', createdAt: 1, cancelledAt: null });
    expect((await inviteFor(st, 'old-id.c2VjcmV0'))?.memberId).toBe('ma');
  }, 30000);

  it('a match is used once per circle, and a join match shared by two names suggests nobody', async () => {
    const c = await circle();
    const { hint, link } = await createInviteRecords(c.a1.st, c.aR, c.aC, { name: 'Cam', memberId: 'cam', role: 'member', contact: '' }, 'ma', 'https://app.example/');
    await c.a1.eng.sync();
    // Bo copies the shared match into an invite of his own: refused.
    await expect(c.bR.createInvite(c.bC.circleId, 'wrapped', 'member', hint.match!)).rejects.toThrow(/unique/);
    // Bo writes a second name with the same match: the person joining is linked to nobody.
    const b1 = await c.dev('b');
    await b1.eng.sync();
    await b1.st.put('inviteHints', { ...hint, id: 'forged', name: 'Bo’s pick', memberId: 'mb' });
    await b1.eng.sync();
    const st = await device();
    const camR = c.server.as('u-cam');
    const token = link.link.split('#invite=')[1];
    await new SyncEngine(st, camR, await joinWithInvite(camR, await createAccount(camR, 'cam pass phrase', ITER), token), mem()).sync();
    expect(st.all('inviteHints')).toHaveLength(2);
    expect(await inviteFor(st, token)).toBeUndefined();
  }, 30000);

  it('owner sees status for a member\'s invite by name', async () => {
    const c = await circle();
    const b1 = await c.dev('b');
    await b1.eng.sync();
    const { hint, link } = await createInviteRecords(b1.st, c.bR, c.bC, { name: 'Cam', memberId: 'cam', role: 'member', contact: '' }, 'mb', 'https://app.example/');
    await b1.eng.sync(); await c.a1.eng.sync();
    const view = async (d: { st: Store; r: typeof c.aR; s: typeof c.aC }, me: string, isOwner: boolean) =>
      inviteItems({ hints: d.st.all('inviteHints'), links: d.st.all('inviteLinks'), old: d.st.all('invitations'), members: d.st.all('members') }, byMatch(await d.r.listInvites(d.s.circleId)), { me, isOwner });
    const owner = (await view(c.a1, 'u-a', true)).find((i) => i.hint?.id === hint.id)!;
    expect(owner).toMatchObject({ name: 'Cam', status: 'waiting', link: null });
    expect(owner.row?.id).toBe(link.id); // the owner's own listing, never a shared record
    const maker = (await view(b1, 'u-b', false)).find((i) => i.hint?.id === hint.id)!;
    expect(maker).toMatchObject({ name: 'Cam', status: 'waiting' });
    expect(maker.link?.link).toBe(link.link);
    // Someone else in the circle: "Invite for Cam", no status.
    const v = await c.dev('v');
    await v.eng.sync();
    const other = (await view(v, 'u-v', false)).find((i) => i.hint?.id === hint.id)!;
    expect(other).toMatchObject({ name: 'Cam', status: null, link: null, row: undefined });
    // Cam joins: the owner sees it.
    const camR = c.server.as('u-cam');
    await joinWithInvite(camR, await createAccount(camR, 'cam pass phrase', ITER), link.link.split('#invite=')[1]);
    expect((await view(c.a1, 'u-a', true)).find((i) => i.hint?.id === hint.id)?.status).toBe('joined');
    // The owner can cancel it by name, without ever holding the link.
    const hint2 = (await createInviteRecords(b1.st, c.bR, c.bC, { name: 'Tia', memberId: 'tia', role: 'member', contact: '' }, 'mb', 'https://app.example/')).hint;
    await b1.eng.sync(); await c.a1.eng.sync();
    const row = (await view(c.a1, 'u-a', true)).find((i) => i.hint?.id === hint2.id)!.row!;
    await c.aR.revokeInvite(row.id);
    expect(c.server.invites.has(row.id)).toBe(false);
  }, 30000);

  it('old record converts only on the writer\'s device', async () => {
    const c = await circle();
    const b1 = await c.dev('b');
    await b1.eng.sync();
    // What an older app on Bo's phone saved: the whole link, shared with the circle.
    const token = await makeInvite(c.bR, c.bC);
    const id = token.split('.')[0];
    const old = { id, name: 'Cam', memberId: 'cam', role: 'member' as const, link: `https://app.example/#invite=${token}`, contact: 'cam@example.test', createdBy: 'mb', createdAt: 5, cancelledAt: null };
    const other = await device();
    await other.put('members', person('mb', { name: 'Bo', userId: 'u-b' }));
    await other.put('invitations', old);
    const oldApp = new SyncEngine(other, c.bR, c.bC, mem());
    oldApp.mayBeOwner = false;
    await oldApp.pushOnce();
    // Alex's device reads it and leaves it alone.
    await c.a1.eng.sync(); await c.a1.eng.sync();
    expect(c.a1.st.get('invitations', id)).toMatchObject({ name: 'Cam' });
    expect(c.a1.st.all('inviteHints').filter((h) => h.name === 'Cam')).toEqual([]);
    expect(c.a1.st.all('inviteLinks')).toEqual([]);
    // Bo's updated phone converts it.
    await b1.eng.sync(); await b1.eng.sync();
    expect(b1.st.get('invitations', id)).toBeUndefined();
    const hint = b1.st.all('inviteHints').find((h) => h.name === 'Cam')!;
    expect(hint).toMatchObject({ memberId: 'cam', role: 'member', createdBy: 'mb', createdAt: 5, match: await inviteMatch(token.split('.')[1]) });
    expect(b1.st.get('inviteLinks', id)).toMatchObject({ hintId: hint.id, link: old.link, contact: 'cam@example.test' });
    // Alex's device then has the name only, and the old record is gone.
    await c.a1.eng.sync();
    expect(c.a1.st.get('invitations', id)).toBeUndefined();
    expect(c.a1.st.get('inviteHints', hint.id)?.name).toBe('Cam');
    expect(everything(c.a1.st)).not.toContain(token.split('.')[1]);
    // Bo's other updated device makes the same records, not a second copy.
    const b2 = await c.dev('b');
    await b2.eng.sync(); await b2.eng.sync();
    expect(b2.st.all('inviteHints').filter((h) => h.name === 'Cam')).toHaveLength(1);
    expect(b2.st.get('inviteLinks', id)?.link).toBe(old.link);
  }, 30000);

  it("an old record carrying the owner's id after an older app's key change is never taken over", async () => {
    const c = await circle();
    const b1 = await c.dev('b');
    await b1.eng.sync();
    const token = await makeInvite(c.bR, c.bC);
    const id = token.split('.')[0];
    await b1.st.put('invitations', { id, name: 'Cam', memberId: 'cam', role: 'member', link: `https://app.example/#invite=${token}`, contact: '', createdBy: 'mb', createdAt: 5, cancelledAt: null });
    // Bo's old app uploads it, then an older app on Alex's account re-saves it under Alex's id.
    const oldApp = new SyncEngine(b1.st, c.bR, c.bC, mem());
    await oldApp.pushOnce();
    const rid = await c.a1.eng.rid('invitations', id);
    const row = c.server.records.get(`${c.aC.circleId}:${rid}`)!;
    await c.aR.push(c.aC.circleId, [{ rid, ct: row.ct }]);
    expect(c.server.records.get(`${c.aC.circleId}:${rid}`)?.updated_by).toBe('u-a');
    for (const owner of [true, false]) {
      const a = await c.dev('a');
      a.eng.mayBeOwner = owner; // even a stale role: the record names Bo's profile
      await a.eng.sync(); await a.eng.sync();
      expect(a.st.get('invitations', id)).toMatchObject({ name: 'Cam' });
      expect(a.st.all('inviteLinks')).toEqual([]);
      expect(await a.st.outbox()).toEqual([]);
    }
    // An unlinked maker on a possible owner's device: left alone too.
    await b1.st.patch('invitations', id, { createdBy: 'nobody' });
    await oldApp.pushOnce();
    const row2 = c.server.records.get(`${c.aC.circleId}:${rid}`)!;
    await c.aR.push(c.aC.circleId, [{ rid, ct: row2.ct }]);
    const a3 = await c.dev('a');
    await a3.eng.sync(); await a3.eng.sync();
    expect(a3.st.get('invitations', id)?.createdBy).toBe('nobody');
    expect(a3.st.all('inviteLinks')).toEqual([]);
  }, 30000);

  it('a view-only device never converts', async () => {
    const c = await circle();
    const v1 = await c.dev('v');
    await v1.st.put('invitations', { id: 'vid', name: 'X', memberId: null, role: 'member', link: '', contact: '', createdBy: null, createdAt: 5, cancelledAt: null });
    // Planted as if the viewer had written it while it could still add.
    const rid = await v1.eng.rid('invitations', 'vid');
    c.server.records.set(`${c.aC.circleId}:${rid}`, { circle_id: c.aC.circleId, rid, ct: (await v1.eng.encode(v1.st.envelope('invitations', 'vid')!)).ct, seq: ++c.server.seq, updated_by: 'u-v' } as never);
    await v1.eng.sync(); await v1.eng.sync();
    expect(v1.st.get('invitations', 'vid')).toBeDefined();
    expect(v1.st.all('inviteHints')).toEqual([]);
  }, 30000);

  it('old-app invite with no match shows name unknown', async () => {
    const c = await circle();
    const id = await c.bR.createInvite(c.bC.circleId, 'wrapped', 'member'); // an older app: no match
    const rows = byMatch(await c.aR.listInvites(c.aC.circleId));
    const items = inviteItems({ hints: c.a1.st.all('inviteHints'), links: [], old: [], members: c.a1.st.all('members') }, rows, { me: 'u-a', isOwner: true });
    const unknown = items.find((i) => i.row?.id === id)!;
    expect(unknown).toMatchObject({ name: '', hint: null, status: 'waiting' });
    // Bo, who made it, sees it too; Vi doesn't.
    expect(inviteItems({ hints: [], links: [], old: [], members: [] }, byMatch(await c.bR.listInvites(c.bC.circleId)), { me: 'u-b', isOwner: false }).some((i) => i.row?.id === id)).toBe(true);
    expect(inviteItems({ hints: [], links: [], old: [], members: [] }, byMatch(await c.vR.listInvites(c.vC.circleId)), { me: 'u-v', isOwner: false })).toEqual([]);
  }, 30000);

  it('a missing server row: no status for a young invite unless this account made it', async () => {
    const now = Date.now();
    const hint = { id: 'h', name: 'Cam', memberId: null, role: 'member' as const, createdBy: 'mb', createdAt: now - 1000, cancelledAt: null, match: 'f'.repeat(64) };
    expect(statusOf(hint, undefined, now)).toBeNull();
    expect(statusOf({ ...hint, createdAt: now - 8 * 86400000 }, undefined, now)).toBe('expired');
    expect(statusOf({ ...hint, cancelledAt: now }, undefined, now)).toBe('cancelled');
    const link = { id: 'srv', hintId: 'h', link: 'x', contact: '' };
    expect(inviteItems({ hints: [hint], links: [link], old: [], members: [] }, new Map(), { me: 'u-b', isOwner: false, now })[0].status).toBe('cancelled');
    // A match listed more than once (someone copied another invite's) matches no name: each row stands alone.
    const mk = (id: string, by: string) => ({ id, created_at: new Date(now).toISOString(), expires_at: new Date(now + 86400000).toISOString(), used_by: null, used_at: null, role: 'member' as const, created_by: by, hint_match: hint.match });
    const twice = byMatch([mk('real', 'u-b'), mk('copy', 'u-x')]);
    expect(twice.get(hint.match)).toBeUndefined();
    const seen = inviteItems({ hints: [hint], links: [], old: [], members: [] }, twice, { me: 'u-a', isOwner: true, now });
    expect(seen.find((i) => i.hint)?.row).toBeUndefined();
    expect(seen.filter((i) => !i.hint).map((i) => i.row?.id).sort()).toEqual(['copy', 'real']);
    // A server without the new rules lists everyone's invites to everyone: someone else's is never shown as unknown.
    const theirs = { id: 'x1', created_at: new Date(now).toISOString(), expires_at: new Date(now + 86400000).toISOString(), used_by: null, used_at: null, role: 'member' as const, created_by: 'u-a', hint_match: null };
    expect(inviteItems({ hints: [], links: [], old: [], members: [] }, byMatch([theirs]), { me: 'u-b', isOwner: false, now })).toEqual([]);
    // Statuses not loaded (offline): nothing is claimed.
    expect(inviteItems({ hints: [hint], links: [link], old: [], members: [] }, null, { me: 'u-b', isOwner: false, now })[0].status).toBeNull();
  });
});
