import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { modesWithDaily } from '../test-utils/card-periods';

import { removeDailyCheckin, writeDailyCheckin } from './daily-checkin-write';

/**
 * #2708：老師先標「他到了」（manual）、學生之後掃碼（scan）→ 把那筆升級成掃碼紀錄，
 * 不是被當重掃吞掉。反向與同來源重按都不動。這裡只守 `daily_checkins` 這一張表的分支。
 */
function fake(
  existing: { source: 'scan' | 'manual'; checked_in_by: string | null } | null,
  tables: Record<string, unknown[]> = {},
) {
  const updates: Array<{ patch: unknown; eqs: Record<string, unknown> }> = [];
  const upserts: Array<{ table: string; rows: unknown; opts: unknown }> = [];
  /** 衝突後讀回既有那筆時下的條件 */
  const reads: Array<Record<string, unknown>> = [];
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
        upsert: (rows: unknown, opts: unknown) => {
          upserts.push({ table, rows, opts });
          return {
            select: () => Promise.resolve({ data: existing ? [] : [row], error: null }),
            then: (ok: (v: unknown) => unknown) => Promise.resolve({ error: null }).then(ok),
          };
        },
        update: (p: unknown) => {
          patch = p;
          return q;
        },
        select: () => q,
        eq: (k: string, v: unknown) => {
          eqs[k] = v;
          return q;
        },
        // `is` 另記一把鍵：NULL 卡讀回要用 `is`，`eq('campus_id', null)` 會變成 `eq.null`（審核席 W2）
        is: (k: string, v: unknown) => {
          eqs[`is:${k}`] = v;
          return q;
        },
        in: () => q,
        or: () => q,
        lte: () => q,
        gte: () => q,
        maybeSingle: () => {
          reads.push({ ...eqs });
          return Promise.resolve({ data: table === 'daily_checkins' ? row : null, error: null });
        },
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
          return Promise.resolve(tables[table] ? { data: tables[table], error: null } : empty).then(
            ok,
          );
        },
      });
      return q;
    },
  } as unknown as SupabaseClient;
  return { supabase, updates, upserts, reads };
}

const input = (source: 'scan' | 'manual') => ({
  orgId: 'o1',
  userId: 'u1',
  studentId: 's1',
  campusId: undefined,
  checkinDate: '2026-12-03',
  campusScope: null,
  modes: modesWithDaily(),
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

  // 一人一校一天一筆（12-06）：衝突鍵含分校，讀回與升級只看同校那筆
  it('衝突鍵是學生＋日期＋分校；讀回既有那筆限同校（沒指名分校＝NULL 那筆）', async () => {
    for (const [campusId, expected] of [
      ['c-a', 'c-a'],
      [undefined, null],
    ] as const) {
      const { supabase, upserts, reads } = fake({ source: 'scan', checked_in_by: null });
      await writeDailyCheckin(supabase, { ...input('scan'), campusId });
      expect(upserts[0]?.opts).toMatchObject({
        onConflict: 'student_id,checkin_date,campus_id',
        ignoreDuplicates: true,
      });
      expect(reads[0]).toMatchObject({ student_id: 's1', checkin_date: '2026-12-03' });
      if (expected === null) {
        expect(reads[0]).toHaveProperty('is:campus_id', null);
        expect(reads[0]).not.toHaveProperty('campus_id');
      } else {
        expect(reads[0]?.['campus_id']).toBe(expected);
      }
    }
  });

  it('沒有舊紀錄：照舊新增，不是升級', async () => {
    const { supabase } = fake(null);
    const out = await writeDailyCheckin(supabase, input('scan'));
    expect(out).toMatchObject({ alreadyCheckedIn: false, upgradedFromManual: false });
  });
});

