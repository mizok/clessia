import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError, type Observable } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';

import { SessionsService, type Session, type SessionDeleteCheck } from '@core/sessions.service';
import { SessionDeleteDialogComponent } from './session-delete-dialog.component';

const session = { id: 's1', className: '國二數學' } as Session;
const base: SessionDeleteCheck = {
  sessionId: 's1',
  className: '國二數學',
  sessionDate: '2027-03-11',
  startTime: '19:00',
  endTime: '21:00',
  cancelled: false,
  blocks: [],
  billedCount: 0,
  mealStudents: [],
  undecided: 0,
};

describe('SessionDeleteDialogComponent（#3481）', () => {
  function setup(
    check: Partial<SessionDeleteCheck> = {},
    del: () => Observable<unknown> = () => of({ success: true }),
  ) {
    const close = vi.fn();
    const deleteSession = vi.fn(del);
    TestBed.configureTestingModule({
      imports: [SessionDeleteDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close } },
        { provide: DynamicDialogConfig, useValue: { data: { session } } },
        {
          provide: SessionsService,
          useValue: { deleteCheck: vi.fn(() => of({ ...base, ...check })), deleteSession },
        },
      ],
    });
    const fixture = TestBed.createComponent(SessionDeleteDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const text = (sel: string) => el.querySelector(sel)?.textContent?.replace(/\s+/g, ' ').trim();
    const items = (sel: string) =>
      [...el.querySelectorAll(`${sel} li`)].map((li) => li.textContent!.trim());
    return { fixture, el, text, items, close, deleteSession };
  }

  it('能刪：寫不通知、怎麼加回來；按「刪除這堂」送出並帶回 refresh', () => {
    const t = setup();
    expect(t.text('[data-testid="del-lead"]')).toBe('國二數學 3/11 19:00–21:00');
    expect(t.items('[data-testid="del-notes"]')).toEqual([
      '這堂會從課表拿掉，像沒排過一樣。',
      '刪掉不會通知家長和學生。',
      '要加回來，到這個班的「產生課堂」勾那一天。',
    ]);
    t.el.querySelector<HTMLButtonElement>('[data-testid="del-submit"]')!.click();
    expect(t.deleteSession).toHaveBeenCalledWith('s1');
    expect(t.close).toHaveBeenCalledWith({ result: 'refresh', session });
  });

  it('停課的、開過帳、那天有訂餐：每句都寫出來', () => {
    const t = setup({
      cancelled: true,
      undecided: 2,
      billedCount: 3,
      mealStudents: [
        { studentId: 'a', name: '小明' },
        { studentId: 'b', name: '小華' },
      ],
    });
    expect(t.text('[data-testid="del-lead"]')).toContain('（已停課）');
    expect(t.items('[data-testid="del-notes"]')).toEqual([
      '這堂會從課表拿掉，像沒排過一樣。',
      '家長已經收過停課通知，刪掉不會再通知。',
      '還有 2 位沒決定退不退，刪掉後就不會再列出來。',
      '這個月已經開帳 3 位，帳單金額照舊，不會跟著改。',
      '這天有訂餐：小明、小華。訂餐不會跟著取消，要取消請到「餐費」頁。',
      '要加回來，到這個班的「產生課堂」勾那一天。',
    ]);
  });

  it('不能刪：列原因、請改用停課，沒有刪除鈕', () => {
    const t = setup({ blocks: ['taken', 'leave'] });
    expect(t.items('[data-testid="del-blocked"]')).toEqual(['已經點過名', '有人請假']);
    expect(t.text('[data-testid="del-blocked"]')).toContain('請改用「停課」');
    expect(t.el.querySelector('[data-testid="del-submit"]')).toBeNull();
  });

  it('送出時才被擋（剛好有人點名）：改列原因，不關窗', () => {
    const t = setup({}, () =>
      throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { error: '這堂不能刪，請改用停課', code: 'DELETE_BLOCKED', blocks: ['taken'] },
          }),
      ),
    );
    t.el.querySelector<HTMLButtonElement>('[data-testid="del-submit"]')!.click();
    t.fixture.detectChanges();
    expect(t.items('[data-testid="del-blocked"]')).toEqual(['已經點過名']);
    expect(t.close).not.toHaveBeenCalled();
  });
});
