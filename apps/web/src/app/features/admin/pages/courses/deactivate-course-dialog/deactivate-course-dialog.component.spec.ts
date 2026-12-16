import { TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { CoursesService } from '@core/courses.service';
import { DeactivateCourseDialogComponent } from './deactivate-course-dialog.component';

/** #3060：「⋯ → 停用課程」的對話框（停用模式從編輯表單搬來），跟停用班級同款 */
describe('DeactivateCourseDialogComponent', () => {
  function setup(openCount = 0) {
    const close = vi.fn();
    const add = vi.fn();
    const update = vi.fn(() => of({ data: {}, cancelledFutureSessions: 4 }));
    TestBed.configureTestingModule({
      imports: [DeactivateCourseDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { course: { id: 'c1', name: '國中數學' }, openCount } },
        },
        { provide: CoursesService, useValue: { update } },
        { provide: MessageService, useValue: { add } },
      ],
    });
    const fixture = TestBed.createComponent(DeactivateCourseDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const radios = () => [...el.querySelectorAll<HTMLInputElement>('input[type=radio]')];
    const submit = () => {
      el.querySelector<HTMLButtonElement>('[data-testid="deactivate-submit"]')!.click();
      fixture.detectChanges();
    };
    return { el, fixture, close, add, update, radios, submit };
  }

  it('標題「停用「課名」」；有開班中的班時寫明那些班照常上課', () => {
    const { el } = setup(2);
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('停用「國中數學」');
    expect(el.querySelector('[data-part="dialog-lead"]')?.textContent?.trim()).toBe(
      '這門課還有 2 個班開班中。停用課程不會停掉這些班：它們照常上課、照常算需介入，只是這門課不能再開新班。',
    );
  });

  it('兩個選項、預設「僅停用課程」：送出只停用，不停課未來課堂', () => {
    const { radios, update, close, add, submit } = setup();
    expect(radios().map((r) => r.parentElement!.textContent!.trim())).toEqual([
      '僅停用課程',
      '停用並停課未來課堂',
    ]);
    expect(radios()[0]!.checked).toBe(true);
    submit();
    expect(update).toHaveBeenCalledWith('c1', { isActive: false, deactivateMode: 'keep_sessions' });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ detail: '已停用「國中數學」' }));
    expect(close).toHaveBeenCalledWith(true);
  });

  it('選「停用並停課未來課堂」：帶 cancel_future_sessions，toast 寫停了幾堂', () => {
    const { radios, fixture, update, add, submit } = setup();
    radios()[1]!.click();
    fixture.detectChanges();
    submit();
    expect(update).toHaveBeenCalledWith('c1', {
      isActive: false,
      deactivateMode: 'cancel_future_sessions',
    });
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ detail: '「國中數學」已停用，已停課 4 堂未來課堂' }),
    );
  });

  // #3069 二讀 D6：失敗後對話框要能再按、能關掉
  it('停用失敗：「停用失敗」toast，送出與取消都能再按、對話框不關', () => {
    const { el, fixture, update, close, add, submit } = setup();
    update.mockReturnValueOnce(throwError(() => ({ status: 500 })) as any);
    submit();
    fixture.detectChanges();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'error', summary: '停用失敗' }),
    );
    expect(close).not.toHaveBeenCalled();
    const buttons = [...el.querySelectorAll<HTMLButtonElement>('button')].filter((b) =>
      ['取消', '停用課程'].includes(b.textContent!.trim()),
    );
    expect(buttons.map((b) => b.textContent!.trim())).toEqual(['取消', '停用課程']);
    expect(buttons.every((b) => !b.disabled)).toBe(true);
  });
});
