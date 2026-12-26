import { describe, expect, it } from 'vitest';

import { chargeAfterAbsence, prorate, prorateByDays, monthRange } from './proration';

const march = { start: '2026-03-01', end: '2026-03-31' };

describe('prorateByDays', () => {
  it('整期都在讀就是全額，不加註記', () => {
    expect(prorateByDays(4500, march, { from: '2026-01-01', to: null })).toEqual({
      amount: 4500,
      note: null,
    });
  });

  /**
   * 比例金額是**開單時的建議值**（billing-rules 規則 3），不是死規則 —— 所以 note 要把
   * 基準寫出來讓行政看得懂、改得動。只給一個數字的話沒有人知道它怎麼來的。
   */
  it('期中插班按剩餘天數收，並記下基準', () => {
    const result = prorateByDays(3100, march, { from: '2026-03-12', to: null });

    // 3/12–3/31 共 20 天，當月 31 天
    expect(result.amount).toBe(2000);
    expect(result.note).toBe('依剩餘天數折算：31 天中讀 20 天，3,100 × 20 ÷ 31 ＝ 2,000');
  });

  it('期中退班按已讀天數收', () => {
    const result = prorateByDays(3100, march, { from: '2026-01-01', to: '2026-03-10' });

    // 3/1–3/10 共 10 天
    expect(result.amount).toBe(1000);
    expect(result.note).toBe('依剩餘天數折算：31 天中讀 10 天，3,100 × 10 ÷ 31 ＝ 1,000');
  });

  it('插班又退班：只算中間那段', () => {
    expect(prorateByDays(3100, march, { from: '2026-03-11', to: '2026-03-20' }).amount).toBe(1000);
  });

  // 這一期完全沒讀 —— 呼叫端看到 0 就該整筆跳過，不要開一列 0 元的學費
  it('完全沒有重疊回 0', () => {
    expect(prorateByDays(4500, march, { from: '2026-04-01', to: null }).amount).toBe(0);
    expect(prorateByDays(4500, march, { from: '2026-01-01', to: '2026-02-28' }).amount).toBe(0);
  });

  // 四捨五入到元，note 印的是同一個結果（不是無條件捨去）
  it('除不盡：四捨五入到元，note 照印', () => {
    // 3/15–3/31 共 17 天：3,000 × 17 ÷ 31 ＝ 1,645.16… → 1,645
    expect(prorateByDays(3000, march, { from: '2026-03-15', to: null })).toEqual({
      amount: 1645,
      note: '依剩餘天數折算：31 天中讀 17 天，3,000 × 17 ÷ 31 ＝ 1,645',
    });
    // 9/16–9/30 共 15 天：3,001 × 15 ÷ 30 ＝ 1,500.5 → 進位 1,501
    const sept = { start: '2026-09-01', end: '2026-09-30' };
    expect(prorateByDays(3001, sept, { from: '2026-09-16', to: null })).toEqual({
      amount: 1501,
      note: '依剩餘天數折算：30 天中讀 15 天，3,001 × 15 ÷ 30 ＝ 1,501',
    });
  });

  it('金額取整數 —— 台幣沒有小數', () => {
    expect(
      Number.isInteger(prorateByDays(4500, march, { from: '2026-03-08', to: null }).amount),
    ).toBe(true);
  });
});

/**
 * `monthRange` 原本是 `routes/billing-runs.ts` 的私有函式、**沒有任何測試**。
 * 搬成共用（月結批次與報名試算都吃它）之後補上 —— 它算錯的話錯的是錢，
 * 而「二月有幾天」正是那種每個人都以為自己記得的東西。
 */
describe('monthRange', () => {
  it('大月', () => {
    expect(monthRange('2026-03')).toEqual({ start: '2026-03-01', end: '2026-03-31' });
  });

  it('小月', () => {
    expect(monthRange('2026-04')).toEqual({ start: '2026-04-01', end: '2026-04-30' });
  });

  it('平年的二月', () => {
    expect(monthRange('2026-02')).toEqual({ start: '2026-02-01', end: '2026-02-28' });
  });

  it('閏年的二月', () => {
    expect(monthRange('2028-02')).toEqual({ start: '2028-02-01', end: '2028-02-29' });
  });

  it('十二月 —— 跨年不能算到下一年的第 0 天去', () => {
    expect(monthRange('2026-12')).toEqual({ start: '2026-12-01', end: '2026-12-31' });
  });

  it('帶完整日期時取那個月，不是從那天算起', () => {
    expect(monthRange('2026-03-17')).toEqual({ start: '2026-03-01', end: '2026-03-31' });
  });
});

