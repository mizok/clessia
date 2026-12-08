import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import { MealDateDialogComponent } from './meal-date-dialog.component';

describe('MealDateDialogComponent', () => {
  const close = vi.fn();
  const setup = async (markedDates: string[]) => {
    close.mockReset();
    await TestBed.configureTestingModule({
      imports: [MealDateDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data: { date: '2026-10-14', markedDates } } },
      ],
    }).compileComponents();
    const f = TestBed.createComponent(MealDateDialogComponent);
    await f.whenStable();
    f.detectChanges();
    return f;
  };

  it('點月曆上的一天：關窗回 yyyy-MM-dd（不經時區偏移）', async () => {
    const f = await setup([]);
    f.componentInstance['pick'](new Date(2026, 9, 20));
    expect(close).toHaveBeenCalledWith('2026-10-20');
  });

  it('有餐記錄的日子畫小點，其他天沒有', async () => {
    const f = await setup(['2026-10-12', '2026-10-13']);
    const dots = f.nativeElement.querySelectorAll('[data-testid="meal-day-dot"]');
    expect(dots).toHaveLength(2);
  });

  it('取消：關窗不帶值', async () => {
    const f = await setup([]);
    f.componentInstance['cancel']();
    expect(close).toHaveBeenCalledWith();
  });
});
