import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthService } from '@core/auth.service';
import { InvoicesService } from '@core/invoices.service';
import {
  CancelledUnmadeService,
  type DecidedPerson,
  type DecidedSession,
  type UnmadeList,
  type UnmadeRecharge,
  type UnmadeRow,
} from '@core/cancelled-unmade.service';
import { HttpErrorResponse } from '@angular/common/http';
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
  maybePaid: false,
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
    people: [
      person({
        enrollmentId: 'e7',
        studentName: '周子晴',
        choice: 'refund',
        reason: '颱風停課',
        decidedBy: '陳會計',
        decidedOn: '2026-12-05',
        invoiceId: 'i7',
        actionId: 'a7',
        amount: 1000,
        actionDates: ['2026-12-02', '2026-12-09'],
      }),
      person({}),
      person({
        enrollmentId: 'e8',
        studentName: '王大同',
        locked: '之後已經收過錢，不能撤回；要收回請用補收',
      }),
    ],
  },
];

const LIST: UnmadeList = {
  data: [
    row({}),
    row({ enrollmentId: 'e2', studentId: 'st2', studentName: '曾柏宇', invoiceId: 'i2' }),
  ],
  money: [
    {
      invoiceId: 'i1',
      enrollmentId: 'e1',
      tuition: 4000,
      left: 4000,
      total: 4000,
      netPaid: 4000,
      recharges: [],
    },
    {
      invoiceId: 'i2',
      enrollmentId: 'e2',
      tuition: 4000,
      left: 4000,
      total: 4000,
      netPaid: 0,
      recharges: [],
    },
  ],
};

function setup(
  finance: boolean,
  lists: Array<UnmadeList | Observable<UnmadeList>> = [LIST],
  decideImpl: () => Observable<{ left: number }> = () => of({ left: 0 }),
) {
  const decide = vi.fn(decideImpl);
  const decided = vi.fn(() => of({ data: DECIDED }));
  const unkeep = vi.fn((): Observable<unknown> => of({ removed: 1 }));
  const revokeRefund = vi.fn((): Observable<unknown> => of({ data: {} }));
  const overpaidQueue = vi.fn(() => of([{ invoiceId: 'i7', overpaid: 600 }]));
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
      { provide: CancelledUnmadeService, useValue: { list, decide, member, decided, unkeep } },
      { provide: AuthService, useValue: { hasPermission: () => finance } },
      { provide: InvoicesService, useValue: { revokeRefund, overpaidQueue } },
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
  return {
    f,
    el,
    q,
    click,
    button,
    inn,
    box,
    type,
    decide,
    list,
    member,
    decided,
    unkeep,
    revokeRefund,
    toChoose,
    refundFilled,
  };
}

