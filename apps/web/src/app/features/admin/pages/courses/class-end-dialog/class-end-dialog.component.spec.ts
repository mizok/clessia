import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { defer, of, Subject, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ClassesService } from '@core/classes.service';
import { ClassEndDialogComponent, type ClassEndDialogData } from './class-end-dialog.component';

/** R29（#3365）：提前結束／停用視窗——寫出會動到什麼，按下去一次處理 */
describe('ClassEndDialogComponent（提前結束）', () => {
  type EndData = Extract<ClassEndDialogData, { mode: 'end' }>;
  const base: EndData = {
    mode: 'end',
    classId: 'k1',
    via: 'shorten',
    className: '國二數學 A 班',
    campusName: '本校',
    fromDate: '2027-01-31',
    toDate: '2027-01-15',
    sessions: { count: 4, first: '2027-01-18', last: '2027-01-29' },
    unscheduled: { count: 0, first: null, last: null },
    missedDates: [],
    ending: [
      { enrollmentId: 'e1', name: '王子睿' },
      { enrollmentId: 'e2', name: '李品妍' },
    ],
    meals: [{ enrollmentId: 'e1', name: '王子睿', count: 3 }],
    todayMeals: [],
    elsewhereMeals: [],
    trialMeals: [],
    trials: [],
    requests: [],
    requestCount: 0,
    paidAfter: [
      { enrollmentId: 'e1', name: '王子睿', label: '2 月學費', paid: 1500 },
      { enrollmentId: 'e1', name: '王子睿', label: '1 月餐費', paid: 240 },
      { enrollmentId: 'e2', name: '李品妍', label: '還剩 9 堂', paid: null },
    ],
    paidAfterCount: 2,
  };

  function setup(data: ClassEndDialogData = base, fail = false, permissions = ['manage_students']) {
    const close = vi.fn();
    const add = vi.fn();
    const end = vi.fn(() =>
      fail ? throwError(() => ({ error: { error: '結束日不能早於今天' } })) : of({ data: {} }),
    );
    const batchEnd = vi.fn(() =>
      fail
        ? throwError(() => ({ error: { error: '有人正在處理這幾班，請稍後再試' } }))
        : of({ data: {} }),
    );
    TestBed.configureTestingModule({
      imports: [ClassEndDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data } },
        { provide: ClassesService, useValue: { end, batchEnd } },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        { provide: MessageService, useValue: { add } },
      ],
    });
    const fixture = TestBed.createComponent(ClassEndDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const text = (id: string) =>
      el.querySelector(`[data-testid="${id}"]`)?.textContent?.replace(/\s+/g, ' ').trim();
    const submit = () => {
      el.querySelector<HTMLFormElement>('#class-end-form')!.requestSubmit();
      fixture.detectChanges();
    };
    return { el, close, add, end, batchEnd, text, submit };
  }

  it('四段寫出會取消幾堂、幾位一起結束、取消幾份餐、幾筆已繳之後的錢', () => {
    const { text } = setup();
    expect(text('end-sessions')).toContain('取消 4 堂課');
    expect(text('end-enrollments')).toContain('2 位學生的報名一起在 1/15（五）結束');
    expect(text('end-enrollments')).toContain('王子睿、李品妍');
    expect(text('end-meals')).toContain('取消 3 份 1/15（五）之後的餐');
    expect(text('end-paid-after')).toContain('2 位已繳 1/15（五）之後的學費、餐費或還有剩堂');
    expect(text('end-paid-after')).toContain('2 月學費・已繳 1,500 元');
    // 堂數制剩堂只寫堂數，沒有金額（計畫席 12-26 裁 B）
    expect(text('end-paid-after')).toContain('李品妍還剩 9 堂');
    expect(text('end-paid-after')).not.toContain('還剩 9 堂・');
    expect(text('end-meals')).toContain('這幾天在這間分校沒有他的課了');
    expect(text('end-paid-after')).toContain('確認後會通知本校能處理退費的同事');
  });

  it('提前結束：送出帶新的結束日，成功提示後關窗', () => {
    const { submit, end, add, close } = setup();
    submit();
    expect(end).toHaveBeenCalledWith('k1', { endDate: '2027-01-15' });
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: '班級已提前結束',
        detail: '「國二數學 A 班」已處理完，已通知這班的家長',
      }),
    );
    expect(close).toHaveBeenCalledWith({ mode: 'end' });
  });

  it('沒有課被取消：首句寫不會通知、要自己聯絡（取消了餐的那位除外），成功提示不提通知（#3616）', () => {
    const none = { ...base, sessions: { count: 0, first: null, last: null } };
    const lead = (e: Element) => e.querySelector('[data-part="dialog-lead"]')!.textContent;
    const { el, submit, add } = setup(none);
    expect(lead(el)).toContain(
      '下面幾件事。不會通知這班的家長（有取消餐的那位除外），需要的話請自己聯絡。',
    );
    submit();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '「國二數學 A 班」已處理完' }),
    );

    TestBed.resetTestingModule();
    expect(lead(setup({ ...none, meals: [] }).el)).toContain(
      '不會通知這班的家長，需要的話請自己聯絡。',
    );
    // 沒有學生要結束，就沒有家長要聯絡
    TestBed.resetTestingModule();
    expect(lead(setup({ ...none, meals: [], ending: [] }).el)).toMatch(/下面幾件事。$/);
  });

  it('課還沒排完就收班：取消的課跟還沒排的課分開寫，漏排的日子列出來（#3404）', () => {
    const { text } = setup({
      ...base,
      unscheduled: { count: 8, first: '2027-02-01', last: '2027-03-22' },
      missedDates: ['2027-01-11', '2027-01-12'],
    });
    expect(text('end-sessions')).toContain('取消 4 堂課');
    expect(text('end-sessions')).toContain('另外 8 堂還沒排、也不上了：2/1（一）到 3/22（一）。');
    expect(text('end-missed')).toBe(
      '1/11（一）、1/12（二）照上課時段有課，但還沒排。要上的話，先關掉這個視窗，用「產生課堂」排好再來結束；不上就不用處理，沒排的課不算進堂數。',
    );
  });

  it('沒有課被取消、但還有沒排的：寫還沒排的也不上了，首句與成功提示都寫通知家長（#3404）', () => {
    const { el, text, submit, add } = setup({
      ...base,
      sessions: { count: 0, first: null, last: null },
      unscheduled: { count: 8, first: '2027-02-01', last: '2027-03-22' },
    });
    expect(text('end-sessions')).toContain('還沒排的 8 堂課也不上了');
    expect(text('end-sessions')).not.toContain('沒有要取消的課');
    expect(text('end-missed')).toBeUndefined();
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent).toContain(
      '並通知這班的家長',
    );
    submit();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '「國二數學 A 班」已處理完，已通知這班的家長' }),
    );
  });

  it('有取消課：首句寫會通知這班的家長', () => {
    const { el } = setup();
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent).toContain(
      '並通知這班的家長',
    );
  });

  it('沒有 manage_finance：不列姓名與金額，只寫幾位有已繳的錢（計畫席 12-26 裁 A）', () => {
    const { text } = setup({ ...base, paidAfter: [], paidAfterCount: 2 });
    expect(text('end-paid-after')).toContain('2 位有已繳的錢');
    expect(text('end-paid-after')).toContain('確認後會通知本校能處理退費的同事');
    expect(text('end-paid-after')).not.toContain('王子睿');
    expect(text('end-paid-after')).not.toContain('元');
  });

  it('停用一個早就結束的班：寫已經結束、結束日不動', () => {
    const { el } = setup({
      ...base,
      via: 'deactivate',
      fromDate: '2026-11-26',
      toDate: '2026-11-26',
    });
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent).toContain('這班 2026/11/26');
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent).toContain(
      '已經結束，停用後不再開',
    );
  });

  it('停用：寫今天的課也取消、能不能反悔，次要鈕寫先不停用；改結束日的不寫（#3616）', () => {
    const buttons = (e: Element) =>
      [...e.querySelectorAll('button')].map((b) => b.textContent!.trim()).filter(Boolean);
    const stop = setup({ ...base, via: 'deactivate' });
    expect(stop.text('end-sessions')).toContain('今天還沒開始的課也會取消');
    expect(stop.text('class-end-undo')).toBe(
      '之後可以「恢復開班」，但取消的課、餐和結束的報名不會自動回來。',
    );
    expect(buttons(stop.el)).toEqual(['先不停用', '停用班級']);

    TestBed.resetTestingModule();
    const shorten = setup();
    expect(shorten.text('end-sessions')).not.toContain('今天');
    expect(shorten.text('class-end-undo')).toBeUndefined();
    expect(buttons(shorten.el)).toEqual(['取消', '提前結束']);

    TestBed.resetTestingModule();
    const two = setup(many);
    expect(two.text('end-many-classes')).toContain('今天還沒開始的課也會取消');
    expect(two.text('class-end-undo')).toContain('不會自動回來');
    expect(buttons(two.el)).toEqual(['先不停用', '停用 2 個班']);
  });

  it('停用：送出帶 deactivate，不帶日期', () => {
    const { submit, end, add } = setup({ ...base, via: 'deactivate' });
    submit();
    expect(end).toHaveBeenCalledWith('k1', { deactivate: true });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '班級已停用' }));
  });

  it('今天的餐：列出名字、預設都不勾；勾了的才送出去取消（#3459）', () => {
    const { el, submit, end, text } = setup({
      ...base,
      via: 'deactivate',
      todayMeals: [
        { mealId: 'm1', name: '王子睿' },
        { mealId: 'm2', name: '李品妍' },
      ],
    });
    expect(text('end-today-meals')).toContain('今天訂了 2 份餐，要取消哪幾份？');
    expect(text('end-today-meals')).toContain('已經送來或吃了的不要勾');
    const boxes = [
      ...el.querySelectorAll<HTMLInputElement>('[data-testid="end-today-meals"] input'),
    ];
    expect(boxes.map((b) => b.checked)).toEqual([false, false]);
    boxes[1]!.click();
    submit();
    expect(end).toHaveBeenCalledWith('k1', { deactivate: true, cancelMealIds: ['m2'] });
  });

  it('今天的餐都不勾：送出不帶餐', () => {
    const { submit, end } = setup({
      ...base,
      via: 'deactivate',
      todayMeals: [{ mealId: 'm1', name: '王子睿' }],
    });
    submit();
    expect(end).toHaveBeenCalledWith('k1', { deactivate: true });
  });

  it('這校沒課、別校還有課的餐：列姓名日期、預設都勾；取消勾選的不送出去，留著（#3468）', () => {
    const { el, submit, end, text } = setup({
      ...base,
      meals: [],
      elsewhereMeals: [
        {
          mealId: 'm1',
          name: '王子睿',
          date: '2027-01-18',
          campusName: '本校',
          campusNames: ['中山校'],
        },
        {
          mealId: 'm2',
          name: '李品妍',
          date: '2027-01-20',
          campusName: '本校',
          campusNames: ['中山校', '大安校'],
        },
      ],
    });
    expect(text('end-elsewhere-meals')).toContain('2 份餐那天別校還有課，要取消哪幾份？');
    expect(text('end-elsewhere-meals')).toMatch(/王子睿 1\/18（一）\s*本校沒課了，中山校還有課/);
    expect(text('end-elsewhere-meals')).toContain('本校沒課了，中山校、大安校還有課');
    // 沒有自動取消的就不寫「沒有…之後的餐」，會跟這一段打架
    expect(el.querySelector('[data-testid="end-meals"]')).toBeNull();
    const boxes = [
      ...el.querySelectorAll<HTMLInputElement>('[data-testid="end-elsewhere-meals"] input'),
    ];
    expect(boxes.map((b) => b.checked)).toEqual([true, true]);
    boxes[0]!.click();
    submit();
    expect(end).toHaveBeenCalledWith('k1', { endDate: '2027-01-15', cancelMealIds: ['m2'] });
  });

  it('試聽、還沒處理的申請：列名字，寫明不會自動處理、去哪裡處理（#3459）', () => {
    const { text } = setup({
      ...base,
      trials: [{ requestId: 't1', name: '陳小安', dates: ['2027-01-18', '2027-01-20'] }],
      requests: [
        { id: 'r1', name: '林小樂', waitlist: false },
        { id: 'r2', name: '張小宇', waitlist: true },
      ],
      requestCount: 2,
    });
    expect(text('end-trials')).toContain('1 位學生的試聽排在要取消的課');
    expect(text('end-trials')).toContain('陳小安1/18（一）、1/20（三）');
    expect(text('end-trials')).toContain('再到「公開申請」重新安排或取消');
    expect(text('end-requests')).toContain('還有 2 筆這班的報名申請沒處理');
    expect(text('end-requests')).toMatch(/林小樂\s*張小宇\s*候補/);
    expect(text('end-requests')).toContain('申請不會自動取消，請到「公開申請」處理');
  });

  it('沒有 manage_students：試聽名字照列，寫請有權限的人去處理（計畫席 12-26）', () => {
    const { text } = setup(
      { ...base, trials: [{ requestId: 't1', name: '陳小安', dates: ['2027-01-18'] }] },
      false,
      ['manage_courses'],
    );
    expect(text('end-trials')).toContain('陳小安');
    expect(text('end-trials')).toContain('請有「學生管理」權限的人到「公開申請」重新安排或取消');
    expect(text('end-trials')).not.toContain('請聯絡家長');
  });

  it('沒有 manage_students：申請只寫筆數，不列名字', () => {
    const { text } = setup({ ...base, requests: [], requestCount: 2 });
    expect(text('end-requests')).toContain('還有 2 筆這班的報名申請沒處理');
    expect(text('end-requests')).toContain('請有「學生管理」權限的人到「公開申請」處理');
  });

  // #3765：來試聽的人的便當，之後的預設勾、今天的不勾、開進帳單的只列
  const trialMeal = (mealId: string, name: string, date: string, more: object = {}) => ({
    mealId,
    name,
    date,
    today: false,
    campusName: '本校',
    campusNames: [] as string[],
    billed: false,
    ...more,
  });
  const trialMeals = [
    trialMeal('m0', '小安', '2027-01-15', { today: true }),
    trialMeal('m1', '小美', '2027-01-18', { campusNames: ['中山校'] }),
    trialMeal('m2', '小文', '2027-01-19', { billed: true }),
  ];

  it('來試聽的人的便當（#3765）：列出來給人勾、請他打電話；開進帳單的只說一聲', () => {
    const { el, submit, end, text } = setup(
      { ...base, meals: [], trialMeals, trials: [{ requestId: 'r1', name: '小美', dates: [] }] },
      false,
      ['manage_students', 'manage_finance'],
    );
    // 先說誰的試聽受影響，再問他的便當
    const parts = [...el.querySelectorAll('section')].map((x) => x.dataset['testid']);
    expect(parts.indexOf('end-trial-meals')).toBe(parts.indexOf('end-trials') + 1);
    const said = text('end-trial-meals')!;
    expect(said).toContain('來試聽的同學訂了 2 份便當，要取消哪幾份？');
    expect(said).toContain('來試聽的同學不會收到通知，請打電話告訴家長。');
    expect(said).toMatch(/小安 1\/15（五）\s*今天的便當可能已經訂出去了/);
    expect(said).toMatch(/小美 1\/18（一）\s*本校沒課了，中山校還有課/);
    expect(text('end-trial-billed')).toBe(
      '來試聽的小文 1/19（二）的便當已經算在帳單裡，這裡不會取消。要退錢的話，請到帳單按「退費」。',
    );
    expect(text('end-meals')).toBeUndefined();
    const boxes = [
      ...el.querySelectorAll<HTMLInputElement>('[data-testid="end-trial-meals"] input'),
    ];
    expect(boxes.map((b) => b.checked)).toEqual([false, true]);
    boxes[0]!.click();
    boxes[1]!.click();
    submit();
    expect(end.mock.calls[0]!.at(1)).toMatchObject({ cancelMealIds: ['m0'] });
  });

  it('只有開進帳單的：不問要取消哪幾份', () => {
    const { text, submit, end } = setup({ ...base, trialMeals: [trialMeals[2]!] });
    expect(text('end-trial-meals')).not.toContain('要取消哪幾份');
    expect(text('end-trial-billed')).toMatch(/請找有高級權限的人幫忙。$/);
    submit();
    expect(end.mock.calls[0]!.at(1)).not.toHaveProperty('cancelMealIds');
  });

  it('沒有今天的餐、試聽、申請：那三段不出現', () => {
    const { text } = setup();
    expect(text('end-today-meals')).toBeUndefined();
    expect(text('end-trials')).toBeUndefined();
    expect(text('end-requests')).toBeUndefined();
  });

  it('失敗：視窗不關，寫出原因；可以再按一次', () => {
    const { submit, end, close, text } = setup(base, true);
    submit();
    expect(close).not.toHaveBeenCalled();
    expect(text('class-end-error')).toBe('沒有處理：結束日不能早於今天');
    submit();
    expect(end).toHaveBeenCalledTimes(2);
  });

  it('沒有課、餐、已繳之後的錢：各段寫「沒有」，不列名單', () => {
    const { text } = setup({
      ...base,
      sessions: { count: 0, first: null, last: null },
      meals: [],
      paidAfter: [],
      paidAfterCount: 0,
    });
    expect(text('end-sessions')).toBe('沒有要取消的課');
    expect(text('end-meals')).toBe('沒有 1/15（五）之後的餐');
    expect(text('end-paid-after')).toBe('沒有人繳了 1/15（五）之後的學費或餐費');
  });

  // #3454：一次停用好幾班
  const many: Extract<ClassEndDialogData, { mode: 'end-many' }> = {
    mode: 'end-many',
    endDate: '2027-01-15',
    classes: [
      {
        classId: 'k1',
        className: '國二數學 A 班',
        campusName: '本校',
        endDate: '2027-01-15',
        sessionCount: 4,
        unscheduledCount: 0,
        missedDates: [],
        trials: [],
        requestCount: 0,
        endingCount: 2,
        paidAfter: [
          { enrollmentId: 'e1', name: '王子睿', label: '2 月學費', paid: 1500 },
          { enrollmentId: 'e2', name: '李品妍', label: '還剩 9 堂', paid: null },
        ],
        paidAfterCount: 2,
      },
      {
        classId: 'k2',
        className: '國二數學 B 班',
        campusName: '本校',
        endDate: '2027-01-15',
        sessionCount: 3,
        unscheduledCount: 0,
        missedDates: [],
        trials: [],
        requestCount: 0,
        endingCount: 1,
        paidAfter: [],
        paidAfterCount: 0,
      },
    ],
    meals: [{ studentId: 's1', name: '王子睿', count: 3 }],
    todayMeals: [],
    elsewhereMeals: [],
    trialMeals: [],
  };

  it('多班：合計、每班一段、已繳的錢寫在那一班底下，餐只寫合計', () => {
    const { el, text } = setup(many);
    expect(el.textContent).toContain('停用 2 個班');
    expect(text('end-many-classes')).toContain('一共取消 7 堂課、結束 3 筆報名');
    const rows = [...el.querySelectorAll('[data-testid="end-many-class"]')].map((r) =>
      r.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('取消 4 堂・2 位學生');
    expect(rows[0]).toContain('有已繳的錢或剩堂的學生');
    expect(rows[1]).not.toContain('剩堂');
    expect(rows[0]).toContain('2 月學費・已繳 1,500 元');
    expect(rows[0]).toContain('還剩 9 堂');
    expect(rows[0]).not.toContain('還剩 9 堂・');
    expect(rows[1]).not.toContain('已繳');
    expect(text('end-many-paid')).toContain('2 筆報名有已繳的錢或剩堂，不會自動退');
    expect(text('end-many-meals')).toContain('取消 3 份 1/15（五）之後的餐');
  });

  // 按鈕只標 aria-disabled、按得下去，擋重複送出只靠 send() 開頭那句
  it('送出還沒回來前再按：只送一次；失敗之後可以再送', () => {
    for (const [data, method] of [
      [base, 'end'],
      [many, 'batchEnd'],
    ] as const) {
      TestBed.resetTestingModule();
      const { submit, ...calls } = setup(data);
      const pending = [new Subject<{ data: object }>(), new Subject<{ data: object }>()];
      // 有人訂閱才會真的發出請求，所以數訂閱、不數方法被叫幾次
      let sent = 0;
      calls[method].mockReturnValue(defer(() => pending[sent++]!));
      submit();
      submit();
      expect(sent).toBe(1);
      pending[0]!.error({ error: { error: '有人正在處理' } });
      submit();
      expect(sent).toBe(2);
    }
  });

  it('多班：送出全部班級 id，成功提示後關窗；失敗留在視窗寫原因', () => {
    const ok = setup(many);
    ok.submit();
    expect(ok.batchEnd).toHaveBeenCalledWith(['k1', 'k2'], []);
    expect(ok.end).not.toHaveBeenCalled();
    expect(ok.add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已停用 2 個班' }));
    expect(ok.close).toHaveBeenCalledWith({ mode: 'end' });

    TestBed.resetTestingModule();
    const bad = setup(many, true);
    bad.submit();
    expect(bad.close).not.toHaveBeenCalled();
    expect(bad.text('class-end-error')).toBe('沒有處理：有人正在處理這幾班，請稍後再試');
  });

  it('多班：還沒排的課、漏排的日子、試聽、申請寫在那一班底下；沒什麼要處理就不寫', () => {
    const [a, b] = many.classes as [(typeof many.classes)[0], (typeof many.classes)[0]];
    const busy = {
      ...b,
      sessionCount: 0,
      unscheduledCount: 5,
      missedDates: ['2027-01-12'],
      trials: [{ requestId: 't1', name: '陳小安', dates: ['2027-01-20'] }],
      requestCount: 2,
    };
    const { el, text, submit, add } = setup({
      ...many,
      classes: [{ ...a, sessionCount: 0 }, busy],
    });
    const rows = [...el.querySelectorAll('[data-testid="end-many-class"]')].map((r) =>
      r.textContent!.replace(/\s+/g, ' ').trim(),
    );
    for (const line of ['還沒排', '試聽', '申請']) expect(rows[0]).not.toContain(line);
    expect(rows[1]).toContain('5 堂還沒排、也不上了');
    expect(rows[1]).not.toContain('另外 5 堂');
    expect(rows[1]).toContain('1/12（二）照上課時段有課，但還沒排');
    expect(rows[1]).toContain('陳小安 1/20（三）');
    expect(rows[1]).toContain(
      '還有 2 筆報名申請沒處理，不用先處理也能停用。停用後不能核准進這個班，申請會留在「公開申請」',
    );
    expect(text('end-many-missed')).toContain('產生課堂');
    expect(text('end-many-to-handle')).toBe(
      '試聽不會自動改期、申請不會自動取消，請到「公開申請」處理。',
    );
    // 沒有課要取消、但有還沒排的課不上了：家長一樣會收到通知
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent).toContain(
      '並通知其中 1 個班的家長',
    );
    submit();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '都處理完了，已通知 1 個班的家長' }),
    );

    TestBed.resetTestingModule();
    const quiet = setup(many);
    expect(quiet.text('end-many-missed')).toBeUndefined();
    expect(quiet.text('end-many-to-handle')).toBeUndefined();
    expect(quiet.text('end-today-meals')).toBeUndefined();
  });

  it('多班：今天的餐預設不勾，勾了的一起送出', () => {
    const { el, batchEnd, submit } = setup({
      ...many,
      todayMeals: [
        { mealId: 'm1', name: '王子睿' },
        { mealId: 'm2', name: '李品妍' },
      ],
    });
    const boxes = [
      ...el.querySelectorAll<HTMLInputElement>('[data-testid="end-today-meals"] input'),
    ];
    expect(boxes.map((x) => x.checked)).toEqual([false, false]);
    boxes[1]!.click();
    submit();
    expect(batchEnd).toHaveBeenCalledWith(['k1', 'k2'], ['m2']);
  });

  it('多班：別校還有課的餐預設都勾，跟今天的餐一起送；取消勾選的留著（#3468）', () => {
    const { el, text, batchEnd, submit } = setup({
      ...many,
      meals: [],
      todayMeals: [{ mealId: 't1', name: '王子睿' }],
      elsewhereMeals: [
        {
          mealId: 'm1',
          name: '王子睿',
          date: '2027-01-18',
          campusName: '本校',
          campusNames: ['中山校'],
        },
        {
          mealId: 'm2',
          name: '李品妍',
          date: '2027-01-20',
          campusName: '大安校',
          campusNames: ['中山校'],
        },
      ],
    });
    expect(text('end-elsewhere-meals')).toMatch(/李品妍 1\/20（三）\s*大安校沒課了，中山校還有課/);
    expect(text('end-many-meals')).toBeUndefined();
    const boxes = [
      ...el.querySelectorAll<HTMLInputElement>('[data-testid="end-elsewhere-meals"] input'),
    ];
    expect(boxes.map((x) => x.checked)).toEqual([true, true]);
    boxes[0]!.click();
    el.querySelector<HTMLInputElement>('[data-testid="end-today-meals"] input')!.click();
    submit();
    expect(batchEnd).toHaveBeenCalledWith(['k1', 'k2'], ['m2', 't1']);
  });

  it('多班：來試聽的人的便當一起送；只取消他們的，不說已通知家長（#3765）', () => {
    const quiet = many.classes.map((c) => ({ ...c, sessionCount: 0, unscheduledCount: 0 }));
    const { text, submit, batchEnd, add } = setup({
      ...many,
      classes: quiet,
      meals: [],
      trialMeals,
    });
    expect(text('end-many-meals')).toBeUndefined();
    submit();
    expect(batchEnd).toHaveBeenCalledWith(['k1', 'k2'], ['m1']);
    expect(add.mock.calls[0]![0].detail).toBe('都處理完了');
  });

  it('多班：沒有 manage_finance 的人只看到幾位有已繳的錢，沒有姓名與金額', () => {
    const { text } = setup({
      ...many,
      classes: many.classes.map((c) => ({ ...c, paidAfter: [] })),
    });
    expect(text('end-many-class')).toContain('2 位有已繳的錢或剩堂');
    expect(text('end-many-classes')).not.toContain('剩堂的學生');
    expect(text('end-many-classes')).not.toContain('王子睿');
    expect(text('end-many-classes')).not.toContain('元');
  });

  it('多班：早就結束的班結束日不動、首句分開寫；沒有課要取消就不寫通知家長', () => {
    const [a, b] = many.classes as [(typeof many.classes)[0], (typeof many.classes)[0]];
    const past = { ...b, endDate: '2026-11-26' };
    const some = setup({ ...many, classes: [a, past] });
    const lead = (el: Element) => el.querySelector('[data-part="dialog-lead"]')!.textContent;
    expect(lead(some.el)).toBe(
      '停用後還在上的 1 個班今天 1/15（五）就結束，另外 1 個早就結束了。確認後一次處理下面幾件事，並通知這些班的家長。',
    );
    const rows = [...some.el.querySelectorAll('[data-testid="end-many-class"]')];
    expect(rows[0]!.textContent).not.toContain('結束日不動');
    expect(rows[1]!.textContent).toContain('2026/11/26（四）已經結束，結束日不動');

    TestBed.resetTestingModule();
    const all = setup({
      ...many,
      classes: [a, b].map((x) => ({ ...x, endDate: '2026-11-26', sessionCount: 0 })),
      meals: [],
    });
    expect(lead(all.el)).toBe('這 2 個班都已經結束，停用後不再開。確認後一次處理下面幾件事。');
    all.submit();
    expect(all.add).toHaveBeenCalledWith(expect.objectContaining({ detail: '都處理完了' }));
  });

  // 班數跟 announceClassEnd 整班通知的條件同一個：有課取消，或還沒排的課不上了（#3549）
  it('多班：通知家長寫幾個班——三種班各一個，只數會通知整班的兩個', () => {
    const [a, b] = many.classes as [(typeof many.classes)[0], (typeof many.classes)[0]];
    const t = setup({
      ...many,
      classes: [
        a,
        { ...b, sessionCount: 0, unscheduledCount: 5 },
        { ...b, classId: 'k3', sessionCount: 0, unscheduledCount: 0 },
      ],
    });
    expect(t.el.querySelector('[data-part="dialog-lead"]')!.textContent).toBe(
      '停用後這 3 個班今天 1/15（五）就結束。確認後一次處理下面幾件事，並通知其中 2 個班的家長（下面有標）；其他班沒有課要取消，有取消餐的才通知那位家長。',
    );
    // 是哪兩班：標在那一班底下（#3576）
    const told = (el: Element) =>
      [...el.querySelectorAll('[data-testid="end-many-class"]')].map((r) => {
        const line = r.textContent!;
        return line.includes('不會通知') ? '不會' : line.includes('會通知') ? '會' : null;
      });
    expect(told(t.el)).toEqual(['會', '會', '不會']);
    expect(t.el.querySelectorAll('[data-testid="end-many-class"]')[2]!.textContent).toContain(
      '不會通知這班的家長（有取消餐的那位除外），需要的話請自己聯絡',
    );
    t.submit();
    expect(t.add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '都處理完了，已通知 2 個班的家長' }),
    );

    // 每班都會通知，首句說完了，不逐班標
    TestBed.resetTestingModule();
    expect(told(setup({ ...many, classes: [a, { ...b, sessionCount: 3 }] }).el)).toEqual([
      null,
      null,
    ]);
  });

  it('多班：都沒有課要取消、只取消餐，也寫會通知（#3549）；勾選的餐一個都沒取消，完成後不說通知了', () => {
    const quiet = many.classes.map((c) => ({ ...c, sessionCount: 0 }));
    const lead = (el: Element) => el.querySelector('[data-part="dialog-lead"]')!.textContent;
    const auto = setup({ ...many, classes: quiet });
    expect(lead(auto.el)).toBe(
      '停用後這 2 個班今天 1/15（五）就結束。確認後一次處理下面幾件事，有取消餐的會通知那位家長。',
    );
    auto.submit();
    expect(auto.add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '都處理完了，已通知取消餐的家長' }),
    );

    for (const pick of [false, true]) {
      TestBed.resetTestingModule();
      const t = setup({
        ...many,
        classes: quiet,
        meals: [],
        todayMeals: [{ mealId: 't1', name: '王子睿' }],
      });
      expect(lead(t.el)).toContain('有取消餐的會通知那位家長');
      if (pick)
        t.el.querySelector<HTMLInputElement>('[data-testid="end-today-meals"] input')!.click();
      t.submit();
      expect(t.add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: pick ? '都處理完了，已通知取消餐的家長' : '都處理完了' }),
      );
    }
  });

  it('多班：沒有人繳之後的錢、沒有餐，寫「沒有」；刪除被擋時首句先寫為什麼不能刪', () => {
    const { el, text } = setup({
      ...many,
      note: '「A」已經有帳單，不能刪除，可以改成停用。',
      classes: many.classes.map((c) => ({ ...c, paidAfter: [], paidAfterCount: 0 })),
      meals: [],
    });
    expect(text('end-many-paid')).toBe('沒有人繳了 1/15（五）之後的學費或餐費');
    expect(text('end-many-meals')).toBe('沒有要取消的餐');
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent).toMatch(
      /^「A」已經有帳單，不能刪除，可以改成停用。停用後這 2 個班今天/,
    );
  });
});
