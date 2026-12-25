import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { ClassesService } from '@core/classes.service';
import { ClassEndDialogComponent, type ClassEndDialogData } from './class-end-dialog.component';

/** R29（#3365）：提前結束／停用視窗——寫出會動到什麼，按下去一次處理 */
describe('ClassEndDialogComponent（提前結束）', () => {
  const base: ClassEndDialogData = {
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
    ],
  };

  function setup(data: ClassEndDialogData = base, fail = false) {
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
    expect(text('end-paid-after')).toContain('2 筆已繳 1/15（五）之後的學費或餐費');
    expect(text('end-paid-after')).toContain('2 月學費・已繳 1,500 元');
    expect(text('end-paid-after')).toContain('通知本校有財務權限的人和總管理者');
  });

  it('提前結束：送出帶新的結束日，成功提示後關窗', () => {
    const { submit, end, add, close } = setup();
    submit();
    expect(end).toHaveBeenCalledWith('k1', { endDate: '2027-01-15' });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '班級已提前結束' }));
    expect(close).toHaveBeenCalledWith({ mode: 'end' });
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
    });
    expect(text('end-sessions')).toBe('沒有要取消的課');
    expect(text('end-meals')).toBe('沒有 1/15（五）之後的餐');
    expect(text('end-paid-after')).toBe('沒有人繳了 1/15（五）之後的學費或餐費');
  });
});
