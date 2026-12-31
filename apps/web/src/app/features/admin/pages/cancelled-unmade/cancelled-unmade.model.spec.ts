import { describe, expect, it } from 'vitest';

import type {
  DecidedPerson,
  DecidedSession,
  UnmadeMoney,
  UnmadeRow,
} from '@core/cancelled-unmade.service';
import {
  ALL,
  allPicks,
  applyAmount,
  batchTargets,
  bulkButtons,
  dayLabel,
  exceedText,
  groupTri,
  keepClasses,
  keepRows,
  keepSummary,
  keepToggle,
  maybePaidOf,
  allLockedText,
  decidedLine,
  memberLines,
  moneySplit,
  reviseRows,
  reviseSummary,
  nextEmptyGroup,
  overwriteText,
  parseAmount,
  refundGroups,
  rowSummary,
  savePlan,
  sessionItems,
  splitFor,
  splitText,
  tooSmallText,
  totalText,
  toggleAll,
  type RefundState,
} from './cancelled-unmade.model';

// #3472 停課沒補課頁：前端契約（第二十～二十三版）照條寫的測試
const row = (o: Partial<UnmadeRow> & Pick<UnmadeRow, 'sessionId' | 'enrollmentId'>): UnmadeRow => ({
  classId: 'math',
  className: '國二數學 B 班',
  sessionDate: '2026-12-03',
  date: '2026-12-03',
  startTime: '19:00',
  studentId: o.enrollmentId,
  studentName: o.enrollmentId,
  billingMode: 'monthly',
  periodKey: '2026-12',
  periodLabel: '12 月',
  invoiceId: `inv-${o.enrollmentId}`,
  source: 'cancel',
  maybePaid: false,
  ...o,
});
const money = (enr: string, o: Partial<UnmadeMoney> = {}): UnmadeMoney => ({
  invoiceId: `inv-${enr}`,
  enrollmentId: enr,
  tuition: 3000,
  left: 3000,
  total: 3000,
  netPaid: 3000,
  recharges: [],
  ...o,
});

const S1 = { sessionId: 's1', sessionDate: '2026-12-03' };
const S2 = { sessionId: 's2', sessionDate: '2026-12-10' };
const rows: UnmadeRow[] = [
  row({ ...S1, enrollmentId: '曾柏宇' }),
  row({ ...S2, enrollmentId: '曾柏宇' }),
  row({ ...S1, enrollmentId: '簡雅婷' }),
  row({ ...S2, enrollmentId: '簡雅婷' }),
  row({ ...S1, enrollmentId: '方志豪' }),
  row({ ...S2, enrollmentId: '方志豪' }),
  // 只停到一堂（後來才插班）：另一組
  row({ ...S2, enrollmentId: '邱詠晴' }),
  row({ ...S1, enrollmentId: '杜承恩', invoiceId: null }),
  row({ ...S2, enrollmentId: '杜承恩', invoiceId: null }),
];
const moneys = [
  money('曾柏宇'),
  money('簡雅婷'),
  money('方志豪', { left: 2600, netPaid: 1000 }),
  money('邱詠晴', { netPaid: 0 }),
];
const groups = refundGroups(rows, new Set(['s1', 's2']), moneys);
const state = (checked: string[], amounts: Array<[string, number]> = []): RefundState => ({
  checked: new Set(checked.map((n) => `${n}|2026-12`)),
  amounts: new Map(amounts.map(([n, a]) => [`${n}|2026-12`, a])),
});
const everyone = ['曾柏宇', '簡雅婷', '方志豪', '邱詠晴'];

