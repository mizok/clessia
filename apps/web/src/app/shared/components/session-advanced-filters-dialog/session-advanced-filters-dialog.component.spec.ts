import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import type { Course } from '@core/courses.service';
import type { Staff } from '@core/staff.service';
import { EMPTY_CONDITIONS } from '@shared/components/session-conditions/session-conditions.component';
import {
  CLEAR_SESSION_FILTERS,
  SessionAdvancedFiltersDialogComponent,
  type SessionAdvancedFiltersDialogData,
} from './session-advanced-filters-dialog.component';

/** 課表頁的「篩選」（12-04 擁有者：一個入口、桌機手機同一支） */
describe('SessionAdvancedFiltersDialogComponent', () => {
  const close = vi.fn();
  const data: SessionAdvancedFiltersDialogData = {
    campusIds: ['ca'],
    courses: [{ id: 'co1', name: '國一數學', campusId: 'ca', subjectId: 'math' } as Course],
    classes: [{ id: 'c1', name: '數學A', courseId: 'co1', campusId: 'ca' }],
    students: [],
    teachers: [
      { id: 't1', displayName: '林老師', campusIds: ['ca'], subjectIds: ['math'] } as Staff,
    ],
    value: { ...EMPTY_CONDITIONS, teacherIds: ['t1'], statuses: ['scheduled'] },
  };

  function setup(
    value: Partial<SessionAdvancedFiltersDialogData['value']> = {},
    extra: Partial<SessionAdvancedFiltersDialogData> = {},
  ) {
    close.mockClear();
    TestBed.configureTestingModule({
      imports: [SessionAdvancedFiltersDialogComponent],
      providers: [
        {
          provide: DynamicDialogConfig,
          useValue: { data: { ...data, ...extra, value: { ...data.value, ...value } } },
        },
        { provide: DynamicDialogRef, useValue: { close } },
      ],
    });
    const fixture = TestBed.createComponent(SessionAdvancedFiltersDialogComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement };
  }

  const click = (el: HTMLElement, label: string) =>
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === label)!.click();

  it('標題「篩選」；沒有「進階」、沒有範圍摘要那塊', () => {
    const { el } = setup();
    expect(el.querySelector('h2')!.textContent!.trim()).toBe('篩選');
    expect(el.textContent).not.toContain('進階');
    expect(el.textContent).not.toContain('目前範圍');
  });

  it('欄位依序：日期區間在最上面，再來班級、老師、課程、學生、課堂狀態（分校在頂欄）', () => {
    const { el } = setup();
    const fields = [...el.querySelectorAll('[data-field]')].map((f) =>
      f.getAttribute('data-field'),
    );
    expect(fields).toEqual(['date', 'class', 'teacher', 'course', 'student', 'status']);
    expect(el.querySelector('[data-field="date"]')!.textContent).toContain(
      '不選就看目前那天／那週',
    );
  });

  it('套用：帶回目前的條件', () => {
    const { el } = setup();
    click(el, '套用');
    expect(close).toHaveBeenCalledWith({
      from: null,
      to: null,
      courseIds: [],
      classIds: [],
      studentIds: [],
      teacherIds: ['t1'],
      statuses: ['scheduled'],
      pendingOnly: false,
    });
  });

  it('清除篩選：有條件才有這顆；按了直接關窗，交給頁面只清條件', () => {
    expect(setup().el.textContent).not.toContain('清除');
    TestBed.resetTestingModule();
    const { el } = setup({}, { canClear: true });
    click(el, '清除篩選');
    expect(close).toHaveBeenCalledExactlyOnceWith(CLEAR_SESSION_FILTERS);
  });

  it('從未點名進來才有「只看還沒點名的課」，預設勾著；取消勾選套用就不帶', () => {
    expect(setup().el.querySelector('[data-testid="pending-only"]')).toBeNull();
    TestBed.resetTestingModule();
    const { el } = setup({}, { pendingOnly: true });
    const box = el.querySelector<HTMLInputElement>('[data-testid="pending-only"] input')!;
    expect(box.checked).toBe(true);
    click(el, '套用');
    expect(close).toHaveBeenLastCalledWith(expect.objectContaining({ pendingOnly: true }));
    box.click();
    click(el, '套用');
    expect(close).toHaveBeenLastCalledWith(expect.objectContaining({ pendingOnly: false }));
  });

  it('有日期區間：套用帶回；只選了起日，迄日＝起日（一天）', () => {
    const { el } = setup({ from: '2026-12-01', to: null });
    click(el, '套用');
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({ from: '2026-12-01', to: '2026-12-01' }),
    );
  });

  it('✕ 關窗不帶結果', () => {
    const { el } = setup();
    el.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    expect(close).toHaveBeenCalledWith();
  });
});
