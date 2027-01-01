import { describe, expect, it } from 'vitest';

import {
  payableSessions,
  periodSessions,
  sessionCounts,
  type PayableEnrollment,
  type PeriodSession,
} from './period-sessions';
import { sessionsFee } from './proration';

/**
 * #3480 這期的堂：要付哪幾堂（反方席 Q6 八條＋計畫席裁定＋n6 #3471 歸期）。
 * 撈法（停課留在分母、原本日期歸期、補課合一列、純加課不回）由契約對真 DB 釘。
 */
const jan = { start: '2027-01-01', end: '2027-01-31' };
const FEE = 3000;

const s = (
  sessionId: string,
  originalDate: string,
  over: Partial<PeriodSession> = {},
): PeriodSession => ({
  sessionId,
  originalDate,
  actualDate: originalDate,
  startTime: '18:00',
  state: 'held',
  cancelledAt: null,
  takenSessionId: sessionId,
  attendeeIds: null,
  classEndCancelled: false,
  trials: [],
  ...over,
});
const cancelled = (id: string, date: string, cancelledAt: string): PeriodSession =>
  s(id, date, {
    state: 'cancelled',
    actualDate: null,
    startTime: null,
    takenSessionId: null,
    cancelledAt,
  });

const who = (over: Partial<PayableEnrollment> = {}): PayableEnrollment => ({
  studentId: 'ming',
  effectiveFrom: '2026-09-01',
  effectiveTo: null,
  lastDayUntil: null,
  createdAt: '2026-08-20T02:00:00.000Z',
  classEndDate: null,
  classEnd: null,
  others: [],
  ...over,
});
const fee = (rows: PeriodSession[], e: PayableEnrollment, opts = {}) => {
  const { total, payable } = sessionCounts(rows, e, jan, opts);
  return sessionsFee(FEE, payable, total);
};

// 1 月 8 堂：每週一、四
const EIGHT = ['04', '07', '11', '14', '18', '21', '25', '28'].map((d) => `2027-01-${d}`);
const eight = (patch: Record<number, PeriodSession> = {}) =>
  EIGHT.map((d, i) => patch[i] ?? s(`s${i}`, d));

