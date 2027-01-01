import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';

import { EnrollmentsService, type SuspensionPlan } from '@core/enrollments.service';
import { SuspendDialogComponent } from './suspend-dialog.component';

const PLAN: SuspensionPlan = { today: '2026-12-25', unpaid: 0, mealsAfter: [], mealsToday: [] };
const meal = (date: string, invoiceId: string | null = null) => ({
  date,
  unitPrice: 80,
  invoiceId,
});

describe('SuspendDialogComponent（#3403）', () => {
  let fixture: ComponentFixture<SuspendDialogComponent>;
  const plan = vi.fn();
  const suspend = vi.fn();
  const close = vi.fn();

  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => el().textContent!.replace(/\s+/g, ' ');
  const button = (label: string) =>
    [...el().querySelectorAll('button')].find((b) => b.textContent!.trim() === label)!;
  const boxes = () =>
    [...el().querySelectorAll<HTMLInputElement>('input[type=checkbox]')].map((box) => ({
      box,
      label: box.closest('label')!.textContent!.replace(/\s+/g, ' ').trim(),
    }));
  const settle = async () => {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const write = async (value: string) => {
    const input = el().querySelector('textarea')!;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    await settle();
  };
  const open = async (over: Partial<SuspensionPlan> = {}, scheduledWithdrawal: unknown = null) => {
    plan.mockReset().mockReturnValue(of({ data: { ...PLAN, ...over } }));
    suspend.mockReset().mockReturnValue(of({ data: { mealsCancelled: 1 } }));
    close.mockReset();
    TestBed.configureTestingModule({
      imports: [SuspendDialogComponent],
      providers: [
        { provide: EnrollmentsService, useValue: { suspensionPlan: plan, suspend } },
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              enrollment: { id: 'e1', studentName: '小華', className: '數學', scheduledWithdrawal },
            },
          },
        },
      ],
    });
    fixture = TestBed.createComponent(SuspendDialogComponent);
    await settle();
  };

  it('之後的餐預設取消、今天的預設照收；改過的照改過的送', async () => {
    await open({
      mealsAfter: [meal('2026-12-28'), meal('2026-12-29', 'i1')],
      mealsToday: [meal('2026-12-25')],
    });
    expect(boxes().map(({ label, box }) => [label, box.checked])).toEqual([
      ['12/28（一）80 元', true],
      ['12/29（二）80 元', true],
      ['12/25（五）（今天，已經訂了）80 元', false],
    ]);
    expect(text()).toContain('已經繳了的，到帳單記退費');
    expect(text()).toContain(
      '這幾天他在這間分校沒有別的課了。打勾的會取消，恢復上課以後也不會自動訂回來；沒有打勾的會照原本的安排，不取消。',
    );
    expect(button('停權').disabled).toBe(true);
    await write(' 出國 ');
    boxes()[1]!.box.click();
    await settle();
    expect(text()).not.toContain('到帳單記退費');
    button('停權').click();
    expect(suspend).toHaveBeenCalledWith('e1', { reason: '出國', cancelMeals: ['2026-12-28'] });
    expect(close).toHaveBeenCalledWith({ mealsCancelled: 1 });
  });

  it('沒訂餐就沒有餐那兩段；沒欠費、沒預定退班也不寫', async () => {
    await open();
    expect(boxes()).toEqual([]);
    expect(text()).not.toMatch(/的餐|沒繳|退班/);
  });

  it('還有沒繳的、預定退班：先講清楚', async () => {
    await open({ unpaid: 3000 }, { lastDay: '2027-01-31', reason: '搬家' });
    expect(text()).toContain('帳單還有 3,000 元沒繳，停權不會改金額');
    expect(text()).toContain('已經預定上到 1/31，停權後還是那天退班');
  });

  it('視窗開著時訂餐變了（409）：寫原因、換成新的清單，打好的原因留著', async () => {
    await open({ mealsAfter: [meal('2026-12-28')] });
    await write('出國');
    suspend.mockReturnValue(throwError(() => ({ status: 409, error: { message: '訂餐變了' } })));
    plan.mockReturnValue(of({ data: { ...PLAN, mealsAfter: [meal('2026-12-30')] } }));
    button('停權').click();
    await settle();
    expect(text()).toContain('訂餐變了');
    expect(boxes().map((b) => b.label)).toEqual(['12/30（三）80 元']);
    expect(el().querySelector('textarea')!.value).toBe('出國');
    expect(close).not.toHaveBeenCalled();
  });

  it('讀不到訂餐：不能停權，可以再試一次', async () => {
    await open();
    plan.mockReturnValue(throwError(() => ({ status: 0 })));
    (fixture.componentInstance as unknown as { load(): void }).load();
    await settle();
    expect(text()).toContain('沒有讀到訂餐');
    expect(button('停權')).toBeUndefined();
    plan.mockReturnValue(of({ data: PLAN }));
    button('再試一次').click();
    await settle();
    expect(button('停權')).toBeDefined();
  });
});