/** 擁有者 12-24（#3227）：刷卡只算還沒下課的課；行政補登用勾的；過去日期沒帶清單整天都算 */
describe('writeDailyCheckin —— 哪幾堂算他有來', () => {
  const event = (id: string, start_time: string, end_time: string | null) => ({
    id: `e-${id}`,
    campus_id: 'c1',
    start_time,
    end_time,
    sessions: [{ id: `s-${id}`, class_id: 'k1', status: 'scheduled' }],
  });
  const written = async (
    today: string,
    over: { sessionIds?: string[]; leave?: boolean } = {},
  ): Promise<string[]> => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${today}T12:00:00+08:00`) });
    const { supabase, upserts } = fake(null, {
      enrollments: [{ class_id: 'k1', effective_from: '2026-01-01', effective_to: null }],
      events: [
        event('over', '07:00:00', '08:59:59'),
        event('edge', '08:00:00', '09:00:00'),
        event('on', '08:30:00', '09:00:01'),
        event('later', '19:00:00', '20:00:00'),
        event('open', '19:00:00', null),
      ],
      leave_requests: over.leave
        ? [
            {
              start_date: '2026-12-03',
              end_date: '2026-12-03',
              start_time: '07:00:00',
              end_time: '08:00:00',
            },
          ]
        : [],
    });
    const out = await writeDailyCheckin(supabase, {
      ...input('manual'),
      modes: { ofSession: () => 'daily_checkin' as const },
      sessionIds: over.sessionIds,
    });
    expect(out.error).toBeNull();
    const rows = (upserts.find((u) => u.table === 'attendance_records')?.rows ?? []) as Array<{
      event_id: string;
      status: string;
    }>;
    return rows.map((r) => `${r.event_id} ${r.status}`);
  };
  afterEach(() => vi.useRealTimers());

  // 替身的到班時刻＝2026-12-03T01:00Z＝台北 09:00
  it('今天：只寫到班時刻還沒下課的課；剛好下課的不算、沒有結束時間的算', async () => {
    expect(await written('2026-12-03')).toEqual([
      'e-on present',
      'e-later present',
      'e-open present',
    ]);
  });

  it('帶堂次清單：只寫勾的，下課了也寫；空清單一堂都不寫', async () => {
    expect(await written('2026-12-03', { sessionIds: ['s-over', 's-later'] })).toEqual([
      'e-over present',
      'e-later present',
    ]);
    expect(await written('2026-12-03', { sessionIds: [] })).toEqual([]);
  });

  it('過去日期沒帶清單：整天都寫', async () => {
    expect(await written('2026-12-05')).toHaveLength(5);
  });

  it('已經下課但被假單蓋到的照寫 on_leave', async () => {
    expect((await written('2026-12-03', { leave: true }))[0]).toBe('e-over on_leave');
  });
});

/**
 * 點名方式只有分校一層（12-05）：行政掃碼站沒指名分校時，同一次打卡可能跨兩種分校 ——
 * 逐堂看課堂所在分校，只有日到班分校的課補出席，隨堂點名分校的課留給老師點。
 */
describe('writeDailyCheckin —— 逐堂看分校的點名方式', () => {
  const classOf = (id: string) => [{ id: `s-${id}`, class_id: id, status: 'scheduled' }];
  it('沒指名分校：日到班分校的課寫出席，隨堂分校的課不寫', async () => {
    const { supabase, upserts } = fake(null, {
      enrollments: [
        { class_id: 'k-daily', effective_from: '2026-01-01', effective_to: null },
        { class_id: 'k-per', effective_from: '2026-01-01', effective_to: null },
      ],
      events: [
        { id: 'e-daily', campus_id: 'c-daily', sessions: classOf('k-daily') },
        { id: 'e-per', campus_id: 'c-per', sessions: classOf('k-per') },
      ],
    });
    const out = await writeDailyCheckin(supabase, {
      ...input('scan'),
      modes: modesWithDaily('c-daily'),
    });
    expect(out.error === null && out.eventIds).toEqual(['e-daily']);
    const written = upserts.find((u) => u.table === 'attendance_records')?.rows as Array<{
      event_id: string;
      status: string;
    }>;
    expect(written.map((r) => [r.event_id, r.status])).toEqual([['e-daily', 'present']]);
  });

  it('全是隨堂分校：一筆課堂出席都不寫（到班照記）', async () => {
    const { supabase, upserts } = fake(null, {
      enrollments: [{ class_id: 'k-per', effective_from: '2026-01-01', effective_to: null }],
      events: [{ id: 'e-per', campus_id: 'c-per', sessions: classOf('k-per') }],
    });
    const out = await writeDailyCheckin(supabase, input('scan'));
    expect(out.error === null && out.eventIds).toEqual([]);
    expect(upserts.map((u) => u.table)).toEqual(['daily_checkins']);
  });
});

/**
 * 一人一校一天一筆（12-06）：取消一張卡時，同一天還留著的別張卡蓋得到的課堂不刪 present。
 * 替身照 eq／neq 條件真的過濾，刪出勤時記下 `.in('event_id', …)` 的範圍。
 */
describe('removeDailyCheckin —— 同一天還有別張卡', () => {
  const A = 'campus-a';
  const B = 'campus-b';
  function fakeRemove(
    cards: Array<{ id: string; campus_id: string | null }>,
    othersCards: Array<{ id: string; campus_id: string | null; student_id: string }> = [],
  ) {
    const tables: Record<string, Array<Record<string, unknown>>> = {
      events: [
        { id: 'ev-a', org_id: 'o1', event_date: '2026-12-03', campus_id: A },
        { id: 'ev-b', org_id: 'o1', event_date: '2026-12-03', campus_id: B },
      ],
      daily_checkins: [...cards.map((c) => ({ ...c, student_id: 's1' })), ...othersCards].map(
        (c) => ({ ...c, org_id: 'o1', checkin_date: '2026-12-03' }),
      ),
    };
    const deletedEvents: string[] = [];
    /** 清掉請假原值的範圍（#3228）：payload、eq 條件、課堂 */
    const cleared: Array<{ payload: unknown; eqs: Record<string, unknown>; events: string[] }> = [];
    const supabase = {
      from(table: string) {
        const preds: Array<(r: Record<string, unknown>) => boolean> = [];
        let deleting = false;
        let clearing: (typeof cleared)[number] | null = null;
        const q: Record<string, unknown> = {
          select: () => q,
          delete: () => ((deleting = true), q),
          update: (payload: unknown) => {
            clearing = { payload, eqs: {}, events: [] };
            cleared.push(clearing);
            return q;
          },
          eq: (c: string, v: unknown) => {
            preds.push((r) => !(c in r) || r[c] === v);
            if (clearing) clearing.eqs[c] = v;
            return q;
          },
          neq: (c: string, v: unknown) => (preds.push((r) => r[c] !== v), q),
          in: (c: string, v: unknown[]) => {
            if (deleting && table === 'attendance_records') deletedEvents.push(...(v as string[]));
            if (clearing) clearing.events.push(...(v as string[]));
            return q;
          },
          then: (ok: (v: unknown) => unknown) =>
            Promise.resolve({
              data: (tables[table] ?? []).filter((r) => preds.every((p) => p(r))),
              error: null,
            }).then(ok),
        };
        return q;
      },
    } as unknown as SupabaseClient;
    return { supabase, deletedEvents, cleared };
  }
  const remove = (supabase: SupabaseClient, card: { id: string; campus_id: string | null }) =>
    removeDailyCheckin(supabase, {
      orgId: 'o1',
      id: card.id,
      studentId: 's1',
      checkinDate: '2026-12-03',
      campusId: card.campus_id,
    });

  it('NULL 卡＋A 校卡，取消 NULL 卡 → A 校課堂的 present 留著，只刪 B 校的', async () => {
    const cards = [
      { id: 'ck-null', campus_id: null },
      { id: 'ck-a', campus_id: A },
    ];
    const { supabase, deletedEvents } = fakeRemove(cards);
    await remove(supabase, cards[0]!);
    expect(deletedEvents).toEqual(['ev-b']);
  });

  it('NULL 卡＋A 校卡，取消 A 校卡 → NULL 卡還蓋著 A 校，一筆都不刪', async () => {
    const cards = [
      { id: 'ck-null', campus_id: null },
      { id: 'ck-a', campus_id: A },
    ];
    const { supabase, deletedEvents } = fakeRemove(cards);
    await remove(supabase, cards[1]!);
    expect(deletedEvents).toEqual([]);
  });

  // 審核席 R3：「剩下的卡」只看同一個學生 —— 別的學生同日的 NULL 卡不算蓋著
  it('別的學生同一天有不限分校的卡 → 不算，A 校 present 照刪', async () => {
    const mine = { id: 'ck-a', campus_id: A };
    const { supabase, deletedEvents } = fakeRemove(
      [mine],
      [{ id: 'ck-other', campus_id: null, student_id: 's2' }],
    );
    await remove(supabase, mine);
    expect(deletedEvents).toEqual(['ev-a']);
  });

  it('刷卡的出席後來被請假蓋掉：取消卡片一併清掉原值，只清刷卡寫的、只清這張卡的課（#3228）', async () => {
    const mine = { id: 'ck-a', campus_id: A };
    const { supabase, cleared } = fakeRemove([mine]);
    await remove(supabase, mine);
    expect(cleared).toEqual([
      {
        payload: { replaced_status: null, replaced_by: null, replaced_by_role: null },
        eqs: {
          org_id: 'o1',
          student_id: 's1',
          status: 'on_leave',
          replaced_status: 'present',
          replaced_by_role: 'system',
        },
        events: ['ev-a'],
      },
    ]);
  });

  it('A 校卡＋B 校卡，取消 A 校卡 → 只刪 A 校的；只剩一張卡時照舊', async () => {
    const two = [
      { id: 'ck-a', campus_id: A },
      { id: 'ck-b', campus_id: B },
    ];
    const r1 = fakeRemove(two);
    await remove(r1.supabase, two[0]!);
    expect(r1.deletedEvents).toEqual(['ev-a']);

    const alone = [{ id: 'ck-null', campus_id: null }];
    const r2 = fakeRemove(alone);
    await remove(r2.supabase, alone[0]!);
    expect(r2.deletedEvents.sort()).toEqual(['ev-a', 'ev-b']);
  });
});
