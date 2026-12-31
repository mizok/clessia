import { describe, expect, it } from 'vitest';

import {
  classEndsWithin,
  detectEnrollmentsWithoutBillingMode,
  detectMealItemAnomalies,
  planBills,
  planTuitionItems,
  type TuitionCandidate,
} from './billing-run';
import { sessionCounts } from './period-sessions';

const period = { start: '2026-03-01', end: '2026-03-31' };

const candidate = (over: Partial<Parameters<typeof planTuitionItems>[0][number]> = {}) => ({
  enrollmentId: 'e1',
  studentId: 's1',
  campusId: 'c1',
  fullAmount: 4500,
  waivedNote: null,
  effectiveFrom: '2026-01-01',
  effectiveTo: null,
  sessions: null as { total: number; payable: number } | null,
  classEndDate: null as string | null,
  classDays: null,
  ...over,
});

describe('planTuitionItems', () => {
  // 原本要收的 ×（要上的堂 − 停權沒來的）÷ 要上的堂（#3455 定案）
  describe('停權沒來的堂', () => {
    const plan = (
      suspended: { payable: number; missed: number; uncounted?: 'whole' | 'open_ended' },
      over: Parameters<typeof candidate>[0] = {},
    ) =>
      planTuitionItems(
        [
          candidate({
            fullAmount: 3000,
            suspended: {
              uncounted: null,
              ...suspended,
              misses: Array.from({ length: suspended.missed }, (_, i) => ({ sessionId: `s${i}` })),
            },
            ...over,
          }),
        ],
        new Set(),
        period,
        'sessions',
      ).map((t) => {
        // 記下的堂跟算式的堂數一致；沒扣是 null
        expect(t.suspendedSessionIds?.length ?? 0).toBe(suspended.missed);
        return t.amount;
      });

    it('8 堂停 4：1,500；插班後 5 堂停 2：1,125；沒停到的照原價', () => {
      const full = { total: 8, payable: 8 };
      expect(plan({ payable: 8, missed: 4 }, { sessions: full })).toEqual([1500]);
      expect(plan({ payable: 5, missed: 2 }, { sessions: { total: 8, payable: 5 } })).toEqual([
        1125,
      ]);
      expect(plan({ payable: 8, missed: 0 }, { sessions: full })).toEqual([3000]);
    });

    it('一堂都不剩、還沒排課但整期都停：不開，免收生也一樣；只停一段照原價', () => {
      expect(plan({ payable: 8, missed: 8 }, { sessions: { total: 8, payable: 8 } })).toEqual([]);
      expect(plan({ payable: 8, missed: 8 }, { waivedNote: '免收' })).toEqual([]);
      expect(plan({ payable: 0, missed: 0, uncounted: 'whole' })).toEqual([]);
      expect(plan({ payable: 0, missed: 0, uncounted: 'open_ended' })).toEqual([3000]);
    });
  });

  it('數不出停幾堂：備註寫停權的堂先沒扣；照天數折算的接在後面', () => {
    const noteOf = (
      uncounted: 'none_scheduled' | 'open_ended',
      over: Parameters<typeof candidate>[0] = {},
    ) =>
      planTuitionItems(
        [
          candidate({
            fullAmount: 3000,
            suspended: { payable: 0, misses: [], uncounted },
            ...over,
          }),
        ],
        new Set(),
        period,
        'sessions',
      )[0]!.note;
    expect(noteOf('open_ended')).toBe('停權過，後面的課還沒排，停權沒上的堂先沒扣');
    expect(noteOf('none_scheduled')).toBe('停權過，這期還沒排課，停權沒上的堂先沒扣');
    expect(
      noteOf('open_ended', {
        effectiveFrom: period.end,
        sessions: { total: 0, payable: 0, openEnded: true },
      }),
    ).toMatch(/^後面的課還沒排，照天數算：.+；停權過，後面的課還沒排，停權沒上的堂先沒扣$/);
  });

  // R26（擁有者 12-25）：班結束了報名還是 active，只看報名會一直開下去
  describe('班級結束日（R26）', () => {
    it('整期都在結束日之後 → 不開；結束日是前一期最後一天也一樣', () => {
      expect(
        planTuitionItems([candidate({ classEndDate: '2026-02-10' })], new Set(), period),
      ).toEqual([]);
      expect(
        planTuitionItems([candidate({ classEndDate: '2026-02-28' })], new Set(), period),
      ).toEqual([]);
    });

    it('免收生同規則：整期在後不開 0 元明細', () => {
      expect(
        planTuitionItems(
          [candidate({ fullAmount: 0, waivedNote: '免', classEndDate: '2026-02-28' })],
          new Set(),
          period,
        ),
      ).toEqual([]);
    });

    it('這期當中結束、或結束日就是這期第一天 → 照原價開，不折算', () => {
      // 讀到班結束：這期的堂都要付（period-sessions 判），4 堂付 4 堂
      const sessions = { total: 4, payable: 4 };
      for (const classEndDate of ['2026-03-10', '2026-03-01']) {
        expect(
          planTuitionItems(
            [candidate({ fullAmount: 3000, classEndDate, sessions })],
            new Set(),
            period,
            'sessions',
          ),
        ).toMatchObject([{ amount: 3000, note: null }]);
      }
    });

    it('沒設結束日、或結束日在這期之後 → 照舊', () => {
      expect(planTuitionItems([candidate()], new Set(), period)).toHaveLength(1);
      expect(
        planTuitionItems([candidate({ classEndDate: '2026-06-30' })], new Set(), period),
      ).toHaveLength(1);
    });
  });

  // #2961：機構按堂折算時，月結的插班也照該班課表算
  it('按堂：插班生依剩餘堂數；note 寫堂數算式', () => {
    const planned = planTuitionItems(
      [
        candidate({
          fullAmount: 3000,
          effectiveFrom: '2026-03-15',
          sessions: { total: 4, payable: 2 },
        }),
      ],
      new Set(),
      period,
      'sessions',
    );
    expect(planned[0]).toMatchObject({
      amount: 1500,
      note: '依剩餘堂數折算：3 月 4 堂中上 2 堂，3,000 × 2 ÷ 4 ＝ 1,500',
      billedSessions: 2,
      billedTotalSessions: 4,
    });
  });

  // #3501：金額真的用到還沒排的課才標；整期全額、照天數的不標（預覽只提醒受影響的）
  it('按堂折算用到還沒排的課：標出這班幾堂、其中幾堂；全額或按天的不標', () => {
    const sessions = { total: 12, payable: 8, unscheduled: 8 };
    const plan = (over: Partial<TuitionCandidate>, basis: 'sessions' | 'days') =>
      planTuitionItems(
        [candidate({ fullAmount: 15000, effectiveFrom: '2026-03-15', sessions, ...over })],
        new Set(),
        period,
        basis,
      )[0];
    expect(plan({}, 'sessions')).toMatchObject({
      amount: 10000,
      unscheduled: { total: 12, count: 8 },
    });
    expect(
      plan({ sessions: { ...sessions, payable: 12 } }, 'sessions')?.unscheduled,
    ).toBeUndefined();
    expect(plan({}, 'days')?.unscheduled).toBeUndefined();
    // 這期一堂都沒有、照天數的：也標，0 堂
    const nothing = { total: 0, payable: 0 };
    expect(plan({ sessions: nothing }, 'sessions')?.unscheduled).toEqual({ total: 0, count: null });
    expect(plan({ sessions: nothing }, 'days')?.unscheduled).toBeUndefined();
    // 後面沒有固定課表、照天數的：也標，堂數是 null；按天的機構本來就照天數，不標
    const openEnded = { total: 0, payable: 0, unscheduled: 0, openEnded: true };
    expect(plan({ sessions: openEnded }, 'sessions')?.unscheduled).toEqual({
      total: null,
      count: null,
    });
    expect(plan({ sessions: openEnded }, 'days')?.unscheduled).toBeUndefined();
    expect(
      plan({ sessions: openEnded, effectiveFrom: '2026-03-01' }, 'sessions')?.unscheduled,
    ).toBeUndefined();
  });

  it('沒開過的報名會被排進來', () => {
    const planned = planTuitionItems([candidate()], new Set(), period);

    expect(planned).toHaveLength(1);
    expect(planned[0]?.amount).toBe(4500);
  });

  /**
   * **學費的冪等靠「查衍生列」** —— 這個報名這個週期有沒有開過帳，去 `invoice_items`
   * 問。跟餐費那套（在來源列上蓋章）是**不同機制**，不能互換：學費沒有「一列來源」，
   * 來源是報名 × 週期。
   */
  it('已經開過的報名不會再開一次', () => {
    expect(planTuitionItems([candidate()], new Set(['e1']), period)).toEqual([]);
  });

  it('插班的排進來時金額已經按比例算好', () => {
    const planned = planTuitionItems(
      [candidate({ fullAmount: 3100, effectiveFrom: '2026-03-12' })],
      new Set(),
      period,
    );

    expect(planned[0]?.amount).toBe(2000);
    expect(planned[0]?.note).toBe('依剩餘天數折算：31 天中讀 20 天，3,100 × 20 ÷ 31 ＝ 2,000');
  });

  // 這一期完全沒讀就不該有一列 0 元的學費 —— 那會讓帳單上多一行看不懂的東西
  it('比例算出來是 0 的整筆跳過', () => {
    expect(
      planTuitionItems([candidate({ effectiveFrom: '2026-04-01' })], new Set(), period),
    ).toEqual([]);
  });

  // #3500 第 3 處：月結不篩日期，4/1 才插班的人也會進 3 月的候選。3/10 那堂調到 4/7 他上得到，
  // 但整期都不在就不收 —— 不擋的話補跑 3 月會多開一張 1,125
  it('按堂：4/1 才插班的人補跑 3 月，3 月的課調到 4 月也不開', () => {
    const rows = ['2026-03-03', '2026-03-10', '2026-03-17', '2026-03-24'].map((d, i) => ({
      sessionId: `m${i}`,
      originalDate: d,
      actualDate: i === 1 ? '2026-04-07' : d,
      startTime: '18:00',
      state: i === 1 ? ('moved' as const) : ('held' as const),
      cancelledAt: null,
      takenSessionId: `m${i}`,
      attendeeIds: null,
      classEndCancelled: false,
      trials: [],
    }));
    const sessions = sessionCounts(
      rows,
      {
        studentId: 's1',
        effectiveFrom: '2026-04-01',
        effectiveTo: null,
        lastDayUntil: null,
        createdAt: '2026-03-25T00:00:00Z',
        classEndDate: null,
        classEnd: null,
        others: [],
      },
      period,
    );
    expect(
      planTuitionItems(
        [candidate({ effectiveFrom: '2026-04-01', sessions })],
        new Set(),
        period,
        'sessions',
      ),
    ).toEqual([]);
  });

  it('沒有金額可用的報名跳過（談定金額 null、方案 0 元或沒方案）', () => {
    expect(planTuitionItems([candidate({ fullAmount: 0 })], new Set(), period)).toEqual([]);
  });

  // 報名一律開單（擁有者 12-07）：談定金額明確 0 的免收生照開 0 元明細，原因寫在明細上
  it('免收生（談定 0 元）照開 0 元明細，備註是原因；插班也是 0、不寫比例', () => {
    expect(
      planTuitionItems(
        [
          candidate({ fullAmount: 0, waivedNote: '老闆親戚，免學費' }),
          candidate({
            enrollmentId: 'e2',
            fullAmount: 0,
            waivedNote: '清寒',
            effectiveFrom: '2026-03-12',
          }),
        ],
        new Set(),
        period,
      ),
    ).toEqual([
      {
        enrollmentId: 'e1',
        studentId: 's1',
        campusId: 'c1',
        amount: 0,
        note: '老闆親戚，免學費',
        billedSessions: null,
        billedTotalSessions: null,
        suspendedSessionIds: null,
      },
      {
        enrollmentId: 'e2',
        studentId: 's1',
        campusId: 'c1',
        amount: 0,
        note: '清寒',
        billedSessions: null,
        billedTotalSessions: null,
        suspendedSessionIds: null,
      },
    ]);
  });

  it('免收生：這期完全沒讀不開、已開過不重開', () => {
    expect(
      planTuitionItems(
        [candidate({ fullAmount: 0, waivedNote: '免', effectiveFrom: '2026-04-01' })],
        new Set(),
        period,
      ),
    ).toEqual([]);
    expect(
      planTuitionItems([candidate({ fullAmount: 0, waivedNote: '免' })], new Set(['e1']), period),
    ).toEqual([]);
  });
});