describe('payableSessions：停課留在分母', () => {
  it('第 1 條：整期都在的人，停課分母分子都算 → 照收 3,000（不能變成 7/8＝2,625）', () => {
    const rows = eight({ 2: cancelled('s2', EIGHT[2]!, '2027-01-05T00:00:00Z') });
    expect(sessionCounts(rows, who(), jan)).toEqual({ total: 8, payable: 8 });
    expect(fee(rows, who())).toBe(3000);
  });

  it('第 2 條：停課已補的跟補課合成一列，只算一堂', () => {
    const rows = eight({
      2: s('s2', EIGHT[2]!, { state: 'made_up', actualDate: '2027-02-08', takenSessionId: 'mk' }),
    });
    expect(sessionCounts(rows, who(), jan)).toEqual({ total: 8, payable: 8 });
  });

  it('第 3 條：停課在插班日之前 → 4/8＝1,500', () => {
    const rows = eight({ 1: cancelled('s1', EIGHT[1]!, '2027-01-02T00:00:00Z') });
    const e = who({ effectiveFrom: '2027-01-15', createdAt: '2027-01-10T02:00:00Z' });
    expect(fee(rows, e)).toBe(1500);
  });

  it('第 3 條：停課在插班日之後、但報名前就停了 → 剩 4 堂含停課＝收 3/8＝1,125', () => {
    // 1/10 先報名、1/15 起上；1/21 那堂 1/8 就停了（報名前）
    const rows = eight({ 5: cancelled('s5', EIGHT[5]!, '2027-01-08T00:00:00Z') });
    const e = who({ effectiveFrom: '2027-01-15', createdAt: '2027-01-10T02:00:00Z' });
    expect(fee(rows, e)).toBe(1125);
    // 報名後才停的照一般人
    const later = eight({ 5: cancelled('s5', EIGHT[5]!, '2027-01-12T00:00:00Z') });
    expect(fee(later, e)).toBe(1500);
  });

  it('第 3 條（計畫席裁 a）：補登過去日期 → 報名那一刻用 effective_from，補登前停掉的那堂照收', () => {
    // 1/15 起就在上，1/25 才補登；1/21 那堂 1/18 停掉
    const rows = eight({ 5: cancelled('s5', EIGHT[5]!, '2027-01-18T00:00:00Z') });
    const e = who({ effectiveFrom: '2027-01-15', createdAt: '2027-01-25T02:00:00Z' });
    expect(fee(rows, e)).toBe(1500);
  });

  it('第 6 條：收班取消的留在分母、算沒上到', () => {
    const rows = eight({
      6: s('s6', EIGHT[6]!, { state: 'class_ended', actualDate: null, takenSessionId: null }),
      7: s('s7', EIGHT[7]!, { state: 'class_ended', actualDate: null, takenSessionId: null }),
    });
    // 報名本身還沒收到結束日（快照前、或 #3459 前的資料）也一樣：收班取消的那兩堂不付
    expect(sessionCounts(rows, who({ classEndDate: '2027-01-21' }), jan)).toEqual({
      total: 8,
      payable: 6,
    });
  });

  it('第 8 條：停課日在最後上課日之後的不付', () => {
    const rows = eight({ 6: cancelled('s6', EIGHT[6]!, '2027-01-05T00:00:00Z') });
    const e = who({ effectiveTo: '2027-01-14' });
    expect(sessionCounts(rows, e, jan)).toEqual({ total: 8, payable: 4 });
  });

  it('定案⑩：期中退班、最後上課日以前停課沒補的 → 預設不收（上 4 堂、停 1 堂＝1,500），可改成收', () => {
    const rows = eight({ 2: cancelled('s2', EIGHT[2]!, '2027-01-05T00:00:00Z') });
    const e = who({ effectiveTo: '2027-01-18' });
    expect(fee(rows, e)).toBe(1500);
    expect(fee(rows, e, { cancelledBeforeLastDay: 'charge' })).toBe(1875);
  });

  it('整期上完才退班的，停課照收（跟班上的決定）', () => {
    const rows = eight({ 2: cancelled('s2', EIGHT[2]!, '2027-01-05T00:00:00Z') });
    expect(fee(rows, who({ effectiveTo: '2027-02-10' }))).toBe(3000);
  });
});

describe('payableSessions：調課照原本那天（n6 #3471）', () => {
  // 1 月 4 堂，1/27 改到 2/3，班 1/30 結束
  const rows = [
    s('a', '2027-01-06'),
    s('b', '2027-01-13'),
    s('c', '2027-01-20'),
    s('d', '2027-01-27', { state: 'moved', actualDate: '2027-02-03' }),
  ];
  const end = '2027-01-30';

  it('讀到班結束 → 只看原本那天，3,000（不是 2,250）', () => {
    expect(fee(rows, who({ classEndDate: end }))).toBe(3000);
    expect(fee(rows, who({ effectiveTo: end, classEndDate: end }))).toBe(3000);
  });

  it('1/13 退班 → 1,500；1/28 退班（調走那堂還沒上就走）→ 2,250', () => {
    expect(fee(rows, who({ effectiveTo: '2027-01-13', classEndDate: end }))).toBe(1500);
    expect(fee(rows, who({ effectiveTo: '2027-01-28', classEndDate: end }))).toBe(2250);
  });

  it('1/20 插班 → 1,500', () => {
    const e = who({
      effectiveFrom: '2027-01-20',
      createdAt: '2027-01-15T02:00:00Z',
      classEndDate: end,
    });
    expect(fee(rows, e)).toBe(1500);
  });

  it('最後上課日上到幾點以前（#3292）：那天之後的那堂不付', () => {
    const e = who({ effectiveTo: '2027-01-20', lastDayUntil: '17:00', classEndDate: end });
    expect(sessionCounts(rows, e, jan)).toEqual({ total: 4, payable: 2 });
  });
});

/**
 * #3500 第 1–3 處（反方席核、討論席放行 12-26）：歸哪一期看原本那天，**這個人收不收看實際上課那天**
 * （#3245 晚五題第 2 題，插班同一條）。1 月 4 堂：1/6、1/13、1/20、1/27，一堂 750。
 */
