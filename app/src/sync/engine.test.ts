import { describe, expect, it, vi } from 'vitest';
import { memoryPersist } from '../data/idb';
import { Store } from '../data/store';
import { encryptJson, newAesKey } from '../data/crypto';
import { FakeServer } from './fakeRemote';
import { SyncEngine, type SyncState } from './engine';
import { createAccount, createCircle, joinWithInvite, makeInvite, openAccount, openCircle, reencryptCircle, rotateCircleKey } from './keys';
import type { Entry } from '../types';

const ITER = 100_000; // keep tests fast; production uses 600k

function entry(id: string, over: Partial<Entry> = {}): Entry {
  return {
    id, subjectId: 'alex', authorId: 'alex', occurredAt: 1, loggedAt: 1, updatedAt: 1, timeApprox: false, location: 'Kitchen',
    triggers: ['Loud noise'], mood: 2, feelings: [], frontingPartIds: [], frontingUnknown: false, coFronting: false, coFrontPartIds: [],
    lostTime: false, possibleCause: 'The smoke alarm', duration: null, noticedByIds: [], noticedByOthers: '', intensity: null,
    notes: 'secret words', visibility: 'circle', followUps: [], ...over,
  };
}

async function device() {
  const s = new Store(memoryPersist());
  await s.open(await newAesKey());
  return s;
}
const mem = () => { let v: SyncState = { lastSeq: 0 }; return { load: async () => v, save: async (x: typeof v) => { v = x; } }; };

describe('end-to-end encrypted sync', () => {
  it('shares circle data, hides private entries, and never shows plaintext to the server', async () => {
    const server = new FakeServer();
    const aliceR = server.as('u-alice'), bobR = server.as('u-bob');

    // Alice sets up her account and circle, with some data already on her device.
    const aliceAcct = await createAccount(aliceR, 'alice pass phrase', ITER);
    const aliceCircle = await createCircle(aliceR, aliceAcct);
    // Bob joins with an invite link (before Alice asks him anything).
    const token = await makeInvite(aliceR, aliceCircle);
    const bobAcct = await createAccount(bobR, 'bob pass phrase', ITER);
    const bobCircle = await joinWithInvite(bobR, bobAcct, token);
    const aStore = await device();
    await aStore.put('members', { id: 'alex', name: 'Alex', role: 'self', tracked: true, canView: true, canObserve: true, color: '', createdAt: 0, userId: 'u-alice' });
    await aStore.put('members', { id: 'sam', name: 'Sam', role: 'partner', tracked: false, canView: true, canObserve: true, color: '', createdAt: 1, userId: 'u-bob' });
    await aStore.put('entries', entry('e1'));
    await aStore.put('entries', entry('e2', { visibility: 'private', notes: 'only alex' }));
    await aStore.put('observations', { id: 'o1', entryId: 'e1', memberId: 'sam', status: 'requested', requestedAt: 1, noticed: [], partIds: [], duration: null, text: '', present: null });
    const aEng = new SyncEngine(aStore, aliceR, aliceCircle, mem());
    aEng.myMemberIds = () => ['alex'];
    await aEng.sync();
    expect(aEng.status).toBe('idle');

    const dump = JSON.stringify([...server.records.values(), ...server.profiles.values(), server.members]);
    // Short words are checked with quotes, as they'd appear in leaked JSON: base64 ciphertext never contains quotes,
    // so a short word like Alex can't match by chance.
    for (const secret of ['secret words', 'only alex', 'Kitchen', '"Alex"', 'smoke alarm', 'entries', 'observations']) expect(dump).not.toContain(secret);
    // The observation request scheduled a push for Bob, with no content.
    expect(server.reminders).toEqual([expect.objectContaining({ user_id: 'u-bob', kind: 'observation', tag: 'obs-o1' })]);

    await expect(joinWithInvite(server.as('u-carol'), await createAccount(server.as('u-carol'), 'carol pp', ITER), token)).rejects.toThrow(/expired|used/);
    const bStore = await device();
    const bEng = new SyncEngine(bStore, bobR, bobCircle, mem());
    await bEng.sync();
    expect(bStore.get('entries', 'e1')?.notes).toBe('secret words');
    expect(bStore.get('entries', 'e2')).toBeUndefined(); // Alex's private entry stays private
    expect(bStore.get('observations', 'o1')?.status).toBe('requested');

    // Bob answers; Alice receives it. Bob deletes nothing he can't see.
    await bStore.patch('observations', 'o1', { status: 'done', text: 'Went quiet' });
    await bEng.sync();
    await aEng.sync();
    expect(aStore.get('observations', 'o1')?.text).toBe('Went quiet');

    // Deletions propagate as tombstones; later edits win.
    await aStore.remove('entries', 'e1');
    await aEng.sync(); await bEng.sync();
    expect(bStore.get('entries', 'e1')).toBeUndefined();

    // Alice on a second device: passphrase opens her keys and her private entry.
    const again = await openAccount(aliceR, 'alice pass phrase');
    expect(again).not.toBe('wrong');
    expect(await openAccount(aliceR, 'nope')).toBe('wrong');
    const c2 = await openCircle(aliceR, again as Exclude<typeof again, 'wrong' | null>);
    const a2 = await device();
    await new SyncEngine(a2, aliceR, c2!, mem()).sync();
    expect(a2.get('entries', 'e2')?.notes).toBe('only alex');
  }, 30000);

  it('keeps personal kinds private, shares safety plans only when chosen, and wakes people asked to check on someone', async () => {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    const bC = await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), await makeInvite(aR, aC));
    const a = await device();
    await a.put('members', { id: 'ma', name: 'A', role: 'self', tracked: true, canView: true, canObserve: true, color: '', createdAt: 0, userId: 'u-a' });
    await a.put('members', { id: 'mb', name: 'B', role: 'partner', tracked: false, canView: true, canObserve: true, color: '', createdAt: 1, userId: 'u-b' });
    await a.put('board', { id: 'n1', memberId: 'ma', fromPartId: null, toPartIds: [], text: 'inner note', pinned: false, done: false, seenBy: {}, createdAt: 1 });
    await a.put('body', { id: 'body:ma:2026-01-01', memberId: 'ma', date: '2026-01-01', sleepHours: 5, sleepQuality: 2, meals: [], water: 1, medsTaken: {}, movement: false, outside: false, notes: '' });
    await a.put('meds', { id: 'med1', memberId: 'ma', name: 'Sertraline', dose: '50mg', times: ['08:00'], remind: true, notes: '', active: true, createdAt: 1 });
    await a.put('comfort', { id: 'c1', memberId: 'ma', type: 'quote', title: 'q', text: 'be kind', url: '', image: '', fromPartId: null, createdAt: 1 });
    await a.put('prep', { id: 'p1', memberId: 'ma', appointmentId: null, sessionAt: 1, since: 0, agenda: ['talk'], questions: [], wins: [], entryIds: [], afterNotes: '', createdAt: 1 });
    const plan = { id: 'safety:ma', memberId: 'ma', warningSigns: ['x'], coping: [], distractions: [], helperContactIds: [], proContactIds: [], safeSteps: [], reasons: ['my cat'], visibility: 'private' as const, updatedAt: 1 };
    await a.put('safety', plan);
    await a.put('alerts', { id: 'al1', fromMemberId: 'ma', toMemberIds: ['mb'], ask: 'call', createdAt: Date.now(), acks: {}, resolvedAt: null });
    const aE = new SyncEngine(a, aR, aC, mem());
    aE.myMemberIds = () => ['ma'];
    await aE.sync();
    expect(JSON.stringify([...server.records.values()])).not.toMatch(/Sertraline|inner note|my cat|be kind/);
    expect(server.reminders).toContainEqual(expect.objectContaining({ user_id: 'u-b', kind: 'checkon', tag: 'checkon-al1-mb' }));

    const b = await device();
    const bE = new SyncEngine(b, bR, bC, mem());
    await bE.sync();
    for (const k of ['board', 'body', 'meds', 'comfort', 'prep', 'safety'] as const) expect(b.all(k), k).toHaveLength(0);
    expect(b.get('alerts', 'al1')?.ask).toBe('call');
    // B responds; A sees it. A then shares the safety plan with the circle.
    await b.patch('alerts', 'al1', { acks: { mb: 123 } });
    await bE.sync(); await aE.sync();
    expect(a.get('alerts', 'al1')?.acks.mb).toBe(123);
    await a.put('safety', { ...plan, visibility: 'circle' });
    await aE.sync(); await bE.sync();
    expect(b.get('safety', 'safety:ma')?.reasons).toEqual(['my cat']);
  }, 30000);

  it('rejects a record moved to a different id (tamper check)', async () => {
    const server = new FakeServer();
    const r = server.as('u1');
    const s = await createCircle(r, await createAccount(r, 'pass phrase x', ITER));
    const st = await device();
    await st.put('entries', entry('e1'));
    const eng = new SyncEngine(st, r, s, mem());
    await eng.sync();
    const [rec] = [...server.records.values()];
    server.records.set(`${s.circleId}:fake`, { ...rec, rid: 'ffffffffffffffffffffffffffffffffffffffff', seq: 99 });
    const other = await device();
    await new SyncEngine(other, r, s, mem()).sync();
    expect(other.all('entries')).toHaveLength(1);
  }, 30000);
});