describe('planBills（一張帳單只屬於一間分校，#3298）', () => {
  const item = (studentId: string, campusId: string, enrollmentId: string) => ({
    enrollmentId,
    studentId,
    campusId,
    amount: 100,
    note: null,
    suspendedSessionIds: null,
    billedSessions: null,
    billedTotalSessions: null,
  });

  it('同校兩班併成一張；跨校每校各一張；餐費進訂餐的那一校', () => {
    const bills = planBills(
      [item('s1', 'c1', 'e1'), item('s1', 'c1', 'e2'), item('s1', 'c2', 'e3')],
      [{ studentId: 's1', campusId: 'c2' }],
    );
    expect(
      bills.map((b) => [b.studentId, b.campusId, b.tuition.map((t) => t.enrollmentId), b.withMeal]),
    ).toEqual([
      ['s1', 'c1', ['e1', 'e2'], false],
      ['s1', 'c2', ['e3'], true],
    ]);
  });

  it('只有餐費也開一張；什麼都沒有就不開', () => {
    expect(planBills([], [{ studentId: 's1', campusId: 'c1' }])).toEqual([
      { studentId: 's1', campusId: 'c1', tuition: [], withMeal: true },
    ]);
    expect(planBills([], [])).toEqual([]);
  });
});

describe('detectMealItemAnomalies', () => {
  /**
   * 三步式月結（開 0 元 item → 蓋章並 RETURNING → 回填金額）如果死在第 2 步之後、
   * 第 3 步之前，會留下「item 金額對不上已蓋章餐記錄總額」的狀態 —— **少收，而且查得到**。
   *
   * 「查得到」必須是系統性的，所以這個偵測是 run 回應的一部分，不是文件裡的一句話。
   */
  it('金額對不上已蓋章的餐記錄總額 → 異常', () => {
    const anomalies = detectMealItemAnomalies([
      { invoiceItemId: 'i1', itemAmount: 0, stampedTotal: 650 },
      { invoiceItemId: 'i2', itemAmount: 650, stampedTotal: 650 },
    ]);

    expect(anomalies.map((a) => a.invoiceItemId)).toEqual(['i1']);
    expect(anomalies[0]?.expectedAmount).toBe(650);
  });

  it('金額吻合就不是異常', () => {
    expect(
      detectMealItemAnomalies([{ invoiceItemId: 'i1', itemAmount: 650, stampedTotal: 650 }]),
    ).toEqual([]);
  });

  // 多收也是異常 —— 方向相反但一樣要修（例如有人手動改了 item 金額）
  it('item 金額大於蓋章總額也算異常', () => {
    expect(
      detectMealItemAnomalies([{ invoiceItemId: 'i1', itemAmount: 800, stampedTotal: 650 }]),
    ).toHaveLength(1);
  });
});

