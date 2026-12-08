import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./parent-campus-scope', () => ({ resolveScopedParentIds: vi.fn() }));

import { parentIdentities, staffIdentities } from './dual-identity';
import { resolveScopedParentIds } from './parent-campus-scope';

/**
 * #2920：互相標示的兩支查詢。替身**真的照 `eq`／`in` 過濾**表裡的列 —— 少了哪個條件，
 * 別的列就會漏進來，斷言才抓得到（審核 A7：拿掉 org 過濾要轉紅）
 */
type Row = Record<string, string>;
function db(tables: Record<string, Row[]>) {
  return {
    from(table: string) {
      let rows = [...(tables[table] ?? [])];
      const q = {
        select: () => q,
        eq: (col: string, v: string) => ((rows = rows.filter((r) => r[col] === v)), q),
        in: (col: string, vs: string[]) => ((rows = rows.filter((r) => vs.includes(r[col]!))), q),
        then: (resolve: (v: unknown) => unknown) => resolve({ data: rows, error: null }),
      };
      return q;
    },
  } as never;
}

afterEach(() => vi.mocked(resolveScopedParentIds).mockReset());

describe('parentIdentities（人員 → 也是家長）', () => {
  const supabase = db({
    parents: [
      { id: 'p-1', user_id: 'u-1', org_id: 'org-a' },
      { id: 'p-other', user_id: 'u-2', org_id: 'org-b' },
    ],
  });

  it('受限：範圍查詢丟錯一律當看不到（fail-closed，審核 A3）', async () => {
    vi.mocked(resolveScopedParentIds).mockRejectedValue(new Error('boom'));
    const got = await parentIdentities(supabase, 'org-a', ['c-1'], ['u-1']);
    expect(got.get('u-1')).toEqual({ id: 'p-1', inScope: false });
  });

  it('受限：範圍內才看得到；不受限一律看得到', async () => {
    vi.mocked(resolveScopedParentIds).mockResolvedValue(['p-1']);
    expect((await parentIdentities(supabase, 'org-a', ['c-1'], ['u-1'])).get('u-1')).toEqual({
      id: 'p-1',
      inScope: true,
    });
    vi.mocked(resolveScopedParentIds).mockResolvedValue([]);
    expect((await parentIdentities(supabase, 'org-a', ['c-1'], ['u-1'])).get('u-1')?.inScope).toBe(
      false,
    );
    expect((await parentIdentities(supabase, 'org-a', null, ['u-1'])).get('u-1')?.inScope).toBe(
      true,
    );
  });

  it('別 org 的家長不標', async () => {
    expect((await parentIdentities(supabase, 'org-a', null, ['u-2'])).has('u-2')).toBe(false);
  });
});

describe('staffIdentities（家長 → 也是人員）', () => {
  const supabase = db({
    staff: [
      { id: 's-1', user_id: 'u-1', org_id: 'org-a' },
      // 同一個帳號在別的 org 是人員：本 org 的家長不能標「也是人員」，否則連到別 org 的 id（洩漏存在）
      { id: 's-other', user_id: 'u-2', org_id: 'org-b' },
    ],
    staff_campuses: [{ staff_id: 's-1', campus_id: 'c-1' }],
  });

  it('別 org 的人員不標（審核 A7）', async () => {
    const got = await staffIdentities(supabase, 'org-a', null, ['u-1', 'u-2']);
    expect(got.get('u-1')).toEqual({ id: 's-1', inScope: true });
    expect(got.has('u-2')).toBe(false);
  });

  it('受限：任一服務分校在範圍內才看得到', async () => {
    expect((await staffIdentities(supabase, 'org-a', ['c-1'], ['u-1'])).get('u-1')?.inScope).toBe(
      true,
    );
    expect((await staffIdentities(supabase, 'org-a', ['c-2'], ['u-1'])).get('u-1')?.inScope).toBe(
      false,
    );
  });
});
