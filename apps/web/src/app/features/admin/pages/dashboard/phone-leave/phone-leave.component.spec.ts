import { signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { NEVER, Subject, of, throwError, type Observable } from 'rxjs';

import {
  AttendanceService,
  type AttendanceListItem,
  type StudentDay,
} from '@core/attendance.service';
import { LeaveService } from '@core/leave.service';
import { StudentsService, type Student } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';

import { provideRouter } from '@angular/router';
import { PhoneLeaveComponent } from './phone-leave.component';

/**
 * #964「接到電話 → 不換頁請假」。設計：https://github.com/mizok/clessia/issues/964
 *
 * 守的是任務流本身：找人（學生或家長姓名）→ 預設今天 → 預覽那天的課 → 送出 →
 * **顯示伺服器實際寫入的**，不是自己預測的。寫入只呼叫既有 `POST /api/leaves`（保留類，只呼叫不改）。
 */

const TODAY = '2026-10-01';
/** 台北此刻 */
const nowMs = Date.parse(`${TODAY}T15:00:00+08:00`);

const student = (overrides: Partial<Student> = {}): Student =>
  ({
    id: 'stu-1',
    name: '王小明',
    grade: 'junior_3',
    school: { id: 'sch', name: '建國中學', shortName: null },
    parentNames: ['王媽媽'],
    campusNames: ['文山校'],
    ...overrides,
  }) as Student;

const day = (overrides: Partial<StudentDay> = {}): StudentDay => ({
  date: TODAY,
  sessions: [
    {
      sessionId: 's1',
      eventId: 'e1',
      startTime: '14:00',
      endTime: '15:30',
      className: '國三數學 A',
      campusId: 'campus-1',
      campusName: null,
      cancelled: false,
      attendance: null,
      existingLeave: null,
    },
    {
      sessionId: 's2',
      eventId: 'e2',
      startTime: '16:00',
      endTime: '17:30',
      className: '國三英文',
      campusId: 'campus-1',
      campusName: null,
      cancelled: false,
      attendance: 'absent',
      existingLeave: null,
    },
  ],
  nextSession: null,
  ...overrides,
});

const record = (overrides: Partial<AttendanceListItem> = {}): AttendanceListItem =>
  ({
    id: 'r1',
    studentId: 'stu-1',
    eventId: 'e1',
    eventDate: TODAY,
    startTime: '14:00',
    endTime: '15:30',
    className: '國三數學 A',
    campusName: '文山校',
    canEdit: true,
    status: 'on_leave',
    ...overrides,
  }) as AttendanceListItem;

interface Internals {
  submit(): void;
  canSubmit(): boolean;
}

describe('PhoneLeaveComponent', () => {
  let fixture: ComponentFixture<PhoneLeaveComponent>;
  let c: Internals;
  let studentDay: ReturnType<typeof vi.fn>;
  let attendanceList: ReturnType<typeof vi.fn>;
  let leaveCreate: ReturnType<typeof vi.fn>;
  let completedCount: number;
  let completedWith: { studentId: string; createdAt: string } | undefined;

  function setup(
    preview: StudentDay = day(),
    actual: AttendanceListItem[] = [
      record(),
      record({
        id: 'r2',
        eventId: 'e2',
        startTime: '16:00',
        endTime: '17:30',
        className: '國三英文',
      }),
    ],
    // 一律帶著學生開（#3180）：預設同步回來 —— setup 完就在課列頁、預覽也撈了
    preset: { id: string; get: () => Observable<{ data: Student }> } = {
      id: 'stu-1',
      get: () => of({ data: student() }),
    },
  ) {
    studentDay = vi.fn((_id: string, date: string) => of({ data: { ...preview, date } }));
    attendanceList = vi.fn(() => of({ data: actual, meta: {} }));
    leaveCreate = vi.fn(() => of({ id: 'leave-1', createdAt: '2026-10-01T07:12:00Z' }));

    TestBed.configureTestingModule({
      imports: [PhoneLeaveComponent],
      providers: [
        provideRouter([]),
        { provide: StudentsService, useValue: { get: preset.get } },
        { provide: AttendanceService, useValue: { studentDay, list: attendanceList } },
        { provide: LeaveService, useValue: { create: leaveCreate } },
        {
          provide: SystemClockService,
          useValue: { todayTaipei: signal(TODAY), nowEpochMs: () => nowMs },
        },
      ],
    });
    fixture = TestBed.createComponent(PhoneLeaveComponent);
    completedCount = 0;
    completedWith = undefined;
    fixture.componentInstance.completed.subscribe((e) => {
      completedCount++;
      completedWith = e;
    });
    c = fixture.componentInstance as unknown as Internals;
    fixture.componentRef.setInput('presetStudentId', preset.id);
    fixture.detectChanges();
  }

  const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
  const el = () => fixture.nativeElement as HTMLElement;
  const q = (id: string) => el().querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const states = () =>
    [...el().querySelectorAll('[data-testid="lesson-state"]')].map((s) => s.textContent?.trim());
  const submitBtn = () => q('phone-leave-submit')!.querySelector('button')!;
  const click = (id: string) => {
    const host = q(id)!;
    (host.querySelector('button') ?? host).click();
    fixture.detectChanges();
  };

  it('帶著學生開：預設今天（台北日），並預覽那天的課', () => {
    setup();
    fixture.detectChanges();

    expect(studentDay).toHaveBeenCalledWith('stu-1', TODAY);
    expect(text()).toContain('國三數學 A');
    // 已點名的那堂要明講會被改成請假 —— 行政要知道自己改了老師點的名（#3047 琥珀字）
    expect(states()).toEqual(['還沒點名', '已點名 → 送出後改請假']);
  });

  it('送出：呼叫既有 POST /api/leaves（今天一天），再撈**實際寫入**的出勤顯示結果', () => {
    setup();
    c.submit();
    fixture.detectChanges();

    expect(leaveCreate).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'stu-1', startDate: TODAY, endDate: TODAY }),
    );
    expect(attendanceList).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'stu-1', dateFrom: TODAY, dateTo: TODAY }),
    );
    expect(text()).toContain('已請假');
    expect(text()).toContain('國三英文');
    expect(completedCount).toBe(1);
    // 列上「已登記請假 · HH:mm」用伺服器寫入的時間（G1），不猜
    expect(completedWith).toEqual({ studentId: 'stu-1', createdAt: '2026-10-01T07:12:00Z' });
  });

  // #3047 稿：狀態純文字四種（灰 還沒點名／琥珀 已點名→改請假／灰 停課／綠 已請假）；取代 #2736 的未點名／還沒上
  it('課列狀態：還沒點名、已點名→送出後改請假、停課、已請假', () => {
    setup(
      day({
        sessions: [
          day().sessions[0]!,
          day().sessions[1]!,
          { ...day().sessions[0]!, sessionId: 's3', cancelled: true },
          {
            ...day().sessions[0]!,
            sessionId: 's4',
            existingLeave: { startDate: TODAY, endDate: TODAY },
          },
        ],
      }),
    );
    fixture.detectChanges();
    expect(states()).toEqual(['還沒點名', '已點名 → 送出後改請假', '停課', '已請假']);
  });

  // 預覽是另外算的 —— 不能讓預覽冒充結果
  it('預覽與實際不一致時，以實際為準並寫出差異', () => {
    setup(day(), [record()]);
    c.submit();
    fixture.detectChanges();

    expect(text()).toContain('預覽是 2 堂，實際標了 1 堂');
  });

  // R17（#3279）：跨校學生兩校都列、標校名；別校的只能看，不給「點名名單」
  it('跨校學生：預覽與結果都標校名，別校那堂沒有「點名名單」', () => {
    const [a, b] = day().sessions;
    setup(
      day({
        sessions: [
          { ...a!, campusName: '文山校' },
          { ...b!, campusName: '景美校' },
        ],
      }),
      [record(), record({ id: 'r2', eventId: 'e2', campusName: '景美校', canEdit: false })],
    );
    fixture.componentRef.setInput('rosterAvailable', true);
    fixture.detectChanges();
    expect(text()).toContain('景美校');

    c.submit();
    fixture.detectChanges();
    const rows = [...q('phone-leave-done')!.querySelectorAll('li')];
    expect(rows.map((li) => li.querySelector('small')?.textContent?.trim())).toEqual([
      '文山校',
      '景美校',
    ]);
    expect(rows.map((li) => li.textContent!.includes('點名名單'))).toEqual([true, false]);
  });

  // #3333：以前在自己分校報過名、現在只在別校上課 —— 課都在同一間，但那間不是他管的
  it('課都在同一間別校：結果照樣標校名', () => {
    setup(day(), [
      record({ campusName: '景美校', canEdit: false }),
      record({ id: 'r2', eventId: 'e2', campusName: '景美校', canEdit: false }),
    ]);
    c.submit();
    fixture.detectChanges();
    const rows = [...q('phone-leave-done')!.querySelectorAll('li')];
    expect(rows.map((li) => li.querySelector('small')?.textContent?.trim())).toEqual([
      '景美校',
      '景美校',
    ]);
  });

  it('只在一間分校上課：不標校名', () => {
    setup();
    c.submit();
    fixture.detectChanges();
    expect(text()).not.toContain('文山校');
  });

  it('那堂已經請過假 → 不能送（提前擋，不等 409）', () => {
    setup(
      day({
        sessions: [
          {
            ...day().sessions[0],
            existingLeave: { startDate: '2026-09-30', endDate: '2026-10-03' },
          },
        ],
      }),
    );
    fixture.detectChanges();

    expect(c.canSubmit()).toBe(false);
    expect(submitBtn().disabled).toBe(true);
    expect(q('phone-leave-overlap')!.textContent).toContain('今天已經有請假了');
    expect(states()).toEqual(['已請假']);
  });

  // #2035（使用者 10-24）：只處理今天 —— 明天、其他日期、換人、下一堂改日都不給，其他日期到請假頁
  it('只處理今天：沒有明天／其他日期／換人／下一堂改日，有「到請假頁」連結', () => {
    setup(
      day({
        sessions: [],
        nextSession: { date: '2026-10-03', startTime: '14:00', className: '國三數學 A' },
      }),
    );
    fixture.detectChanges();

    expect(text()).toContain('今天沒有課');
    const buttons = [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].map(
      (b) => b.textContent?.trim() ?? '',
    );
    for (const gone of ['明天', '其他日期', '換人', '下一堂']) {
      expect(
        buttons.some((t) => t.includes(gone)),
        gone,
      ).toBe(false);
    }
    expect(text()).not.toContain('2026-10-03');
    expect(fixture.nativeElement.querySelector('p-datepicker')).toBeNull();
    const link = (fixture.nativeElement as HTMLElement).querySelector('a[href="/admin/leave"]');
    expect(link?.textContent).toContain('要請其他日期');
    expect((c as unknown as { chooseDate?: unknown }).chooseDate).toBeUndefined();
  });

  it('送出失敗：錯誤留在原地，選好的人與日期不清空，可以直接重送', () => {
    setup();
    leaveCreate.mockReturnValueOnce(throwError(() => ({ error: { error: '請假時間重疊' } })));
    c.submit();
    fixture.detectChanges();

    expect(text()).toContain('請假時間重疊');
    expect(text()).toContain('王小明');
    expect(c.canSubmit()).toBe(true);
    expect(completedCount).toBe(0);
  });

  describe('#3047 分頁與送出', () => {
    it('一律從課列頁開始，沒有找人頁也沒有 ‹ 換人（#3180）', () => {
      setup();
      expect(q('phone-leave-lessons')).not.toBeNull();
      expect(el().querySelector('app-student-autocomplete')).toBeNull();
      expect(el().querySelector('[aria-label="換人"]')).toBeNull();
      expect(text()).not.toContain('先找學生或家長');
    });

    it('送出鈕寫會標掉的堂數；停課與已請假的不算', () => {
      setup(
        day({
          sessions: [
            day().sessions[0]!,
            day().sessions[1]!,
            { ...day().sessions[0]!, sessionId: 's3', cancelled: true },
          ],
        }),
      );
      fixture.detectChanges();
      expect(submitBtn().textContent?.trim()).toBe('登記請假 · 2 堂');
    });

    it('今天沒課：送出鈕寫「仍要登記 · 不影響點名」', () => {
      setup(day({ sessions: [] }));
      fixture.detectChanges();
      expect(submitBtn().textContent?.trim()).toBe('仍要登記 · 不影響點名');
      expect(submitBtn().disabled).toBe(false);
    });

    it('原因：選 chip＋補一句一起送；「其他」只是要自己寫，不送這兩個字', () => {
      setup();
      fixture.detectChanges();
      const chip = (t: string) =>
        [...el().querySelectorAll<HTMLButtonElement>('[role="group"] button')].find(
          (b) => b.textContent?.trim() === t,
        )!;
      expect(
        [...el().querySelectorAll('[role="group"] button')].map((b) => b.textContent?.trim()),
      ).toEqual(['生病', '家裡有事', '學校活動', '補習衝堂', '其他']);
      chip('生病').click();
      (c as unknown as { note: { set(v: string): void } }).note.set('發燒');
      c.submit();
      expect(leaveCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({ reason: '生病，發燒' }),
      );
    });

    it('「其他」＋沒寫字 → 不帶原因', () => {
      setup();
      fixture.detectChanges();
      [...el().querySelectorAll<HTMLButtonElement>('[role="group"] button')]
        .find((b) => b.textContent?.trim() === '其他')!
        .click();
      c.submit();
      expect(leaveCreate).toHaveBeenLastCalledWith(expect.objectContaining({ reason: null }));
    });

    it('結果頁：✓ 一句話＋實際標掉的課（請假）、原因；「完成」關閉', () => {
      setup();
      let closed = 0;
      fixture.componentInstance.closed.subscribe(() => closed++);
      fixture.detectChanges();
      el().querySelector<HTMLButtonElement>('[role="group"] button')!.click();
      c.submit();
      fixture.detectChanges();
      const done = q('phone-leave-done')!.textContent!.replace(/\s+/g, ' ');
      expect(done).toContain('王小明 今天已請假');
      expect(done).toContain('2 堂已標成請假 · 生病');
      expect(done).toContain('國三英文');
      expect(q('phone-leave-submit')).toBeNull();
      click('phone-leave-finish');
      expect(closed).toBe(1);
    });
  });

  /** #2037（使用者 10-24）：彈窗打開先出骨架，不要先出可輸入的搜尋框 */
  describe('從「該到沒到」預帶學生', () => {
    const skeleton = () => el().querySelector('[data-testid="phone-leave-skeleton"]');

    it('學生還在載：只有骨架；回來後換成學生與今天的課', () => {
      const res = new Subject<{ data: Student }>();
      setup(day(), [], { id: 'stu-1', get: () => res });

      expect(skeleton()).not.toBeNull();

      res.next({ data: student() });
      fixture.detectChanges();

      expect(skeleton()).toBeNull();
      expect(text()).toContain('王小明');
      expect(text()).toContain('國三數學 A');
    });

    it('讀不到學生：不卡在骨架，寫出來，送出鈕停用', () => {
      setup(day(), [], { id: 'stu-1', get: () => throwError(() => new Error('500')) });

      expect(skeleton()).toBeNull();
      expect(text()).toContain('讀不到這位學生的資料，請關掉再開一次。');
      expect(submitBtn().disabled).toBe(true);
    });

    it('學生到了、今天的課還在載：課列畫骨架', () => {
      const res = new Subject<{ data: Student }>();
      setup(day(), [], { id: 'stu-1', get: () => res });
      studentDay.mockReturnValue(NEVER);
      res.next({ data: student() });
      fixture.detectChanges();

      expect(el().querySelector('[aria-label="今天的課載入中"]')).not.toBeNull();
      expect(text()).not.toContain('國三數學 A');
    });
  });
});