describe('detectEnrollmentsWithoutBillingMode', () => {
  // `billing-runs.ts:180` 用 `.eq('billing_mode', 'monthly'|'period')` 挑報名，
  // **NULL 兩種都不匹配** —— 所以沒有計費模式的報名永遠不進任何 run，
  // 而且全檔唯一的異常掃描（餐費金額）看不到它。這一支就是那個「查得到」。
  it('active 而沒有計費模式的報名要被抓出來', () => {
    const rows = detectEnrollmentsWithoutBillingMode([
      { id: 'e1', studentId: 's1', classId: 'c1', billingMode: null },
      { id: 'e2', studentId: 's2', classId: 'c1', billingMode: 'monthly' },
    ]);

    expect(rows.map((row) => row.id)).toEqual(['e1']);
  });

  // ⚠️ **「還沒開帳」是合法的暫時狀態**（enrollment-rules 6.2：管理員「決定是否
  // **立即**開帳」），**「沒有計費模式」才是永遠收不到錢的那個**。
  // 這一支只抓後者 —— 抓錯的話行政每建一筆正常的延後開帳報名都會看到警告，
  // 然後一週內學會忽略它。
  it('有計費模式但還沒開帳的不算異常', () => {
    const rows = detectEnrollmentsWithoutBillingMode([
      { id: 'e1', studentId: 's1', classId: 'c1', billingMode: 'period' },
      { id: 'e2', studentId: 's2', classId: 'c1', billingMode: 'session_pack' },
    ]);

    expect(rows).toEqual([]);
  });

  it('三種模式都不算異常 —— 包含永遠不進 run 的 session_pack', () => {
    for (const mode of ['monthly', 'period', 'session_pack'] as const) {
      expect(
        detectEnrollmentsWithoutBillingMode([
          { id: 'e1', studentId: 's1', classId: 'c1', billingMode: mode },
        ]),
      ).toEqual([]);
    }
  });

  it('空輸入回空，不是 undefined', () => {
    expect(detectEnrollmentsWithoutBillingMode([])).toEqual([]);
  });
});

describe('classEndsWithin（R26 預覽提醒）', () => {
  it('結束日落在這期第一天到倒數第二天才算', () => {
    expect(classEndsWithin('2026-03-01', period)).toBe(true);
    expect(classEndsWithin('2026-03-30', period)).toBe(true);
    expect(classEndsWithin('2026-03-31', period)).toBe(false); // 上滿整期
    expect(classEndsWithin('2026-02-28', period)).toBe(false); // 整期在後，根本不開
    expect(classEndsWithin(null, period)).toBe(false);
  });
});
