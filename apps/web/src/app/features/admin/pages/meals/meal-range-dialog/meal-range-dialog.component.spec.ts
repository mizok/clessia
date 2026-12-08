import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of } from 'rxjs';
import { vi } from 'vitest';

import { StudentsService } from '@core/students.service';
import { MealRangeDialogComponent } from './meal-range-dialog.component';

describe('MealRangeDialogComponent', () => {
  const close = vi.fn();
  const list = vi.fn((_p?: unknown) => of({ data: [{ id: 's9', name: '王小美' }] }));
  const setup = async () => {
    close.mockReset();
    await TestBed.configureTestingModule({
      imports: [MealRangeDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: StudentsService, useValue: { list } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              dateFrom: '2026-09-30',
              dateTo: '2026-10-05',
              student: { id: 's7', name: '陳小明' },
              defaults: { dateFrom: '2026-10-01', dateTo: '2026-10-14' },
            },
          },
        },
      ],
    }).compileComponents();
    const f = TestBed.createComponent(MealRangeDialogComponent);
    await f.whenStable();
    f.detectChanges();
    return f;
  };

  it('查詢：帶回目前的起訖與學生', async () => {
    const f = await setup();
    f.componentInstance['go']();
    expect(close).toHaveBeenCalledWith({
      dateFrom: '2026-09-30',
      dateTo: '2026-10-05',
      student: { id: 's7', name: '陳小明' },
    });
  });

  it('學生欄只打了字、沒選中任何人：帶回 student: null（全部學生），不是那串字', async () => {
    const f = await setup();
    f.componentInstance['student'].set('王');
    f.componentInstance['go']();
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ student: null }));
  });

  it('清除：帶回預設區間、全部學生', async () => {
    const f = await setup();
    (f.nativeElement.querySelector('[data-testid="range-clear"]') as HTMLButtonElement).click();
    expect(close).toHaveBeenCalledWith({
      dateFrom: '2026-10-01',
      dateTo: '2026-10-14',
      student: null,
    });
  });

  it('只點了區間第一下（迄日沒選）：查詢不能按、也不關窗', async () => {
    const f = await setup();
    f.componentInstance['range'].set([new Date(2026, 9, 1), null]);
    f.detectChanges();
    expect(f.componentInstance['ready']()).toBe(false);
    f.componentInstance['go']();
    expect(close).not.toHaveBeenCalled();
  });

  it('打字查學生：走學生搜尋；空字串清掉建議', async () => {
    const f = await setup();
    f.componentInstance['onQuery']('王');
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ search: '王' }));
    expect(f.componentInstance['suggestions']()).toHaveLength(1);
    f.componentInstance['onQuery']('  ');
    expect(f.componentInstance['suggestions']()).toEqual([]);
  });

  it('學生篩選欄有可及名稱', async () => {
    const f = await setup();
    const { accessibleName, studentInput } =
      await import('../../../../../../testing/accessible-name');
    expect(accessibleName(studentInput(f.nativeElement))).toBe('篩選學生');
  });
});
