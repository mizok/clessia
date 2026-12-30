import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthService } from '@core/auth.service';
import {
  CancelledUnmadeService,
  type DecidedPerson,
  type DecidedSession,
  type UnmadeList,
  type UnmadeRow,
} from '@core/cancelled-unmade.service';
import { of, Subject, throwError, type Observable } from 'rxjs';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { CancelledUnmadePage } from './cancelled-unmade.page';

// jsdom 沒有 showModal
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>;
  proto['showModal'] = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto['close'] = function (this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});

const row = (p: Partial<UnmadeRow>): UnmadeRow => ({
  sessionId: 's1',
  classId: 'c1',
  className: '國二數學 B 班',
  sessionDate: '2026-12-03',
  date: '2026-12-03',
  startTime: '19:00',
  enrollmentId: 'e1',
  studentId: 'st1',
  studentName: '周子晴',
  billingMode: 'monthly',
  periodKey: '2026-12',
  periodLabel: '12 月',
  invoiceId: 'i1',
  source: 'cancel',
  ...p,
});

const person = (p: Partial<DecidedPerson>): DecidedPerson => ({
  enrollmentId: 'e9',
  studentId: 'st9',
  studentName: '林小華',
  choice: 'keep',
  reason: '家長同意看錄影',
  decidedBy: '林主任',
  decidedOn: '2026-12-04',
  invoiceId: null,
  actionId: null,
  actionDates: [],
  locked: null,
  ...p,
});
const DECIDED: DecidedSession[] = [
  {
    sessionId: 's9',
    classId: 'c9',
    className: '國三英文 A 班',
    sessionDate: '2026-12-02',
    startTime: '19:00',
    people: [person({}), person({ enrollmentId: 'e8', studentName: '王大同' })],
  },
];

const LIST: UnmadeList = {
  data: [
    row({}),
    row({ enrollmentId: 'e2', studentId: 'st2', studentName: '曾柏宇', invoiceId: 'i2' }),
  ],
  money: [
    { invoiceId: 'i1', enrollmentId: 'e1', tuition: 4000, left: 4000, total: 4000, netPaid: 4000 },
    { invoiceId: 'i2', enrollmentId: 'e2', tuition: 4000, left: 4000, total: 4000, netPaid: 0 },
  ],
};

function setup(
  finance: boolean,
  lists: Array<UnmadeList | Observable<UnmadeList>> = [LIST],
  decideImpl: () => Observable<{ left: number }> = () => of({ left: 0 }),
) {
  const decide = vi.fn(decideImpl);
  const decided = vi.fn(() => of({ data: DECIDED }));
  const member = vi.fn((): Observable<unknown> =>
    of({
      summary: {
        sessions: 8,
        attended: 5,
        onLeave: 1,
        absent: 0,
        cancelled: ['2026-12-03'],
        future: 1,
      },
      unavailable: null,
    }),
  );
  let n = 0;
  const list = vi.fn(() => {
    const l = lists[Math.min(n++, lists.length - 1)]!;
    return 'subscribe' in l ? l : of(l);
  });
  TestBed.configureTestingModule({
    imports: [CancelledUnmadePage],
    providers: [
      provideRouter([]),
      { provide: CancelledUnmadeService, useValue: { list, decide, member, decided } },
      { provide: AuthService, useValue: { hasPermission: () => finance } },
    ],
  });
  const f = TestBed.createComponent(CancelledUnmadePage);
  f.detectChanges();
  const el = f.nativeElement as HTMLElement;
  const q = (sel: string) => el.querySelector<HTMLElement>(sel);
  const click = (target: HTMLElement | null | undefined) => {
    target!.click();
    f.detectChanges();
  };
  const button = (text: string) =>
    [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent!.trim().startsWith(text),
    );
  const type = (sel: string, v: string) => {
    const i = q(sel) as HTMLInputElement | HTMLTextAreaElement;
    i.value = v;
    i.dispatchEvent(new Event('input'));
    f.detectChanges();
  };
  /** 某個區塊裡、字以 text 開頭的按鈕 */
  const inn = (sel: string, text: string) =>
    [...el.querySelectorAll<HTMLButtonElement>(`${sel} button`)].find((b) =>
      b.textContent!.trim().startsWith(text),
    );
  const box = (sel: string, name: string) =>
    el.querySelector<HTMLInputElement>(`${sel} input[aria-label="${name}"]`)!;
  /** 點清單那一列（只處理這一堂）→ 選處理方式 */
  const toChoose = () => click(q('[data-testid="unmade-list"] li button:not([role])'));
  /** 退錢頁：整組填 500 */
  const refundFilled = () => {
    toChoose();
    click(q('[data-testid="choose-refund"]'));
    click(button('填金額'));
    type('#batch-amount', '500');
    click(inn('[data-testid="refund-batch"]', '確定'));
  };
  return { f, el, q, click, button, inn, box, type, decide, list, member, toChoose, refundFilled };
}

