import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, of, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
import type { Session, SessionMealPlan } from '@core/sessions.service';
import { SessionsActionsService } from '../../services/sessions-actions.service';
import { SessionUncancelDialogComponent } from './session-uncancel-dialog.component';

const session = {
  id: 's1',
  className: '國二英文 B 班',
  sessionDate: '2026-12-01',
  startTime: '19:00',
} as Session;
const meals: SessionMealPlan = {
  cancellable: [],
  billed: [],
  restorable: [
    {
      mealId: 'm1',
      studentName: '小明',
      date: '2026-12-01',
      today: false,
      trialOnly: false,
      campusName: 'A 校',
      classCampusName: 'A 校',
      onLeave: false,
      restoreCampusName: 'A 校',
    },
  ],
};

describe('SessionUncancelDialogComponent', () => {
  function setup(preview: () => Observable<unknown> = () => of({})) {
    const close = vi.fn();
    const previewUncancelSingle = vi.fn(preview);
    const uncancelSingle = vi.fn((..._args: unknown[]): Observable<unknown> =>
      of({ attendanceBackfillFailed: 0 }),
    );
    TestBed.configureTestingModule({
      imports: [SessionUncancelDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: AuthService, useValue: { hasPermission: () => true } },
        { provide: ReferenceDataService, useValue: { campuses: () => [] } },
        { provide: DynamicDialogConfig, useValue: { data: { session } } },
        {
          provide: SessionsActionsService,
          useValue: { previewUncancelSingle, uncancelSingle },
        },
      ],
    });
    const fixture = TestBed.createComponent(SessionUncancelDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const buttons = () => [
      ...el.querySelectorAll<HTMLButtonElement>('.form-dialog__footer button'),
    ];
    const submit = () => {
      buttons()[1]!.click();
      fixture.detectChanges();
    };
    return { fixture, el, close, previewUncancelSingle, uncancelSingle, buttons, submit };
  }

  it('標題、句子、兩顆鈕的字跟原本的確認框一樣', () => {
    const { el, buttons } = setup();
    expect(el.querySelector('h2')!.textContent!.trim()).toBe('恢復上課');
    expect(el.querySelector('[data-part="dialog-lead"]')!.textContent!.trim()).toBe(
      '恢復 國二英文 B 班 12/1 19:00 上課？家長會收到恢復通知。',
    );
    expect(buttons().map((b) => b.textContent!.trim())).toEqual(['不恢復', '恢復上課']);
  });

  it('按「不恢復」：關窗、不送', () => {
    const { buttons, close, uncancelSingle } = setup();
    buttons()[0]!.click();
    expect(close).toHaveBeenCalledWith();
    expect(uncancelSingle).not.toHaveBeenCalled();
  });

  it('列出之前取消的餐，照勾的送，帶結果關窗', () => {
    const { el, submit, close, uncancelSingle } = setup(() => of({ meals }));
    expect(el.textContent).toContain('12/1 有 1 位的餐之前取消了，要訂回嗎？');
    submit();
    expect(uncancelSingle).toHaveBeenCalledWith('s1', {
      cancel: [],
      keep: [],
      restore: ['m1'],
      drop: [],
    });
    expect(close).toHaveBeenCalledWith({ attendanceBackfillFailed: 0 });
  });

  it.each([
    ['還在查', () => NEVER],
    ['查不到', () => throwError(() => ({ status: 0 }))],
  ])('%s：鈕按不下去，直接呼叫送出也不送', (_, preview) => {
    const { fixture, buttons, uncancelSingle } = setup(preview);
    expect(buttons()[1]!.disabled).toBe(true);
    (fixture.componentInstance as unknown as { submit(): void }).submit();
    expect(uncancelSingle).not.toHaveBeenCalled();
  });

  it('送出時名單變了：重查並請他再看，不關窗', () => {
    const { el, submit, close, previewUncancelSingle, uncancelSingle } = setup(() => of({ meals }));
    uncancelSingle.mockReturnValue(
      throwError(() => ({ status: 409, error: { code: 'MEALS_CHANGED' } })),
    );
    submit();
    expect(previewUncancelSingle).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('訂餐剛剛有變動，請再看一次。課還沒有改。');
    expect(close).not.toHaveBeenCalled();
  });

  // #2646 二讀：失敗要帶原因（ui-wording「操作失敗」）
  it.each([
    [{ status: 0, error: null }, '連不上伺服器，恢復上課沒有完成。檢查網路後再試一次。'],
    [{ status: 403, error: { error: 'Forbidden' } }, '你沒有恢復上課的權限，請找有權限的管理員。'],
    [{ status: 409, error: { error: '這堂已經恢復了' } }, '這堂已經恢復了'],
  ])('恢復失敗（%o）：視窗裡寫原因與下一步', (err, detail) => {
    const { el, submit, close, uncancelSingle } = setup();
    uncancelSingle.mockReturnValue(throwError(() => err));
    submit();
    expect(el.textContent).toContain(detail);
    expect(close).not.toHaveBeenCalled();
  });
});