describe('停課沒補課頁的規則', () => {
  it('清單一堂一列，寫幾位；日期寫成 12/3（四）', () => {
    expect(sessionItems(rows)).toEqual([
      { sessionId: 's1', className: '國二數學 B 班', sessionDate: '2026-12-03', count: 4 },
      { sessionId: 's2', className: '國二數學 B 班', sessionDate: '2026-12-10', count: 5 },
    ]);
    expect(dayLabel('2026-12-03')).toBe('12/3（四）');
  });

  it('退錢頁：同班同一批停課的一組，組名寫停幾堂；照第一堂日期排', () => {
    expect(groups.map((g) => [g.title, g.members.map((m) => m.studentName)])).toEqual([
      ['國二數學 B 班・停 2 堂', ['曾柏宇', '簡雅婷', '方志豪', '杜承恩']],
      ['國二數學 B 班・停 1 堂', ['邱詠晴']],
    ]);
    expect(groups[0]!.members.map((m) => m.pay)).toEqual(['paid', 'paid', 'partial', 'none']);
  });

  it('月繳停課跨兩個月：每張帳單自己一組，組名加月份', () => {
    const g = refundGroups(
      [
        row({
          ...S1,
          enrollmentId: 'a',
          periodKey: '2026-11',
          periodLabel: '11 月',
          invoiceId: 'nov',
        }),
        row({ ...S2, enrollmentId: 'a' }),
      ],
      new Set(['s1', 's2']),
      [],
    );
    expect(g.map((x) => x.title)).toEqual([
      '國二數學 B 班 11 月・停 1 堂',
      '國二數學 B 班 12 月・停 1 堂',
    ]);
  });

  it('整組勾選三態：帳單沒開的不算；半勾按下去＝整組勾起來', () => {
    const ms = groups[0]!.members;
    expect(groupTri(ms, state([]).checked)).toBe('false');
    expect(groupTri(ms, state(['曾柏宇']).checked)).toBe('mixed');
    expect(groupTri(ms, state(['曾柏宇', '簡雅婷', '方志豪']).checked)).toBe('true');
    const next = toggleAll(ms, state(['曾柏宇']).checked);
    expect([...next].sort()).toEqual(['方志豪|2026-12', '曾柏宇|2026-12', '簡雅婷|2026-12'].sort());
    expect(toggleAll(ms, next).size).toBe(0);
  });

  it('全選／全部取消：全勾只有全部取消、全沒勾只有全選、可以勾的不到 2 位都不顯示', () => {
    expect(bulkButtons('true', 3)).toEqual({ all: false, none: true });
    expect(bulkButtons('false', 3)).toEqual({ all: true, none: false });
    expect(bulkButtons('mixed', 3)).toEqual({ all: true, none: true });
    expect(bulkButtons('mixed', 1)).toEqual({ all: false, none: false });
  });

  it('批次只寫給有勾、帳單開了的；會被改成不同金額的人照金額合併寫出來', () => {
    const s = state(everyone, [
      ['簡雅婷', 1000],
      ['方志豪', 500],
    ]);
    const t = batchTargets(groups[0]!.members, s.checked);
    expect(t.map((m) => m.studentName)).toEqual(['曾柏宇', '簡雅婷', '方志豪']);
    expect(overwriteText(t, s.amounts, 500)).toBe('會一起改掉：簡雅婷 1,000 元');
    expect(overwriteText(t, s.amounts, 800)).toBe('會一起改掉：方志豪 500 元、簡雅婷 1,000 元');
    expect(applyAmount(s.amounts, t, 500).get('曾柏宇|2026-12')).toBe(500);
  });

  it('超過剩下的學費：寫出是誰、剩多少', () => {
    const t = batchTargets(groups[0]!.members, state(everyone).checked);
    expect(exceedText(t, 2000)).toBeNull();
    expect(exceedText(t, 2700)).toBe(
      '方志豪只剩 2,600 元。請改小；或先在名單取消勾他，寫完再點他另外填。',
    );
  });

  it('頁面那列：取最多人的金額，只寫例外；一樣多寫「金額不一樣」', () => {
    const ms = groups[0]!.members;
    expect(rowSummary(ms, state(everyone))).toMatchObject({
      head: null,
      count: '4 位，勾 3 位',
      notes: ['帳單還沒開：杜承恩'],
    });
    expect(
      rowSummary(
        ms,
        state(
          ['曾柏宇', '簡雅婷'],
          [
            ['曾柏宇', 500],
            ['簡雅婷', 1000],
            ['方志豪', 500],
          ],
        ),
      ),
    ).toMatchObject({ head: '金額不一樣', notes: ['沒勾：方志豪', '帳單還沒開：杜承恩'] });
    expect(
      rowSummary(
        ms,
        state(
          ['曾柏宇', '簡雅婷', '方志豪'],
          [
            ['曾柏宇', 500],
            ['簡雅婷', 1000],
            ['方志豪', 500],
          ],
        ),
      ),
    ).toMatchObject({ head: '每位退 500 元', notes: ['簡雅婷 1,000 元', '帳單還沒開：杜承恩'] });
    expect(rowSummary(ms, state(['曾柏宇', '簡雅婷'], [['曾柏宇', 500]])).notes).toContain(
      '1 位還沒填',
    );
    expect(rowSummary(ms, state(['方志豪'], [['方志豪', 2700]])).overText).toBe(
      '方志豪的金額要改，改好才能存。',
    );
  });

  it('確定，填下一組：往下找、到底從頭；跳過沒人勾的、有人填過的', () => {
    const three = [...groups, groups[0]!];
    expect(nextEmptyGroup(three, 0, state(everyone), ALL)).toBe(1);
    expect(nextEmptyGroup(three, 2, state(everyone), ALL)).toBe(0);
    expect(nextEmptyGroup(groups, 0, state(everyone, [['邱詠晴', 100]]), ALL)).toBeNull();
    expect(nextEmptyGroup(groups, 0, state(['曾柏宇']), ALL)).toBeNull();
  });

  it('存檔只算有勾、有金額、在篩選裡的；繳清的算退、沒繳清的算少收', () => {
    const plan = savePlan(
      groups,
      state(everyone, [
        ['曾柏宇', 500],
        ['方志豪', 300],
        ['邱詠晴', 200],
      ]),
      ALL,
    );
    expect(plan).toMatchObject({
      people: 3,
      refund: 500,
      less: 500,
      notFilled: 1,
      outside: 0,
      over: 0,
    });
    expect(plan.rows[0]).toEqual({
      enrollmentId: '曾柏宇',
      invoiceId: 'inv-曾柏宇',
      sessionIds: ['s1', 's2'],
      amount: 500,
      expected: { total: 3000, netPaid: 3000 },
    });
    const partial = savePlan(
      groups,
      state(everyone, [
        ['曾柏宇', 500],
        ['邱詠晴', 200],
      ]),
      {
        ...ALL,
        pay: 'paid',
      },
    );
    expect(partial).toMatchObject({ people: 1, outside: 1, notFilled: 1 });
  });

  // 討論席 12-27（#3573 留言）：未繳的先抵、超過的才是退；四種情況各一則（應收 3,000）
  it('全繳清：只有退，頁尾要提醒錢不會自動退', () => {
    const x = moneySplit({ total: 3000, netPaid: 3000 }, 1000);
    expect(x).toEqual({ less: 0, refund: 1000 });
    expect(splitText(x)).toBe('退 1,000 元');
  });
  it('都沒繳：只有少收，不提醒', () => {
    const x = moneySplit({ total: 3000, netPaid: 0 }, 1000);
    expect(x).toEqual({ less: 1000, refund: 0 });
    expect(splitText(x)).toBe('少收 1,000 元');
  });
  it('繳一部分、填超過欠的：欠的 500 先抵，多的 500 才是退', () => {
    const x = moneySplit({ total: 3000, netPaid: 2500 }, 1000);
    expect(x).toEqual({ less: 500, refund: 500 });
    expect(splitText(x)).toBe('少收 500 元、退 500 元');
  });
  it('繳一部分、填不到欠的：只有少收，不提醒', () => {
    const x = moneySplit({ total: 3000, netPaid: 2500 }, 300);
    expect(x).toEqual({ less: 300, refund: 0 });
    expect(splitText(x)).toBe('少收 300 元');
  });
  it('同一張帳單兩個班：整張一起算，前面那列先抵掉欠的；頁尾退寫前面', () => {
    const two = [
      row({ ...S1, enrollmentId: 'a', classId: 'math', invoiceId: 'inv-x' }),
      row({ ...S1, enrollmentId: 'b', classId: 'eng', className: '國二英文', invoiceId: 'inv-x' }),
    ];
    const m = {
      invoiceId: 'inv-x',
      tuition: 1500,
      left: 1500,
      total: 3000,
      netPaid: 2500,
      recharges: [],
    };
    const g = refundGroups(two, new Set(['s1']), [
      { ...m, enrollmentId: 'a' },
      { ...m, enrollmentId: 'b' },
    ]);
    const plan = savePlan(
      g,
      state(
        ['a', 'b'],
        [
          ['a', 300],
          ['b', 400],
        ],
      ),
      ALL,
    );
    expect(plan).toMatchObject({ less: 500, refund: 200 });
    expect(totalText(plan.refund, plan.less)).toBe('退 200 元、少收 500 元');
    // 點進某位（格子裡的數字代進去）：跟頁尾同一份；兩位合起來退 200，不是各抵一次欠的
    const s2 = state(
      ['a', 'b'],
      [
        ['a', 300],
        ['b', 400],
      ],
    );
    expect(splitFor(g, s2, ALL, 'a|2026-12', 300)).toEqual(plan.split.get('a|2026-12'));
    expect(splitFor(g, s2, ALL, 'b|2026-12', 400)).toEqual(plan.split.get('b|2026-12'));
    expect(plan.split.get('a|2026-12')!.refund + plan.split.get('b|2026-12')!.refund).toBe(200);
    // 還沒勾、還沒填的那位：當成有勾重算
    const onlyA = state(['a'], [['a', 300]]);
    const b = splitFor(g, onlyA, ALL, 'b|2026-12', 400)!;
    expect(b.less + b.refund).toBe(400);
    expect(savePlan(g, s2, ALL).refund).toBe(200);
  });
  it('每堂至少 1 元：寫出是誰、停幾堂；存檔也擋', () => {
    const [g] = groups;
    const targets = batchTargets(g!.members, state(everyone).checked);
    expect(tooSmallText(targets, 1)).toContain('曾柏宇停 2 堂');
    expect(exceedText(targets, 1)).toContain('每堂至少 1 元');
    expect(tooSmallText(targets, 2)).toBeNull();
    expect(savePlan(groups, state(['曾柏宇'], [['曾柏宇', 1]]), ALL).over).toBe(1);
    // 頁面那列也標出來
    expect(rowSummary(groups[0]!.members, state(everyone, [['曾柏宇', 1]])).overText).toBe(
      '曾柏宇的金額要改，改好才能存。',
    );
  });

  // ---- reviewer3 #3573 第一輪突變補的 ----
  it('沒勾但填過金額的人不存', () => {
    const plan = savePlan(
      groups,
      state(
        ['曾柏宇'],
        [
          ['曾柏宇', 500],
          ['簡雅婷', 500],
        ],
      ),
      ALL,
    );
    expect(plan.rows.map((r) => r.enrollmentId)).toEqual(['曾柏宇']);
  });

  it('學費不同、或月繳與期繳不同：不併成一組', () => {
    const one = (enr: string, o: Partial<UnmadeRow> = {}) =>
      row({ ...S1, enrollmentId: enr, ...o });
    const tuition = refundGroups([one('a'), one('b')], new Set(['s1']), [
      money('a'),
      money('b', { tuition: 2000 }),
    ]);
    expect(tuition).toHaveLength(2);
    const mode = refundGroups([one('a'), one('b', { billingMode: 'period' })], new Set(['s1']), [
      money('a'),
      money('b'),
    ]);
    expect(mode).toHaveLength(2);
  });

  it('超過剩下學費的人數算對；送出的應收是應收，不是剩下學費', () => {
    const plan = savePlan(
      groups,
      state(
        ['方志豪', '曾柏宇'],
        [
          ['方志豪', 2700],
          ['曾柏宇', 500],
        ],
      ),
      ALL,
    );
    expect(plan.over).toBe(1);
    const ok = savePlan(groups, state(['方志豪'], [['方志豪', 300]]), ALL);
    expect(ok.rows[0]!.expected).toEqual({ total: 3000, netPaid: 1000 });
  });

  it('同一張帳單兩個班：各配各的學費', () => {
    const two = [
      row({ ...S1, enrollmentId: 'a', classId: 'math', invoiceId: 'inv-x' }),
      row({ ...S1, enrollmentId: 'b', classId: 'eng', className: '國二英文', invoiceId: 'inv-x' }),
    ];
    const m = { invoiceId: 'inv-x', left: 1000, total: 3000, netPaid: 3000, recharges: [] };
    const g = refundGroups(two, new Set(['s1']), [
      { ...m, enrollmentId: 'a', tuition: 1000 },
      { ...m, enrollmentId: 'b', tuition: 2000, left: 2000 },
    ]);
    const tuitionOf = (enr: string) =>
      g.flatMap((x) => x.members).find((x) => x.enrollmentId === enr)!.money!.tuition;
    expect([tuitionOf('a'), tuitionOf('b')]).toEqual([1000, 2000]);
  });

  it('沒選的那幾堂不出現在退錢頁、不退頁', () => {
    const only1 = new Set(['s1']);
    const refundSessions = refundGroups(rows, only1, moneys).flatMap((g) =>
      g.members.flatMap((x) => x.sessionIds),
    );
    expect(new Set(refundSessions)).toEqual(only1);
    const keepSessions = keepClasses(rows, only1, moneys).flatMap((c) =>
      c.members.flatMap((x) => x.sessionIds),
    );
    expect(new Set(keepSessions)).toEqual(only1);
  });

  it('金額格：空白＝還沒填，0、小數、字＝格式不對', () => {
    expect(parseAmount(' 1,000 ')).toBe(1000);
    expect(parseAmount('')).toBeNull();
    expect(parseAmount('0')).toBeNaN();
    expect(parseAmount('12.5')).toBeNaN();
  });

  it('不退頁：每班一列；整組勾回來時只選幾堂的照舊、一堂都沒選的才補全部', () => {
    const classes = keepClasses(rows, new Set(['s1', 's2']), moneys);
    expect(classes).toHaveLength(1);
    const c = classes[0]!;
    const picks = allPicks(classes);
    picks.set('math|曾柏宇', new Set(['s1']));
    picks.set('math|簡雅婷', new Set());
    expect(keepSummary(c, picks)).toEqual({
      count: '5 位，勾 4 位',
      notes: ['沒勾：簡雅婷', '曾柏宇 只照收 1 堂'],
    });
    const back = keepToggle(classes, picks, true);
    expect([...back.get('math|曾柏宇')!]).toEqual(['s1']);
    expect([...back.get('math|簡雅婷')!]).toEqual(['s1', 's2']);
    expect(keepRows(classes, picks).find((r) => r.enrollmentId === '曾柏宇')).toEqual({
      enrollmentId: '曾柏宇',
      sessionIds: ['s1'],
    });
    expect(keepRows(classes, keepToggle(classes, picks, false))).toEqual([]);
  });
});