describe('payableSessions：照常上、調過課的堂看實際那天', () => {
  const W = ['2027-01-06', '2027-01-13', '2027-01-20', '2027-01-27'];
  const four = (patch: Record<number, string>) =>
    W.map((d, i) =>
      patch[i] ? s(`w${i}`, d, { state: 'moved', actualDate: patch[i] }) : s(`w${i}`, d),
    );
  const join = (from: string) => who({ effectiveFrom: from, createdAt: `${from}T00:00:00Z` });

  it('插班 1/20：1/13 調到 1/27 → 上得到要付 2,250；1/27 調到 1/15 → 上不到不付 750', () => {
    expect(fee(four({ 1: '2027-01-27' }), join('2027-01-20'))).toBe(2250);
    expect(fee(four({ 3: '2027-01-15' }), join('2027-01-20'))).toBe(750);
  });

  it('插班 1/20：1/13 調到 2/3 → 算 1 月、要付，2,250', () => {
    expect(fee(four({ 1: '2027-02-03' }), join('2027-01-20'))).toBe(2250);
  });

  it('2/1 插班的 2 月帳單：2/3 調到 1/27 → 上不到不付，2,250', () => {
    const feb = { start: '2027-02-01', end: '2027-02-28' };
    const rows = ['2027-02-03', '2027-02-10', '2027-02-17', '2027-02-24'].map((d, i) =>
      i === 0 ? s('f0', d, { state: 'moved', actualDate: '2027-01-27' }) : s(`f${i}`, d),
    );
    const { total, payable } = sessionCounts(rows, join('2027-02-01'), feb);
    expect(sessionsFee(FEE, payable, total)).toBe(2250);
  });

  it('整期都在的舊生不受影響：3,000', () => {
    expect(fee(four({ 1: '2027-01-27', 3: '2027-01-15' }), who())).toBe(3000);
  });

  it('比班早退 1/13：1/27 調到 1/11 已經上過 → 要付，2,250（不是 1,500）', () => {
    expect(fee(four({ 3: '2027-01-11' }), who({ effectiveTo: '2027-01-13' }))).toBe(2250);
  });

  it('比班早退 1/31 或 2/2：1/27 調到 2/3 沒上到 → 2,250（不是 3,000）；讀到班結束的照原本那天 3,000', () => {
    const rows = four({ 3: '2027-02-03' });
    expect(fee(rows, who({ effectiveTo: '2027-01-31' }))).toBe(2250);
    expect(fee(rows, who({ effectiveTo: '2027-02-02' }))).toBe(2250);
    expect(fee(rows, who({ effectiveTo: '2027-01-30', classEndDate: '2027-01-30' }))).toBe(3000);
  });

  it('整期都不在的擋掉：2/1 才插班的人補跑 1 月，1/13 調到 2/3 也不收', () => {
    expect(sessionCounts(four({ 1: '2027-02-03' }), join('2027-02-01'), jan)).toEqual({
      total: 4,
      payable: 0,
    });
    // 最後上課日早於期初也是：12 月就退了，1/6 調到 12/30 也不收
    expect(
      sessionCounts(four({ 0: '2026-12-30' }), who({ effectiveTo: '2026-12-31' }), jan).payable,
    ).toBe(0);
  });

  it('退掉又重報：每堂只算一次', () => {
    const rows = four({ 1: '2027-01-27' });
    const first = sessionCounts(rows, who({ effectiveTo: '2027-01-13' }), jan).payable;
    const again = sessionCounts(rows, join('2027-01-20'), jan).payable;
    expect([first, again]).toEqual([1, 3]);
  });

  it('不收的區間也看實際那天：1/27 調到 1/20、區間 1/16–1/24 → 那堂不付', () => {
    const gap = [{ start: '2027-01-16', end: '2027-01-24' }];
    expect(
      sessionCounts(four({ 3: '2027-01-20' }), who(), jan, { notChargedRanges: gap }).payable,
    ).toBe(2);
  });
});

/**
 * #3500 二讀退回＋計畫席、反方席 12-26：停課已補的堂，比班早退的只看補課實際那天；補課那天早於插班日不收。
 * 1 月 4 堂：1/6、1/13、1/20、1/27，一堂 750。
 */