describe('always-private records', () => {
  it('survive a member writing over them under the shared key, even after a key change', async () => {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    const token = await makeInvite(aR, aC);
    const bC = await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), token);
    const aStore = await device();
    await aStore.put('comfort', { id: 'c1' } as never);
    const aState = mem();
    const aEng = new SyncEngine(aStore, aR, aC, aState);
    await aEng.sync();

    // Bob writes a shared-key deletion over Alex's private record.
    const rid = await new SyncEngine(await device(), bR, bC, mem()).rid('comfort', 'c1');
    const key = `${aC.circleId}:${rid}`;
    const forge = async () => {
      const env = { kind: 'comfort', id: 'c1', updatedAt: Date.now() + 1000, deleted: true, data: null };
      await bR.push(bC.circleId, [{ rid, ct: `c:${await encryptJson(bC.circleKey, env, key)}` }]);
    };

    // A key change must not re-sign the forged row as Alex's own.
    await forge();
    await bR.removeMember(aC.circleId, 'u-b').catch(() => undefined);
    const { session } = await rotateCircleKey(aR, aC);
    await reencryptCircle(aR, session);
    expect(server.records.get(key)?.updated_by).toBe('u-b');

    // Alex's device keeps the record, and its own copy is in Alex's slot, which only Alex can write.
    const after = new SyncEngine(aStore, aR, session, aState);
    await after.sync(); await after.sync();
    expect(aStore.get('comfort', 'c1')).toBeDefined();
    expect(server.records.get(`${aC.circleId}:${await after.rid('comfort', 'c1', true)}`)?.ct.startsWith('p:u-a:')).toBe(true);
    const fresh = await device();
    await new SyncEngine(fresh, aR, session, mem()).sync();
    expect(fresh.get('comfort', 'c1')).toBeDefined();

    // A real deletion of a private record is sealed with the personal key.
    await new Promise((r) => setTimeout(r, 1100));
    await aStore.remove('comfort', 'c1');
    expect((await after.encode(aStore.envelope('comfort', 'c1')!)).ct.startsWith('p:u-a:')).toBe(true);
  }, 30000);
});

describe('server limits', () => {
  it('keeps skipped rows queued', async () => {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), await makeInvite(aR, aC));
    server.recordLimit = 1;
    const a = await device();
    await a.put('members', { id: 'ma', name: 'A', userId: 'u-a' } as never);
    await a.put('members', { id: 'mb', name: 'B', userId: 'u-b' } as never);
    const eng = new SyncEngine(a, aR, aC, mem());
    eng.myMemberIds = () => ['ma'];
    await eng.sync();
    await a.put('entries', entry('e1', { authorId: 'ma' }));
    server.recordLimit = 3;
    await eng.sync();
    expect(eng.heldBack).toBe(0);

    // One place left for two new records: an observation request that doesn't fit wakes nobody yet.
    server.recordLimit = 4;
    await a.put('entries', entry('e2', { authorId: 'ma' }));
    await a.put('observations', { id: 'o1', entryId: 'e1', memberId: 'mb', status: 'requested', requestedAt: 1, noticed: [], partIds: [], duration: null, text: '', present: null });
    await eng.sync();
    expect(eng.status).toBe('idle');
    expect(eng.heldBack).toBe(1);
    expect(await a.outbox()).toHaveLength(1);
    expect(server.reminders).toEqual([]);

    // Changes to records already saved still go up.
    await a.patch('entries', 'e1', { notes: 'edited' });
    await eng.sync();
    expect(eng.heldBack).toBe(1);
    expect((await a.outbox()).map((o) => o.id)).toEqual(['o1']);

    server.recordLimit = 50000;
    await eng.sync();
    expect(eng.heldBack).toBe(0);
    expect(await a.outbox()).toHaveLength(0);
    expect(server.reminders).toEqual([expect.objectContaining({ user_id: 'u-b', tag: 'obs-o1' })]);
  }, 30000);

  it('fake server skips only new records over the limit, never the keyring', async () => {
    const server = new FakeServer();
    expect(server.recordLimit).toBe(50000);
    const r = server.as('u-a');
    const c = await createCircle(r, await createAccount(r, 'alpha pass phrase', ITER));
    server.recordLimit = 1;
    const one = 'a'.repeat(40), two = 'b'.repeat(40);
    expect(await r.push(c.circleId, [{ rid: one, ct: 'c:1' }, { rid: two, ct: 'c:2' }])).toEqual([one]);
    expect(await r.push(c.circleId, [{ rid: two, ct: 'c:2' }, { rid: one, ct: 'c:3' }])).toEqual([one]);
    await rotateCircleKey(r, c);
    expect(await r.getRecord(c.circleId, 'keyring-circle-v1')).not.toBeNull();
  }, 30000);

  it('fake server counts each account\'s private records apart from the shared ones', async () => {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), await makeInvite(aR, aC));
    const c = aC.circleId;
    const slot = (u: string, n: string) => `p-${u}-${n.repeat(40)}`;
    server.recordLimit = [...server.records.values()].filter((r) => r.circle_id === c).length + 1;
    expect(await aR.push(c, [{ rid: 'a'.repeat(40), ct: 'c:fills' }, { rid: 'b'.repeat(40), ct: 'c:over' }])).toEqual(['a'.repeat(40)]);
    // Shared records are full: another member's new private record still saves.
    expect(await bR.push(c, [{ rid: slot('u-b', '1'), ct: 'p:u-b:x' }])).toEqual([slot('u-b', '1')]);
    // A full private allowance skips only that account's new private records; shared ones and other accounts' are unaffected.
    server.recordLimit = 50000; server.slotLimit = 1;
    expect(await bR.push(c, [{ rid: slot('u-b', '2'), ct: 'p:u-b:x' }, { rid: slot('u-b', '1'), ct: 'p:u-b:y' }, { rid: 'c'.repeat(40), ct: 'c:shared' }]))
      .toEqual([slot('u-b', '1'), 'c'.repeat(40)]);
    expect(await aR.push(c, [{ rid: slot('u-a', '1'), ct: 'p:u-a:x' }])).toEqual([slot('u-a', '1')]);
  }, 30000);

  it('a writer filling the shared limit does not hold back another member\'s private entry', async () => {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    const bC = await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), await makeInvite(aR, aC));
    server.recordLimit = server.records.size; // the circle's shared records are full
    const b = await device();
    await b.put('members', { id: 'mb', name: 'B', userId: 'u-b' } as never);
    await b.put('entries', entry('e1', { authorId: 'mb', visibility: 'private', notes: 'mine' }));
    const eng = new SyncEngine(b, bR, bC, mem());
    eng.myMemberIds = () => ['mb'];
    await eng.sync();
    expect(eng.heldBack).toBe(1); // the shared member record waits
    expect((await b.outbox()).map((o) => o.id)).toEqual(['mb']);
  }, 30000);

  it('fake server guards slots', async () => {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), await makeInvite(aR, aC));
    const mine = `p-u-a-${'a'.repeat(40)}`;
    expect(await aR.push(aC.circleId, [{ rid: mine, ct: 'p:u-a:x' }])).toEqual([mine]);
    // Not even the owner may create or change someone else's slot, and one bad row refuses the whole request.
    const theirs = `p-u-b-${'b'.repeat(40)}`;
    await expect(aR.push(aC.circleId, [{ rid: 'c'.repeat(40), ct: 'c:x' }, { rid: theirs, ct: 'p:u-a:x' }])).rejects.toThrow(/another account/);
    await expect(bR.push(aC.circleId, [{ rid: mine, ct: 'p:u-b:x' }])).rejects.toThrow(/another account/);
    await expect(aR.push(aC.circleId, [{ rid: mine, ct: 'c:x' }])).rejects.toThrow(/wrong label/);
    await expect(aR.push(aC.circleId, [{ rid: mine, ct: 'p:u-b:x' }])).rejects.toThrow(/wrong label/);
    expect([...server.records.values()].map((x) => [x.rid, x.ct])).toEqual([[mine, 'p:u-a:x']]);
  }, 30000);

  it('fake invites visible to creator and owner only', async () => {
    const server = new FakeServer();
    const ownerR = server.as('u-a'), memR = server.as('u-m'), viewR = server.as('u-v');
    const c = await createCircle(ownerR, await createAccount(ownerR, 'owner pass phrase', ITER));
    await joinWithInvite(memR, await createAccount(memR, 'member pass phrase', ITER), await makeInvite(ownerR, c));
    await joinWithInvite(viewR, await createAccount(viewR, 'viewer pass phrase', ITER), await makeInvite(ownerR, c, 'viewer'));
    const match = 'f'.repeat(64);
    const id = await memR.createInvite(c.circleId, 'wrapped', 'member', match);
    expect(await viewR.listInvites(c.circleId)).toEqual([]);
    expect((await memR.listInvites(c.circleId)).map((i) => [i.id, i.hint_match])).toEqual([[id, match]]);
    const all = await ownerR.listInvites(c.circleId);
    expect(all).toHaveLength(3);
    expect(all.every((i) => /^[0-9a-f]{64}$/.test(i.hint_match ?? ''))).toBe(true); // makeInvite sends one too
    await expect(memR.createInvite(c.circleId, 'wrapped', 'member', 'not-a-hash')).rejects.toThrow(/hint_match/);
    for (let i = 0; i < 19; i++) await ownerR.createInvite(c.circleId, 'wrapped');
    await expect(ownerR.createInvite(c.circleId, 'wrapped')).rejects.toThrow(/limit reached/);
  }, 30000);
});

