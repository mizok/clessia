import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ParentRequestsService } from '@core/parent-requests.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { TrialRemoveDialogComponent } from './trial-remove-dialog.component';

const lunch = (mealId: string, date: string) => ({
  mealId,
  studentName: '小美',
  date,
  today: false,
  trialOnly: true,
  campusName: '大安校',
  elsewhere: [],
});
const plan = (...cancellable: ReturnType<typeof lunch>[]) => ({
  cancellable,
  billed: [],
  restorable: [],
});

function setup(status: 'cancelled' | 'pending' = 'cancelled') {
  const close = vi.fn();
  const api = {
    setTrialStatus: vi.fn().mockReturnValue(of({ enrolled: false })),
    previewTrialStatus: vi.fn(),
  };
  TestBed.configureTestingModule({
    providers: [
      { provide: DynamicDialogRef, useValue: { close } },
      {
        provide: DynamicDialogConfig,
        useValue: {
          data: {
            request: { id: 't1', student: { name: '小美' } },
            status,
            meals: plan(lunch('m1', '2027-01-08')),
          },
        },
      },
      { provide: ParentRequestsService, useValue: api },
      { provide: AuthService, useValue: { hasPermission: () => true } },
      { provide: ReferenceDataService, useValue: { campuses: signal([]) } },
    ],
  });
  const fixture = TestBed.createComponent(TrialRemoveDialogComponent);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const submit = () => {
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    fixture.detectChanges();
  };
  return { fixture, el, close, api, submit };
}

describe('TrialRemoveDialogComponent', () => {
  it('取消試聽：問那天的便當，沒勾的也帶出去；做完帶回結果', () => {
    const { el, fixture, api, close, submit } = setup();
    expect(el.querySelector('legend')!.textContent).toBe(
      '小美 1/8 訂了便當。試聽取消以後，便當也要取消嗎？',
    );
    el.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
    fixture.detectChanges();
    submit();
    expect(api.setTrialStatus).toHaveBeenCalledWith('t1', 'cancelled', {
      cancel: [],
      keep: ['m1'],
      restore: [],
      drop: [],
    });
    expect(close).toHaveBeenCalledWith({ enrolled: false });
  });

  it('退回待處理：字跟著換；按「先不要退回」什麼都不送', () => {
    const { el, api, close } = setup('pending');
    expect(el.querySelector('legend')!.textContent).toContain('試聽退回以後');
    expect(el.querySelector('[data-testid="trial-remove-submit"]')!.textContent!.trim()).toBe(
      '退回待處理',
    );
    [...el.querySelectorAll('button')].find((b) => b.textContent!.trim() === '先不要退回')!.click();
    expect(close).toHaveBeenCalledWith();
    expect(api.setTrialStatus).not.toHaveBeenCalled();
  });

  it('送出時便當變了：不關，重查、說試聽還沒有取消，再按一次照新名單送', () => {
    const { el, api, close, submit } = setup();
    api.setTrialStatus.mockReturnValueOnce(
      throwError(() => ({ status: 409, error: { code: 'MEALS_CHANGED' } })),
    );
    api.previewTrialStatus.mockReturnValue(of({ meals: plan(lunch('m2', '2027-01-09')) }));
    submit();
    expect(close).not.toHaveBeenCalled();
    expect(api.previewTrialStatus).toHaveBeenCalledWith('t1', 'cancelled');
    expect(el.textContent).toContain('試聽還沒有取消');
    submit();
    expect(api.setTrialStatus.mock.calls[1]![2]).toMatchObject({ cancel: ['m2'] });
    expect(close).toHaveBeenCalled();
  });

  it('被擋下：不關，寫伺服器的原因', () => {
    const { el, api, close, submit } = setup();
    api.setTrialStatus.mockReturnValueOnce(
      throwError(() => ({ status: 409, error: { error: '這張試聽單收過錢' } })),
    );
    submit();
    expect(close).not.toHaveBeenCalled();
    expect(el.querySelector('[role="alert"]')!.textContent).toContain('這張試聽單收過錢');
  });
});