describe('payableSessions：停課已補', () => {
  const W = ['2027-01-06', '2027-01-13', '2027-01-20', '2027-01-27'];
  const withMakeup = (makeupDate: string, cancelledAt = '2027-01-02T00:00:00Z') =>
    W.map((d, i) =>
      i === 3
        ? s(`w${i}`, d, {
            state: 'made_up',
            actualDate: makeupDate,
            cancelledAt,
            takenSessionId: 'mk',
          })
        : s(`w${i}`, d),
    );

  it('1/27 停、補在 2/3：1/31 或 2/2 退班沒上到補課 → 2,250（「早於期末」不套在補課）', () => {
    expect(fee(withMakeup('2027-02-03'), who({ effectiveTo: '2027-01-31' }))).toBe(2250);
    expect(fee(withMakeup('2027-02-03'), who({ effectiveTo: '2027-02-02' }))).toBe(2250);
  });

  it('1/27 停、提前在 1/11 補完、1/13 退班：補課上過了要收 → 2,250', () => {
    expect(fee(withMakeup('2027-01-11'), who({ effectiveTo: '2027-01-13' }))).toBe(2250);
  });

  // reviewer3 查到、計畫席 12-26 裁：上過就收。原本「讀到班結束的照原本那天」會讓 1/27 落在結束日後而漏收
  it('1/27 停、1/11 補完，之後班改成 1/20 結束、報名也到 1/20：補課上過了照收 → 3,000（同一堂用調課也收）', () => {
    const e = who({ effectiveTo: '2027-01-20', classEndDate: '2027-01-20' });
    expect(sessionCounts(withMakeup('2027-01-11'), e, jan)).toEqual({ total: 4, payable: 4 });
  });

  // 反方席 12-26 (2)：讀到班結束的，原本那天或補課那天有一個在最後一天以前就收（不能只看補課那天）
  it('班 1/30 正常結束、1/27 停課補在 2/3：讀到班結束的照收 → 3,000', () => {
    const e = who({ effectiveTo: '2027-01-30', classEndDate: '2027-01-30' });
    expect(sessionCounts(withMakeup('2027-02-03'), e, jan)).toEqual({ total: 4, payable: 4 });
  });

  // reviewer3 S8：讀到班結束的人，班最後一天上到 17:00；1/13 那堂補在 1/27 18:00 → 沒上到
  it('讀到班結束、最後一天上到幾點以前：補在最後一天那個時間之後的不收 → 4 堂中 3 堂', () => {
    const rows = W.map((d, i) =>
      i === 1
        ? s(`w${i}`, d, {
            state: 'made_up',
            actualDate: '2027-01-27',
            startTime: '18:00',
            cancelledAt: '2027-01-02T00:00:00Z',
            takenSessionId: 'mk',
          })
        : s(`w${i}`, d, { startTime: '15:00' }),
    );
    const e = who({ effectiveTo: '2027-01-27', lastDayUntil: '17:00', classEndDate: '2027-01-27' });
    expect(sessionCounts(rows, e, jan)).toEqual({ total: 4, payable: 3 });
  });

  it('1/5 報名、1/20 開始上，1/27 那堂 1/8 停、1/11 補：補課在插班日以前 → 不收，只收 1/20 那堂 750（不是 1,500）', () => {
    const e = who({ effectiveFrom: '2027-01-20', createdAt: '2027-01-05T00:00:00Z' });
    expect(fee(withMakeup('2027-01-11', '2027-01-08T00:00:00Z'), e)).toBe(750);
  });

  it('退到 1/13、1/20 重報，1/25 才停 1/27 並指定 1/11 補：兩筆合起來只收那一堂一次', () => {
    const rows = withMakeup('2027-01-11', '2027-01-25T00:00:00Z');
    const first = sessionCounts(rows, who({ effectiveTo: '2027-01-13' }), jan).payable;
    const again = sessionCounts(
      rows,
      who({ effectiveFrom: '2027-01-20', createdAt: '2027-01-20T00:00:00Z' }),
      jan,
    ).payable;
    // 第一筆：1/6、1/13、補課 1/11；第二筆：只有 1/20
    expect([first, again]).toEqual([3, 1]);
  });
});

