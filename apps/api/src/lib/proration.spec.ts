import { describe, expect, it } from 'vitest';

import { monthRange, prorate, prorateByDays, sessionsFee, type ClassDays } from './proration';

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
 * #2961（擁有者 12-10 裁 B）：按堂折算。分母、分子由呼叫端用 `lib/period-sessions.ts` 算好
 * （#3480：停課留在分母、歸期看原本那天、補課跟停掉那堂算一堂；規則的 spec 在 period-sessions.spec.ts）。
 */
describe('prorate', () => {
  const dec = { start: '2026-12-01', end: '2026-12-31' };

  it('按堂：12 月 9 堂中付 4 堂 → 3,100 × 4 ÷ 9 ＝ 1,378（四捨五入）', () => {
    expect(
      prorate(
        'sessions',
        3100,
        dec,
        { from: '2026-12-17', to: null },
        { total: 9, payable: 4 },
        null,
      ),
    ).toEqual({
      amount: 1378,
      note: '依剩餘堂數折算：12 月 9 堂中上 4 堂，3,100 × 4 ÷ 9 ＝ 1,378',
    });
  });

  it('按堂：全部要付 → 全額不加註；一堂都不用付 → 0 元（呼叫端要原因）', () => {
    const all = { total: 9, payable: 9 };
    expect(prorate('sessions', 3100, dec, { from: '2026-11-01', to: null }, all, null)).toEqual({
      amount: 3100,
      note: null,
    });
    const none = { total: 9, payable: 0 };
    // 0 元也留著算式，試算才看得懂為什麼是 0（審核席 12-26）
    expect(prorate('sessions', 3100, dec, { from: '2026-12-31', to: null }, none, null)).toEqual({
      amount: 0,
      note: '依剩餘堂數折算：12 月 9 堂中上 0 堂，3,100 × 0 ÷ 9 ＝ 0',
    });
  });

  it('按堂、期繳：不是整月就寫「這期」', () => {
    const term = { start: '2026-09-01', end: '2027-01-31' };
    expect(
      prorate(
        'sessions',
        18000,
        term,
        { from: '2026-12-17', to: null },
        { total: 9, payable: 4 },
        null,
      ).note,
    ).toBe('依剩餘堂數折算：這期 9 堂中上 4 堂，18,000 × 4 ÷ 9 ＝ 8,000');
  });

  it('按堂但這段期間還沒排課 → 退回按天，note 寫明', () => {
    expect(
      prorate(
        'sessions',
        3100,
        dec,
        { from: '2026-12-12', to: null },
        { total: 0, payable: 0 },
        null,
      ),
    ).toEqual({
      amount: 2000,
      note: '這段期間還沒排課，依剩餘天數折算：31 天中讀 20 天，3,100 × 20 ÷ 31 ＝ 2,000',
    });
  });

  it('按天：不看課堂，同 prorateByDays', () => {
    expect(
      prorate('days', 3100, dec, { from: '2026-12-12', to: null }, { total: 9, payable: 4 }, null),
    ).toEqual(prorateByDays(3100, dec, { from: '2026-12-12', to: null }));
  });

  // 按天的頭尾看班（#3501，#3476 定案）；資料庫那半（取哪個結束日）在 contract/class-days-3501
  describe('按天：分母是班本來有上的天數', () => {
    const jan = { start: '2027-01-01', end: '2027-01-31' };
    const days = (cls: Partial<ClassDays>, from = '2026-09-01', to: string | null = null) =>
      prorate('days', 3000, jan, { from, to }, null, {
        start: null,
        end: null,
        originalEnd: null,
        closed: [],
        opensOn: null,
        ...cls,
      });
    const d = (n: number) => `2027-01-${String(n).padStart(2, '0')}`;

    it.each<[string, Partial<ClassDays>, string | undefined, string | null, number]>([
      ['班到 1/30，整月都在', { end: d(30), originalEnd: d(30) }, undefined, null, 3000],
      ['同上，報名的結束日也寫 1/30', { end: d(30), originalEnd: d(30) }, undefined, d(30), 3000],
      ['1/15 臨時收班', { end: d(15), originalEnd: d(30) }, undefined, null, 1500],
      ['自己 1/20 結束', { end: d(30), originalEnd: d(30) }, undefined, d(20), 2000],
      ['1/15 加入', { end: d(30), originalEnd: d(30) }, d(15), null, 1600],
      ['1/15 收班、1/8 加入', { end: d(15), originalEnd: d(30) }, d(8), null, 800],
      ['原本沒設、1/25 收掉', { end: d(25), originalEnd: null }, undefined, null, 2419],
      ['班 1/15 開始、那天加入', { start: d(15) }, d(15), null, 3000],
      ['班 1/15 開始、1/20 加入', { start: d(15) }, d(20), null, 2118],
      [
        '1/15 收、1/25 重開',
        { closed: [{ start: d(16), end: d(24), planned: false }] },
        undefined,
        null,
        2129,
      ],
      [
        '本來就到 1/30、2/10 才重開：1 月照原價',
        { closed: [{ start: d(31), end: '2027-02-09', planned: true }] },
        undefined,
        null,
        3000,
      ],
      ['整期都在開課日以前（#3529）', { opensOn: '2027-02-01' }, undefined, null, 0],
      ['開課日在這期裡：分母照舊', { opensOn: d(31) }, undefined, null, 3000],
      ['收班之後才加入', { end: d(15), originalEnd: d(30) }, d(16), null, 0],
      [
        '這期全在停的那段裡',
        { closed: [{ start: '2026-12-20', end: '2027-02-09', planned: true }] },
        undefined,
        null,
        0,
      ],
      [
        '班在期外開始與結束',
        { start: '2026-09-01', end: '2027-06-30', originalEnd: '2027-06-30' },
        undefined,
        null,
        3000,
      ],
    ])('%s', (_name, cls, from, to, amount) => {
      expect(days(cls, from, to).amount).toBe(amount);
    });

    it('按堂但還沒排課、退回按天：頭尾一樣看班；算式寫的是班的天數', () => {
      expect(
        prorate(
          'sessions',
          3000,
          jan,
          { from: d(15), to: null },
          { total: 0, payable: 0 },
          {
            start: null,
            end: d(30),
            originalEnd: d(30),
            closed: [],
            opensOn: null,
          },
        ),
      ).toEqual({
        amount: 1600,
        note: '這段期間還沒排課，依剩餘天數折算：30 天中讀 16 天，3,000 × 16 ÷ 30 ＝ 1,600',
      });
    });
  });
});

describe('sessionsFee', () => {
  it('學費 × 堂數 ÷ 分母，四捨五入；分母 0 → 0', () => {
    expect(sessionsFee(3000, 1, 8)).toBe(375);
    expect(sessionsFee(3000, 3, 8)).toBe(1125);
    expect(sessionsFee(3000, 1, 0)).toBe(0);
  });
});