describe('CancelledUnmadePage（#3472）', () => {
  it('選處理方式：安排補課照樣列出但不能按，寫還沒開放', () => {
    const t = setup(true);
    t.toChoose();
    const makeup = t.q('[data-testid="choose-makeup"]') as HTMLButtonElement;
    expect(makeup.disabled).toBe(true);
    expect(makeup.textContent).toContain('還沒開放，請先到課表加開補課');
    expect(t.q('[data-testid="choose-refund"]')).not.toBeNull();
    expect(t.q('[data-testid="choose-keep"]')).not.toBeNull();
  });

  it('沒有財務權限：沒有退錢、不退，寫要財務的人來選', () => {
    const t = setup(false);
    t.toChoose();
    expect(t.q('[data-testid="choose-refund"]')).toBeNull();
    expect(t.q('[data-testid="choose-keep"]')).toBeNull();
    expect(t.q('[data-testid="unmade-choose"]')!.textContent).toContain(
      '退錢、不退要有財務管理權限的人來選。',
    );
  });

  it('不退：預設全勾，寫了原因才能存，送出每位的堂', () => {
    const t = setup(true);
    t.toChoose();
    t.click(t.q('[data-testid="choose-keep"]'));
    const save = t.q('[data-testid="keep-save"]') as HTMLButtonElement;
    expect(save.textContent).toContain('存好：2 位照收，不退');
    expect(save.disabled).toBe(true);
    t.type('#keep-reason', '家長同意看錄影');
    t.click(save);
    expect(t.decide).toHaveBeenCalledWith({
      choice: 'keep',
      reason: '家長同意看錄影',
      rows: [
        { enrollmentId: 'e1', sessionIds: ['s1'] },
        { enrollmentId: 'e2', sessionIds: ['s1'] },
      ],
    });
  });

  it('退錢：填金額寫給勾選的每一位，已繳寫退、沒繳寫少收，送出帶畫面上看到的應收已繳', () => {
    const t = setup(true);
    t.toChoose();
    t.click(t.q('[data-testid="choose-refund"]'));
    t.click(t.button('填金額'));
    t.type('#batch-amount', '500');
    t.click(t.button('確定'));
    const save = t.q('[data-testid="refund-save"]') as HTMLButtonElement;
    expect(save.textContent).toContain('存好：共 2 位，退 500 元、少收 500 元');
    expect(t.q('[data-testid="refund-not-auto"]')!.textContent).toContain(
      '錢不會自動退，要還給家長後到帳單記退費',
    );
    t.type('#refund-reason', '颱風停課');
    t.click(save);
    expect(t.decide).toHaveBeenCalledWith({
      choice: 'refund',
      reason: '颱風停課',
      rows: [
        {
          enrollmentId: 'e1',
          invoiceId: 'i1',
          sessionIds: ['s1'],
          amount: 500,
          expected: { total: 4000, netPaid: 4000 },
        },
        {
          enrollmentId: 'e2',
          invoiceId: 'i2',
          sessionIds: ['s1'],
          amount: 500,
          expected: { total: 4000, netPaid: 0 },
        },
      ],
    });
  });

  it('退錢：超過剩下的學費一個都不寫', () => {
    const t = setup(true);
    t.toChoose();
    t.click(t.q('[data-testid="choose-refund"]'));
    t.click(t.button('填金額'));
    t.type('#batch-amount', '4001');
    t.click(t.button('確定'));
    expect(t.q('[data-testid="refund-batch"] [role="alert"]')).not.toBeNull();
    expect((t.q('[data-testid="refund-save"]') as HTMLButtonElement).textContent!.trim()).toBe(
      '存好',
    );
  });

  it('整組都還沒開帳：整組勾選框不能按', () => {
    const t = setup(true, [{ data: [row({ invoiceId: null })], money: [] }]);
    t.toChoose();
    t.click(t.q('[data-testid="choose-refund"]'));
    const box = t.q('[data-testid="refund-group"] input[type="checkbox"]') as HTMLInputElement;
    expect(box.disabled).toBe(true);
  });

  it('存好後：重讀完才寫還有幾位，同一位停兩堂算一位；有退才提醒錢不會自動退', () => {
    const two: UnmadeList = {
      data: [
        row({}),
        row({ sessionId: 's2', sessionDate: '2026-12-10', date: '2026-12-10' }),
        row({ enrollmentId: 'e2', studentId: 'st2', studentName: '曾柏宇', invoiceId: 'i2' }),
      ],
      money: LIST.money!,
    };
    const after = new Subject<UnmadeList>();
    const t = setup(true, [two, after]);
    t.click(t.q('[data-testid="unmade-list"] input[type="checkbox"]'));
    t.click(t.q('[data-testid="unmade-list"] li:nth-child(2) input[type="checkbox"]'));
    t.click(t.button('處理勾選的'));
    t.click(t.q('[data-testid="choose-refund"]'));
    // 只勾曾柏宇（沒繳）：只有少收
    t.click(t.button('全部取消'));
    const groups = [
      ...t.f.nativeElement.querySelectorAll('[data-testid="refund-group"]'),
    ] as HTMLElement[];
    const his = groups.find((g) => !g.textContent!.includes('12/10'))!; // 曾柏宇只停 12/3
    t.click(his.querySelector<HTMLElement>('input[type="checkbox"]'));
    t.click([...his.querySelectorAll('button')].find((b) => b.textContent!.includes('填金額')));
    t.type('#batch-amount', '500');
    t.click(t.button('確定'));
    expect(t.q('[data-testid="refund-not-auto"]')).toBeNull();
    t.type('#refund-reason', '颱風停課');
    t.click(t.q('[data-testid="refund-save"]'));
    const note = () => t.q('[data-testid="unmade-saved"]')!.textContent!;
    expect(note()).toContain('存好了：共 1 位，少收 500 元');
    expect(note()).not.toContain('還有');
    expect(note()).not.toContain('錢不會自動退');
    // 重讀回來：周子晴兩堂都還沒決定＝1 位
    after.next({ data: [row({}), two.data[1]!], money: LIST.money! });
    t.f.detectChanges();
    expect(note()).toContain('還有 1 位沒決定');
  });

  // ---- reviewer3 #3573 第一輪突變補的 ----
  const ROSTER = '[data-testid="refund-roster"]';
  const KROSTER = '[data-testid="keep-roster"]';
  const saveText = (t: ReturnType<typeof setup>) =>
    t.q('[data-testid="refund-save"]')!.textContent!;

  it('退錢沒寫原因不能存', () => {
    const t = setup(true);
    t.refundFilled();
    const save = t.q('[data-testid="refund-save"]') as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    t.click(save);
    expect(t.decide).not.toHaveBeenCalled();
  });

  it('名單按取消：開名單後改的勾選與金額（含裡面的批次）都還原', () => {
    const t = setup(true);
    t.refundFilled();
    t.click(t.inn('[data-testid="refund-group"]', '改'));
    t.click(t.box(ROSTER, '周子晴'));
    t.click(t.inn(ROSTER, '批次填金額'));
    t.type('#batch-amount', '800');
    t.click(t.inn('[data-testid="refund-batch"]', '寫進名單'));
    expect(saveText(t)).toContain('共 1 位，少收 800 元');
    t.click(t.inn(ROSTER, '取消'));
    expect(saveText(t)).toContain('存好：共 2 位，退 500 元、少收 500 元');
  });

  it('已經選過的：收在要決定的下面，一堂一列、一句話（v19-01b）', () => {
    const t = setup(true);
    const box = t.q('[data-testid="unmade-decided"]')!;
    expect(box.querySelector('summary')!.textContent!.trim()).toBe('已經選過的 1 堂');
    expect(box.hasAttribute('open')).toBe(false);
    expect(box.textContent).toContain('國三英文 A 班・12/2（三）');
    expect(box.querySelector('[data-testid="unmade-decided-line"]')!.textContent!.trim()).toBe(
      '不退 2 位（家長同意看錄影，林主任 12/4 選的）',
    );
  });

  it('點某位：灰框帶這位這張帳單的堂數與出缺席（GET /member，#3572 第 2 項）', () => {
    const t = setup(true);
    t.refundFilled();
    t.click(t.inn('[data-testid="refund-group"]', '改'));
    t.click(t.inn(ROSTER, '周子晴'));
    expect(t.member).toHaveBeenCalledWith('e1', 'i1');
    const facts = [...t.el.querySelectorAll('[data-testid="member-facts"]')].map((e) =>
      e.textContent!.trim(),
    );
    expect(facts).toEqual([
      '這期 8 堂：上過 5、請假 1、缺席 0',
      '停課沒補 1 堂（12/3）；還沒上 1 堂',
    ]);
  });

  const factsOf = (t: ReturnType<typeof setup>) =>
    [...t.el.querySelectorAll('[data-testid="member-facts"]')].map((e) => e.textContent!.trim());
  const back = (t: ReturnType<typeof setup>) => {
    t.q(ROSTER)!.dispatchEvent(new Event('cancel', { cancelable: true }));
    t.f.detectChanges();
  };
  const summaryOf = (sessions: number) => ({
    summary: { sessions, attended: 0, onLeave: 0, absent: 0, cancelled: [], future: 0 },
    unavailable: null,
  });

  it('灰框的資料晚回來、人已經換了：不寫進另一位的灰框（reviewer3 #3573）', () => {
    const t = setup(true);
    t.refundFilled();
    t.click(t.inn('[data-testid="refund-group"]', '改'));
    const late = new Subject<ReturnType<typeof summaryOf>>();
    t.member.mockImplementationOnce(() => late);
    t.click(t.inn(ROSTER, '周子晴'));
    back(t);
    t.member.mockImplementationOnce(() => of(summaryOf(6)));
    t.click(t.inn(ROSTER, '曾柏宇'));
    late.next(summaryOf(99));
    t.f.detectChanges();
    expect(factsOf(t)[0]).toBe('這期 6 堂：上過 0、請假 0、缺席 0');
  });

  it('點另一位先清掉上一位的灰框：還沒回來、讀取失敗都不留舊的（reviewer3 #3573）', () => {
    const t = setup(true);
    t.refundFilled();
    t.click(t.inn('[data-testid="refund-group"]', '改'));
    t.click(t.inn(ROSTER, '周子晴'));
    expect(factsOf(t)).toHaveLength(2);
    back(t);
    t.member.mockImplementationOnce(() => new Subject());
    t.click(t.inn(ROSTER, '曾柏宇'));
    expect(factsOf(t)).toEqual([]);
    back(t);
    t.member.mockImplementationOnce(() => throwError(() => new Error('500')));
    t.click(t.inn(ROSTER, '周子晴'));
    expect(factsOf(t)).toEqual([]);
    expect(t.q('#member-amount')).not.toBeNull();
  });

  it('某位那頁按 Esc 只回名單，名單還開著', () => {
    const t = setup(true);
    t.refundFilled();
    t.click(t.inn('[data-testid="refund-group"]', '改'));
    t.click(t.inn(ROSTER, '周子晴'));
    expect(t.q('#member-amount')).not.toBeNull();
    t.q(ROSTER)!.dispatchEvent(new Event('cancel', { cancelable: true }));
    t.f.detectChanges();
    expect(t.q('#member-amount')).toBeNull();
    expect(t.q(ROSTER)!.hasAttribute('open')).toBe(true);
    expect(t.inn(ROSTER, '批次填金額')).toBeTruthy();
  });

  it('某位填超過剩下學費：擋下來、不寫進去', () => {
    const t = setup(true);
    t.refundFilled();
    t.click(t.inn('[data-testid="refund-group"]', '改'));
    t.click(t.inn(ROSTER, '周子晴'));
    t.type('#member-amount', '4001');
    t.click(t.inn(ROSTER, '回名單'));
    expect(t.q(`${ROSTER} [role="alert"]`)!.textContent).toContain('只剩 4,000 元');
    expect(t.q('#member-amount')).not.toBeNull();
  });

  it('名單裡帳單還沒開的人不能勾', () => {
    const t = setup(true, [
      {
        ...LIST,
        data: [
          ...LIST.data,
          row({ enrollmentId: 'e3', studentId: 'st3', studentName: '杜承恩', invoiceId: null }),
        ],
      },
    ]);
    t.refundFilled();
    t.click(t.inn('[data-testid="refund-group"]', '改'));
    expect(t.box(ROSTER, '杜承恩').disabled).toBe(true);
    expect(t.box(ROSTER, '周子晴').disabled).toBe(false);
  });

  it('存檔失敗：寫出後端的話，按鈕可以再按', () => {
    const t = setup(true, [LIST], () =>
      throwError(() => ({ error: { error: { message: '應收或已繳變了，請重新整理' } } })),
    );
    t.refundFilled();
    t.type('#refund-reason', '颱風停課');
    t.click(t.q('[data-testid="refund-save"]'));
    expect(t.q('[data-testid="unmade-refund"] [role="alert"]')).not.toBeNull();
    expect((t.q('[data-testid="refund-save"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('讀不到清單要說出來', () => {
    const t = setup(true, [throwError(() => new Error('boom'))]);
    expect(t.q('[role="alert"]')!.textContent).toContain('讀不到停課名單');
  });

  it('存好回清單：勾選清掉；剩幾位只算這次的堂；繼續處理只勾還在清單上的', () => {
    const three: UnmadeList = {
      data: [
        row({}),
        row({
          sessionId: 's2',
          sessionDate: '2026-12-10',
          date: '2026-12-10',
          enrollmentId: 'e2',
          studentId: 'st2',
          studentName: '曾柏宇',
          invoiceId: 'i2',
        }),
        row({
          sessionId: 's3',
          sessionDate: '2026-12-17',
          date: '2026-12-17',
          enrollmentId: 'e4',
          studentId: 'st4',
          studentName: '方志豪',
        }),
      ],
      money: LIST.money!,
    };
    // 存好後 s1 決定完了；s2 還有曾柏宇；s3 不在這次
    const after: UnmadeList = { data: [three.data[1]!, three.data[2]!], money: LIST.money! };
    const t = setup(true, [three, after]);
    t.click(t.q('[data-testid="unmade-list"] li:nth-child(1) input[type="checkbox"]'));
    t.click(t.q('[data-testid="unmade-list"] li:nth-child(2) input[type="checkbox"]'));
    t.click(t.button('處理勾選的'));
    t.click(t.q('[data-testid="choose-keep"]'));
    t.type('#keep-reason', '家長同意看錄影');
    t.click(t.q('[data-testid="keep-save"]'));
    const boxes = [
      ...t.el.querySelectorAll<HTMLInputElement>(
        '[data-testid="unmade-list"] input[type="checkbox"]',
      ),
    ];
    expect(boxes.every((b) => !b.checked)).toBe(true);
    expect(t.button('處理勾選的')).toBeUndefined();
    expect(t.q('[data-testid="unmade-saved"]')!.textContent).toContain('還有 1 位沒決定');
    t.click(t.button('繼續處理'));
    t.click(t.q('[data-testid="choose-keep"]'));
    expect(t.q('[data-testid="unmade-keep"] h2')!.textContent).toContain('1 堂');
  });

  it('不退：名單按取消還原；一位都沒勾不能確定', () => {
    const t = setup(true);
    t.toChoose();
    t.click(t.q('[data-testid="choose-keep"]'));
    t.click(t.inn('[data-testid="keep-class"]', '看名單'));
    t.click(t.box(KROSTER, '周子晴'));
    t.click(t.inn(KROSTER, '取消'));
    expect(t.q('[data-testid="keep-save"]')!.textContent).toContain('2 位照收');
    t.click(t.inn('[data-testid="keep-class"]', '看名單'));
    t.click(t.inn(KROSTER, '全部取消'));
    t.click(t.inn(KROSTER, '確定'));
    expect(t.q(`${KROSTER} [role="alert"]`)!.textContent).toContain('至少要勾一位');
    expect(t.q(KROSTER)!.hasAttribute('open')).toBe(true);
  });

  it('不退：篩選外的人不存；存檔失敗要說出來', () => {
    const t = setup(true, [LIST], () => throwError(() => new Error('boom')));
    t.toChoose();
    t.click(t.q('[data-testid="choose-keep"]'));
    const pay = t.q(
      '[data-testid="unmade-keep"] select[aria-label="繳費狀況"]',
    ) as HTMLSelectElement;
    pay.value = 'paid';
    pay.dispatchEvent(new Event('change'));
    t.f.detectChanges();
    t.type('#keep-reason', '家長同意看錄影');
    t.click(t.q('[data-testid="keep-save"]'));
    expect(t.decide).toHaveBeenCalledWith(
      expect.objectContaining({ rows: [{ enrollmentId: 'e1', sessionIds: ['s1'] }] }),
    );
    expect(t.q('[data-testid="unmade-keep"] [role="alert"]')).not.toBeNull();
  });

  it('同一張帳單兩個班：點進某位那頁的拆法跟名單那列、頁尾一樣（別班先抵掉的有算）', () => {
    const m = { invoiceId: 'ix', tuition: 1500, left: 1500, total: 3000, netPaid: 2500 };
    const t = setup(true, [
      {
        data: [
          row({ enrollmentId: 'a', studentName: '周子晴', invoiceId: 'ix' }),
          row({
            sessionId: 's2',
            sessionDate: '2026-12-04',
            date: '2026-12-04',
            classId: 'c2',
            className: '國二英文',
            enrollmentId: 'b',
            studentName: '周子晴',
            invoiceId: 'ix',
          }),
        ],
        money: [
          { ...m, enrollmentId: 'a' },
          { ...m, enrollmentId: 'b' },
        ],
      },
    ]);
    t.click(t.q('[data-testid="unmade-list"] li:nth-child(1) input[type="checkbox"]'));
    t.click(t.q('[data-testid="unmade-list"] li:nth-child(2) input[type="checkbox"]'));
    t.click(t.button('處理勾選的'));
    t.click(t.q('[data-testid="choose-refund"]'));
    const groups = () => [...t.el.querySelectorAll<HTMLElement>('[data-testid="refund-group"]')];
    const eng = () => groups().find((g) => g.textContent!.includes('國二英文'))!;
    const math = groups().find((g) => g.textContent!.includes('國二數學'))!;
    t.click([...math.querySelectorAll('button')].find((b) => b.textContent!.includes('填金額')));
    t.type('#batch-amount', '300');
    t.click(t.inn('[data-testid="refund-batch"]', '確定'));
    t.click([...eng().querySelectorAll('button')].find((b) => b.textContent!.includes('填金額')));
    t.type('#batch-amount', '400');
    t.click(t.inn('[data-testid="refund-batch"]', '確定'));
    expect(t.q('[data-testid="refund-save"]')!.textContent).toContain('退 200 元、少收 500 元');
    t.click([...eng().querySelectorAll('button')].find((b) => b.textContent!.trim() === '改'));
    expect(t.q('[data-testid="refund-roster"]')!.textContent).toContain('少收 200 元、退 200 元');
    t.click(t.inn('[data-testid="refund-roster"]', '周子晴'));
    expect(t.q('[data-testid="member-split"]')!.textContent).toContain('＝少收 200 元、退 200 元');
  });

  it('某位那頁填的金額少於停課堂數：擋下來、不寫進去', () => {
    const t = setup(true, [
      {
        data: [row({}), row({ sessionId: 's2', sessionDate: '2026-12-10', date: '2026-12-10' })],
        money: LIST.money!,
      },
    ]);
    t.click(t.q('[data-testid="unmade-list"] li:nth-child(1) input[type="checkbox"]'));
    t.click(t.q('[data-testid="unmade-list"] li:nth-child(2) input[type="checkbox"]'));
    t.click(t.button('處理勾選的'));
    t.click(t.q('[data-testid="choose-refund"]'));
    t.click(t.q('[data-testid="refund-group"] button'));
    t.click(t.inn('[data-testid="refund-roster"]', '周子晴'));
    t.type('#member-amount', '1');
    t.click(t.inn('[data-testid="refund-roster"]', '回名單'));
    expect(t.q('[data-testid="refund-roster"] [role="alert"]')!.textContent).toContain(
      '每堂至少 1 元',
    );
    expect(t.q('#member-amount')).not.toBeNull();
  });
});