describe('payableSessions：補課有名單（#3471）', () => {
  const jan4 = ['06', '13', '20', '27'].map((d, i) => s(`j${i}`, `2027-01-${d}`));
  /** 1/13 停課、1/16 補，只勾小華 */
  const rows = (over: Partial<PeriodSession> = {}) => [
    jan4[0]!,
    s('j1', '2027-01-13', {
      state: 'made_up',
      actualDate: '2027-01-16',
      takenSessionId: 'mk',
      cancelledAt: '2027-01-12T02:00:00.000Z',
      attendeeIds: ['hua'],
      ...over,
    }),
    jan4[2]!,
    jan4[3]!,
  ];
  const hua = (over: Partial<PayableEnrollment> = {}) => who({ studentId: 'hua', ...over });

  it('上到 1/20：勾了 3／4＝2,250；沒勾當停課沒補，預設 2／4＝1,500；改成照收 2,250', () => {
    const until = { effectiveTo: '2027-01-20' };
    expect(fee(rows(), hua(until))).toBe(2250);
    expect(fee(rows(), who(until))).toBe(1500);
    expect(fee(rows(), who(until), { cancelledBeforeLastDay: 'charge' })).toBe(2250);
  });

  it('整期讀完的，勾或沒勾都是 3,000', () => {
    expect(fee(rows(), hua())).toBe(3000);
    expect(fee(rows(), who())).toBe(3000);
  });

  it('原本是收班取消的：排進補課的收，沒排的不收', () => {
    const reopened = rows({ classEndCancelled: true });
    expect(fee(reopened, hua())).toBe(3000);
    expect(fee(reopened, who())).toBe(2250);
  });

  it('補課沒有名單（全班都來）照舊；空的名單是誰都沒補到', () => {
    const until = { effectiveTo: '2027-01-20' };
    expect(fee(rows({ attendeeIds: null }), who(until))).toBe(2250);
    expect(fee(rows({ attendeeIds: [] }), hua(until))).toBe(1500);
  });

  it('回傳的 state 仍是全班的', () => {
    expect(payableSessions(rows(), who(), jan)[1]).toMatchObject({ state: 'made_up' });
  });
});

describe('payableSessions：最後一天上到幾點以前', () => {
  it('班最後一天兩堂、只上第一堂：讀到班結束的人第二堂也不收（5 堂中 4 堂）', () => {
    const rows = [
      s('a', '2027-01-06'),
      s('b', '2027-01-13'),
      s('c', '2027-01-20'),
      s('d', '2027-01-27', { startTime: '15:00' }),
      s('e', '2027-01-27', { startTime: '18:00' }),
    ];
    const e = who({ effectiveTo: '2027-01-27', lastDayUntil: '17:00', classEndDate: '2027-01-27' });
    expect(sessionCounts(rows, e, jan)).toEqual({ total: 5, payable: 4 });
  });
});

describe('payableSessions：不收的區間（擁有者定案⑫第 3 題）', () => {
  it('1/15 收掉、1/25 重開，傳 1/16–1/24 → 按堂 6÷9＝2,000', () => {
    const nine = ['04', '07', '11', '14', '17', '20', '23', '27', '30'].map((d) => `2027-01-${d}`);
    const rows = nine.map((d, i) => s(`n${i}`, d));
    const gap = [{ start: '2027-01-16', end: '2027-01-24' }];
    const { total, payable } = sessionCounts(rows, who(), jan, { notChargedRanges: gap });
    expect({ total, payable }).toEqual({ total: 9, payable: 6 });
    expect(sessionsFee(FEE, payable, total)).toBe(2000);
  });
});

describe('payableSessions 回每堂', () => {
  it('每列帶 payable，其餘欄位不動', () => {
    const rows = [s('a', '2027-01-06')];
    expect(payableSessions(rows, who(), jan)).toEqual([{ ...rows[0], payable: true }]);
  });
});

/**
 * 收班取消看那堂最近一次取消是不是收班那批（class_end_runs.batch_id），不用日期猜（反方席 12-26，原 #3469）。
 * 班 1/20 提前結束；SQL 的 class_end_cancelled 由契約 class-end-3365 對真 DB 驗
 */