describe('held-back changes after a restart', () => {
  it('stay reported until an upload completes', async () => {
    const server = new FakeServer();
    const r = server.as('u-a');
    const c = await createCircle(r, await createAccount(r, 'alpha pass phrase', ITER));
    server.recordLimit = 1;
    const st = await device();
    await st.put('entries', entry('e1'));
    await st.put('entries', entry('e2'));
    const state = mem();
    await new SyncEngine(st, r, c, state).sync();

    // A new engine, as after a reload, with the connection down.
    const push = r.push.bind(r);
    r.push = async () => { throw new Error('network'); };
    const eng = new SyncEngine(st, r, c, state);
    const seen: number[] = [];
    eng.onStatus = () => seen.push(eng.heldBack);
    await eng.sync();
    expect(eng.status).toBe('error');
    expect(seen).toEqual([1, 1]);

    r.push = push;
    server.recordLimit = 50000;
    await eng.sync();
    expect(eng.heldBack).toBe(0);
    const after = new SyncEngine(st, r, c, state);
    await after.sync();
    expect(after.heldBack).toBe(0);
  }, 30000);

  it('are not reported for view-only people, whose changes are never uploaded', async () => {
    const server = new FakeServer();
    const r = server.as('u-a');
    const c = await createCircle(r, await createAccount(r, 'alpha pass phrase', ITER));
    server.recordLimit = 0;
    const st = await device();
    await st.put('entries', entry('e1'));
    const state = mem();
    await new SyncEngine(st, r, c, state).sync();
    const eng = new SyncEngine(st, r, c, state);
    eng.readOnly = true;
    await eng.sync();
    expect(eng.heldBack).toBe(0);
    expect(await state.load()).not.toHaveProperty('heldBack');
  }, 30000);
});

