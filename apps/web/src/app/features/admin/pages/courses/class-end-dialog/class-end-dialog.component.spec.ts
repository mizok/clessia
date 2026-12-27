import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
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
    TestBed.configureTestingModule({
      imports: [ClassEndDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data } },
        { provide: ClassesService, useValue: { end } },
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
    return { el, close, add, end, text, submit };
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
    expect(text('end-meals')).toContain('這幾天沒有別的課了');
    expect(text('end-paid-after')).toContain('通知本校有財務權限的人和總管理者');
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

  it('沒有課被取消：首句與成功提示都不寫通知家長（計畫席 12-26 裁 C①）', () => {
    const { el, submit, add } = setup({ ...base, sessions: { count: 0, first: null, last: null } });
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent).not.toContain('通知');
    submit();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '「國二數學 A 班」已處理完' }),
    );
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
    expect(text('end-paid-after')).toContain('2 位有已繳的錢，會通知財務');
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
        { mealId: 'm1', name: '王子睿', date: '2027-01-18', campusNames: ['中山校'] },
        { mealId: 'm2', name: '李品妍', date: '2027-01-20', campusNames: ['中山校', '大安校'] },
      ],
    });
    expect(text('end-elsewhere-meals')).toContain(
      '2 份餐那天本校沒課了，別校還有課，要取消哪幾份？',
    );
    expect(text('end-elsewhere-meals')).toMatch(/王子睿 1\/18（一）\s*中山校還有課/);
    expect(text('end-elsewhere-meals')).toContain('中山校、大安校還有課');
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
});
