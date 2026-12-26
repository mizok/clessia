import { format } from 'date-fns';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, Subject, throwError } from 'rxjs';
import { vi } from 'vitest';

import { SystemClockService } from '@core/system-clock.service';
import { SessionsService } from '@core/sessions.service';
import { SessionRescheduleDialogComponent } from './session-reschedule-dialog.component';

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
  };

  beforeEach(async () => {
    sessionsServiceMock.list.mockClear();
    sessionsServiceMock.reschedule.mockReset();
    open.mockClear();
    confirmClosed.current = new Subject();

    await TestBed.configureTestingModule({
      imports: [SessionRescheduleDialogComponent],
      providers: [
        { provide: SessionsService, useValue: sessionsServiceMock },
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
});