describe('memberLines（#3572 第 2 項）', () => {
  const base = {
    sessions: 12,
    attended: 6,
    onLeave: 1,
    absent: 0,
    cancelled: [] as string[],
    future: 5,
  };
  it('列不出這期的堂＝不寫', () => {
    expect(memberLines({ summary: null, unavailable: 'multi-period' })).toEqual([]);
    expect(memberLines(null)).toEqual([]);
  });
  it('停課沒補寫出哪幾天；沒有就只寫還沒上', () => {
    expect(
      memberLines({
        summary: { ...base, cancelled: ['2027-01-20', '2027-01-22'] },
        unavailable: null,
      }),
    ).toEqual(['這期 12 堂：上過 6、請假 1、缺席 0', '停課沒補 2 堂（1/20、1/22）；還沒上 5 堂']);
    expect(memberLines({ summary: base, unavailable: null })[1]).toBe('還沒上 5 堂');
  });
});

describe('decidedLine（v19-01b）', () => {
  const p = (x: Partial<DecidedPerson>): DecidedPerson => ({
    enrollmentId: 'e',
    studentId: 's',
    studentName: '某',
    choice: 'keep',
    reason: '家長同意看錄影',
    decidedBy: '林主任',
    decidedOn: '2026-12-04',
    invoiceId: null,
    actionId: null,
    actionDates: [],
    locked: null,
    ...x,
  });
  const s = (people: DecidedPerson[]): DecidedSession => ({
    sessionId: 'x',
    classId: 'c',
    className: '國三英文 A 班',
    sessionDate: '2026-12-02',
    startTime: '19:00',
    people,
  });
  it('退、不退各寫幾位；同一種選法原因與誰都一樣才寫括號', () => {
    expect(
      decidedLine(
        s([
          p({ choice: 'refund', reason: '按比例退', decidedBy: '陳會計', decidedOn: '2026-12-05' }),
          p({ choice: 'refund', reason: '全額退', decidedBy: '陳會計', decidedOn: '2026-12-05' }),
          p({}),
        ]),
      ),
    ).toBe('退 2 位、不退 1 位（家長同意看錄影，林主任 12/4 選的）');
  });
  it('沒有選的人的名字時只寫日期', () => {
    expect(decidedLine(s([p({ decidedBy: null })]))).toBe('不退 1 位（家長同意看錄影，12/4 選的）');
  });
});

