import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, of, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SessionsService, type Session, type SessionMealPlan } from '@core/sessions.service';
import { SessionCancelDialogComponent } from './session-cancel-dialog.component';

const session = {
  id: 's1',
  className: '數學A',
  teacherName: '王老師',
  sessionDate: '2026-03-07',
  startTime: '09:00',
  endTime: '11:00',
} as Session;

/** 小明訂了餐（#3479） */
const plan = (...ids: string[]): SessionMealPlan => ({
  cancellable: ids.map((mealId) => ({
    mealId,
    studentName: `學生${mealId}`,
    date: '2026-03-07',
    today: false,
    trialOnly: false,
    campusName: 'A 校',
    classCampusName: 'A 校',
    elsewhere: [],
  })),
  billed: [],
  restorable: [],
});
const CHANGED = {
  status: 409,
  error: { error: '訂餐剛剛有變動，請重新確認', code: 'MEALS_CHANGED' },
};

/** 共用殼（#2290）：停課的 h2、底部鈕、✕ —— 四支課堂動作對話框同一個形狀，這支代表 */
describe('SessionCancelDialogComponent', () => {
  function setup(data: Session = session, preview: () => Observable<unknown> = () => of({})) {
    const close = vi.fn();
    const cancel = vi.fn((..._args: unknown[]): Observable<unknown> => of({}));
    const previewCancel = vi.fn(preview);
    TestBed.configureTestingModule({
      imports: [SessionCancelDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data: { session: data } } },
        { provide: SessionsService, useValue: { cancel, previewCancel } },
        { provide: AuthService, useValue: { hasPermission: () => true } },
        { provide: ReferenceDataService, useValue: { campuses: () => [] } },
      ],
    });
    const fixture = TestBed.createComponent(SessionCancelDialogComponent);
    fixture.detectChanges();
    return { fixture, el: fixture.nativeElement as HTMLElement, close, cancel, previewCancel };
  }

  it('標題「停課」在殼的 h2；確認鈕在底部列，按了送出並帶回 refresh', () => {
    const { el, close, cancel } = setup();

    expect(el.querySelector('h2')?.textContent?.trim()).toBe('停課');
    const submit = el.querySelector<HTMLButtonElement>(
      '.form-dialog__footer [data-testid="op-submit"]',
    );
    expect(submit?.textContent).toContain('確認停課');
    submit!.click();
    // 底部鈕是 type=submit＋form 指回表單，只走 (ngSubmit) 一條路：點一次只送一次
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1', undefined, undefined);
    expect(close).toHaveBeenCalledWith({ result: 'refresh', session });
  });

  it('鈕在 form 外（殼的底部列），仍是這張表單的送出鈕；在欄位按 Enter（隱式送出）只送一次', () => {
    const { el, cancel } = setup();
    const form = el.querySelector('form')!;
    const submit = el.querySelector<HTMLButtonElement>('[data-testid="op-submit"]')!;

    expect(form.contains(submit)).toBe(false);
    expect(submit.form).toBe(form);
    form.requestSubmit(); // 瀏覽器在欄位按 Enter 走的就是這條路
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('✕ 關窗、不送出', () => {
    const { el, close, cancel } = setup();

    el.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    expect(close).toHaveBeenCalledWith();
    expect(cancel).not.toHaveBeenCalled();
  });

  it('#2621 C-08：左鈕是「不停課」；說明指到「恢復上課」；沒有老師時不寫「的  老師」', () => {
    const { el } = setup();
    const text = el.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('數學A 的 王老師 老師停課嗎？');
    expect(text).toContain('之後可以在這堂的 ⋯ 選「恢復上課」');
    expect(text).not.toContain('批次恢復');
    expect([...el.querySelectorAll('button')].some((b) => b.textContent!.trim() === '不停課')).toBe(
      true,
    );
    TestBed.resetTestingModule();
    const noTeacher = setup({ ...session, teacherName: null } as unknown as Session).el;
    expect(noTeacher.textContent!.replace(/\s+/g, ' ')).toContain('要停 數學A 這堂課嗎？');
    expect(noTeacher.textContent).not.toContain('老師停課');
  });

  describe('那天的餐（#3479）', () => {
    const submit = (el: HTMLElement) =>
      el.querySelector<HTMLButtonElement>('[data-testid="op-submit"]')!;

    it('打開就列出來，照勾的送', () => {
      const { el, fixture, cancel, previewCancel } = setup(session, () =>
        of({ meals: plan('m1', 'm2') }),
      );
      expect(previewCancel).toHaveBeenCalledWith('s1');
      [...el.querySelectorAll('label')].find((l) => l.textContent!.includes('學生m2'))!.click();
      fixture.detectChanges();
      submit(el).click();
      expect(cancel).toHaveBeenCalledWith('s1', undefined, {
        cancel: ['m1'],
        keep: ['m2'],
        restore: [],
        drop: [],
      });
    });

    it.each([
      ['還在查', () => NEVER],
      ['查不到', () => throwError(() => ({ status: 0 }))],
    ])('%s：不能送，按 Enter 也不行', (_, preview) => {
      const { el, cancel } = setup(session, preview);
      expect(submit(el).disabled).toBe(true);
      el.querySelector('form')!.requestSubmit();
      expect(cancel).not.toHaveBeenCalled();
    });

    it('查不到按「再試一次」：重查，查到就能送', () => {
      let fail = true;
      const { el, fixture } = setup(session, () =>
        fail ? throwError(() => ({ status: 0 })) : of({ meals: plan('m1') }),
      );
      expect(el.textContent).toContain('連不上伺服器');
      fail = false;
      [...el.querySelectorAll('button')].find((b) => b.textContent!.includes('再試一次'))!.click();
      fixture.detectChanges();
      expect(submit(el).disabled).toBe(false);
      expect(el.textContent).toContain('學生m1');
    });

    it('送出時名單變了：不關窗，重查一次並請他再看', () => {
      const { el, fixture, close, cancel, previewCancel } = setup(session, () =>
        of({ meals: plan('m1') }),
      );
      cancel.mockReturnValue(throwError(() => CHANGED));
      submit(el).click();
      fixture.detectChanges();
      expect(previewCancel).toHaveBeenCalledTimes(2);
      expect(el.textContent).toContain('訂餐剛剛有變動，請再看一次。課還沒有改。');
      expect(submit(el).disabled).toBe(false);
      expect(close).not.toHaveBeenCalled();
    });

    it('別的原因失敗：寫原因，不重查', () => {
      const { el, fixture, cancel, previewCancel } = setup();
      cancel.mockReturnValue(throwError(() => ({ status: 409, error: { error: '已經停課了' } })));
      submit(el).click();
      fixture.detectChanges();
      expect(el.textContent).toContain('已經停課了');
      expect(previewCancel).toHaveBeenCalledTimes(1);
    });
  });
});
