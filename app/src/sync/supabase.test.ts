import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';
import type { ReminderRow } from './remote';
import { SupabaseRemote } from './supabase';

type Result = { data: unknown; error: { message: string; code?: string } | null };

/** A stand-in for the query builder: records each call and answers every awaited query with `answer`. */
function client(answer: (calls: [string, unknown[]][]) => Result = () => ({ data: [], error: null })) {
  const queries: [string, unknown[]][][] = [];
  const from = (table: string) => {
    const calls: [string, unknown[]][] = [['from', [table]]];
    queries.push(calls);
    const q: object = new Proxy({}, {
      get: (_, name: string) => name === 'then'
        ? (done: (r: Result) => unknown) => Promise.resolve(answer(calls)).then(done)
        : (...args: unknown[]) => { calls.push([name, args]); return q; },
    });
    return q;
  };
  return { sb: { from } as unknown as SupabaseClient, queries };
}
const arg = (calls: [string, unknown[]][], name: string) => calls.find(([n]) => n === name)?.[1][0];

describe('reminder upload', () => {
  it('uploads only the earliest 900, so the server ceiling never refuses them all', async () => {
    const { sb, queries } = client();
    // Latest first, as a mixed list might arrive.
    const rows: ReminderRow[] = Array.from({ length: 1200 }, (_, i) => ({ user_id: 'u', kind: 'med', fire_at: new Date(Date.UTC(2027, 0, 1) + (1199 - i) * 60000).toISOString(), tag: `t${1199 - i}` }));
    await new SupabaseRemote(sb, 'u').replaceOwnReminders(rows);
    const sent = queries.map((q) => arg(q, 'upsert') as ReminderRow[] | undefined).find(Boolean)!;
    expect(sent.map((r) => r.tag)).toEqual(Array.from({ length: 900 }, (_, i) => `t${i}`));
    expect(rows[0].tag).toBe('t1199'); // the caller's list is left as it was
  });
});

describe('saved rows', () => {
  it('reports which records the server saved', async () => {
    const { sb, queries } = client(() => ({ data: [{ rid: 'one' }], error: null }));
    expect(await new SupabaseRemote(sb, 'u').push('c', [{ rid: 'one', ct: 'x' }, { rid: 'two', ct: 'y' }])).toEqual(['one']);
    expect(arg(queries[0], 'select')).toBe('rid');
  });
});

describe('a server without the invite hint column', () => {
  it('still lists invites', async () => {
    const { sb } = client((calls) => String(arg(calls, 'select')).includes('hint_match')
      ? { data: null, error: { code: '42703', message: 'column invites.hint_match does not exist' } }
      : { data: [{ id: 'i1' }], error: null });
    expect(await new SupabaseRemote(sb, 'u').listInvites('c')).toEqual([{ id: 'i1', hint_match: null }]);
  });

  it('still creates invites', async () => {
    const { sb, queries } = client((calls) => 'hint_match' in (arg(calls, 'insert') as object)
      ? { data: null, error: { code: 'PGRST204', message: "Could not find the 'hint_match' column" } }
      : { data: { id: 'i1' }, error: null });
    expect(await new SupabaseRemote(sb, 'u').createInvite('c', 'w', 'member', 'a'.repeat(64))).toBe('i1');
    expect(queries).toHaveLength(2);
  });
});

describe('re-saving rows without putting this account on them', () => {
  const rows = [{ rid: 'one', ct: 'x' }];
  it('uses the database function when it exists', async () => {
    const calls: unknown[][] = [];
    const sb = { rpc: async (...a: unknown[]) => { calls.push(a); return { data: ['one'], error: null }; } } as unknown as SupabaseClient;
    expect(await new SupabaseRemote(sb, 'u').disown('c', rows)).toEqual(['one']);
    expect(calls).toEqual([['disown_records', { c: 'c', rows }]]);
  });
  for (const code of ['PGRST202', '42883']) {
    it(`writes nothing on a server without it (${code}), and counts the rows as dealt with`, async () => {
      // A normal save would put this account's name on someone else's rows. They stay on the earlier key instead.
      const { sb, queries } = client(() => ({ data: [{ rid: 'one' }], error: null }));
      (sb as unknown as { rpc: unknown }).rpc = async () => ({ data: null, error: { code, message: 'Could not find the function public.disown_records' } });
      expect(await new SupabaseRemote(sb, 'u').disown('c', rows)).toEqual(['one']);
      expect(queries).toEqual([]);
    });
  }
  it('passes other errors on', async () => {
    const sb = { rpc: async () => ({ data: null, error: { code: '42501', message: 'denied' } }) } as unknown as SupabaseClient;
    await expect(new SupabaseRemote(sb, 'u').disown('c', rows)).rejects.toThrow('denied');
  });
});

describe('canceling an invite', () => {
  it('fails when the server deleted nothing', async () => {
    const none = client(() => ({ data: [], error: null }));
    await expect(new SupabaseRemote(none.sb, 'u').revokeInvite('i1')).rejects.toThrow(/wasn’t canceled/);
    expect(none.queries[0].map(([n]) => n)).toEqual(['from', 'delete', 'eq', 'select']);
    const one = client(() => ({ data: [{ id: 'i1' }], error: null }));
    await expect(new SupabaseRemote(one.sb, 'u').revokeInvite('i1')).resolves.toBeUndefined();
  });
});