describe('periodSessions：收班取消看是哪一批取消的', () => {
  const row = (over: Record<string, unknown>) => ({
    id: 'x',
    class_id: 'k',
    start_time: '18:00',
    status: 'cancelled',
    cancelled_at: '2027-01-18T00:00:00Z',
    class_end_date: '2027-01-20',
    makeup_id: null,
    makeup_date: null,
    makeup_start: null,
    ...over,
  });
  const read = async (r: Record<string, unknown>) =>
    (
      await periodSessions({ query: async () => ({ rows: [r] }) } as never, {
        orgId: 'o',
        classIds: ['k'],
        period: jan,
      })
    ).get('k')![0]!;

  it('1/13 調到 1/27、被收班取消：歸 1/13 但算收班取消，不收、不進停課名單', async () => {
    const got = await read(
      row({ session_date: '2027-01-27', first_original: '2027-01-13', class_end_cancelled: true }),
    );
    expect(got).toMatchObject({ originalDate: '2027-01-13', state: 'class_ended' });
    expect(payableSessions([got], who(), jan)[0]!.payable).toBe(false);
  });

  it('1/27 調到 1/15、老師請假停課，班再改 1/20 結束：是一般停課，留在停課名單', async () => {
    const got = await read(
      row({ session_date: '2027-01-15', first_original: '2027-01-27', class_end_cancelled: false }),
    );
    expect(got).toMatchObject({ originalDate: '2027-01-27', state: 'cancelled' });
  });
});

describe('跟著班結束的人（#3471）：班後來恢復到 2/28，他停在 1/30', () => {
  const ming = who({
    effectiveFrom: '2026-09-01',
    effectiveTo: '2027-01-30',
    classEndDate: '2027-02-28',
    classEnd: { own: '2027-01-30', classBefore: '2027-01-30' },
  });
  const moved = (attendeeIds: string[] | null) =>
    s('m', '2027-01-27', { state: 'moved', actualDate: '2027-02-03', attendeeIds });
  const pays = (row: PeriodSession, e = ming, period = jan) =>
    payableSessions([row], e, period)[0]!.payable;
  const feb = { start: '2027-02-01', end: '2027-02-28' };
  const extra = (attendeeIds: string[] | null) => s('x', '2027-02-06', { attendeeIds });

  it('1/27 調到 2/3：勾到、沒勾到都照收（沒勾的由停課清單問）；自己排定 1/20 走的不收', () => {
    expect(pays(moved(['ming']))).toBe(true);
    expect(pays(moved(['hua']))).toBe(true);
    const early = {
      ...ming,
      effectiveTo: '2027-01-20',
      classEnd: { own: '2027-01-20', classBefore: '2027-01-30' },
    };
    expect(pays(moved(['ming']), early)).toBe(false);
  });

  it('2/1 重新報名、2/3 那天新的在停權：2/2 調到 2/3 有勾他也不收舊的；1/27 調到 2/3 沒名單他來不了，不收', () => {
    const again = (stopped: boolean) => ({
      ...ming,
      others: [
        {
          effectiveFrom: '2027-02-01',
          effectiveTo: null,
          pauses: stopped
            ? [{ kind: 'suspended' as const, from: '2027-02-02T00:00:00+08:00', to: null }]
            : [],
          classEnd: null,
        },
      ],
    });
    const february = s('f', '2027-02-02', {
      state: 'moved',
      actualDate: '2027-02-03',
      attendeeIds: ['ming'],
    });
    for (const stopped of [false, true]) {
      expect(pays(february, again(stopped), feb)).toBe(false);
      expect(pays(moved(null), again(stopped))).toBe(!stopped);
    }
  });

  it('原本就在他結束日之後的課：沒有名單、沒勾他都不收，勾了才收', () => {
    const quarter = { start: '2027-01-01', end: '2027-06-30' };
    for (const period of [quarter, feb]) {
      expect(pays(extra(null), ming, period)).toBe(false);
      expect(pays(extra(['hua']), ming, period)).toBe(false);
      expect(pays(extra(['ming']), ming, period)).toBe(true);
    }
  });
});