describe('private slots', () => {
  const tick = () => new Promise((r) => setTimeout(r, 5));
  /** Alex (u-a) owns the circle, Bo (u-b) is in it. Each account can have more than one device. */
  async function circle() {
    const server = new FakeServer();
    const aR = server.as('u-a'), bR = server.as('u-b');
    const aC = await createCircle(aR, await createAccount(aR, 'alpha pass phrase', ITER));
    const bC = await joinWithInvite(bR, await createAccount(bR, 'bravo pass phrase', ITER), await makeInvite(aR, aC));
    const dev = async (who: 'a' | 'b', state = mem()) => {
      const st = await device();
      return { st, state, eng: new SyncEngine(st, who === 'a' ? aR : bR, who === 'a' ? aC : bC, state) };
    };
    const rows = () => [...server.records.values()];
    return { server, aR, bR, aC, bC, dev, rows };
  }
  const plan = (reasons: string[], visibility: 'private' | 'circle') => ({ id: 'safety:ma', memberId: 'ma', warningSigns: [], coping: [], distractions: [], helperContactIds: [], proContactIds: [], safeSteps: [], reasons, visibility, updatedAt: 1 });

  it('two accounts keep private plans for one person', async () => {
    const { dev } = await circle();
    const a1 = await dev('a'), b1 = await dev('b');
    await a1.st.put('safety', plan(['alex reason'], 'private'));
    await b1.st.put('safety', plan(['bo reason'], 'private'));
    await a1.eng.sync(); await b1.eng.sync(); await a1.eng.sync();
    expect(a1.eng.status).toBe('idle'); expect(b1.eng.status).toBe('idle');
    const a2 = await dev('a'), b2 = await dev('b');
    await a2.eng.sync(); await b2.eng.sync();
    expect(a2.st.get('safety', 'safety:ma')?.reasons).toEqual(['alex reason']);
    expect(b2.st.get('safety', 'safety:ma')?.reasons).toEqual(['bo reason']);
    expect(a1.st.get('safety', 'safety:ma')?.reasons).toEqual(['alex reason']);
  }, 30000);

  it('legacy private row moves to the slot', async () => {
    const { server, aR, aC, dev } = await circle();
    const a1 = await dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'legacy words' }));
    // What an older app saved: the private row at the plain id.
    const plain = await a1.eng.rid('entries', 'e1');
    const env = a1.st.envelope('entries', 'e1')!;
    await aR.push(aC.circleId, [{ rid: plain, ct: `p:u-a:${await encryptJson(aC.personalKey, env, `${aC.circleId}:${plain}`)}` }]);
    await a1.st.clearOutbox('entries', 'e1', env.updatedAt);
    await a1.state.save({ lastSeq: server.seq });
    await a1.eng.sync();
    const slot = await a1.eng.rid('entries', 'e1', true);
    expect(slot).toBe(`p-u-a-${plain}`);
    const row = server.records.get(`${aC.circleId}:${slot}`);
    expect(row?.ct.startsWith('p:u-a:')).toBe(true);
    expect((await a1.state.load()).slots).toBe(true);
    // A second device reads it from the slot, and from an old row too.
    server.records.delete(`${aC.circleId}:${plain}`);
    const a2 = await dev('a');
    await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')?.notes).toBe('legacy words');
    // An older device's newer change at the plain id still arrives, and is moved to the slot.
    const newer = { ...env, updatedAt: env.updatedAt + 1000, data: { ...(env.data as Entry), notes: 'from the old phone' } };
    await aR.push(aC.circleId, [{ rid: plain, ct: `p:u-a:${await encryptJson(aC.personalKey, newer, `${aC.circleId}:${plain}`)}` }]);
    await a2.eng.sync(); await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')?.notes).toBe('from the old phone');
    const a3 = await dev('a');
    server.records.delete(`${aC.circleId}:${plain}`);
    await a3.eng.sync();
    expect(a3.st.get('entries', 'e1')?.notes).toBe('from the old phone');
  }, 30000);

  it('stale device pulls before moving', async () => {
    const { server, aC, dev } = await circle();
    const a2 = await dev('a');
    await a2.st.put('entries', entry('e1', { visibility: 'private', notes: 'older' }));
    await a2.st.clearOutbox('entries', 'e1', a2.st.envelope('entries', 'e1')!.updatedAt);
    await tick();
    const a1 = await dev('a');
    await a1.st.put('entries', entry('s1'));
    await a1.eng.sync();
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'newer' }));
    await a1.eng.sync();
    const slot = `${aC.circleId}:${await a1.eng.rid('entries', 'e1', true)}`;
    const before = server.records.get(slot)!.ct;
    // The older app on a2 already read past the slot row (and skipped it).
    await a2.state.save({ lastSeq: server.seq });

    // Interrupted partway through the first pass: nothing is uploaded and the move isn't marked done.
    const real = a2.eng['remote'].pull.bind(a2.eng['remote']);
    let calls = 0;
    a2.eng['remote'].pull = async (c, after, limit) => { if (++calls > 1) throw new Error('network'); return real(c, after, limit); };
    a2.eng.pageSize = 1;
    await a2.eng.sync();
    expect(a2.eng.status).toBe('error');
    expect((await a2.state.load()).slots).toBeFalsy();
    expect(server.records.get(slot)!.ct).toBe(before);

    // After a restart the pass starts again from the beginning.
    const again = new SyncEngine(a2.st, a2.eng['remote'], aC, a2.state);
    a2.eng['remote'].pull = real;
    await again.sync();
    expect(again.status).toBe('idle');
    expect(a2.st.get('entries', 'e1')?.notes).toBe('newer');
    expect((await again.decode(slot.slice(aC.circleId.length + 1), server.records.get(slot)!.ct))?.data).toMatchObject({ notes: 'newer' });
    expect((await a2.state.load()).slots).toBe(true);
  }, 30000);

  it('the move is marked done only once its upload went through', async () => {
    const { aR, dev } = await circle();
    const a1 = await dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private' }));
    const push = aR.push.bind(aR);
    aR.push = async () => { throw new Error('network'); };
    await a1.eng.sync();
    expect(a1.eng.status).toBe('error');
    expect((await a1.state.load()).slots).toBeFalsy();
    aR.push = push;
    await a1.eng.sync();
    expect((await a1.state.load()).slots).toBe(true);
    expect(await a1.st.outbox()).toEqual([]);
  }, 30000);

  for (const swap of [false, true]) {
    it(`shared to private${swap ? ' (deletion arrives last)' : ''}`, async () => {
      const { server, aC, dev } = await circle();
      const a1 = await dev('a'), a2 = await dev('a'), b = await dev('b');
      await a1.st.put('entries', entry('e1', { notes: 'was shared' }));
      await a1.eng.sync(); await a2.eng.sync(); await b.eng.sync();
      expect(b.st.get('entries', 'e1')).toBeDefined();
      await tick();
      await a1.st.patch('entries', 'e1', { visibility: 'private', notes: 'now private' });
      await a1.eng.sync();
      const plain = server.records.get(`${aC.circleId}:${await a1.eng.rid('entries', 'e1')}`)!;
      const slot = server.records.get(`${aC.circleId}:${await a1.eng.rid('entries', 'e1', true)}`)!;
      if (swap ? plain.seq < slot.seq : plain.seq > slot.seq) [plain.seq, slot.seq] = [slot.seq, plain.seq];
      await b.eng.sync(); await a2.eng.sync();
      expect(b.st.get('entries', 'e1')).toBeUndefined();
      expect(a2.st.get('entries', 'e1')?.notes).toBe('now private');
      expect(JSON.stringify(b.st.envelopes())).not.toContain('now private');
    }, 30000);
  }

  it('private to shared', async () => {
    const { dev } = await circle();
    const a1 = await dev('a'), a2 = await dev('a'), b = await dev('b');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync(); await a2.eng.sync(); await b.eng.sync();
    expect(b.st.get('entries', 'e1')).toBeUndefined();
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'circle', notes: 'for everyone' });
    await a1.eng.sync(); await b.eng.sync(); await a2.eng.sync();
    expect(b.st.get('entries', 'e1')?.notes).toBe('for everyone');
    expect(a2.st.get('entries', 'e1')?.notes).toBe('for everyone');
    expect(a2.st.get('entries', 'e1')?.visibility).toBe('circle');
  }, 30000);

  it('toggle before sync writes no deletion', async () => {
    const { server, aC, dev, rows } = await circle();
    const a1 = await dev('a');
    await a1.st.put('entries', entry('e1'));
    await a1.eng.sync();
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'private' });
    await a1.st.patch('entries', 'e1', { visibility: 'circle', notes: 'back again' });
    // A new record changed before it ever synced has nothing to remove either.
    await a1.st.put('entries', entry('e2', { visibility: 'private' }));
    await a1.st.patch('entries', 'e2', { visibility: 'circle' });
    await a1.eng.sync();
    expect(rows().filter((r) => r.rid.startsWith('p-'))).toEqual([]);
    expect(server.records.get(`${aC.circleId}:${await a1.eng.rid('entries', 'e1')}`)).toBeDefined();
    const b = await dev('b');
    await b.eng.sync();
    expect(b.st.get('entries', 'e1')?.notes).toBe('back again');
    expect(b.st.get('entries', 'e2')).toBeDefined();
  }, 30000);

  it("new private plan does not delete another's shared plan", async () => {
    const { dev } = await circle();
    const b1 = await dev('b');
    await b1.st.put('safety', plan(['shared by bo'], 'circle'));
    await b1.eng.sync();
    const a1 = await dev('a');
    await a1.st.put('safety', plan(['kept by alex'], 'private'));
    await a1.eng.sync();
    expect(a1.st.get('safety', 'safety:ma')?.reasons).toEqual(['kept by alex']);
    expect(a1.eng.sharedElsewhere).toBe(true);
    await b1.eng.sync();
    const b2 = await dev('b');
    await b2.eng.sync();
    expect(b1.st.get('safety', 'safety:ma')?.reasons).toEqual(['shared by bo']);
    expect(b2.st.get('safety', 'safety:ma')?.reasons).toEqual(['shared by bo']);
  }, 30000);

  it("making another account's shared plan private never deletes theirs", async () => {
    const { dev } = await circle();
    const b1 = await dev('b');
    await b1.st.put('safety', plan(['shared by bo'], 'circle'));
    await b1.eng.sync();
    const a1 = await dev('a');
    await a1.eng.sync();
    // Alex edits Bo's shared plan (so Alex last wrote the shared row), then makes it private.
    await tick();
    await a1.st.patch('safety', 'safety:ma', { reasons: ['shared by bo', 'alex added'] });
    await a1.eng.sync(); await b1.eng.sync();
    await tick();
    await a1.st.patch('safety', 'safety:ma', { visibility: 'private', reasons: ['alex copy'] });
    await a1.eng.sync();
    expect(a1.eng.status).toBe('idle');
    expect(a1.eng.sharedElsewhere).toBe(true);
    expect(a1.st.get('safety', 'safety:ma')?.createdBy).toBe('u-b');
    await b1.eng.sync();
    const b2 = await dev('b'), a2 = await dev('a');
    await b2.eng.sync(); await a2.eng.sync();
    expect(b1.st.get('safety', 'safety:ma')?.reasons).toEqual(['shared by bo', 'alex added']);
    expect(b2.st.get('safety', 'safety:ma')?.reasons).toEqual(['shared by bo', 'alex added']);
    expect(a2.st.get('safety', 'safety:ma')?.reasons).toEqual(['alex copy']);
  }, 30000);

  it('private deletion goes to the slot only', async () => {
    const { server, aC, dev } = await circle();
    const a1 = await dev('a'), a2 = await dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private' }));
    await a1.eng.sync(); await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')).toBeDefined();
    await tick();
    await a1.st.remove('entries', 'e1');
    expect(a1.st.envelope('entries', 'e1')?.priv).toBe(true);
    await a1.eng.sync();
    expect(server.records.get(`${aC.circleId}:${await a1.eng.rid('entries', 'e1')}`)).toBeUndefined();
    expect(server.records.get(`${aC.circleId}:${await a1.eng.rid('entries', 'e1', true)}`)?.ct.startsWith('p:u-a:')).toBe(true);
    await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')).toBeUndefined();
  }, 30000);

  it("another account's shared version never replaces mine", async () => {
    const { dev } = await circle();
    const a1 = await dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'my words' }));
    await a1.eng.sync();
    expect(a1.eng.sharedElsewhere).toBe(false);
    await tick();
    const b = await dev('b');
    await b.st.put('entries', entry('e1', { notes: 'a shared copy' }));
    await b.eng.sync();
    await a1.eng.sync();
    expect(a1.st.get('entries', 'e1')?.notes).toBe('my words');
    expect(a1.st.get('entries', 'e1')?.visibility).toBe('private');
    expect(a1.eng.sharedElsewhere).toBe(true);
  }, 30000);

  it('view-only device completes sync without uploading', async () => {
    const { server, aR, aC, dev } = await circle();
    const vR = server.as('u-v');
    const vC = await joinWithInvite(vR, await createAccount(vR, 'viewer pass phrase', ITER), await makeInvite(aR, aC, 'viewer'));
    const a1 = await dev('a');
    await a1.st.put('entries', entry('e1', { notes: 'for the circle' }));
    await a1.eng.sync();
    const count = server.records.size;
    const v = await device();
    await v.put('entries', entry('v1', { visibility: 'private' }));
    await v.put('comfort', { id: 'c1' } as never);
    const state = mem();
    const eng = new SyncEngine(v, vR, vC, state);
    eng.readOnly = true;
    await eng.sync();
    expect(eng.status).toBe('idle');
    expect(eng.lastError).toBe('');
    expect(server.records.size).toBe(count);
    expect(v.get('entries', 'e1')?.notes).toBe('for the circle');
  }, 30000);

  /** A shared row written straight to the server under the circle key, as any member's app could. */
  async function plant(c: Awaited<ReturnType<typeof circle>>, who: 'a' | 'b', env: Record<string, unknown>) {
    const sess = who === 'a' ? c.aC : c.bC;
    const rid = await new SyncEngine(await device(), who === 'a' ? c.aR : c.bR, sess, mem()).rid(env.kind as string, env.id as string);
    await (who === 'a' ? c.aR : c.bR).push(sess.circleId, [{ rid, ct: `c:${await encryptJson(sess.circleKey, env, `${sess.circleId}:${rid}`)}` }]);
    return rid;
  }
  const members = async (st: Store) => {
    await st.put('members', { id: 'ma', name: 'A', userId: 'u-a' } as never);
    await st.put('members', { id: 'mb', name: 'B', userId: 'u-b' } as never);
  };

  it("fresh device: my slot row wins over another account's newer shared row", async () => {
    const c = await circle();
    // Bo's row comes first and is dated far in the future.
    await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: 'planted' }) });
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'my words' }));
    // Alex owns the circle, so a shared row carrying Alex's id proves nothing (an older app's key change re-saves
    // everyone's rows that way): even Alex's own newer shared version from an older app doesn't replace the slot
    // copy. It stays on the server.
    await a1.st.put('entries', entry('e3', { visibility: 'private', notes: 'old private' }));
    await a1.eng.sync();
    const e3 = await plant(c, 'a', { kind: 'entries', id: 'e3', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e3', { notes: 'my newer shared' }) });
    const a2 = await c.dev('a');
    await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')?.notes).toBe('my words');
    expect(a2.st.get('entries', 'e1')?.visibility).toBe('private');
    expect(a2.eng.sharedElsewhere).toBe(true);
    expect(a2.st.get('entries', 'e3')?.notes).toBe('old private');
    expect(await a2.eng.decode(e3, c.server.records.get(`${c.aC.circleId}:${e3}`)!.ct)).toMatchObject({ data: { notes: 'my newer shared' } });
    expect(await a2.st.outbox()).toEqual([]);
  }, 30000);

  it('a held-back slot row still wins once it is saved', async () => {
    const c = await circle();
    await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: 'planted' }) });
    const a1 = await c.dev('a');
    c.server.slotLimit = 0;
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'my words' }));
    await a1.eng.sync();
    expect(a1.eng.heldBack).toBe(1);
    const a2 = await c.dev('a');
    await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')?.notes).toBe('planted');
    c.server.slotLimit = 50000;
    await a1.eng.sync(); await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')?.notes).toBe('my words');
  }, 30000);

  it('a shared row that says it is private is ignored', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e6', { notes: 'shared by alex' }));
    await a1.eng.sync();
    await plant(c, 'b', { kind: 'entries', id: 'e5', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e5', { visibility: 'private', notes: 'planted private' }) });
    await plant(c, 'b', { kind: 'entries', id: 'e6', updatedAt: Date.now() + 1e9, deleted: true, data: null, priv: true });
    await plant(c, 'b', { kind: 'safety', id: 'safety:ma', updatedAt: Date.now() + 1e9, deleted: false, data: plan(['planted'], 'private') });
    const a2 = await c.dev('a');
    await a1.eng.sync(); await a2.eng.sync();
    for (const st of [a1.st, a2.st]) {
      expect(st.envelope('entries', 'e5')).toBeUndefined();
      expect(st.envelope('safety', 'safety:ma')).toBeUndefined();
    }
    // (The server copy of e6 was replaced, as any member can do to a shared row; Alex's device keeps its own.)
    expect(a1.st.get('entries', 'e6')?.notes).toBe('shared by alex');
    expect(await a1.st.outbox()).toEqual([]);
  }, 30000);

  it('rotation then a toggle still clears my own shared version', async () => {
    const c = await circle();
    const b1 = await c.dev('b');
    await members(b1.st);
    await b1.st.put('entries', entry('e1', { authorId: 'mb', notes: 'bo shared' }));
    await b1.eng.sync();
    const a1 = await c.dev('a');
    await a1.eng.sync();
    expect(a1.st.get('entries', 'e1')).toBeDefined();
    // Alex (owner) changes the key; Bo's shared row is re-saved without anyone's name on it.
    const { session } = await rotateCircleKey(c.aR, c.aC);
    await reencryptCircle(c.aR, session);
    const plainKey = `${c.aC.circleId}:${await a1.eng.rid('entries', 'e1')}`;
    expect(c.server.records.get(plainKey)?.updated_by ?? null).toBeNull();
    const bNew = (await openCircle(c.bR, (await openAccount(c.bR, 'bravo pass phrase')) as Exclude<Awaited<ReturnType<typeof openAccount>>, 'wrong' | null>))!;
    const bEng = new SyncEngine(b1.st, c.bR, bNew, b1.state);
    await bEng.sync();
    await tick();
    await b1.st.patch('entries', 'e1', { visibility: 'private' });
    await bEng.sync();
    expect(bEng.status).toBe('idle');
    const aEng = new SyncEngine(a1.st, c.aR, session, a1.state);
    await aEng.sync();
    expect(a1.st.get('entries', 'e1')).toBeUndefined();
  }, 30000);

  it('a shared version changed since this device saw it is not cleared', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('safety', plan(['alex plan'], 'circle'));
    await a1.eng.sync();
    const b1 = await c.dev('b');
    await b1.eng.sync();
    await tick();
    await b1.st.patch('safety', 'safety:ma', { reasons: ['alex plan', 'bo added'] });
    expect(b1.st.get('safety', 'safety:ma')?.createdBy).toBe('u-a');
    await b1.eng.sync();
    await tick();
    await a1.st.patch('safety', 'safety:ma', { visibility: 'private' }); // before reading Bo's change
    await a1.eng.sync(); await b1.eng.sync();
    expect(b1.st.get('safety', 'safety:ma')?.reasons).toEqual(['alex plan', 'bo added']);
  }, 30000);

  it('an unreadable shared version keeps the switch queued', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e1'));
    await a1.eng.sync();
    const key = `${c.aC.circleId}:${await a1.eng.rid('entries', 'e1')}`;
    const env = { kind: 'entries', id: 'e1', updatedAt: 1, deleted: false, data: entry('e1') };
    c.server.records.get(key)!.ct = `c:${await encryptJson(await newAesKey(), env, key)}`;
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'private' });
    await a1.eng.sync();
    expect(a1.eng.status).toBe('idle'); // asked for a newer key first
    a1.eng.skipUnreadable = true;
    await a1.eng.sync();
    expect(a1.eng.status).toBe('idle');
    expect(a1.eng.heldBack).toBe(1);
    expect((await a1.st.outbox()).map((o) => o.id)).toEqual(['e1']);
  }, 30000);

  it('toggle at the record limit', async () => {
    const c = await circle();
    const a1 = await c.dev('a'), b = await c.dev('b');
    await a1.st.put('entries', entry('e1', { notes: 'shared' }));
    await a1.eng.sync(); await b.eng.sync();
    c.server.slotLimit = 0;
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'private', notes: 'private now' });
    await a1.eng.sync(); await b.eng.sync();
    expect(a1.eng.heldBack).toBe(1);
    expect(b.st.get('entries', 'e1')?.notes).toBe('shared'); // no deletion went up on its own
    c.server.slotLimit = 50000;
    await a1.eng.sync(); await b.eng.sync();
    expect(a1.eng.heldBack).toBe(0);
    expect(b.st.get('entries', 'e1')).toBeUndefined();
    // And the other way round.
    await tick();
    c.server.slotLimit = 1;
    await a1.st.put('entries', entry('e2', { visibility: 'private', notes: 'p' }));
    await a1.eng.sync();
    expect(a1.eng.heldBack).toBe(1);
  }, 30000);

  it('a legacy queued change without where it was still clears the shared version', async () => {
    const c = await circle();
    const a1 = await c.dev('a'), b = await c.dev('b');
    await members(a1.st);
    await a1.st.put('entries', entry('e1', { authorId: 'ma', notes: 'shared' }));
    await a1.eng.sync(); await b.eng.sync();
    // An older app made it private while offline: its queued change doesn't say where the record was.
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'private' });
    const q = (await a1.st.queued('entries', 'e1'))!;
    await a1.st['persist'].put('outbox', 'entries:e1', { kind: q.kind, id: q.id, at: q.at });
    await a1.state.save({ lastSeq: c.server.seq });
    const fresh = new SyncEngine(a1.st, c.aR, c.aC, a1.state);
    await fresh.sync(); await b.eng.sync();
    expect(b.st.get('entries', 'e1')).toBeUndefined();
  }, 30000);

  it('a shared-key deletion never removes a private record, even one from this account', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'kept' }));
    await a1.eng.sync();
    // An older app's deletion of it (accepted cost: it comes back on updated devices).
    await plant(c, 'a', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1000, deleted: true, data: null });
    await a1.eng.sync(); await a1.eng.sync();
    expect(a1.st.get('entries', 'e1')?.notes).toBe('kept');
    expect(await a1.st.outbox()).toEqual([]);
    const slot = await a1.eng.rid('entries', 'e1', true);
    expect(await a1.eng.decode(slot, c.server.records.get(`${c.aC.circleId}:${slot}`)!.ct)).toMatchObject({ deleted: false });
  }, 30000);

  /** Alex (owner) removes Carol and changes the key: every shared row is saved again with the new key. */
  async function rekey(c: Awaited<ReturnType<typeof circle>>) {
    const cR = c.server.as('u-c');
    await joinWithInvite(cR, await createAccount(cR, 'carol pass phrase', ITER), await makeInvite(c.aR, c.aC));
    await c.aR.removeMember(c.aC.circleId, 'u-c');
    const { session } = await rotateCircleKey(c.aR, c.aC);
    await reencryptCircle(c.aR, session);
    return session;
  }

  it("Bo's shared deletion and an owner key change: the owner keeps the private record", async () => {
    const c = await circle();
    const a1 = await c.dev('a'), a2 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync(); await a2.eng.sync();
    const plainRid = await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: true, data: null });
    const session = await rekey(c);
    expect(c.server.records.get(`${c.aC.circleId}:${plainRid}`)?.updated_by ?? null).toBeNull(); // disowned, not Alex's
    for (const d of [a1, a2]) {
      const eng = new SyncEngine(d.st, c.aR, session, d.state);
      eng.resaveOld = true;
      await eng.sync(); await eng.sync();
      expect(d.st.get('entries', 'e1')?.notes).toBe('mine');
    }
    const slot = await a1.eng.rid('entries', 'e1', true);
    expect(await a1.eng.decode(slot, c.server.records.get(`${c.aC.circleId}:${slot}`)!.ct)).toMatchObject({ deleted: false });
    const a3 = await device();
    await new SyncEngine(a3, c.aR, session, mem()).sync();
    expect(a3.get('entries', 'e1')?.notes).toBe('mine');
  }, 30000);

  for (const slotFirst of [true, false]) {
    it(`a re-signed newer shared version: a new owner device keeps the private record (slot read ${slotFirst ? 'first' : 'second'})`, async () => {
      const c = await circle();
      const a1 = await c.dev('a');
      await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
      await a1.eng.sync();
      const plainRid = await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: 'planted' }) });
      const session = await rekey(c);
      const plain = c.server.records.get(`${c.aC.circleId}:${plainRid}`)!;
      const slot = c.server.records.get(`${c.aC.circleId}:${await a1.eng.rid('entries', 'e1', true)}`)!;
      if (slotFirst ? slot.seq > plain.seq : slot.seq < plain.seq) [plain.seq, slot.seq] = [slot.seq, plain.seq];
      const a2 = await device();
      const eng = new SyncEngine(a2, c.aR, session, mem());
      eng.resaveOld = true;
      await eng.sync(); await eng.sync();
      expect(a2.get('entries', 'e1')?.notes).toBe('mine');
      expect(a2.get('entries', 'e1')?.visibility).toBe('private');
      expect(eng.sharedElsewhere).toBe(true);
      expect(plain.updated_by ?? null).toBeNull(); // the owner's device never put its name on it
    }, 30000);
  }

  it("a key change keeps the owner's rows the owner's and disowns everyone else's", async () => {
    const c = await circle();
    const a1 = await c.dev('a'), b1 = await c.dev('b');
    await a1.st.put('entries', entry('ea'));
    await b1.st.put('entries', entry('eb'));
    await a1.eng.sync(); await b1.eng.sync();
    const ra = `${c.aC.circleId}:${await a1.eng.rid('entries', 'ea')}`, rb = `${c.aC.circleId}:${await a1.eng.rid('entries', 'eb')}`;
    await rekey(c);
    expect(c.server.records.get(ra)?.updated_by).toBe('u-a');
    expect(c.server.records.get(rb)?.updated_by ?? null).toBeNull();
    // A later normal write is the writer's again.
    await b1.st.patch('entries', 'eb', { notes: 'bo again' });
    const bNew = (await openCircle(c.bR, (await openAccount(c.bR, 'bravo pass phrase')) as Exclude<Awaited<ReturnType<typeof openAccount>>, 'wrong' | null>))!;
    await new SyncEngine(b1.st, c.bR, bNew, b1.state).sync();
    expect(c.server.records.get(rb)?.updated_by).toBe('u-b');
  }, 30000);

  it("the owner's re-save of an older-key row written by someone else disowns it", async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.eng.sync();
    const session = await rekey(c);
    // Bo's device hadn't caught up: it writes with the old key after the change.
    const rid = await plant(c, 'b', { kind: 'entries', id: 'late', updatedAt: Date.now(), deleted: false, data: entry('late', { notes: 'late' }) });
    const eng = new SyncEngine(a1.st, c.aR, session, a1.state);
    eng.resaveOld = true;
    await eng.sync(); await eng.sync();
    expect(a1.st.get('entries', 'late')?.notes).toBe('late');
    const row = c.server.records.get(`${c.aC.circleId}:${rid}`)!;
    expect(row.updated_by ?? null).toBeNull();
    expect(await eng.decode(rid, row.ct)).toMatchObject({ id: 'late' });
    expect(await a1.st.outbox()).toEqual([]);
  }, 30000);

  it('a shared version newer than the switch still shows the note', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await members(a1.st);
    await a1.st.put('entries', entry('e1', { authorId: 'ma' }));
    await a1.eng.sync();
    await plant(c, 'a', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { authorId: 'ma', notes: 'from another device, later' }) });
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'private' });
    await a1.eng.sync();
    expect(a1.eng.sharedElsewhere).toBe(true);
  }, 30000);
  it("an older app's switch to shared clears the slot once an updated device reads it (not the owner's account)", async () => {
    const c = await circle();
    const b1 = await c.dev('b');
    b1.eng.mayBeOwner = false; // the role is known: Bo doesn't own the circle
    await b1.st.put('entries', entry('e1', { visibility: 'private', notes: 'private first' }));
    await b1.eng.sync();
    await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1000, deleted: false, data: entry('e1', { notes: 'rewritten and shared on the tablet' }) });
    await b1.eng.sync(); await b1.eng.sync();
    expect(b1.st.get('entries', 'e1')?.notes).toBe('rewritten and shared on the tablet');
    const slot = await b1.eng.rid('entries', 'e1', true);
    expect(await b1.eng.decode(slot, c.server.records.get(`${c.bC.circleId}:${slot}`)!.ct)).toMatchObject({ deleted: true, priv: true });
    // Even once a key change has disowned the shared row, a new device shows the rewrite.
    await rekey(c);
    const bNew = (await openCircle(c.bR, (await openAccount(c.bR, 'bravo pass phrase')) as Exclude<Awaited<ReturnType<typeof openAccount>>, 'wrong' | null>))!;
    const b2 = await device();
    await new SyncEngine(b2, c.bR, bNew, mem()).sync();
    expect(b2.get('entries', 'e1')?.notes).toBe('rewritten and shared on the tablet');
  }, 30000);

  it("an older app on the owner's account changed the key: another member's newer shared version never replaces the owner's private record", async () => {
    const c = await circle();
    const a1 = await c.dev('a'); // an updated owner device (role known: owner)
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync();
    const plainRid = await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: 'planted' }) });
    // The older app's key change re-saves every shared row with a normal write: Bo's version now carries Alex's id.
    const plain = c.server.records.get(`${c.aC.circleId}:${plainRid}`)!;
    await c.aR.push(c.aC.circleId, [{ rid: plainRid, ct: plain.ct }]);
    expect(c.server.records.get(`${c.aC.circleId}:${plainRid}`)?.updated_by).toBe('u-a');
    const slot = await a1.eng.rid('entries', 'e1', true);
    const intact = async () => expect(await a1.eng.decode(slot, c.server.records.get(`${c.aC.circleId}:${slot}`)!.ct)).toMatchObject({ deleted: false, data: { notes: 'mine' } });
    await a1.eng.sync(); await a1.eng.sync();
    expect(a1.st.get('entries', 'e1')).toMatchObject({ notes: 'mine', visibility: 'private' });
    expect(a1.eng.sharedElsewhere).toBe(true);
    expect(await a1.st.outbox()).toEqual([]);
    await intact();
    // A fresh owner device, with no role known yet.
    const a2 = await c.dev('a');
    await a2.eng.sync(); await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'mine', visibility: 'private' });
    expect(await a2.st.outbox()).toEqual([]);
    await intact();
  }, 30000);

  it("the owner's switch to shared on an updated device still reaches the owner's other device", async () => {
    const c = await circle();
    const a1 = await c.dev('a'), a2 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync(); await a2.eng.sync();
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'circle', notes: 'now shared' });
    await a1.eng.sync(); await a2.eng.sync(); await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'now shared', visibility: 'circle' });
    expect(await a2.st.outbox()).toEqual([]);
    // The shared version passed over before the slot deletion was this account's own switch: no note stays.
    expect(a2.eng.sharedElsewhere).toBe(false);
    // Deleting a private record still deletes it everywhere, whatever shared version someone else has.
    await a1.st.put('entries', entry('e2', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync(); await a2.eng.sync();
    await plant(c, 'b', { kind: 'entries', id: 'e2', updatedAt: 5, deleted: false, data: entry('e2', { notes: 'older, from Bo' }) });
    await tick();
    await a1.st.remove('entries', 'e2');
    await a1.eng.sync(); await a2.eng.sync();
    expect(a2.st.get('entries', 'e2')).toBeUndefined();
  }, 30000);

  for (const slotFirst of [true, false]) {
    it(`another member's older-key shared version: a new owner device keeps the private record, and editing it is safe (slot read ${slotFirst ? 'first' : 'second'})`, async () => {
      const c = await circle();
      const a1 = await c.dev('a');
      await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
      await a1.eng.sync();
      const session = await rekey(c);
      // Bo's device hadn't caught up: its shared version is written with the old key, after the change.
      const plainRid = await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: 'planted' }) });
      const plainKey = `${c.aC.circleId}:${plainRid}`, slotRid = await a1.eng.rid('entries', 'e1', true);
      const plain = c.server.records.get(plainKey)!, slot = c.server.records.get(`${c.aC.circleId}:${slotRid}`)!;
      if (slotFirst ? slot.seq > plain.seq : slot.seq < plain.seq) [plain.seq, slot.seq] = [slot.seq, plain.seq];
      const before = plain.ct;
      const a2 = await device();
      const eng = new SyncEngine(a2, c.aR, session, mem());
      eng.resaveOld = true; // the owner's devices re-save late rows
      await eng.sync(); await eng.sync();
      expect(a2.get('entries', 'e1')).toMatchObject({ notes: 'mine', visibility: 'private' });
      expect(await a2.outbox()).toEqual([]);
      expect(eng.sharedElsewhere).toBe(true);
      // Editing it writes this account's slot only; the private words are never replaced or cleared.
      await tick();
      await a2.patch('entries', 'e1', { notes: 'mine, edited' });
      await eng.sync();
      const a1eng = new SyncEngine(a1.st, c.aR, session, a1.state);
      a1eng.resaveOld = true;
      await a1eng.sync(); await a1eng.sync();
      expect(a1.st.get('entries', 'e1')).toMatchObject({ notes: 'mine, edited', visibility: 'private' });
      expect(await eng.decode(slotRid, c.server.records.get(`${c.aC.circleId}:${slotRid}`)!.ct)).toMatchObject({ deleted: false, data: { notes: 'mine, edited' } });
      // Bo's version is left exactly as Bo wrote it.
      expect(c.server.records.get(plainKey)).toMatchObject({ ct: before, updated_by: 'u-b' });
    }, 30000);
  }

  it('a re-save without this account\'s name is never uploaded for a record now kept private', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.eng.sync();
    const session = await rekey(c);
    const rid = await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now(), deleted: false, data: entry('e1', { notes: 'bo shared' }) });
    const eng = new SyncEngine(a1.st, c.aR, session, a1.state);
    eng.resaveOld = true;
    await eng.pullOnce();
    expect(await a1.st.queued('entries', 'e1')).toMatchObject({ disown: true });
    // Before it is uploaded, this account's own private version arrives another way.
    await a1.st.replaceRemote({ kind: 'entries', id: 'e1', updatedAt: Date.now() + 5, deleted: false, data: entry('e1', { visibility: 'private', notes: 'mine' }) });
    const before = c.server.records.get(`${c.aC.circleId}:${rid}`)!.ct;
    await eng.sync();
    expect(eng.status).toBe('idle');
    expect(await a1.st.outbox()).toEqual([]);
    expect(eng.heldBack).toBe(0);
    expect(c.server.records.get(`${c.aC.circleId}:${rid}`)).toMatchObject({ ct: before, updated_by: 'u-b' });
    expect(a1.st.get('entries', 'e1')?.notes).toBe('mine');
  }, 30000);

  it('a queued re-save of someone else\'s row is dropped once this device is no longer the owner\'s', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.eng.sync();
    const session = await rekey(c);
    const rid = await plant(c, 'b', { kind: 'entries', id: 'late', updatedAt: Date.now(), deleted: false, data: entry('late', { notes: 'late' }) });
    const eng = new SyncEngine(a1.st, c.aR, session, a1.state);
    eng.resaveOld = true;
    await eng.pullOnce();
    expect(await a1.st.queued('entries', 'late')).toMatchObject({ disown: true });
    const before = c.server.records.get(`${c.aC.circleId}:${rid}`)!.ct;
    await c.aR.transferOwnership(c.aC.circleId, 'u-b');
    eng.resaveOld = false;
    await eng.sync();
    expect(await a1.st.outbox()).toEqual([]);
    expect(eng.heldBack).toBe(0);
    expect(c.server.records.get(`${c.aC.circleId}:${rid}`)).toMatchObject({ ct: before, updated_by: 'u-b' });
    expect(a1.st.get('entries', 'late')?.notes).toBe('late');
  }, 30000);

  it('only the circle owner can save a row again without a name on it', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('ea'));
    await a1.eng.sync();
    const rid = await a1.eng.rid('entries', 'ea');
    const key = `${c.aC.circleId}:${rid}`;
    const before = { ...c.server.records.get(key)! };
    // Bo (a writer, not the owner): nothing is written, so nothing is re-stamped either.
    expect(await c.bR.disown(c.aC.circleId, [{ rid, ct: 'c:bo' }])).toEqual([]);
    expect(c.server.records.get(key)).toEqual(before);
    expect(await c.aR.disown(c.aC.circleId, [{ rid, ct: before.ct }])).toEqual([rid]);
    expect(c.server.records.get(key)?.updated_by ?? null).toBeNull();
  }, 30000);

  it('an unreadable shared row during my own switch to shared: nothing applied, read again later, nothing else stalls', async () => {
    const c = await circle();
    const a1 = await c.dev('a'), a2 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync(); await a2.eng.sync();
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'circle', notes: 'now shared' });
    await a1.eng.sync();
    // The shared version is under a key this device doesn't have yet.
    const plainKey = `${c.aC.circleId}:${await a1.eng.rid('entries', 'e1')}`;
    const real = c.server.records.get(plainKey)!.ct;
    c.server.records.get(plainKey)!.ct = `c:${await encryptJson(await newAesKey(), { x: 1 }, 'elsewhere')}`;
    await a1.st.put('entries', entry('e9', { notes: 'another shared record' }));
    await a1.eng.sync();
    let asked = 0;
    a2.eng.onRekey = () => { asked++; };
    await a2.eng.sync();
    expect(asked).toBe(1); // asks for the newer key first, like any unreadable row
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'mine', visibility: 'private' });
    // No newer key: rows nothing can open are skipped and remembered; the rest keeps syncing.
    a2.eng.skipUnreadable = true;
    await a2.eng.sync();
    expect(a2.eng.status).toBe('idle');
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'mine', visibility: 'private' });
    expect(a2.st.get('entries', 'e9')?.notes).toBe('another shared record');
    const st = await a2.state.load();
    expect(st.skippedFrom).toBeDefined();
    // Once the key arrives, reading starts again from the skipped row and the switch goes through.
    c.server.records.get(plainKey)!.ct = real;
    await a2.state.save({ ...st, lastSeq: st.skippedFrom! - 1, skippedFrom: undefined });
    a2.eng.skipUnreadable = false;
    await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'now shared', visibility: 'circle' });
  }, 30000);

  it('a change to a record dated ahead by another clock is still newer, and a switch still clears the old place', async () => {
    const c = await circle();
    const a1 = await c.dev('a'), a2 = await c.dev('a'), b = await c.dev('b');
    const ahead = Date.now() + 60000;
    // Another device of Alex's, with its clock a minute ahead, shared it.
    await members(a1.st);
    await a1.st.applyRemote({ kind: 'entries', id: 'e1', updatedAt: ahead, deleted: false, data: entry('e1', { authorId: 'ma', notes: 'from the fast clock' }) });
    await a1.st.requeue('entries', 'e1');
    await a1.eng.sync(); await a2.eng.sync(); await b.eng.sync();
    await a1.st.patch('entries', 'e1', { visibility: 'private', notes: 'now private' });
    expect(a1.st.envelope('entries', 'e1')!.updatedAt).toBeGreaterThan(ahead);
    await a1.eng.sync(); await b.eng.sync(); await a2.eng.sync();
    expect(a1.eng.sharedElsewhere).toBe(false);
    expect(b.st.get('entries', 'e1')).toBeUndefined();
    expect(a2.st.get('entries', 'e1')?.notes).toBe('now private');
    // And back to shared: the other device follows.
    await a1.st.patch('entries', 'e1', { visibility: 'circle', notes: 'shared again' });
    await a1.eng.sync(); await a2.eng.sync(); await b.eng.sync();
    expect(a2.st.get('entries', 'e1')?.notes).toBe('shared again');
    expect(b.st.get('entries', 'e1')?.notes).toBe('shared again');
    // A fixed-id record deleted with a fast clock, then made again here: it comes back everywhere.
    await a1.st.applyRemote({ kind: 'safety', id: 'safety:ma', updatedAt: ahead + 5, deleted: true, data: null });
    await a1.st.put('safety', plan(['again'], 'circle'));
    await a1.eng.sync(); await b.eng.sync();
    expect(b.st.get('safety', 'safety:ma')?.reasons).toEqual(['again']);
  }, 30000);

  it('a failed read during my own switch to shared leaves nothing applied, and the retry repeats it', async () => {
    const c = await circle();
    const a1 = await c.dev('a'), a2 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync(); await a2.eng.sync();
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'circle', notes: 'now shared' });
    await a1.eng.sync();
    // One row per page, so the shared version's page is saved before the slot deletion is read.
    a2.eng.pageSize = 1;
    const remote = a2.eng['remote'];
    const real = remote.getRecord.bind(remote);
    let fail = true;
    remote.getRecord = async (circleId, rid) => { if (fail) { fail = false; throw new Error('network'); } return real(circleId, rid); };
    await a2.eng.sync();
    expect(a2.eng.status).toBe('error');
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'mine', visibility: 'private' });
    await a2.eng.sync();
    expect(a2.eng.status).toBe('idle');
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'now shared', visibility: 'circle' });
  }, 30000);

  for (const who of ['a', 'b'] as const) {
    it(`a real private deletion is never replaced by another shared row (${who === 'a' ? "one carrying the owner's id" : "Bo's"}, far-dated)`, async () => {
      const c = await circle();
      const a1 = await c.dev('a'), a2 = await c.dev('a');
      await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
      await a1.eng.sync(); await a2.eng.sync();
      await plant(c, who, { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: 'far-dated' }) });
      await a1.eng.sync(); await a2.eng.sync(); // both read it and keep the private copy
      expect(a2.st.get('entries', 'e1')?.notes).toBe('mine');
      await tick();
      await a1.st.remove('entries', 'e1');
      await a1.eng.sync(); await a2.eng.sync(); await a2.eng.sync();
      expect(a2.st.get('entries', 'e1')).toBeUndefined();
      expect(a1.st.get('entries', 'e1')).toBeUndefined();
    }, 30000);
  }

  it("fresh device, shared row read before the slot: the owner's id on it never beats the owner's private copy", async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private', notes: 'mine' }));
    await a1.eng.sync();
    const plainRid = await plant(c, 'a', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: "Bo's, re-saved by an older owner app" }) });
    const plain = c.server.records.get(`${c.aC.circleId}:${plainRid}`)!;
    const slot = c.server.records.get(`${c.aC.circleId}:${await a1.eng.rid('entries', 'e1', true)}`)!;
    [plain.seq, slot.seq] = [slot.seq, plain.seq];
    const a2 = await c.dev('a');
    await a2.eng.sync(); await a2.eng.sync();
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'mine', visibility: 'private' });
    expect(a2.eng.sharedElsewhere).toBe(true);
  }, 30000);

  it("fresh device, shared row read before the slot: a non-owner's own older-app switch to shared still wins", async () => {
    const c = await circle();
    const b1 = await c.dev('b');
    b1.eng.mayBeOwner = false;
    await b1.st.put('entries', entry('e1', { visibility: 'private', notes: 'private first' }));
    await b1.eng.sync();
    const plainRid = await plant(c, 'b', { kind: 'entries', id: 'e1', updatedAt: Date.now() + 1e9, deleted: false, data: entry('e1', { notes: 'shared on the tablet' }) });
    const plain = c.server.records.get(`${c.bC.circleId}:${plainRid}`)!;
    const slot = c.server.records.get(`${c.bC.circleId}:${await b1.eng.rid('entries', 'e1', true)}`)!;
    [plain.seq, slot.seq] = [slot.seq, plain.seq];
    const b2 = await c.dev('b');
    b2.eng.mayBeOwner = false;
    await b2.eng.sync(); await b2.eng.sync();
    expect(b2.st.get('entries', 'e1')).toMatchObject({ notes: 'shared on the tablet' });
  }, 30000);

  it('a failed move tries once, without waking itself, until the next normal sync', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { visibility: 'private' }));
    let pulls = 0;
    const pull = c.aR.pull.bind(c.aR);
    c.aR.pull = async (cid, after, limit) => { pulls++; return pull(cid, after, limit); };
    c.aR.push = async () => { throw new Error('network'); };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      const settle = async () => { while (a1.eng['running']) await a1.eng['running']; };
      const stop = a1.eng.start();
      await settle();
      expect(a1.eng.status).toBe('error');
      expect(pulls).toBe(1);
      await vi.advanceTimersByTimeAsync(10000); await settle();
      expect(pulls).toBe(1); // no retry of the whole download every 1.5 seconds
      await vi.advanceTimersByTimeAsync(50000); await settle();
      expect(pulls).toBe(2); // the normal next sync tries again
      stop();
    } finally { vi.useRealTimers(); }
    expect((await a1.st.outbox()).length).toBe(1); // still queued
  }, 30000);

  it('switching back while the switch is uploading still clears the other place', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { notes: 'shared first' }));
    await a1.eng.sync();
    await tick();
    await a1.st.patch('entries', 'e1', { visibility: 'private', notes: 'private now' });
    const push = c.aR.push.bind(c.aR);
    let once = true;
    c.aR.push = async (cid, rows) => {
      if (once) { once = false; await tick(); await a1.st.patch('entries', 'e1', { visibility: 'circle', notes: 'shared again' }); }
      return push(cid, rows);
    };
    await a1.eng.sync(); await a1.eng.sync();
    const slotRid = await a1.eng.rid('entries', 'e1', true);
    const slot = c.server.records.get(`${c.aC.circleId}:${slotRid}`);
    expect(slot && (await a1.eng.decode(slotRid, slot.ct))?.deleted).toBe(true);
    expect(await a1.st.outbox()).toEqual([]);
    const a2 = await c.dev('a'), b = await c.dev('b');
    await a2.eng.sync(); await a2.eng.sync(); await b.eng.sync();
    expect(a2.st.get('entries', 'e1')).toMatchObject({ notes: 'shared again', visibility: 'circle' });
    expect(b.st.get('entries', 'e1')).toMatchObject({ notes: 'shared again' });
  }, 30000);

  it('a slot-looking row planted before the slots existed never stops a key change or a sync', async () => {
    const c = await circle();
    const a1 = await c.dev('a');
    await a1.st.put('entries', entry('e1', { notes: 'shared' }));
    await a1.eng.sync();
    // Rows an older server let anyone write: shared-key content at slot-looking ids, one in the owner's slot.
    const hex = 'ab'.repeat(20);
    const env = { kind: 'entries', id: 'x1', updatedAt: 5, deleted: false, data: entry('x1', { notes: 'planted' }) };
    for (const [rid, by] of [[`p-u-a-${hex}`, 'u-b'], [`p-u-b-${hex}`, 'u-b'], [`p-u-a-${'cd'.repeat(20)}`, 'u-a']] as const) {
      c.server.records.set(`${c.aC.circleId}:${rid}`, { circle_id: c.aC.circleId, rid, ct: `c:${await encryptJson(c.aC.circleKey, env, `${c.aC.circleId}:${rid}`)}`, seq: ++c.server.seq, updated_by: by });
    }
    const { session } = await rotateCircleKey(c.aR, c.aC);
    await reencryptCircle(c.aR, session);
    const plain = c.server.records.get(`${c.aC.circleId}:${await a1.eng.rid('entries', 'e1')}`)!;
    const after = new SyncEngine(a1.st, c.aR, session, a1.state);
    expect((await after.decode(plain.rid, plain.ct))?.data).toMatchObject({ notes: 'shared' }); // re-saved with the new key
    after.resaveOld = true;
    await after.sync(); await after.sync();
    expect(after.status).toBe('idle');
    expect(a1.st.get('entries', 'x1')).toBeUndefined();
  }, 30000);
});
