import { format } from 'date-fns';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, of, Subject, throwError, type Observable } from 'rxjs';
import { vi } from 'vitest';

import { AuthService } from '@core/auth.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { SystemClockService } from '@core/system-clock.service';
import { SessionsService, type SessionMealPlan } from '@core/sessions.service';
import { SessionRescheduleDialogComponent } from './session-reschedule-dialog.component';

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

describe('SessionRescheduleDialogComponent', () => {
  let fixture: ComponentFixture<SessionRescheduleDialogComponent>;
  let component: SessionRescheduleDialogComponent;
  const confirmClosed = { current: new Subject<boolean | undefined>() };
  const open = vi.fn((_component: unknown, _config: { data: { message: string } }) => ({
    onClose: confirmClosed.current,
  }));
  const sessionsServiceMock = {
    list: vi.fn(() =>
      of({
        data: [
          {
            id: 'session-campus',
            classId: 'class-2',
            className: '英文 A',
            courseId: 'course-2',
            courseName: '英文 八年級重點進階班',
            campusId: 'campus-1',
            campusName: '示範分校01',
            sessionDate: '2026-03-23',
            startTime: '09:00',
            endTime: '11:00',
            teacherId: 'teacher-2',
            teacherName: '李語涵',
            status: 'scheduled',
            assignmentStatus: 'assigned',
            hasChanges: false,
          },
          {
            id: 'session-teacher',
            classId: 'class-3',
            className: '數學 B',
            courseId: 'course-3',
            courseName: '數學 九年級會考總複習班',
            campusId: 'campus-2',
            campusName: '示範分校02',
            sessionDate: '2026-03-23',
            startTime: '13:00',
            endTime: '15:00',
            teacherId: 'teacher-1',
            teacherName: '王宥廷',
            status: 'scheduled',
            assignmentStatus: 'assigned',
            hasChanges: false,
          },
        ],
      }),
    ),
    reschedule: vi.fn(),
    previewReschedule: vi.fn((..._args: unknown[]): Observable<unknown> => of({})),
  };

  beforeEach(async () => {
    sessionsServiceMock.list.mockClear();
    sessionsServiceMock.reschedule.mockReset();
    sessionsServiceMock.previewReschedule.mockReset().mockReturnValue(of({}));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    open.mockClear();
    confirmClosed.current = new Subject();

    await TestBed.configureTestingModule({
      imports: [SessionRescheduleDialogComponent],
      providers: [
        { provide: SessionsService, useValue: sessionsServiceMock },
        { provide: AuthService, useValue: { hasPermission: () => true } },
        { provide: ReferenceDataService, useValue: { campuses: () => [] } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              session: {
                id: 'session-1',
                classId: 'class-1',
                className: '國文 A',
                courseId: 'course-1',
                courseName: '國文 七年級基礎先修班',
                campusId: 'campus-1',
                campusName: '示範分校01',
                sessionDate: '2026-03-16',
                startTime: '09:00',
                endTime: '11:00',
                teacherId: 'teacher-1',
                teacherName: '王宥廷',
                status: 'scheduled',
                assignmentStatus: 'assigned',
                hasChanges: false,
              },
            },
          },
        },
      ],
    })
      .overrideComponent(SessionRescheduleDialogComponent, {
        set: { providers: [{ provide: DialogService, useValue: { open } }] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(SessionRescheduleDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  afterEach(() => vi.useRealTimers());

  // R34（#3371）：台北 4/15 00:30，UTC 還是 4/14
  it('台灣剛跨日：最早能選的是台灣的今天，不是裝置的昨天', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-04-14T16:30:00Z'));
      TestBed.inject(SystemClockService)['ticker'].update((n) => n + 1); // 時鐘每秒才重算一次
      const { minDate } = TestBed.createComponent(
        SessionRescheduleDialogComponent,
      ).componentInstance;
      expect(format(minDate, 'yyyy-MM-dd')).toBe('2026-04-15');
    } finally {
      vi.useRealTimers();
    }
  });

  it('splits same-day sessions into campus and teacher context lists', () => {
    (
      component as unknown as {
        form: { get: (name: string) => { setValue: (value: Date) => void } | null };
      }
    ).form
      .get('newSessionDate')
      ?.setValue(new Date('2026-03-23T00:00:00'));

    const campusSessions = (
      component as unknown as {
        targetCampusSessions: () => Array<{ className: string }>;
      }
    ).targetCampusSessions();
    const teacherSessions = (
      component as unknown as {
        targetTeacherSessions: () => Array<{ className: string }>;
      }
    ).targetTeacherSessions();

    expect(sessionsServiceMock.list).toHaveBeenCalledWith({
      from: '2026-03-23',
      to: '2026-03-23',
    });
    expect(campusSessions.map((session) => session.className)).toEqual(['英文 A']);
    expect(teacherSessions.map((session) => session.className)).toEqual(['數學 B']);
  });

  // #2646 二讀：調課失敗寫原因（網路、權限分開講）
  it.each([
    [{ status: 403, error: { error: 'Forbidden' } }, '你沒有調課的權限，請找有權限的管理員。'],
    [{ status: 0, error: null }, '連不上伺服器，調課沒有完成。檢查網路後再試一次。'],
  ])('調課送出失敗（%o）：表單上方寫原因', (err, message) => {
    sessionsServiceMock.reschedule.mockReturnValue(throwError(() => err));
    (component as unknown as { submit: () => void }).submit();
    fixture.detectChanges();
    expect(component.submitError()).toBe(message);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(message);
  });

  // #3238：改到別天會清掉點名，先問過才送
  describe('已點名的堂', () => {
    type Patch = { newSessionDate?: Date; newEndTime?: Date };
    const submitWith = (attendance: Record<string, unknown>, patch: Patch) => {
      sessionsServiceMock.reschedule.mockReturnValue(of({ success: true }));
      component.session.update((s) => ({ ...s!, ...attendance }));
      component.form.patchValue(patch);
      vi.advanceTimersByTime(300);
      (component as unknown as { submit: () => void }).submit();
    };
    const otherDay = { newSessionDate: new Date('2026-03-23T00:00:00') };
    const marked = { attendancePresentCount: 3, attendanceAbsentCount: 1 };

    it('改到別天：先確認，寫出點名幾人；確認後才送', () => {
      submitWith(marked, otherDay);
      expect(open.mock.calls[0]![1].data.message).toBe(
        '這堂已點名 4 人，改到別天會清掉點名紀錄，新日期要重新點名。',
      );
      expect(sessionsServiceMock.reschedule).not.toHaveBeenCalled();
      confirmClosed.current.next(true);
      expect(sessionsServiceMock.reschedule).toHaveBeenCalledWith(
        'session-1',
        '2026-03-23',
        '09:00',
        '11:00',
        undefined,
        undefined,
      );
    });

    it('確認框按「不調課」：不送', () => {
      submitWith(marked, otherDay);
      confirmClosed.current.next(false);
      expect(sessionsServiceMock.reschedule).not.toHaveBeenCalled();
    });

    it('點過名但全班請假（沒有出席、缺席）：一樣要確認', () => {
      submitWith({ attendanceTakenAt: '2026-03-16T01:00:00Z' }, otherDay);
      expect(open.mock.calls[0]![1].data.message).toBe(
        '這堂已點名，改到別天會清掉點名紀錄，新日期要重新點名。',
      );
    });

    it('同一天換時間：出勤留著，直接送', () => {
      submitWith(marked, { newEndTime: new Date('2026-03-16T11:30:00') });
      expect(open).not.toHaveBeenCalled();
      expect(sessionsServiceMock.reschedule).toHaveBeenCalledTimes(1);
    });

    it('還沒點名、只有請假紀錄：改到別天直接送', () => {
      submitWith({ attendanceOnLeaveCount: 2 }, otherDay);
      expect(open).not.toHaveBeenCalled();
      expect(sessionsServiceMock.reschedule).toHaveBeenCalledTimes(1);
    });
  });

  describe('原本那天的餐（#3479）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const submitButton = () => el().querySelector<HTMLButtonElement>('[data-testid="op-submit"]')!;
    const move = (date: string) => {
      component.form.patchValue({ newSessionDate: new Date(`${date}T00:00:00`) });
      vi.advanceTimersByTime(300);
      fixture.detectChanges();
    };
    const preview = sessionsServiceMock.previewReschedule;

    it('改到別天才查；列出來、寫新日期要另外訂，照勾的送', () => {
      preview.mockReturnValue(of({ meals: plan('m1') }));
      sessionsServiceMock.reschedule.mockReturnValue(of({ success: true }));
      component.form.patchValue({ newEndTime: new Date('2026-03-16T11:30:00') });
      vi.advanceTimersByTime(300);
      expect(preview).not.toHaveBeenCalled();
      move('2026-03-23');
      expect(preview).toHaveBeenCalledExactlyOnceWith('session-1', '2026-03-23', '09:00', '11:30');
      expect(el().textContent).toContain('調課後要取消嗎？');
      expect(el().textContent).toContain('3/23 的餐要另外訂');
      component.form.patchValue({ reason: '老師出國' });
      vi.advanceTimersByTime(300);
      expect(preview).toHaveBeenCalledTimes(1);
      (component as unknown as { submit: () => void }).submit();
      expect(sessionsServiceMock.reschedule.mock.lastCall!.at(-1)).toEqual({
        cancel: ['m1'],
        keep: [],
        restore: [],
        drop: [],
      });
    });

    it('還在查不能送；改回原本那天就不用問', () => {
      preview.mockReturnValue(NEVER);
      move('2026-03-23');
      expect(submitButton().disabled).toBe(true);
      (component as unknown as { submit: () => void }).submit();
      expect(sessionsServiceMock.reschedule).not.toHaveBeenCalled();
      move('2026-03-16');
      expect(submitButton().disabled).toBe(false);
    });

    it('那天撞堂：直接寫原因，不能送；打原因不會重查，改日期、時間或再試一次才會', () => {
      preview.mockReturnValue(throwError(() => ({ status: 409, error: { error: '老師撞堂' } })));
      move('2026-03-23');
      expect(el().textContent).toContain('老師撞堂');
      expect(submitButton().disabled).toBe(true);
      component.form.controls.reason.setValue('老師請假');
      vi.advanceTimersByTime(300);
      expect(preview).toHaveBeenCalledTimes(1);
      move('2026-03-24');
      expect(preview).toHaveBeenCalledTimes(2);
      component.form.controls.newStartTime.setValue(new Date(2026, 2, 24, 8, 0));
      vi.advanceTimersByTime(300);
      expect(preview).toHaveBeenCalledTimes(3);
      expect(preview.mock.lastCall!.slice(1, 3)).toEqual(['2026-03-24', '08:00']);
      preview.mockReturnValue(of({}));
      [...el().querySelectorAll('button')]
        .find((b) => b.textContent!.includes('再試一次'))!
        .click();
      vi.advanceTimersByTime(300);
      fixture.detectChanges();
      expect(preview).toHaveBeenCalledTimes(4);
      expect(submitButton().disabled).toBe(false);
    });

    it('送出時名單變了：重查並請他再看', () => {
      preview.mockReturnValue(of({ meals: plan('m1') }));
      move('2026-03-23');
      sessionsServiceMock.reschedule.mockReturnValue(throwError(() => CHANGED));
      (component as unknown as { submit: () => void }).submit();
      vi.advanceTimersByTime(300);
      fixture.detectChanges();
      expect(preview).toHaveBeenCalledTimes(2);
      expect(el().textContent).toContain('訂餐剛剛有變動，請再看一次。課還沒有改。');
      expect(component.submitError()).toBeNull();
    });
  });
});
