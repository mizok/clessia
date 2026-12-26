import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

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
    ending: [
      { enrollmentId: 'e1', name: '王子睿' },
      { enrollmentId: 'e2', name: '李品妍' },
    ],
    meals: [{ enrollmentId: 'e1', name: '王子睿', count: 3 }],
    paidAfter: [
      { enrollmentId: 'e1', name: '王子睿', label: '2 月學費', paid: 1500 },
      { enrollmentId: 'e1', name: '王子睿', label: '1 月餐費', paid: 240 },
      { enrollmentId: 'e2', name: '李品妍', label: '還剩 9 堂', paid: null },
    ],
    paidAfterCount: 2,
  };

  function setup(data: ClassEndDialogData = base, fail = false) {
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
    // 餐不分分校
    expect(text('end-meals')).toContain('這幾天沒有別的課了');
    expect(text('end-meals')).not.toContain('本校');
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
        endingCount: 1,
        paidAfter: [],
        paidAfterCount: 0,
      },
    ],
    meals: [{ studentId: 's1', name: '王子睿', count: 3 }],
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
    expect(rows[0]).toContain('2 月學費・已繳 1,500 元');
    expect(rows[0]).toContain('還剩 9 堂');
    expect(rows[0]).not.toContain('還剩 9 堂・');
    expect(rows[1]).not.toContain('已繳');
    expect(text('end-many-paid')).toContain('2 筆報名有已繳的錢或剩堂，不會自動退');
    expect(text('end-many-meals')).toContain('取消 3 份 1/15（五）之後的餐');
  });

  it('多班：送出全部班級 id，成功提示後關窗；失敗留在視窗寫原因', () => {
    const ok = setup(many);
    ok.submit();
    expect(ok.batchEnd).toHaveBeenCalledWith(['k1', 'k2']);
    expect(ok.end).not.toHaveBeenCalled();
    expect(ok.add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已停用 2 個班' }));
    expect(ok.close).toHaveBeenCalledWith({ mode: 'end' });

    TestBed.resetTestingModule();
    const bad = setup(many, true);
    bad.submit();
    expect(bad.close).not.toHaveBeenCalled();
    expect(bad.text('class-end-error')).toBe('沒有處理：有人正在處理這幾班，請稍後再試');
  });

  it('多班：沒有 manage_finance 的人只看到幾位有已繳的錢，沒有姓名與金額', () => {
    const { text } = setup({
      ...many,
      classes: many.classes.map((c) => ({ ...c, paidAfter: [] })),
    });
    expect(text('end-many-class')).toContain('2 位有已繳的錢');
    expect(text('end-many-classes')).not.toContain('王子睿');
    expect(text('end-many-classes')).not.toContain('元');
  });

  it('多班：早就結束的班結束日不動、首句分開寫；沒有課要取消就不寫通知家長', () => {
    const [a, b] = many.classes as [(typeof many.classes)[0], (typeof many.classes)[0]];
    const past = { ...b, endDate: '2026-11-26' };
    const some = setup({ ...many, classes: [a, past] });
    const lead = (el: Element) => el.querySelector('[data-part="dialog-lead"]')!.textContent;
    expect(lead(some.el)).toBe(
      '停用後還在上的 1 個班今天 1/15（五）就結束，另外 1 個早就結束了。確認後一次處理下面幾件事，並通知取消課的家長。',
    );
    const rows = [...some.el.querySelectorAll('[data-testid="end-many-class"]')];
    expect(rows[0]!.textContent).not.toContain('結束日不動');
    expect(rows[1]!.textContent).toContain('2026/11/26（四）已經結束，結束日不動');

    TestBed.resetTestingModule();
    const all = setup({
      ...many,
      classes: [a, b].map((x) => ({ ...x, endDate: '2026-11-26', sessionCount: 0 })),
    });
    expect(lead(all.el)).toBe('這 2 個班都已經結束，停用後不再開。確認後一次處理下面幾件事。');
    all.submit();
    expect(all.add).toHaveBeenCalledWith(expect.objectContaining({ detail: '都處理完了' }));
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