/**
 * #2961（擁有者 12-10 裁 B）：按堂折算。`sessionDates` 是呼叫端撈好的「該班這段期間沒停課的課堂」，
 * 停課由呼叫端排除（SQL `status <> 'cancelled'`，契約釘），補課是一般課堂、本來就在裡面。
 */
describe('prorate', () => {
  const dec = { start: '2026-12-01', end: '2026-12-31' };
  // 12 月 9 堂
  const nine = ['02', '05', '09', '12', '16', '19', '23', '26', '30'].map((d) => `2026-12-${d}`);

  it('按堂：12/16 插班 → 12 月 9 堂中上 4 堂，3,100 × 4 ÷ 9 ＝ 1,378（四捨五入）', () => {
    expect(prorate('sessions', 3100, dec, { from: '2026-12-17', to: null }, nine)).toEqual({
      amount: 1378,
      note: '依剩餘堂數折算：12 月 9 堂中上 4 堂，3,100 × 4 ÷ 9 ＝ 1,378',
    });
  });

  it('按堂：退班只算到退班日（含）；同一天兩堂算兩堂', () => {
    const two = [...nine, '2026-12-02'];
    expect(prorate('sessions', 3000, dec, { from: '2026-11-01', to: '2026-12-05' }, two)).toEqual({
      amount: 900,
      note: '依剩餘堂數折算：12 月 10 堂中上 3 堂，3,000 × 3 ÷ 10 ＝ 900',
    });
  });

  it('按堂：整期都在 → 全額不加註；剩 0 堂 → 0 元（呼叫端要原因）', () => {
    expect(prorate('sessions', 3100, dec, { from: '2026-11-01', to: null }, nine)).toEqual({
      amount: 3100,
      note: null,
    });
    expect(prorate('sessions', 3100, dec, { from: '2026-12-31', to: null }, nine).amount).toBe(0);
  });

  it('按堂、期繳：不是整月就寫「這期」', () => {
    const term = { start: '2026-09-01', end: '2027-01-31' };
    expect(prorate('sessions', 18000, term, { from: '2026-12-17', to: null }, nine).note).toBe(
      '依剩餘堂數折算：這期 9 堂中上 4 堂，18,000 × 4 ÷ 9 ＝ 8,000',
    );
  });

  it('按堂但這段期間還沒排課 → 退回按天，note 寫明', () => {
    expect(prorate('sessions', 3100, dec, { from: '2026-12-12', to: null }, [])).toEqual({
      amount: 2000,
      note: '這段期間還沒排課，依剩餘天數折算：31 天中讀 20 天，3,100 × 20 ÷ 31 ＝ 2,000',
    });
  });

  it('按天：不看課堂，同 prorateByDays', () => {
    expect(prorate('days', 3100, dec, { from: '2026-12-12', to: null }, nine)).toEqual(
      prorateByDays(3100, dec, { from: '2026-12-12', to: null }),
    );
  });
});

describe('chargeAfterAbsence（#3402）', () => {
  const month = { fee: 3000, denominator: 9 };
  it.each([
    ['減一堂', 2000, 5, 1, 1667],
    ['減四堂', 2000, 5, 4, 667],
    ['有來過，最低照該收的堂數佔比', 300, 2, 1, 150],
    ['一堂都不該收', 2500, 7, 7, 0],
    ['沒有要減的，一堂都還沒上也照原本的', 2000, 0, 0, 2000],
  ])('%s', (_, base, toDate, absent, expected) => {
    expect(chargeAfterAbsence({ ...month, base, toDate, absent })).toBe(expected);
  });

  it('不收的堂數可以有小數：已經減過 1,000 元＝2.67 堂', () => {
    // 8 堂都到了：3,000 − 1,000；只到 3 堂：1,125 − 1,000
    const input = { fee: 3000, denominator: 8, absent: 1000 / 375 };
    expect(chargeAfterAbsence({ ...input, base: 3000, toDate: 8 })).toBe(2000);
    expect(chargeAfterAbsence({ ...input, base: 1125, toDate: 3 })).toBe(125);
    expect(chargeAfterAbsence({ ...input, base: 750, toDate: 2 })).toBe(0);
  });

  it('全部算完才取整數', () => {
    // 先取整數會是 667 − 333 ＝ 334
    expect(
      chargeAfterAbsence({ fee: 1000, denominator: 3, base: 2000 / 3, toDate: 2, absent: 1 }),
    ).toBe(333);
  });
});
