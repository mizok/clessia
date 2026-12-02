import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import { writeDailyCheckin } from './daily-checkin-write';

/**
 * #2708：老師先標「他到了」（manual）、學生之後掃碼（scan）→ 把那筆升級成掃碼紀錄，
 * 不是被當重掃吞掉。反向與同來源重按都不動。這裡只守 `daily_checkins` 這一張表的分支。
 */
function fake(existing: { source: 'scan' | 'manual'; checked_in_by: string | null } | null) {
  const updates: Array<{ patch: unknown; eqs: Record<string, unknown> }> = [];
  const row = {
    id: 'ck-1',
    org_id: 'o1',
    student_id: 's1',
    checkin_date: '2026-12-03',
    checked_in_at: '2026-12-03T01:00:00Z',
    ...existing,
  };
  const empty = { data: [], error: null };
  const supabase = {
    from(table: string) {
      const eqs: Record<string, unknown> = {};
      let patch: unknown = null;
      const q: Record<string, unknown> = {};
      Object.assign(q, {
        upsert: () => ({
          select: () => Promise.resolve({ data: existing ? [] : [row], error: null }),
        }),
        update: (p: unknown) => {
          patch = p;
          return q;
        },
        select: () => q,
        eq: (k: string, v: unknown) => {
          eqs[k] = v;
          return q;
        },
        lte: () => q,
        gte: () => q,
        maybeSingle: () =>
          Promise.resolve({ data: table === 'daily_checkins' ? row : null, error: null }),
        then: (ok: (v: unknown) => unknown) => {
          if (patch) {
            updates.push({ patch, eqs });
            // 條件式更新：`source = 'manual'` 才會命中
            const hit = eqs['source'] === row.source;
            return Promise.resolve({
              data: hit ? [{ ...row, ...(patch as object) }] : [],
              error: null,
            }).then(ok);
          }
          return Promise.resolve(empty).then(ok);
        },
      });
      return q;
    },
  } as unknown as SupabaseClient;
  return { supabase, updates };
}

const input = (source: 'scan' | 'manual') => ({
  orgId: 'o1',
  userId: 'u1',
  studentId: 's1',
  campusId: undefined,
  checkinDate: '2026-12-03',
  campusScope: null,
  mode: 'per_session' as const,
  source,
});

describe('writeDailyCheckin —— 掃碼升級人工標記（#2708）', () => {
  it('manual 已存在、這次 scan：升級成 scan、清掉 checked_in_by、alreadyCheckedIn 變 false', async () => {
    const { supabase, updates } = fake({ source: 'manual', checked_in_by: 't1' });
    const out = await writeDailyCheckin(supabase, input('scan'));
    expect(out).toMatchObject({ error: null, alreadyCheckedIn: false, upgradedFromManual: true });
    expect(updates[0]).toMatchObject({
      patch: { source: 'scan', checked_in_by: null },
      eqs: { id: 'ck-1', org_id: 'o1', source: 'manual' },
    });
    // 到班時間仍是老師標的那一刻（保留較早的）
    expect(out.error === null && out.checkin['checked_in_at']).toBe('2026-12-03T01:00:00Z');
  });

  it('scan 已存在、這次 manual（先掃後標）：不動', async () => {
    const { supabase, updates } = fake({ source: 'scan', checked_in_by: null });
    const out = await writeDailyCheckin(supabase, input('manual'));
    expect(out).toMatchObject({ alreadyCheckedIn: true, upgradedFromManual: false });
    expect(updates).toHaveLength(0);
  });

  it('manual 已存在、這次又 manual（重按）：不升級', async () => {
    const { supabase, updates } = fake({ source: 'manual', checked_in_by: 't1' });
    const out = await writeDailyCheckin(supabase, input('manual'));
    expect(out).toMatchObject({ alreadyCheckedIn: true, upgradedFromManual: false });
    expect(updates).toHaveLength(0);
  });

  it('scan 已存在、這次 scan（重掃）：不升級', async () => {
    const { supabase, updates } = fake({ source: 'scan', checked_in_by: null });
    const out = await writeDailyCheckin(supabase, input('scan'));
    expect(out).toMatchObject({ alreadyCheckedIn: true, upgradedFromManual: false });
    expect(updates).toHaveLength(0);
  });

  it('沒有舊紀錄：照舊新增，不是升級', async () => {
    const { supabase } = fake(null);
    const out = await writeDailyCheckin(supabase, input('scan'));
    expect(out).toMatchObject({ alreadyCheckedIn: false, upgradedFromManual: false });
  });
});
