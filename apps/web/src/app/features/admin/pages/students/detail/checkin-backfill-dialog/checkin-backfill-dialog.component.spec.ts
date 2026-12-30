import { HttpErrorResponse } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { DailyCheckinsService } from '@core/daily-checkins.service';
import type { AttendanceDay, StudentAttendanceDays } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';

import { CheckinBackfillDialogComponent } from './checkin-backfill-dialog.component';

const TODAY = '2026-12-24';

const day = (
  date: string,
  state: AttendanceDay['state'],
  sessions: AttendanceDay['sessions'],
): AttendanceDay => ({ date, state, dailyCheckin: true, sessions });
const s = (sessionId: string, startTime: string, className: string, status = 'completed') => ({
  sessionId,
  startTime,
  className,
  status,
});

function attendance(): StudentAttendanceDays {
  return {
    days: [
      day('2026-12-21', 'absent', []),
      day('2026-12-22', 'absent', []),
      day('2026-12-23', 'came', []),
    ],
    summary: { due: 3, came: 1, absentDates: [] },
    today: null,
    nextSession: null,
    campuses: [
      {
        campusId: 'camp-a',
        name: '文山旗艦校',
        mode: 'daily_checkin',
        summary: { due: 3, came: 1, absentDates: [] },
        days: [
          day('2026-12-21', 'absent', [s('a-1', '18:00', '國二數學 A 班')]),
          day('2026-12-22', 'absent', [
            s('a-3', '19:30', '國二英文 B 班'),
            s('a-2', '18:00', '國二數學 A 班'),
            s('a-x', '20:30', '國二理化 C 班', 'cancelled'),
          ]),
          day('2026-12-23', 'came', [s('a-4', '18:00', '國二數學 A 班')]),
        ],
      },
      {
        campusId: 'camp-b',
        name: '景美分校',
        mode: 'daily_checkin',
        summary: { due: 1, came: 0, absentDates: [] },
        days: [day('2026-12-22', 'absent', [s('b-1', '16:00', '國二自然 A 班')])],
      },
      {
        campusId: 'camp-c',
        name: '木柵分校',
        mode: 'per_session',
        sessions: [
          {
            sessionId: 'c-1',
            date: '2026-12-22',
            classId: 'k',
            className: '隨堂班',
            startTime: '10:00',
            endTime: '11:00',
            state: 'absent',
          },
        ],
      },
    ],
  } as unknown as StudentAttendanceDays;
}

