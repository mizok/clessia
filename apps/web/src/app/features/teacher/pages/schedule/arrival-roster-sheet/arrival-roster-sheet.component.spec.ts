import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import { AttendanceService, type RosterStudent } from '@core/attendance.service';

import {
  ArrivalRosterSheetComponent,
  type ArrivalRosterInput,
} from './arrival-roster-sheet.component';

const INPUT: ArrivalRosterInput = {
  eventId: 'e1',
  className: '國三數學 A',
  campusName: '文山',
  eventDate: '2027-03-05',
  startTime: '17:40',
  isToday: true,
  readOnly: false,
};

function student(id: string, name: string, over: Partial<RosterStudent> = {}): RosterStudent {
  return {
    studentId: id,
    studentName: name,
    grade: null,
    school: null,
    recordId: null,
    status: null,
    hasLeaveRequest: false,
    checkedInAt: null,
    ...over,
  };
}

const STUDENTS = [
  student('s1', '王小明', {
    status: 'present',
    checkedInAt: '2027-03-05T08:12:00Z',
    checkInSource: 'scan',
  }),
  student('s2', '李小華'),
  student('s3', '陳小美', { hasLeaveRequest: true }),
];

describe('ArrivalRosterSheetComponent（#1314 TS3 到班名單）', () => {
  let fixture: ComponentFixture<ArrivalRosterSheetComponent>;
  const rosterMock = vi.fn();
  const checkInMock = vi.fn();
  const undoMock = vi.fn();
  const closeMock = vi.fn();

  async function render(
    input: Partial<ArrivalRosterInput> = {},
    students: RosterStudent[] = STUDENTS,
  ) {
    rosterMock.mockReset();
    checkInMock.mockReset();
    undoMock.mockReset();
    closeMock.mockReset();
    rosterMock.mockReturnValue(
      of({ eventId: 'e1', takenAt: null, attendanceMode: 'daily_checkin', students }),
    );
    await TestBed.configureTestingModule({
      imports: [ArrivalRosterSheetComponent],
      providers: [
        { provide: DynamicDialogConfig, useValue: { data: { ...INPUT, ...input } } },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        {
          provide: AttendanceService,
          useValue: { roster: rosterMock, checkIn: checkInMock, undoCheckIn: undoMock },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ArrivalRosterSheetComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement.textContent as string).replace(/\s+/g, ' ');
  const markButtons = () =>
    [...fixture.nativeElement.querySelectorAll('button')].filter((b: HTMLElement) =>
      b.textContent?.includes('他到了'),
    ) as HTMLButtonElement[];

  it('摘要與每列狀態：掃碼時間（台北）、還沒到、請假', async () => {
    await render();
    expect(text()).toContain('到 1／3 · 請假 1');
    expect(text()).toContain('16:12 刷卡到班');
    expect(text()).toContain('還沒到');
    expect(text()).toContain('請假');
  });

  it('有卡又請假的人只算請假，列上兩件事都寫；請假又記了出席的算到（#3215）', async () => {
    const at = '2027-03-05T08:12:00Z';
    await render({}, [
      student('s1', '王小明', { checkedInAt: at, checkInSource: 'scan', status: 'on_leave' }),
      student('s2', '李小華'),
      student('s3', '陳小美', { checkedInAt: at, hasLeaveRequest: true, status: 'present' }),
    ]);
    expect(text()).toContain('到 1／3 · 請假 1');
    expect(text().match(/16:12 刷卡到班 · 請假/g)).toHaveLength(1);
  });

  it('照出勤紀錄（#3227）：有卡被改成缺席不算到、沒卡記了出席算到；兩種都沒有「他到了」', async () => {
    await render({}, [
      student('s1', '王小明', {
        checkedInAt: '2027-03-05T08:12:00Z',
        checkInSource: 'scan',
        status: 'absent',
      }),
      student('s2', '李小華', { status: 'present' }),
      student('s3', '陳小美', { status: 'absent' }),
    ]);
    expect(text()).toContain('到 1／3');
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll('li small')].map(
      (el) => el.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toEqual(['16:12 刷卡到班 · 缺席', '出席', '缺席']);
    expect(markButtons()).toHaveLength(0);
  });

  it('只有「今天、還沒到、沒請假」的人有「他到了」', async () => {
    await render();
    expect(markButtons()).toHaveLength(1);
  });

  it('過去的課、或行政負責（唯讀）→ 沒有「他到了」；過去的寫「沒有到班紀錄」', async () => {
    await render({ isToday: false });
    expect(markButtons()).toHaveLength(0);
    expect(text()).toContain('沒有到班紀錄');
    TestBed.resetTestingModule();
    await render({ readOnly: true });
    expect(markButtons()).toHaveLength(0);
  });

  it('停權的人在以前的課照列、標「停權中」（#3310）', async () => {
    await render({ isToday: false }, [
      student('s1', '王小明'),
      student('s2', '林停權', { suspended: true }),
    ]);
    const marks = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="suspended-mark"]'),
    ];
    expect(marks.map((m) => m.closest('span.text-md')!.textContent!.trim())).toEqual([
      expect.stringMatching(/林停權\s+停權中/),
    ]);
  });

  it('停權期間、繳費前的人：寫哪一種，不算應到，沒有「他到了」；行政補登過的算（#3402）', async () => {
    await render({}, [
      student('s1', '王小明', { status: 'present' }),
      student('s2', '停權', { pause: 'suspended' }),
      student('s3', '還沒繳', { pause: 'unpaid' }),
    ]);
    expect(text()).toContain('到 1／1');
    expect(markButtons()).toHaveLength(0);
    const notes = () =>
      [...(fixture.nativeElement as HTMLElement).querySelectorAll('li small')].map((el) =>
        el.textContent!.trim(),
      );
    expect(notes().slice(1)).toEqual(['停權', '繳費前']);
    TestBed.resetTestingModule();
    await render({}, [student('s2', '停權', { pause: 'suspended', status: 'present' })]);
    expect(text()).toContain('到 1／1');
    expect(notes()).toEqual(['出席']);
  });

  it('停之前就寫好的請假、缺席：寫停權、繳費前，不算請假；刷了卡的只寫時間（#3402）', async () => {
    await render({}, [
      student('s1', '王小明', { status: 'present' }),
      student('s2', '李小華', { pause: 'suspended', status: 'on_leave' }),
      student('s3', '陳小美', { pause: 'unpaid', hasLeaveRequest: true }),
      student('s4', '林小安', {
        pause: 'suspended',
        status: 'absent',
        checkedInAt: '2027-03-05T08:12:00Z',
        checkInSource: 'scan',
      }),
    ]);
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll('li small')].map(
      (el) => el.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toEqual(['出席', '停權', '繳費前', '16:12 刷卡到班']);
    expect(text()).toContain('到 1／1');
    expect(text()).not.toContain('請假');
  });

  it('過去的課、試聽生沒有紀錄 → 寫「未確認」，在籍的照舊（#3230）', async () => {
    await render({ isToday: false }, [
      student('s1', '王小明'),
      student('s2', '試聽生', { trial: true }),
    ]);
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll('li small')].map(
      (el) => el.textContent!.trim(),
    );
    expect(rows).toEqual(['沒有到班紀錄', '未確認']);
  });

  it('共用殼：h2「到班名單」、日期與班名在內容區第一行、說明句不放（#2396）；✕ 跟底部「關閉」都關（#2290）', async () => {
    await render();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('h2')!.textContent?.trim()).toBe('到班名單');
    const context = host.querySelector('[data-part="dialog-context"]')!.textContent!;
    expect(context).toContain(INPUT.className);
    expect(context).not.toContain('日到班');
    expect(host.querySelector('.dialog-header-inline__sub')).toBeNull();
    host.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    expect(closeMock).toHaveBeenCalledWith(false);
    expect(host.querySelector('.form-dialog__footer')!.textContent).toContain('關閉');
  });

  it('按「他到了」→ 列變「到班（老師標記）」，關閉時告訴課表要重抓', async () => {
    await render();
    checkInMock.mockReturnValue(
      of({ checkedInAt: '2027-03-05T09:40:00Z', alreadyCheckedIn: false }),
    );
    markButtons()[0].click();
    fixture.detectChanges();
    expect(checkInMock).toHaveBeenCalledWith('e1', 's2');
    expect(text()).toContain('17:40 到班（老師標記）');
    expect(text()).toContain('到 2／3');
    (fixture.componentInstance as unknown as { close(): void }).close();
    expect(closeMock).toHaveBeenCalledWith(true);
  });

  describe('復原、各列不互擋（#2651 N-14）', () => {
    const undoButtons = () =>
      [...fixture.nativeElement.querySelectorAll('button')].filter((b: HTMLElement) =>
        b.textContent?.includes('復原'),
      ) as HTMLButtonElement[];
    const status = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[role="status"]')?.textContent?.trim();
    const TWO_WAITING = [
      student('s2', '李小華'),
      student('s4', '張小強'),
      student('s3', '陳小美', { hasLeaveRequest: true }),
    ];
    afterEach(() => vi.useRealTimers());

    it('一列送出中，別列照樣能按（兩列都送出）；同一列不送第二次', async () => {
      await render();
      rosterMock.mockReturnValue(
        of({
          eventId: 'e1',
          takenAt: null,
          attendanceMode: 'daily_checkin',
          students: TWO_WAITING,
        }),
      );
      (fixture.componentInstance as unknown as { load(): void }).load();
      fixture.detectChanges();
      checkInMock.mockReturnValue(NEVER);
      const c = fixture.componentInstance as unknown as { markArrived(s: RosterStudent): void };
      c.markArrived(TWO_WAITING[0]!);
      c.markArrived(TWO_WAITING[1]!);
      c.markArrived(TWO_WAITING[0]!);
      expect(checkInMock.mock.calls).toEqual([
        ['e1', 's2'],
        ['e1', 's4'],
      ]);
    });

    it('剛標好：列上有「復原」、讀屏念「10 秒內可復原」；10 秒後「復原」收起', async () => {
      vi.useFakeTimers();
      await render();
      checkInMock.mockReturnValue(
        of({ checkedInAt: '2027-03-05T09:40:00Z', alreadyCheckedIn: false }),
      );
      markButtons()[0].click();
      fixture.detectChanges();
      expect(undoButtons()).toHaveLength(1);
      expect(status()).toBe('已記 李小華 到班，10 秒內可復原');
      vi.advanceTimersByTime(9_999);
      fixture.detectChanges();
      expect(undoButtons()).toHaveLength(1);
      vi.advanceTimersByTime(1);
      fixture.detectChanges();
      expect(undoButtons()).toHaveLength(0);
      expect(text()).toContain('17:40 到班（老師標記）');
    });

    it('掃碼搶先（alreadyCheckedIn）→ 沒有「復原」（那筆不是我標的）', async () => {
      await render();
      checkInMock.mockReturnValue(
        of({ checkedInAt: '2027-03-05T09:30:00Z', alreadyCheckedIn: true, checkInSource: 'scan' }),
      );
      markButtons()[0].click();
      fixture.detectChanges();
      expect(undoButtons()).toHaveLength(0);
    });

    it('按「復原」→ 打撤回、列回「還沒到」＋「他到了」，關閉時不叫課表重抓', async () => {
      await render();
      checkInMock.mockReturnValue(
        of({ checkedInAt: '2027-03-05T09:40:00Z', alreadyCheckedIn: false }),
      );
      undoMock.mockReturnValue(of({ attendanceRecordsRemoved: 1 }));
      markButtons()[0].click();
      fixture.detectChanges();
      undoButtons()[0].click();
      fixture.detectChanges();
      expect(undoMock).toHaveBeenCalledWith('e1', 's2');
      expect(undoButtons()).toHaveLength(0);
      expect(markButtons()).toHaveLength(1);
      expect(text()).toContain('到 1／3');
      expect(text()).not.toContain('老師標記');
      expect(status()).toBe('已復原 李小華 的到班');
      (fixture.componentInstance as unknown as { close(): void }).close();
      expect(closeMock).toHaveBeenCalledWith(false);
    });

    it('復原失敗 → 一行「沒復原成功，請找行政更正」，列維持到班、不假裝撤了', async () => {
      await render();
      checkInMock.mockReturnValue(
        of({ checkedInAt: '2027-03-05T09:40:00Z', alreadyCheckedIn: false }),
      );
      undoMock.mockReturnValue(throwError(() => new Error('boom')));
      markButtons()[0].click();
      fixture.detectChanges();
      undoButtons()[0].click();
      fixture.detectChanges();
      expect(text()).toContain('李小華：沒復原成功，請找行政更正。');
      expect(text()).toContain('17:40 到班（老師標記）');
      expect(undoButtons()).toHaveLength(0);
    });
  });

  // 審核席 #1812 二讀 B4：剛好在這之前掃了卡（alreadyCheckedIn）→ 照實寫「刷卡到班」，不說成老師標記
  it('B4：後端回 alreadyCheckedIn → 列寫「刷卡到班」，不寫「老師標記」', async () => {
    await render();
    checkInMock.mockReturnValue(
      of({ checkedInAt: '2027-03-05T09:30:00Z', alreadyCheckedIn: true, checkInSource: 'scan' }),
    );
    markButtons()[0]!.click();
    fixture.detectChanges();
    expect(text()).toContain('17:30 刷卡到班');
    expect(text()).not.toContain('老師標記');
  });

  // #1100 #52：來源由伺服器記下，名單照實寫；欄位出現之前的舊紀錄（null）只寫時間，不猜
  it('來源：掃碼＝刷卡到班、人工標記（含行政在儀表板標的）＝到班（人工標記）、舊紀錄只寫時間', async () => {
    rosterMock.mockReset();
    TestBed.resetTestingModule();
    const list = [
      student('a', '甲', { checkedInAt: '2027-03-05T08:12:00Z', checkInSource: 'scan' }),
      student('b', '乙', { checkedInAt: '2027-03-05T08:20:00Z', checkInSource: 'manual' }),
      student('c', '丙', { checkedInAt: '2027-03-05T08:30:00Z', checkInSource: null }),
    ];
    await TestBed.configureTestingModule({
      imports: [ArrivalRosterSheetComponent],
      providers: [
        { provide: DynamicDialogConfig, useValue: { data: INPUT } },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        {
          provide: AttendanceService,
          useValue: {
            roster: () =>
              of({ eventId: 'e1', takenAt: null, attendanceMode: 'daily_checkin', students: list }),
            checkIn: checkInMock,
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ArrivalRosterSheetComponent);
    fixture.detectChanges();
    const rows = [...(fixture.nativeElement as HTMLElement).querySelectorAll('li small')].map(
      (el) => el.textContent!.replace(/\s+/g, ' ').trim(),
    );
    expect(rows).toEqual(['16:12 刷卡到班', '16:20 到班（人工標記）', '16:30']);
  });

  it('按「他到了」但已經有人人工標過 → 照後端回的來源寫，不說成我標的', async () => {
    await render();
    checkInMock.mockReturnValue(
      of({ checkedInAt: '2027-03-05T09:30:00Z', alreadyCheckedIn: true, checkInSource: 'manual' }),
    );
    markButtons()[0]!.click();
    fixture.detectChanges();
    expect(text()).toContain('17:30 到班（人工標記）');
    expect(text()).not.toContain('老師標記');
  });

  // B10：請求還在飛的時候再按一次，不送第二支
  it('B10：記到班的請求還沒回來時，再按不會送第二次', async () => {
    await render();
    checkInMock.mockReturnValue(NEVER);
    const c = fixture.componentInstance as unknown as { markArrived(s: RosterStudent): void };
    c.markArrived(STUDENTS[1]!);
    c.markArrived(STUDENTS[1]!);
    expect(checkInMock).toHaveBeenCalledTimes(1);
  });

  it('記失敗 → 講出來、列維持「還沒到」，不假裝成功', async () => {
    await render();
    checkInMock.mockReturnValue(throwError(() => new Error('boom')));
    markButtons()[0].click();
    fixture.detectChanges();
    expect(text()).toContain('沒記到 李小華 的到班');
    expect(markButtons()).toHaveLength(1);
  });

  it('開著名單時被停課（409）→ 寫停課，不叫人再按一次（#3229）', async () => {
    await render();
    checkInMock.mockReturnValue(
      throwError(() => ({
        error: { code: 'SESSION_CANCELLED', error: '這堂課已停課，恢復上課後才能點名' },
      })),
    );
    markButtons()[0].click();
    fixture.detectChanges();
    expect(text()).toContain('沒記到 李小華 的到班：這堂課已停課，恢復上課後才能點名。');
    expect(text()).not.toContain('請再按一次');
  });

  it('名單讀取失敗 → 錯誤句，不畫空名單', async () => {
    rosterMock.mockReset();
    await TestBed.configureTestingModule({
      imports: [ArrivalRosterSheetComponent],
      providers: [
        { provide: DynamicDialogConfig, useValue: { data: INPUT } },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        {
          provide: AttendanceService,
          useValue: { roster: () => throwError(() => new Error('boom')), checkIn: checkInMock },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ArrivalRosterSheetComponent);
    fixture.detectChanges();
    expect(text()).toContain('沒有讀到到班名單');
    expect(text()).not.toContain('到 0／0');
  });

  it('名單讀取失敗 → 按重試重打一次，成功後畫出名單（C-29）', async () => {
    let calls = 0;
    await TestBed.configureTestingModule({
      imports: [ArrivalRosterSheetComponent],
      providers: [
        { provide: DynamicDialogConfig, useValue: { data: INPUT } },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        {
          provide: AttendanceService,
          useValue: {
            roster: () =>
              ++calls === 1 ? throwError(() => new Error('boom')) : of({ students: [] }),
            checkIn: checkInMock,
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(ArrivalRosterSheetComponent);
    fixture.detectChanges();
    const retry = Array.from(
      (fixture.nativeElement as HTMLElement).querySelectorAll('app-load-failed button'),
    ).find((b) => b.textContent?.includes('重試')) as HTMLButtonElement;
    retry.click();
    fixture.detectChanges();
    expect(calls).toBe(2);
    expect(text()).not.toContain('沒有讀到');
    expect(text()).toContain('到 0／0');
  });
});