describe('CancelledUnmadePage（#3472）', () => {
  it.each<[string, UnmadeList | Observable<UnmadeList>]>([
    ['有要決定的', LIST],
    ['清單空的', { data: [], money: [] }],
    ['還在讀', new Subject<UnmadeList>()],
    ['讀不到', throwError(() => new Error('x'))],
  ])('買堂數的學生不列在這裡：%s也寫', (_name, list) => {
    const t = setup(true, [list]);
    expect(t.q('[data-testid="unmade-pack-note"]')!.textContent!.trim()).toBe(
      '目前買堂數的學生不列在這裡：停課那堂沒有扣堂，堂數還在。要補課，到課表按停課那堂的「加開補課」。',
    );
  });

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

  it('頂端「還有 N 位的錢沒退」照學生算人：同一位兩張帳單算一位；沒有財務權限不寫（#3617）', () => {
    const owed = [
      { invoiceId: 'i1', studentId: 'st1', studentName: '王小明', amount: 500 },
      { invoiceId: 'i9', studentId: 'st1', studentName: '王小明', amount: 300 },
      { invoiceId: 'i2', studentId: 'st2', studentName: '曾柏宇', amount: 200 },
    ];
    const { q } = setup(true, [{ ...LIST, owed }]);
    expect(q('[data-testid="unmade-owed"]')?.textContent?.trim()).toBe('還有 2 位的錢沒退');
    TestBed.resetTestingModule();
    expect(setup(false, [{ ...LIST, owed }]).q('[data-testid="unmade-owed"]')).toBeNull();
  });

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
      '退 1 位（颱風停課，陳會計 12/5 選的）、不退 2 位（家長同意看錄影，林主任 12/4 選的）',
    );
  });

  describe('改選（#3472 定案 A：先撤回、回到上面重選）', () => {
    const DLG = '[data-testid="revise-dialog"]';
    const open = (t: ReturnType<typeof setup>) => t.click(t.q('[data-testid="unmade-revise"]'));
    const pick = (t: ReturnType<typeof setup>, id: string) => t.click(t.q(`#revise-${id}`));
    // 一位一位 await：替身是同步的 of／throwError，等一個 macrotask 整個迴圈就跑完
    const flush = async (t: ReturnType<typeof setup>) => {
      await new Promise((r) => setTimeout(r));
      t.f.detectChanges();
    };

    it('只有課程管理的人看得到清單，沒有〔改選〕', () => {
      const t = setup(false);
      expect(t.q('[data-testid="unmade-decided"]')).not.toBeNull();
      expect(t.q('[data-testid="unmade-revise"]')).toBeNull();
    });

    it('每位寫只改了帳單、帳單加回、待退清單會怎樣；不能改的原因寫在名字下面、沒有勾選框', () => {
      const t = setup(true);
      open(t);
      const text = t.q(DLG)!.textContent!;
      expect(text).toContain('只改了帳單，還沒退錢給家長。撤回後帳單加回 1,000 元');
      expect(text).toContain('這筆退錢也包含 12/9 那堂，撤回後一起回到上面「要決定」');
      expect(text).toContain('會從待退清單消失（現在 600 元）');
      expect(text).toContain('撤回後還要繳 400 元');
      expect(t.q('[data-testid="revise-lock"]')!.textContent).toContain('之後已經收過錢');
      expect(t.q('#revise-e8')).toBeNull();
      expect(t.q('[data-testid="revise-summary"]')!.textContent!.trim()).toBe('先勾要改的人。');
    });

    it('勾人、寫原因：鈕旁寫後果；退錢傳 moneyReturned=false、不退走 /keeps；全成功就關掉重讀', async () => {
      const t = setup(true);
      open(t);
      pick(t, 'e7');
      pick(t, 'e9');
      expect((t.q('[data-testid="revise-submit"]') as HTMLButtonElement).disabled).toBe(true);
      t.type('#revise-reason', '選錯了');
      expect(t.q('[data-testid="revise-summary"]')!.textContent!.trim()).toBe(
        '撤回 2 位，其中 1 位家長要再繳 400 元',
      );
      t.click(t.q('[data-testid="revise-submit"]'));
      await flush(t);
      expect(t.revokeRefund).toHaveBeenCalledWith('i7', 'a7', {
        moneyReturned: false,
        note: '選錯了',
      });
      expect(t.unkeep).toHaveBeenCalledWith({
        enrollmentId: 'e9',
        sessionIds: ['s9'],
        note: '選錯了',
      });
      expect(t.q(DLG)!.hasAttribute('open')).toBe(false);
      expect(t.decided).toHaveBeenCalledTimes(2);
    });

    it('一位一位送：有人失敗留在對話框，寫明誰撤回了、誰沒有和原因', async () => {
      const t = setup(true);
      t.unkeep.mockImplementationOnce(() =>
        throwError(() => ({ error: { error: '找不到這幾堂不退的紀錄' } })),
      );
      open(t);
      pick(t, 'e7');
      pick(t, 'e9');
      t.type('#revise-reason', '選錯了');
      t.click(t.q('[data-testid="revise-submit"]'));
      await flush(t);
      expect(t.q(DLG)!.hasAttribute('open')).toBe(true);
      expect(t.q('[data-testid="revise-done"]')!.textContent).toContain('撤回了');
      expect(t.q('[data-testid="revise-failed"]')!.textContent).toContain('沒撤回');
      expect(t.q('[data-testid="revise-summary"]')!.textContent).toContain('有人沒撤回');
      // 撤回了的拿掉勾選框；沒撤回的還在、可以再送
      expect(t.q('#revise-e7')).toBeNull();
      expect(t.q('#revise-e9')).not.toBeNull();
      expect(t.q('[data-testid="revise-submit"]')!.textContent!.trim()).toBe('撤回 1 位');
    });

    it('第一位失敗，後面的照送', async () => {
      const t = setup(true);
      t.revokeRefund.mockImplementationOnce(() =>
        throwError(() => new HttpErrorResponse({ status: 409, error: { error: '撤不了' } })),
      );
      open(t);
      pick(t, 'e7');
      pick(t, 'e9');
      t.type('#revise-reason', '選錯了');
      t.click(t.q('[data-testid="revise-submit"]'));
      await flush(t);
      expect(t.unkeep).toHaveBeenCalledWith({
        enrollmentId: 'e9',
        sessionIds: ['s9'],
        note: '選錯了',
      });
      expect(t.q('[data-testid="revise-failed"]')!.textContent).toContain('撤不了');
      expect(t.q('[data-testid="revise-done"]')).not.toBeNull();
      expect(t.q(DLG)!.hasAttribute('open')).toBe(true);
    });

    it('勾了就取消，再打開不會還勾著、原因也清掉', () => {
      const t = setup(true);
      open(t);
      pick(t, 'e7');
      t.type('#revise-reason', '選錯了');
      const cancel = [...t.q(DLG)!.querySelectorAll('button')].find(
        (b) => b.textContent!.trim() === '取消',
      );
      t.click(cancel as HTMLElement);
      open(t);
      expect((t.q('#revise-e7') as HTMLInputElement).checked).toBe(false);
      expect((t.q('#revise-reason') as HTMLInputElement).value).toBe('');
      expect(t.q('[data-testid="revise-summary"]')!.textContent!.trim()).toBe('先勾要改的人。');
    });

    it('還在送的時候按 Esc，對話框不關', () => {
      const t = setup(true);
      t.revokeRefund.mockImplementationOnce(() => new Subject<unknown>());
      open(t);
      pick(t, 'e7');
      t.type('#revise-reason', '選錯了');
      t.click(t.q('[data-testid="revise-submit"]'));
      const esc = new Event('cancel', { cancelable: true });
      t.q(DLG)!.dispatchEvent(esc);
      t.f.detectChanges();
      expect(esc.defaultPrevented).toBe(true);
      expect(t.q(DLG)!.hasAttribute('open')).toBe(true);
      expect(t.q('[data-testid="revise-submit"]')!.textContent!.trim()).toBe('撤回中…');
    });

    it('整堂都不能改：鈕旁寫原因，沒有撤回鈕', () => {
      const t = setup(true);
      const s = DECIDED[0]!;
      t.decided.mockReturnValue(of({ data: [{ ...s, people: [s.people[2]!] }] }));
      t.f.componentInstance['load']();
      t.f.detectChanges();
      open(t);
      expect(t.q('[data-testid="revise-summary"]')!.textContent!.trim()).toBe(
        '這堂都不能改：之後已經收過錢，不能撤回；要收回請用補收',
      );
      expect(t.q('[data-testid="revise-submit"]')).toBeNull();
    });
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
    const m = {
      invoiceId: 'ix',
      tuition: 1500,
      left: 1500,
      total: 3000,
      netPaid: 2500,
      recharges: [],
    };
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

  describe('另外補收過的人要一位一位看（#3723）', () => {
    const RECHARGE: UnmadeRecharge = {
      invoiceId: 'extra',
      otherCampus: null,
      issuedAt: '2026-12-05',
      total: 500,
      netPaid: 0,
      amount: 500,
      note: '12/3 補收',
      refunds: [{ date: '2026-11-30', amount: 500 }],
    };
    const list = (recharge: Partial<UnmadeRecharge> = {}): UnmadeList => ({
      data: [{ ...LIST.data[0]!, maybePaid: true }, LIST.data[1]!],
      money: [{ ...LIST.money![0]!, recharges: [{ ...RECHARGE, ...recharge }] }, LIST.money![1]!],
    });
    const open = (
      kind: 'refund' | 'keep',
      data: UnmadeList,
      decide?: () => Observable<{ left: number }>,
    ) => {
      const t = setup(true, [data], decide);
      t.click(t.q('[data-testid="unmade-list"] li:nth-child(1) input[type="checkbox"]'));
      t.click(t.button('處理勾選的'));
      t.click(t.q(`[data-testid="choose-${kind}"]`));
      return t;
    };
    const maybe = LIST.data[0]!.studentName;
    const normal = LIST.data[1]!.studentName;
    const text = (e: Element | null) => e?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

    it('退錢：批次填金額不寫給他、整組勾也不動他；點進去填了才存', () => {
      const t = open('refund', list());
      expect(text(t.q('[data-testid="to-look"]'))).toBe(
        '有 1 位同學要一位一位看，不會跟著大家一起處理。',
      );
      const group = () => t.q('[data-testid="refund-group"]')!;
      expect(text(group())).toContain(`要一位一位看：${maybe}`);
      expect(text(group())).toContain('2 位，勾 1 位');
      // 他沒勾也算整組都勾了，不顯示半勾
      const box = group().querySelector('input')!;
      expect([box.checked, box.indeterminate]).toEqual([true, false]);
      // 整組取消再勾回來：還是不含他
      t.click(group().querySelector('input'));
      t.click(group().querySelector('input'));
      expect(text(group())).toContain('2 位，勾 1 位');

      t.click([...group().querySelectorAll('button')].find((b) => text(b) === '填金額'));
      expect(text(t.q('[data-testid="refund-batch"]'))).toContain('會寫給勾選的 1 位');
      t.type('#batch-amount', '300');
      t.click(t.inn('[data-testid="refund-batch"]', '確定'));
      expect(text(t.q('[data-testid="refund-save"]'))).toContain('共 1 位');

      t.click(t.q('[data-testid="refund-group"] button'));
      t.click(t.inn('[data-testid="refund-roster"]', maybe));
      const input = t.q('#member-amount') as HTMLInputElement;
      expect(input.value).toBe('');
      t.type('#member-amount', '500');
      t.click(t.inn('[data-testid="refund-roster"]', '回名單'));
      t.click(t.inn('[data-testid="refund-roster"]', '確定'));
      expect(t.q('[data-testid="to-look"]')).toBeNull();
      expect(text(t.q('[data-testid="refund-save"]'))).toContain('共 2 位');
      t.type('#refund-reason', '停課');
      t.click(t.q('[data-testid="refund-save"]'));
      expect(
        (t.decide.mock.calls[0] as unknown as [{ rows: Array<{ amount: number }> }])[0].rows.map(
          (r) => r.amount,
        ),
      ).toEqual([500, 300]);
    });

    it('點進去寫出那筆補收：哪天、多少、還沒繳、說明、之後退過什麼，連到補收那張、開新分頁', () => {
      const t = open('refund', list());
      t.click(t.q('[data-testid="refund-group"] button'));
      t.click(t.inn('[data-testid="refund-roster"]', maybe));
      const note = t.q('[data-testid="maybe-paid"]');
      expect([...note!.querySelectorAll('p')].map(text)).toEqual([
        '這堂課在開帳時是停課的，那時沒有跟他收錢。',
        '後來 12/5 另外開了一張補收 500 元（還沒繳），說明寫「12/3 補收」。',
        '這筆補收之後，已經因為 11/30 停課退過他 500 元。',
        '請先看看這 500 元是不是這堂課的。是的話，請在下面填要退多少。不是的話，這裡不用填，他會留在清單上，之後再選「不退，照收」就好。',
      ]);
      const a = note!.querySelector('a')!;
      expect(text(a)).toBe('看補收那張');
      expect(a.getAttribute('href')).toContain('invoice=extra');
      expect(a.target).toBe('_blank');
    });

    it('繳了、沒寫說明、沒退過就不印那幾句；開在別的分校不放連結、寫哪間', () => {
      const t = open(
        'refund',
        list({ netPaid: 500, note: null, refunds: [], otherCampus: '文山校' }),
      );
      t.click(t.q('[data-testid="refund-group"] button'));
      t.click(t.inn('[data-testid="refund-roster"]', maybe));
      const note = t.q('[data-testid="maybe-paid"]')!;
      expect([...note.querySelectorAll('p')].map(text)).toEqual([
        '這堂課在開帳時是停課的，那時沒有跟他收錢。',
        '後來 12/5 另外開了一張補收 500 元。',
        '開在文山校，請那邊的財務一起確認。',
        '請先看看這 500 元是不是這堂課的。是的話，請在下面填要退多少。不是的話，這裡不用填，他會留在清單上，之後再選「不退，照收」就好。',
      ]);
      expect(note.querySelector('a')).toBeNull();
    });

    it('一般的人點進去沒有這段', () => {
      const t = open('refund', list());
      t.click(t.q('[data-testid="refund-group"] button'));
      t.click(t.inn('[data-testid="refund-roster"]', normal));
      expect(t.q('[data-testid="maybe-paid"]')).toBeNull();
    });

    it('整組都要一位一位看：不能整組勾，按鈕是看名單', () => {
      const all = list();
      const t = open('refund', { data: [all.data[0]!], money: all.money! });
      const g = t.q('[data-testid="refund-group"]')!;
      expect(g.querySelector('input')!.disabled).toBe(true);
      expect([...g.querySelectorAll('button')].map(text).at(-1)).toBe('看名單');
      expect((t.q('[data-testid="refund-save"]') as HTMLButtonElement).disabled).toBe(true);
      t.click([...g.querySelectorAll('button')].at(-1));
      const roster = text(t.q('[data-testid="refund-roster"]'));
      expect(roster).toContain('請先點進去看');
      expect(roster).not.toContain('批次填金額');
      expect(roster).not.toContain('先勾人');
    });

    /** 兩位一般的＋他：全選、全部取消要 2 位以上才出現 */
    const three = (): UnmadeList => {
      const l = list();
      const third = { enrollmentId: 'e3', invoiceId: 'i3' };
      return {
        data: [...l.data, { ...l.data[1]!, ...third, studentId: 'st3', studentName: '簡雅婷' }],
        money: [...l.money!, { ...l.money![1]!, ...third }],
      };
    };
    const press = (root: Element | null, label: string) =>
      [...root!.querySelectorAll('button')].find((b) => text(b) === label);
    /** 名單裡勾著的人 */
    const ticked = (root: Element | null) =>
      [...root!.querySelectorAll<HTMLInputElement>('ul input[type="checkbox"]')]
        .filter((x) => x.checked)
        .map((x) => x.getAttribute('aria-label'));

    it('退錢：頁面與名單各按全部取消再全選，都不勾他', () => {
      const t = open('refund', three());
      const page = () => t.q('app-unmade-refund main');
      const group = () => text(t.q('[data-testid="refund-group"]'));
      expect(group()).toContain('3 位，勾 2 位');
      t.click(press(page(), '全部取消'));
      expect(group()).toContain('勾 0 位');
      t.click(press(page(), '全選'));
      expect(group()).toContain('3 位，勾 2 位');

      t.click(t.q('[data-testid="refund-group"] button'));
      const roster = () => t.q('[data-testid="refund-roster"]');
      expect(ticked(roster())).toEqual([normal, '簡雅婷']);
      t.click(press(roster(), '全部取消'));
      expect(ticked(roster())).toEqual([]);
      t.click(press(roster(), '全選'));
      expect(ticked(roster())).toEqual([normal, '簡雅婷']);
    });

    it('退錢：名單裡勾了他也不會被批次填；只有他有勾，照樣能按確定', () => {
      const t = open('refund', three());
      t.click(t.q('[data-testid="refund-group"] button'));
      const roster = () => t.q('[data-testid="refund-roster"]');
      t.click(roster()!.querySelector<HTMLElement>('ul input'));
      expect(ticked(roster())).toEqual([maybe, normal, '簡雅婷']);
      t.click(press(roster(), '批次填金額'));
      expect(text(t.q('[data-testid="refund-batch"]'))).toContain('會寫給勾選的 2 位');
      t.click(t.inn('[data-testid="refund-batch"]', '取消'));

      t.click(press(roster(), '全部取消'));
      expect(ticked(roster())).toEqual([maybe]);
      t.click(press(roster(), '確定'));
      expect((roster() as HTMLDialogElement).open).toBe(false);
    });

    it('不退：頁面按全部取消再全選，都不勾他', () => {
      const t = open('keep', three());
      const page = () => t.q('app-unmade-keep main');
      const save = () => text(t.q('[data-testid="keep-save"]'));
      expect(save()).toContain('2 位照收');
      t.click(press(page(), '全部取消'));
      expect(text(t.q('[data-testid="keep-class"]'))).toContain('勾 0 位');
      t.click(press(page(), '全選'));
      expect(save()).toContain('2 位照收');
      expect(text(t.q('[data-testid="keep-class"]'))).toContain(`要一位一位看：${maybe}`);
    });

    it('停兩堂、只有一堂要看，補收過兩次：寫是哪一天、這 2 筆', () => {
      const l = list();
      const m = l.money![0]!;
      const two: UnmadeList = {
        data: [
          l.data[0]!,
          {
            ...l.data[0]!,
            sessionId: 's2',
            sessionDate: '2026-12-10',
            date: '2026-12-10',
            maybePaid: false,
          },
        ],
        money: [{ ...m, recharges: [m.recharges[0]!, { ...RECHARGE, invoiceId: 'x2' }] }],
      };
      const lines = (kind: 'refund' | 'keep') => {
        const t = setup(true, [two]);
        t.click(t.q('[data-testid="unmade-list"] li:nth-child(1) input[type="checkbox"]'));
        t.click(t.q('[data-testid="unmade-list"] li:nth-child(2) input[type="checkbox"]'));
        t.click(t.button('處理勾選的'));
        t.click(t.q(`[data-testid="choose-${kind}"]`));
        t.click(
          t.q(
            kind === 'refund'
              ? '[data-testid="refund-group"] button'
              : '[data-testid="keep-class"] button',
          ),
        );
        t.click(t.inn(`[data-testid="${kind}-roster"]`, maybe));
        const ps = [...t.q('[data-testid="maybe-paid"]')!.querySelectorAll('p')].map(text);
        TestBed.resetTestingModule();
        return [ps[0], ps.at(-1)];
      };
      expect(lines('refund')).toEqual([
        '12/3 那堂課在開帳時是停課的，那時沒有跟他收錢。',
        '請先看看這 2 筆是不是 12/3 那堂課的。是的話，請在下面填要退多少。不是的話，這裡不用填，他會留在清單上，之後再選「不退，照收」就好。',
      ]);
      expect(lines('keep').at(-1)).toBe(
        '請先看看這 2 筆是不是 12/3 那堂課的。不是的話，勾下面的 12/3 就好。是的話，這裡不要勾，他會留在清單上，之後再選「退錢」就好。',
      );
    });

    it('不退：預設不勾他、全選也不動他；只停一堂也能點進去看，勾了才存', () => {
      const t = open('keep', list());
      expect(text(t.q('[data-testid="to-look"]'))).toBe(
        '有 1 位同學要一位一位看，不會跟著大家一起處理。',
      );
      expect(text(t.q('[data-testid="keep-save"]'))).toContain('1 位照收');
      const box = () => t.q('[data-testid="keep-class"] input');
      t.click(box());
      t.click(box());
      expect(text(t.q('[data-testid="keep-save"]'))).toContain('1 位照收');

      t.click(t.q('[data-testid="keep-class"] button'));
      t.click(t.inn('[data-testid="keep-roster"]', maybe));
      expect(text(t.q('[data-testid="maybe-paid"]'))).toContain('另外開了一張補收 500 元');
      expect(text(t.q('[data-testid="maybe-paid"]'))).toContain(
        '請先看看這 500 元是不是這堂課的。不是的話，勾下面這堂就好。是的話，這裡不要勾，他會留在清單上，之後再選「退錢」就好。',
      );
      t.click(t.q('[data-testid="keep-roster"] ul input'));
      t.click(t.inn('[data-testid="keep-roster"]', '回名單'));
      t.click(t.inn('[data-testid="keep-roster"]', '確定'));
      expect(text(t.q('[data-testid="keep-save"]'))).toContain('2 位照收');
      expect(t.q('[data-testid="to-look"]')).toBeNull();
    });

    it('沒有財務權限：寫誰要請有財務管理權限的人看', () => {
      const t = setup(false, [{ data: list().data }]);
      t.click(t.q('[data-testid="unmade-list"] li:nth-child(1) input[type="checkbox"]'));
      t.click(t.button('處理勾選的'));
      expect([...t.el.querySelectorAll('[data-testid="ask-finance"]')].map(text)).toEqual([
        `${maybe}這位，要請有財務管理權限的人看。`,
      ]);
    });

    it('沒有財務權限、不只一位：合成一行、寫幾位', () => {
      const two = setup(false, [{ data: list().data.map((r) => ({ ...r, maybePaid: true })) }]);
      two.click(two.q('[data-testid="unmade-list"] li:nth-child(1) input[type="checkbox"]'));
      two.click(two.button('處理勾選的'));
      expect(text(two.q('[data-testid="ask-finance"]'))).toBe(
        `${maybe}、${normal}這 2 位，要請有財務管理權限的人看。`,
      );
    });
  });
});