describe('補登到班（#3283）', () => {
  let fixture: ComponentFixture<CheckinBackfillDialogComponent>;
  let checkIn: ReturnType<typeof vi.fn>;
  let close: ReturnType<typeof vi.fn>;
  const el = () => fixture.nativeElement as HTMLElement;
  const hint = () => el().querySelector('[data-testid="backfill-hint"]')!.textContent!.trim();
  const sessions = () =>
    [...el().querySelectorAll<HTMLLabelElement>('[data-testid="backfill-session"]')].map((l) => ({
      text: l.textContent!.trim(),
      checked: l.querySelector('input')!.checked,
    }));
  const campuses = () =>
    [...el().querySelectorAll('[data-testid="backfill-campus"] legend')].map((l) =>
      l.textContent!.replace(/\s+/g, ' ').trim(),
    );
  const dateInput = () => el().querySelector<HTMLInputElement>('[data-testid="backfill-date"]')!;
  const setDate = async (v: string) => {
    dateInput().value = v;
    dateInput().dispatchEvent(new Event('change'));
    fixture.detectChanges();
    await fixture.whenStable();
  };
  const submit = async () => {
    el().querySelector<HTMLFormElement>('#checkin-backfill-form')!.requestSubmit();
    await fixture.whenStable();
    fixture.detectChanges();
  };

  async function render(att = attendance()) {
    close = vi.fn();
    await TestBed.configureTestingModule({
      imports: [CheckinBackfillDialogComponent],
      providers: [
        { provide: DailyCheckinsService, useValue: { checkIn } },
        { provide: SystemClockService, useValue: { todayTaipei: signal(TODAY) } },
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: { student: { id: 'stu-1', name: '林柏宇' }, attendance: att },
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(CheckinBackfillDialogComponent);
    fixture.detectChanges();
    await fixture.whenStable();
  }

  beforeEach(() => {
    checkIn = vi.fn(() => of({}));
  });

  it('預設最近一天沒到班的；列那天日到班分校的課、依時間、預設全勾；停課與隨堂分校的不列', async () => {
    await render();
    expect(dateInput().value).toBe('2026-12-22');
    expect(campuses()).toEqual(['文山旗艦校', '景美分校']);
    expect(sessions()).toEqual([
      { text: '18:00 國二數學 A 班', checked: true },
      { text: '19:30 國二英文 B 班', checked: true },
      { text: '16:00 國二自然 A 班', checked: true },
    ]);
    expect(hint()).toBe('');
  });

  it('只送勾的堂：每校一張卡各送一次，整校都沒勾的不送；送完關窗回日期', async () => {
    await render();
    const boxes = el().querySelectorAll<HTMLInputElement>('[data-testid="backfill-session"] input');
    boxes[1]!.click(); // 19:30 英文沒上
    boxes[2]!.click(); // 景美那堂也沒上 → 景美整校不送
    fixture.detectChanges();
    await submit();
    expect(checkIn.mock.calls.map((c) => c[0])).toEqual([
      {
        studentId: 'stu-1',
        campusId: 'camp-a',
        checkinDate: '2026-12-22',
        source: 'manual',
        sessionIds: ['a-2'],
      },
    ]);
    expect(close).toHaveBeenCalledWith({ date: '2026-12-22' });
  });

  // #3294：補登不覆蓋人工紀錄（#3227）——那種堂勾著送出、到班格照樣是缺席，行政會以為沒生效
  describe('已有人工出勤紀錄的堂', () => {
    /** 12-22：英文老師記了缺席、景美那堂已出席；數學沒有紀錄 */
    const marked = (marks: Record<string, string>) => {
      const att = attendance();
      for (const c of att.campuses)
        if (c.mode === 'daily_checkin')
          for (const d of c.days)
            for (const x of d.sessions) (x as any).attendance = marks[x.sessionId] ?? null;
      return att;
    };
    const notes = () =>
      [...el().querySelectorAll('[data-testid="backfill-session"]')].map(
        (l) =>
          l.querySelector('[data-testid="backfill-session-note"]')?.textContent?.trim() ?? null,
      );

    it('標出來、預設不勾、不給勾；送出不含它', async () => {
      await render(marked({ 'a-3': 'absent', 'b-1': 'present' }));
      expect(sessions()).toEqual([
        { text: '18:00 國二數學 A 班', checked: true },
        { text: '19:30 國二英文 B 班老師記了缺席，要改請到點名', checked: false },
        { text: '16:00 國二自然 A 班已出席', checked: false },
      ]);
      expect(notes()).toEqual([null, '老師記了缺席，要改請到點名', '已出席']);
      const boxes = [
        ...el().querySelectorAll<HTMLInputElement>('[data-testid="backfill-session"] input'),
      ];
      expect(boxes.map((b) => b.disabled)).toEqual([false, true, true]);
      await submit();
      expect(checkIn.mock.calls.map((c) => c[0].sessionIds)).toEqual([['a-2']]);
    });

    it('那天的課全都有紀錄：寫明要改請到點名、不送', async () => {
      await render(marked({ 'a-1': 'on_leave' }));
      await setDate('2026-12-21');
      expect(sessions()).toEqual([{ text: '18:00 國二數學 A 班已請假', checked: false }]);
      expect(hint()).toBe('那天的課都已經有出勤紀錄，要改請到點名');
      await submit();
      expect(checkIn).not.toHaveBeenCalled();
    });
  });

  it('未來日期：日期欄最多選到今天；硬填了也擋住、寫明原因、不送', async () => {
    await render();
    expect(dateInput().max).toBe(TODAY);
    await setDate('2026-12-25');
    expect(hint()).toBe('不能補登未來的日期');
    expect(sessions()).toEqual([]);
    await submit();
    expect(checkIn).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('換日期回到那天的課全勾；全部取消勾選時不送', async () => {
    await render();
    await setDate('2026-12-21');
    expect(sessions()).toEqual([{ text: '18:00 國二數學 A 班', checked: true }]);
    el().querySelector<HTMLInputElement>('[data-testid="backfill-session"] input')!.click();
    fixture.detectChanges();
    expect(hint()).toBe('至少勾一堂');
    await submit();
    expect(checkIn).not.toHaveBeenCalled();
    // 沒送任何東西就關窗＝學生頁寫「已補登到班」，假的成功（二讀 W7）
    expect(close).not.toHaveBeenCalled();
    expect(hint()).toBe('至少勾一堂');
  });

  it('勾的課裡有已經不收的（#3475）：關窗帶那堂的班名；沒勾的那堂不帶', async () => {
    checkIn = vi.fn(() =>
      of({
        todaySessions: [
          { sessionId: 'a-1', className: '國二數學 A 班' },
          { sessionId: 'z-9', className: '別班' },
        ],
        waivedSessionIds: ['a-1', 'z-9'],
      }),
    );
    await render();
    await setDate('2026-12-21');
    await submit();
    expect(close).toHaveBeenCalledWith({ date: '2026-12-21', waived: ['國二數學 A 班'] });
  });

  it('送出中再送一次：只送一次（二讀 W8）', async () => {
    const pending = new Subject<unknown>();
    checkIn = vi.fn(() => pending);
    await render();
    await setDate('2026-12-21'); // 只有一校一堂
    await submit();
    await submit();
    expect(checkIn).toHaveBeenCalledTimes(1);
    pending.next({});
    pending.complete();
    await fixture.whenStable();
    expect(close).toHaveBeenCalledWith({ date: '2026-12-21' });
  });

  it('那天沒有他的課：說沒有課、不送', async () => {
    await render();
    await setDate('2026-12-20');
    expect(sessions()).toEqual([]);
    expect(hint()).toBe('那天沒有他在日到班分校的課');
  });

  it('那天這校已經有到班：標出來，勾的照送（伺服器不覆蓋已有的）', async () => {
    await render();
    await setDate('2026-12-23');
    expect(campuses()).toEqual(['文山旗艦校 · 這天已有到班紀錄']);
  });

  it('送出失敗：寫在底部、不關窗；未來日期與權限各有自己的話', async () => {
    checkIn = vi.fn(() =>
      throwError(() => new HttpErrorResponse({ status: 500, error: { error: 'x' } })),
    );
    await render();
    await submit();
    expect(hint()).toBe('沒有補登成功，可能是連線問題，請再試一次');
    expect(close).not.toHaveBeenCalled();

    checkIn.mockReturnValue(
      throwError(() => new HttpErrorResponse({ status: 403, error: { code: 'FORBIDDEN' } })),
    );
    await submit();
    expect(hint()).toBe('沒有這個分校的權限');
  });
});