describe('改選每位寫什麼（討論席 12-30）', () => {
  const p = (x: Partial<DecidedPerson>): DecidedPerson => ({
    enrollmentId: 'e',
    studentId: 's',
    studentName: '某',
    choice: 'refund',
    reason: '颱風停課',
    decidedBy: '陳會計',
    decidedOn: '2026-12-05',
    invoiceId: 'i1',
    actionId: 'a1',
    amount: 500,
    actionDates: ['2026-12-02'],
    locked: null,
    ...x,
  });
  const s = (people: DecidedPerson[]): DecidedSession => ({
    sessionId: 'x',
    classId: 'c',
    className: '國三英文 A 班',
    sessionDate: '2026-12-02',
    startTime: '19:00',
    people,
  });
  it('待退比加回的多：寫會變成 K 元，不寫還要繳；不在待退清單就不寫待退', () => {
    const [r] = reviseRows(s([p({})]), new Map([['i1', 800]]));
    expect(r!.lines).toEqual([
      '退錢：只改了帳單，還沒退錢給家長。撤回後帳單加回 500 元',
      '待退清單上他的 800 元會變成 300 元',
      '陳會計 12/5 選的',
    ]);
    expect(r!.payMore).toBeNull();
    expect(reviseRows(s([p({})]), new Map())[0]!.owedChanges).toBe(false);
  });
  it('待退剛好等於加回：消失、不用再繳', () => {
    const [r] = reviseRows(s([p({})]), new Map([['i1', 500]]));
    expect(r!.lines[1]).toBe('會從待退清單消失（現在 500 元）');
    expect(r!.payMore).toBeNull();
    expect(reviseSummary([r!])).toBe('撤回 1 位，1 位的待退會變少或消失');
  });
  it('兩位都要再繳：後果寫加總', () => {
    const rows = reviseRows(
      s([
        p({ invoiceId: 'i1', amount: 700 }),
        p({ enrollmentId: 'e2', invoiceId: 'i2', amount: 300 }),
      ]),
      new Map([
        ['i1', 300],
        ['i2', 200],
      ]),
    );
    expect(rows.map((r) => r.payMore)).toEqual([400, 100]);
    expect(reviseSummary(rows)).toBe('撤回 2 位，其中 2 位家長要再繳 500 元');
  });
  it('鎖住的退錢：只寫退錢與誰哪天選的，不寫還沒退錢、撤回後、待退，也不算要再繳', () => {
    const [r] = reviseRows(
      s([p({ amount: 900, locked: '之後還有別的退費，只能先撤回最近那筆' })]),
      new Map([['i1', 300]]),
    );
    expect(r!.lines).toEqual(['退錢', '陳會計 12/5 選的']);
    expect(r!.payMore).toBeNull();
    expect(r!.owedChanges).toBe(false);
    expect(r!.lock).toBe('之後還有別的退費，只能先撤回最近那筆');
  });
  it('不退的寫原因；整堂都不能改：原因一樣寫出來、不一樣請看名字下面', () => {
    const keep = reviseRows(s([p({ choice: 'keep', reason: '家長同意看錄影' })]), new Map());
    expect(keep[0]!.lines[0]).toBe('不退：家長同意看錄影');
    expect(allLockedText(keep)).toBeNull();
    const a = reviseRows(s([p({ locked: '甲' }), p({ locked: '甲' })]), new Map());
    expect(allLockedText(a)).toBe('這堂都不能改：甲');
    const b = reviseRows(s([p({ locked: '甲' }), p({ locked: '乙' })]), new Map());
    expect(allLockedText(b)).toBe('這堂都不能改，原因寫在每位名字下面');
  });
});

describe('另外補收過的人（#3723）', () => {
  const recharge = {
    invoiceId: 'x',
    otherCampus: null,
    issuedAt: '2026-12-20',
    total: 500,
    netPaid: 500,
    amount: 500,
    note: null,
    refunds: [],
  };

  it('兩期的學費單都列到同一張補收：只留一次；別人的不算', () => {
    const mine = [
      row({ ...S1, enrollmentId: 'a', invoiceId: 'inv-1', maybePaid: true }),
      row({ ...S2, enrollmentId: 'a', invoiceId: 'inv-2', maybePaid: true }),
    ];
    const got = maybePaidOf(mine, [
      money('a', { invoiceId: 'inv-1', recharges: [recharge] }),
      money('a', { invoiceId: 'inv-2', recharges: [recharge, { ...recharge, invoiceId: 'y' }] }),
      money('b', { invoiceId: 'inv-1', recharges: [{ ...recharge, invoiceId: 'z' }] }),
    ]);
    expect(got?.dates).toEqual(['2026-12-03', '2026-12-10']);
    expect(got?.recharges.map((x) => x.invoiceId)).toEqual(['x', 'y']);
  });
});
