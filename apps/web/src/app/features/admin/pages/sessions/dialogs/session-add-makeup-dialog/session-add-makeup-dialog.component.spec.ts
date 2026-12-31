import { format } from 'date-fns';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { type Session, SessionsService } from '@core/sessions.service';
import { SessionAddMakeupDialogComponent } from './session-add-makeup-dialog.component';

/**
 * #1314 S7：停課那堂「加開補課」。一支 POST /sessions 把課、連結、名單一次寫完（#3471）。
 */
describe('SessionAddMakeupDialogComponent（#1314 S7）', () => {
  const cancelled = {
    id: 'cancelled-1',
    classId: 'class-1',
    className: '數學 A',
    sessionDate: '2026-10-02',
    startTime: '18:00',
    endTime: '19:30',
    teacherId: 'teacher-1',
    teacherName: '王老師',
    status: 'cancelled',
  } as unknown as Session;

  const kid = (studentId: string, name: string, checked: boolean) => ({
    studentId,
    name,
    checked,
    attended: false,
    onLeave: false,
    notes: [],
    sessionsLeft: null,
    meal: null,
    refundTwice: false,
  });

  function setup(over: { create?: unknown; roster?: unknown } = {}) {
    const sessions = {
      create: vi.fn(() => over.create ?? of({ data: { id: 'new-1' } })),
      listMakeupAttendees: vi.fn(
        () =>
          over.roster ??
          of({
            data: [kid('hua', '小華', true), kid('ming', '小明', false)],
          }),
      ),
    };
    const ref = { close: vi.fn() };
    TestBed.configureTestingModule({
      imports: [SessionAddMakeupDialogComponent],
      providers: [
        { provide: SessionsService, useValue: sessions },
        { provide: DynamicDialogRef, useValue: ref },
        { provide: DynamicDialogConfig, useValue: { data: { session: cancelled } } },
      ],
    });
    const fixture = TestBed.createComponent(SessionAddMakeupDialogComponent);
    fixture.detectChanges();
    const c = fixture.componentInstance as unknown as {
      form: { patchValue: (v: Record<string, unknown>) => void };
      submit: () => Promise<void>;
      submitError: () => string | null;
      isSubmitting: () => boolean;
    };
    c.form.patchValue({ date: new Date(2026, 9, 9) });
    fixture.detectChanges();
    return { fixture, c, sessions, ref };
  }

  // R34（#3371）：台北 4/15 00:30，UTC 還是 4/14
  it('台灣剛跨日：最早能選的是台灣的今天，不是裝置的昨天', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-04-14T16:30:00Z'));
      const { minDate } = setup().fixture.componentInstance as unknown as { minDate: Date };
      expect(format(minDate, 'yyyy-MM-dd')).toBe('2026-04-15');
    } finally {
      vi.useRealTimers();
    }
  });

  it('寫出補的是哪堂；時段、老師、原因預設沿用停課那堂', () => {
    const { fixture } = setup();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="add-makeup-target"]')?.textContent).toContain(
      '補 10/2 18:00 數學 A 的停課',
    );
    expect(el.textContent).toContain('由原老師上（王老師）');
  });

  it('送出：同班加開（原時段、原老師）、補這堂、排預設的學生；關窗回日期', async () => {
    const { c, sessions, ref } = setup();
    await c.submit();
    expect(sessions.create).toHaveBeenCalledWith({
      classId: 'class-1',
      sessionDate: '2026-10-09',
      startTime: '18:00',
      endTime: '19:30',
      teacherId: 'teacher-1',
      reason: '補 10/2 停課',
      makeupForSessionId: 'cancelled-1',
      attendeeIds: ['hua'],
    });
    expect(ref.close).toHaveBeenCalledWith({ date: '2026-10-09' });
  });

  it('不勾原老師：teacherId 送 null（未指派）', async () => {
    const { c, sessions } = setup();
    c.form.patchValue({ keepTeacher: false });
    await c.submit();
    expect(sessions.create).toHaveBeenCalledWith(expect.objectContaining({ teacherId: null }));
  });

  it('加開失敗（撞堂 409）：錯誤留在對話框、名單重讀、不關窗', async () => {
    const { c, sessions, ref } = setup({
      create: throwError(
        () =>
          new HttpErrorResponse({
            status: 409,
            error: { error: '同班級於此時段已有課堂', code: 'CLASS_CONFLICT' },
          }),
      ),
    });
    sessions.listMakeupAttendees.mockClear();
    await c.submit();
    expect(c.submitError()).toBe('同班級於此時段已有課堂');
    expect(sessions.listMakeupAttendees).toHaveBeenCalledTimes(1);
    expect(ref.close).not.toHaveBeenCalled();
    expect(c.isSubmitting()).toBe(false);
  });

  describe('勾誰要來（#3471）', () => {
    const all = (f: { nativeElement: unknown }, sel: string) => [
      ...(f.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(sel),
    ];
    const button = (f: { nativeElement: unknown }) =>
      all(f, '[data-testid="op-submit"]')[0] as HTMLButtonElement;

    it('改勾之後改時間重讀，改過的留著；送改過的那份', async () => {
      const { fixture, c, sessions } = setup();
      expect(sessions.listMakeupAttendees).toHaveBeenLastCalledWith('cancelled-1', {
        date: '2026-10-09',
        startTime: '18:00',
        endTime: '19:30',
      });
      const boxes = all(fixture, '[data-testid="roster-person"] input');
      boxes[0]!.click();
      boxes[1]!.click();
      c.form.patchValue({ end: new Date(2026, 0, 1, 20, 0) });
      fixture.detectChanges();
      expect(sessions.listMakeupAttendees).toHaveBeenLastCalledWith(
        'cancelled-1',
        expect.objectContaining({ endTime: '20:00' }),
      );
      await c.submit();
      expect(sessions.create).toHaveBeenCalledWith(
        expect.objectContaining({ attendeeIds: ['ming'] }),
      );
    });

    it('改時間重讀還沒回來：不能拿舊的名單送出', async () => {
      const { fixture, c, sessions } = setup();
      expect(button(fixture).disabled).toBe(false);
      sessions.listMakeupAttendees.mockReturnValue(new Subject());
      c.form.patchValue({ end: new Date(2026, 0, 1, 20, 0) });
      fixture.detectChanges();
      expect(button(fixture).disabled).toBe(true);
      await c.submit();
      expect(sessions.create).not.toHaveBeenCalled();
    });

    // 新加的一堂，沒勾的人沒聽過，不會收到「不用來」
    it('只寫勾的會收到補課通知', () => {
      expect(
        all(setup().fixture, '[data-testid="roster-effects"] li').map((x) => x.textContent!.trim()),
      ).toEqual(['勾的 1 位，家長會收到補課通知。']);
    });

    it.each([
      ['讀不到', throwError(() => new Error('x')), '讀不到可以排哪些學生，請關閉後重試。'],
      ['沒有人可以排', of({ data: [] }), '這堂補課沒有學生可以排。'],
      ['還在讀', new Subject(), undefined],
    ])('%s：說明原因、不能送出', async (_label, roster, text) => {
      const { fixture, c, sessions } = setup({ roster });
      expect(all(fixture, '[data-testid="roster-problem"]')[0]?.textContent?.trim()).toBe(text);
      expect(button(fixture).disabled).toBe(true);
      await c.submit();
      expect(sessions.create).not.toHaveBeenCalled();
    });
  });

  it('按一下送出只走 form 的 submit 一次；送出中再送一次表單，create 仍只打一次', async () => {
    const pending = new Subject<{ data: { id: string } }>();
    const { fixture, c, sessions } = setup({ create: pending });
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    // 鈕另外綁 click 的話 submit 會被叫兩次（API 被守門擋成一次，看不出來）
    const submit = vi.spyOn(c, 'submit');
    el.querySelector<HTMLButtonElement>('[data-testid="op-submit"]')!.click();
    expect(submit).toHaveBeenCalledTimes(1);
    // 送出中（create 還沒回來）：Enter 之類的再送一次表單
    el.querySelector('form')!.dispatchEvent(new Event('submit'));
    expect(submit).toHaveBeenCalledTimes(2);
    expect(sessions.create).toHaveBeenCalledTimes(1);
  });

  it('結束早於開始：不送', async () => {
    const { c, sessions } = setup();
    c.form.patchValue({ end: new Date(2026, 0, 1, 17, 0) });
    await c.submit();
    expect(c.submitError()).toBe('開始時間需早於結束時間');
    expect(sessions.create).not.toHaveBeenCalled();
  });
});
