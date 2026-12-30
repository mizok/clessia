import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AttendanceRosterPanelComponent } from './attendance-roster-panel.component';
import { AttendanceService } from '@core/attendance.service';
import { AuthService } from '@core/auth.service';
import { taipeiDateString } from '@core/system-clock.service';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';

describe('AttendanceRosterPanelComponent', () => {
  let fixture: ComponentFixture<AttendanceRosterPanelComponent>;
  let component: AttendanceRosterPanelComponent;

  let rosterStudents: unknown[];

  const attendanceServiceMock = {
    roster: vi.fn(() =>
      of({
        eventId: 'event-1',
        takenAt: '2026-04-02T09:00:00Z',
        students: rosterStudents as never,
      }),
    ),
    batchUpdate: vi.fn(() =>
      of({
        updated: 1,
        takenAt: '2026-04-02T09:00:00Z',
      }),
    ),
  };

  const DEFAULT_STUDENTS = [
    {
      studentId: 'student-present',
      studentName: '王小明',
      grade: 'J1',
      school: '測試國中',
      recordId: 'record-1',
      status: 'present' as const,
      hasLeaveRequest: false,
    },
    {
      studentId: 'student-leave',
      studentName: '李小華',
      grade: 'J1',
      school: '測試國中',
      recordId: 'record-2',
      status: 'on_leave' as const,
      hasLeaveRequest: true,
    },
  ];

  const dialogRefMock = {
    close: vi.fn(),
  };

  let panelDate: string;
  let panelReadOnly: boolean;
  let panelCanMakeUp: boolean;

  async function render(students: unknown[] = DEFAULT_STUDENTS) {
    rosterStudents = students;
    fixture = TestBed.createComponent(AttendanceRosterPanelComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(async () => {
    panelDate = taipeiDateString(Date.now());
    panelReadOnly = false;
    panelCanMakeUp = false;
    rosterStudents = DEFAULT_STUDENTS;
    attendanceServiceMock.roster.mockClear();
    attendanceServiceMock.batchUpdate.mockClear();
    dialogRefMock.close.mockClear();

    await TestBed.configureTestingModule({
      imports: [AttendanceRosterPanelComponent],
      providers: [
        { provide: AttendanceService, useValue: attendanceServiceMock },
        MessageService,
        {
          provide: DynamicDialogConfig,
          // data 用 getter 延遲讀 —— 寫成字面值的話，測試在 body 裡改 panelDate
          // 已經來不及，config 在 configureTestingModule 當下就定死了
          useValue: {
            get data() {
              return {
                eventId: 'event-1',
                className: '數學班 A',
                eventDate: panelDate,
                readOnly: panelReadOnly,
                canMakeUp: panelCanMakeUp,
              };
            },
          },
        },
        { provide: DynamicDialogRef, useValue: dialogRefMock },
        provideRouter([]),
        {
          provide: AuthService,
          useValue: { activeRole: signal('teacher'), hasPermission: () => true },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(AttendanceRosterPanelComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  });

  // 易用性第 5 線（#2991）：唯讀是因為機構設定行政點名，寫出來；老師端只寫白話、不寫「依設定」（擁有者 12-11）
  it('唯讀（行政點名）：底部寫「這裡只能查看，每堂由行政人員點名。」，沒有「依設定」與連結', async () => {
    panelReadOnly = true;
    await render();
    const foot = (fixture.nativeElement as HTMLElement).querySelector('.roster-panel__progress')!;
    expect(foot.textContent!.trim()).toBe('這裡只能查看，每堂由行政人員點名。');
    expect(foot.querySelector('a')).toBeNull();
  });

  // ④（計畫席 12-08）：試聽生標「試聽」、名單頭寫在籍與試聽人數；沒有試聽生就不多一行
  it('試聽生：列上標試聽，名單頭「在籍 2 · 試聽 1」；沒有試聽生不顯示名單頭', async () => {
    const el = () => fixture.nativeElement as HTMLElement;
    expect(el().querySelector('[data-testid="roster-headcount"]')).toBeNull();

    await render([
      ...DEFAULT_STUDENTS,
      {
        studentId: 'student-trial',
        studentName: '陳試聽',
        grade: 'J1',
        school: null,
        recordId: null,
        status: null,
        hasLeaveRequest: false,
        trial: true,
      },
    ]);
    expect(el().querySelector('[data-testid="roster-headcount"]')?.textContent?.trim()).toBe(
      '在籍 2 · 試聽 1',
    );
    expect(el().querySelectorAll('[data-testid="trial-chip"]').length).toBe(1);
  });

  it('停權的人在以前的課照列、標「停權中」；其他人不標（#3310）', async () => {
    await render([{ ...DEFAULT_STUDENTS[0]!, suspended: true }, ...DEFAULT_STUDENTS.slice(1)]);
    const chips = [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll('[data-testid="suspended-chip"]'),
    ];
    expect(chips.map((c) => c.textContent!.trim())).toEqual(['停權中']);
  });

  /**
   * #920：行政負責點名的機構，老師端看名單用唯讀模式。
   * 只是畫面上不給按 —— 真正的擋在 API（老師寫入一律 403），這裡守的是「不要給一顆必然失敗的按鈕」。
   */
  it('唯讀模式：看得到名單與狀態，但沒有切換、全部出席、儲存、有來', async () => {
    panelReadOnly = true;
    await render();
    const el = fixture.nativeElement as HTMLElement;

    expect(el.textContent).toContain('王小明');
    expect(el.textContent).toContain('李小華');
    expect(el.textContent).toContain('每堂由行政人員點名。');
    expect(el.textContent).not.toContain('依設定');
    expect(el.querySelector('.roster-panel__toggle')).toBeNull();
    expect(el.textContent).not.toContain('儲存點名');
    expect(el.textContent).not.toContain('全部出席');
    expect(el.textContent).not.toContain('有來');
    expect(el.textContent).not.toContain('請假中，不記缺席');
  });

  it('在修改點名時仍顯示請假學生', () => {
    const text = fixture.nativeElement.textContent as string;

    expect(attendanceServiceMock.roster).toHaveBeenCalledWith('event-1');
    expect(text).toContain('李小華');
    expect(text).toContain('請假');
    expect(text).toContain('王小明');

    const leaveRow = fixture.nativeElement.querySelector('.roster-panel__row--on-leave');
    expect(leaveRow?.textContent).toContain('李小華');
  });

  it('開著名單時被停課（409）：寫 API 的原因，不叫人再試；其他失敗照舊（#3229）', () => {
    const fail = (body: unknown) => {
      attendanceServiceMock.batchUpdate.mockReturnValueOnce(throwError(() => ({ error: body })));
      (component as any).save();
      fixture.detectChanges();
      return fixture.nativeElement.textContent as string;
    };
    const cancelled = fail({
      code: 'SESSION_CANCELLED',
      error: '這堂課已停課，恢復上課後才能點名',
    });
    expect(cancelled).toContain('這堂課已停課，恢復上課後才能點名');
    expect(cancelled).not.toContain('請稍後再試');
    expect(fail({ error: 'x' })).toContain('儲存失敗，請稍後再試');
    expect(dialogRefMock.close).not.toHaveBeenCalled();
  });

  it.each([
    ['行政', true, 1],
    ['老師', false, 0],
  ])('記成有來、但那堂已經不收（#3475）：%s', async (_who, canMakeUp, times) => {
    panelCanMakeUp = canMakeUp;
    await render();
    const add = vi.spyOn(TestBed.inject(MessageService), 'add');
    attendanceServiceMock.batchUpdate.mockReturnValueOnce(
      of({ updated: 1, takenAt: '2026-04-02T09:00:00Z', waivedNames: ['王小明', '陳小美'] }),
    );
    (component as any).save();
    expect(add).toHaveBeenCalledTimes(times);
    if (times) {
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '王小明、陳小美這堂已經不收，帳單沒有加錢' }),
      );
    }
  });

  it('儲存時不會把請假學生送進 batch update', () => {
    (component as any).save();

    expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
      eventId: 'event-1',
      updates: [{ studentId: 'student-present', status: 'present' }],
    });
    expect(dialogRefMock.close).toHaveBeenCalledWith({
      eventId: 'event-1',
      takenAt: '2026-04-02T09:00:00Z',
      presentCount: 1,
      absentCount: 0,
      onLeaveCount: 1,
    });
  });

  /**
   * 2026-09-02 UX 審查（阻斷級 A2）：面板原本把沒有紀錄的學生預設成 `absent`，
   * 而「缺席」是**實心（選中態）**、「出席」是外框 —— 老師點開面板，
   * 八個學生全部看起來已經被標成缺席，直接按儲存就是全班記缺席。
   *
   * 這三條釘住的是：預設零預選、未標記不寫入、一鍵全到。
   */
  describe('零預選（不預設任何人缺席）', () => {
    const UNMARKED = [
      {
        studentId: 's1',
        studentName: '甲',
        grade: 'J1',
        school: '測試國中',
        recordId: null,
        status: null,
      },
      {
        studentId: 's2',
        studentName: '乙',
        grade: 'J1',
        school: '測試國中',
        recordId: null,
        status: null,
      },
    ];

    it('沒有出勤紀錄的學生載入後不預選任何一顆', async () => {
      await render(UNMARKED);
      expect((component as never as { getStatus(id: string): unknown }).getStatus('s1')).toBeNull();
      expect((component as never as { getStatus(id: string): unknown }).getStatus('s2')).toBeNull();
    });

    it('零預選要在畫面上成立 —— 沒有任何一顆是 aria-pressed', async () => {
      await render(UNMARKED);
      const pressed = fixture.nativeElement.querySelectorAll('[aria-pressed="true"]');
      expect(pressed.length).toBe(0);
    });

    /**
     * 上面那條在「aria-pressed 根本沒渲染」時也會通過 —— 是假綠。
     * 這條反過來釘住屬性真的存在，兩條合起來才證明零預選是畫面上的事實。
     */
    it('標了之後那一顆才是 aria-pressed=true', async () => {
      await render(UNMARKED);
      (component as never as { setStatus(id: string, s: 'present' | 'absent'): void }).setStatus(
        's1',
        'present',
      );
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelectorAll('[aria-pressed="true"]').length).toBe(1);
    });

    /** 已經點過名的課堂再打開，原本的狀態要回來 —— 零預選不能把「已存在的紀錄」也清掉 */
    it('已有紀錄的學生仍然帶出原狀態', async () => {
      await render();
      expect(
        (component as never as { getStatus(id: string): unknown }).getStatus('student-present'),
      ).toBe('present');
    });

    it('一個都沒標就按儲存 —— 不打 API，也不關面板', async () => {
      await render(UNMARKED);
      (component as never as { save(): void }).save();
      expect(attendanceServiceMock.batchUpdate).not.toHaveBeenCalled();
      expect(dialogRefMock.close).not.toHaveBeenCalled();
    });

    // 這個測試原本斷言的是「只送標過的那一個」—— #138 的修法。
    // 那個方向對（不再預設全班缺席），但把**錯的資料換成了缺的資料**：後端收到任何一次
    // 批次就蓋 attendance_taken_at，那堂課從此算已點名，沒標到的人不會有紀錄、
    // 也不會再出現在漏點名清單裡。所以現在半途存檔是**擋下來**，不是照送。
    it('標了一半就儲存 —— 擋下來，而且說出為什麼', async () => {
      await render(UNMARKED);
      const c = component as never as {
        setStatus(id: string, s: 'present' | 'absent'): void;
        save(): void;
        notice(): { severity: string; detail: string } | null;
      };
      c.setStatus('s2', 'present');
      c.save();

      expect(attendanceServiceMock.batchUpdate).not.toHaveBeenCalled();
      expect(c.notice()?.severity).toBe('warning');
      // 說的是後果不是規則 —— 「還有 1 人」加上「會發生什麼事」
      expect(c.notice()?.detail).toContain('1 人');
      expect(c.notice()?.detail).toContain('漏點名');
    });

    it('全部標完才送得出去', async () => {
      await render(UNMARKED);
      const c = component as never as {
        setStatus(id: string, s: 'present' | 'absent'): void;
        save(): void;
      };
      c.setStatus('s1', 'present');
      c.setStatus('s2', 'absent');
      c.save();

      expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
        eventId: 'event-1',
        updates: [
          { studentId: 's1', status: 'present' },
          { studentId: 's2', status: 'absent' },
        ],
      });
    });
  });

  describe('全部出席', () => {
    it('一鍵把所有非請假學生標成出席', async () => {
      await render();
      const c = component as never as { markAllPresent(): void; save(): void };
      c.markAllPresent();
      c.save();
      expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
        eventId: 'event-1',
        updates: [{ studentId: 'student-present', status: 'present' }],
      });
    });

    /** 請假的人不該被一鍵標成出席 —— 那會覆蓋掉行政登記的請假 */
    it('請假學生不受「全部出席」影響', async () => {
      await render();
      (component as never as { markAllPresent(): void }).markAllPresent();
      expect(
        (component as never as { getStatus(id: string): unknown }).getStatus('student-leave'),
      ).toBeNull();
    });
  });

  /**
   * #153 之後：請假用讀取時推導的 `hasLeaveRequest`，**不覆蓋 `status`**。
   *
   * 兩種請假都豁免於「未標記」；列上的按鈕規則見下面 #2735 那組。
   */
  describe('請假感知（#153 hasLeaveRequest）', () => {
    const UNMARKED_FOR_PROGRESS = [
      {
        studentId: 's1',
        studentName: '甲',
        grade: 'J1',
        school: '測',
        recordId: null,
        status: null,
      },
      {
        studentId: 's2',
        studentName: '乙',
        grade: 'J1',
        school: '測',
        recordId: null,
        status: null,
      },
    ];

    const LEAVE_NOT_SYNCED = [
      {
        studentId: 'not-synced',
        studentName: '丙',
        grade: 'J1',
        school: '測試國中',
        recordId: null,
        status: null,
        // 請假單蓋到這堂課，但紀錄還沒被套用（先請假、後生成 event）
        hasLeaveRequest: true,
        leaveEndDate: null,
      },
    ];

    /** 請假的人沒有「該標」的東西：不動（後端補 on_leave）或按「有來」 */
    it('只有請假單的人不算未標記 —— 否則他會被鎖進死循環', async () => {
      await render(LEAVE_NOT_SYNCED);
      const c = component as never as { pendingCount(): number; save(): void };

      expect(c.pendingCount()).toBe(0);
    });

    // 全班都是請假的極端：沒有人要標，也就沒有東西可送 —— 那時候擋的是「空批次」不是「未標記」
    it('全班都請假時儲存 —— 擋在空批次，而且不說成「你還沒標」', async () => {
      await render(LEAVE_NOT_SYNCED);
      const c = component as never as {
        save(): void;
        notice(): { severity: string; detail: string } | null;
      };

      c.save();

      expect(attendanceServiceMock.batchUpdate).not.toHaveBeenCalled();
      expect(c.notice()?.severity).toBe('info');
      // 中性的說法 —— 全班請假時老師沒有東西可標，不該讀成「你漏做了」
      expect(c.notice()?.detail).toMatch(/^\d+ 人請假，沒有出缺席需要記錄。$/);
    });

    // 標完最後一人時這一格如果消失，footer 縮 25px、儲存鈕往上跳 —— 正好是手指要按的時候
    it('全部標完之後進度不會消失，改說完成', async () => {
      await render(UNMARKED_FOR_PROGRESS);
      const c = component as never as { setStatus(id: string, s: 'present' | 'absent'): void };
      c.setStatus('s1', 'present');
      c.setStatus('s2', 'present');
      fixture.detectChanges();

      const progress = fixture.nativeElement.querySelector('.roster-panel__progress');
      expect(progress).not.toBeNull();
      expect(progress.textContent.trim()).toBe('全部標記完成');
    });

    // 全班請假時一個都沒標，那不是「完成」—— 他根本沒東西可標
    it('全班請假不說成「全部標記完成」', async () => {
      await render(LEAVE_NOT_SYNCED);

      const progress = fixture.nativeElement.querySelector('.roster-panel__progress');
      expect(progress.textContent.trim()).toContain('請假');
    });

    /**
     * P0-2（Tester 抓到，計畫席找到確切成因）：原本的條件是
     * `markedCount() === 0 && exemptCount() > 0`，只涵蓋「全班都請假」。
     * 標了一部分、又有人請假豁免時（pendingCount 仍是 0）會落進 else，
     * 顯示「全部標記完成」——但班上明明有人根本沒被標記過，只是被豁免。
     * 這句話宣稱了一個沒發生的事實。
     */
    it('標了一部分、又有人請假時，不能說成「全部標記完成」', async () => {
      await render([...UNMARKED_FOR_PROGRESS, ...LEAVE_NOT_SYNCED]);
      const c = component as never as { setStatus(id: string, s: 'present' | 'absent'): void };
      c.setStatus('s1', 'present');
      c.setStatus('s2', 'absent');
      fixture.detectChanges();

      const progress = fixture.nativeElement.querySelector('.roster-panel__progress');
      expect(progress.textContent.trim()).not.toBe('全部標記完成');
      expect(progress.textContent.trim()).toBe('已標記 2 人・1 人請假');
    });

    it('請假的人算進「不需標記」的計數裡', async () => {
      await render(LEAVE_NOT_SYNCED);
      const c = component as never as { exemptText(): string };

      expect(c.exemptText()).toBe('1 人請假');
    });

    it('兩種請假的 chip 文案一樣 —— 差別不是老師該學的實作細節', async () => {
      await render(LEAVE_NOT_SYNCED);
      const notSynced = fixture.nativeElement.querySelector('.data-chip')?.textContent.trim();
      await render();
      const synced = fixture.nativeElement
        .querySelector('.roster-panel__row--on-leave .data-chip')
        ?.textContent.trim();
      expect(notSynced).toBe(synced);
    });

    it('「全部出席」跳過有請假單的人，不只跳過 on_leave', async () => {
      await render(LEAVE_NOT_SYNCED);
      (component as never as { markAllPresent(): void }).markAllPresent();
      expect(
        (component as never as { getStatus(id: string): unknown }).getStatus('not-synced'),
      ).toBeNull();
    });
  });

  /**
   * #2735：請假列「缺席」停用、「出席」改「有來」。
   * 擁有者回報：已請假的學生缺席鈕可按、按了選中紅色、存檔送 absent 蓋掉請假、底部把她算進已標記。
   * 兩種請假（on_leave 紀錄；只有假單、紀錄還沒套用 —— 回報那一位就是這種）都要守。
   */
  describe('請假列：缺席停用，「有來」是出口（#2735）', () => {
    const base = { grade: 'J1', school: '測試國中', leaveEndDate: null };
    const ON_LEAVE = {
      ...base,
      studentId: 'l1',
      studentName: '紀錄請假',
      recordId: 'r1',
      status: 'on_leave',
      hasLeaveRequest: true,
    };
    const NOT_SYNCED = {
      ...base,
      studentId: 'l2',
      studentName: '只有假單',
      recordId: null,
      status: null,
      hasLeaveRequest: true,
    };
    const NORMAL = {
      ...base,
      studentId: 'n1',
      studentName: '一般',
      recordId: null,
      status: null,
      hasLeaveRequest: false,
    };

    type Panel = {
      toggleCame(id: string): void;
      markAllPresent(): void;
      save(): void;
      getStatus(id: string): unknown;
    };
    const panel = () => component as never as Panel;
    const rowOf = (name: string) =>
      [...(fixture.nativeElement as HTMLElement).querySelectorAll('.roster-panel__row')].find((r) =>
        r.textContent?.includes(name),
      ) as HTMLElement;
    const btn = (row: HTMLElement, label: string) =>
      [...row.querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as
        HTMLButtonElement | undefined;

    for (const leave of [ON_LEAVE, NOT_SYNCED]) {
      it(`${leave.studentName}：缺席停用、說明在列上，出席改成「有來」`, async () => {
        await render([leave]);
        const row = rowOf(leave.studentName);
        expect(btn(row, '缺席')?.disabled).toBe(true);
        expect(btn(row, '缺席')?.getAttribute('aria-label')).toContain('請假中，不記缺席');
        expect(btn(row, '出席')).toBeUndefined();
        expect(btn(row, '有來')?.disabled).toBe(false);
        expect(row.textContent).toContain('請假中，不記缺席');
        expect(row.querySelector('.data-chip')?.textContent?.trim()).toBe('請假');
      });
    }

    it('請了假卻有到班卡：旁註幾點有刷卡；按了「有來」就收起來（#3256）', async () => {
      const at = '2026-04-02T09:40:00Z';
      await render([
        { ...ON_LEAVE, checkedInAt: at, checkInSource: 'scan' },
        { ...NOT_SYNCED, checkedInAt: at, checkInSource: 'manual' },
        { ...NORMAL, checkedInAt: at, checkInSource: 'scan' },
      ]);
      const note = (name: string) =>
        rowOf(name)
          .querySelector('[data-testid="leave-card"]')
          ?.textContent?.replace(/\s+/g, ' ')
          .trim() ?? null;
      expect(note(ON_LEAVE.studentName)).toBe('17:40 有刷卡');
      expect(note(NOT_SYNCED.studentName)).toBe('17:40 有到班');
      expect(note(NORMAL.studentName)).toBeNull();
      btn(rowOf(ON_LEAVE.studentName), '有來')!.click();
      fixture.detectChanges();
      expect(note(ON_LEAVE.studentName)).toBeNull();
    });

    describe('停權期間、繳費前（R47，#3402）', () => {
      const SUSPENDED = { ...NORMAL, studentId: 'p1', studentName: '停一', pause: 'suspended' };
      const UNPAID = { ...NORMAL, studentId: 'p2', studentName: '還沒繳', pause: 'unpaid' };
      const progress = () =>
        (fixture.nativeElement as HTMLElement)
          .querySelector('.roster-panel__progress')!
          .textContent!.trim();

      it('照列、標哪一種，不算在籍、不算未標記，「全部出席」跳過', async () => {
        await render([NORMAL, SUSPENDED, UNPAID]);
        const el = fixture.nativeElement as HTMLElement;
        const chips = [...el.querySelectorAll('[data-testid="off-chip"]')];
        expect(chips.map((c) => c.textContent!.trim())).toEqual(['停權', '繳費前']);
        expect(el.querySelector('[data-testid="roster-headcount"]')!.textContent!.trim()).toBe(
          '在籍 1 · 停權 1 · 繳費前 1',
        );
        expect(progress()).toBe('還有 1 人未標記');
        panel().markAllPresent();
        fixture.detectChanges();
        expect(progress()).toBe('已標記 1 人・1 人停權、1 人繳費前');
        panel().save();
        expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
          eventId: 'event-1',
          updates: [{ studentId: 'n1', status: 'present' }],
        });
      });

      it('老師不能標，寫請行政補登；行政可以按「有來」，沒有缺席可按', async () => {
        await render([SUSPENDED]);
        expect(btn(rowOf('停一'), '有來')!.disabled).toBe(true);
        expect(rowOf('停一').textContent).toContain('停權，不算缺席；有來上的請行政補登');
        panelCanMakeUp = true;
        await render([SUSPENDED]);
        expect(btn(rowOf('停一'), '缺席')!.disabled).toBe(true);
        btn(rowOf('停一'), '有來')!.click();
        fixture.detectChanges();
        expect(rowOf('停一').querySelector('.data-chip')!.textContent!.trim()).toBe('停權 · 有來');
        panel().save();
        expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
          eventId: 'event-1',
          updates: [{ studentId: 'p1', status: 'present' }],
        });
      });

      it('補登過又取消：送 null 清掉那筆，不變成請假', async () => {
        panelCanMakeUp = true;
        await render([{ ...UNPAID, status: 'present' }]);
        btn(rowOf('還沒繳'), '有來')!.click();
        fixture.detectChanges();
        panel().save();
        expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
          eventId: 'event-1',
          updates: [{ studentId: 'p2', status: null }],
        });
      });

      it('老師：行政補登過「有來」的不送，只送正常的人；回報的出席人數仍算他', async () => {
        await render([NORMAL, { ...SUSPENDED, status: 'present' }]);
        panel().markAllPresent();
        panel().save();
        expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
          eventId: 'event-1',
          updates: [{ studentId: 'n1', status: 'present' }],
        });
        expect(dialogRefMock.close).toHaveBeenCalledWith(
          expect.objectContaining({ presentCount: 2, absentCount: 0 }),
        );
      });

      it('存檔回報的請假人數不含停權、繳費前的人', async () => {
        await render([NORMAL, ON_LEAVE, SUSPENDED, { ...UNPAID, hasLeaveRequest: true }]);
        panel().markAllPresent();
        panel().save();
        expect(dialogRefMock.close).toHaveBeenCalledWith(
          expect.objectContaining({ presentCount: 1, onLeaveCount: 1 }),
        );
      });

      it('老師：名單只剩補登過的人，不打 API、說沒有要記錄的，不當成存好了', async () => {
        await render([{ ...SUSPENDED, status: 'present' }]);
        panel().save();
        fixture.detectChanges();
        expect(attendanceServiceMock.batchUpdate).not.toHaveBeenCalled();
        expect(dialogRefMock.close).not.toHaveBeenCalled();
        expect((fixture.nativeElement as HTMLElement).textContent).toContain(
          '沒有出缺席需要記錄。',
        );
        expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('，沒有出缺席');
      });
    });

    it('一般學生的缺席照常可按', async () => {
      await render([NORMAL]);
      expect(btn(rowOf('一般'), '缺席')?.disabled).toBe(false);
    });

    it('按「有來」：標籤變「請假 · 有來」、說明收起來，存檔只送這一堂 present', async () => {
      await render([NORMAL, NOT_SYNCED]);
      btn(rowOf('只有假單'), '有來')!.click();
      panel().toggleCame('n1'); // 一般學生也標出席，讓 pending 歸零
      fixture.detectChanges();
      const row = rowOf('只有假單');
      expect(row.querySelector('.data-chip')?.textContent?.trim()).toBe('請假 · 有來');
      expect(row.querySelector('[aria-pressed="true"]')?.textContent?.trim()).toBe('有來');
      expect(row.textContent).not.toContain('請假中，不記缺席');

      panel().save();
      expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
        eventId: 'event-1',
        updates: [
          { studentId: 'n1', status: 'present' },
          { studentId: 'l2', status: 'present' },
        ],
      });
    });

    it('「有來」再按一次回到請假：不送', async () => {
      await render([NORMAL, ON_LEAVE]);
      panel().toggleCame('l1');
      panel().toggleCame('l1');
      panel().toggleCame('n1');
      panel().save();
      expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
        eventId: 'event-1',
        updates: [{ studentId: 'n1', status: 'present' }],
      });
    });

    it('底部「已標記 N 人」不算沒按「有來」的請假者，按了才算', async () => {
      await render([NORMAL, ON_LEAVE, NOT_SYNCED]);
      panel().toggleCame('n1');
      fixture.detectChanges();
      const progress = () =>
        fixture.nativeElement.querySelector('.roster-panel__progress').textContent.trim();
      expect(progress()).toBe('已標記 1 人・2 人請假');
      panel().toggleCame('l2');
      fixture.detectChanges();
      expect(progress()).toBe('已標記 2 人・1 人請假');
    });

    it('「全部出席」不動請假的人（兩種都是）', async () => {
      await render([NORMAL, ON_LEAVE, NOT_SYNCED]);
      panel().markAllPresent();
      expect(panel().getStatus('n1')).toBe('present');
      expect(panel().getStatus('l1')).toBeNull();
      expect(panel().getStatus('l2')).toBeNull();
    });

    it('紀錄是 absent 又有假單：不顯示成選中缺席，也不再送 absent', async () => {
      await render([{ ...NOT_SYNCED, recordId: 'r2', status: 'absent' }]);
      const row = rowOf('只有假單');
      expect(row.querySelector('[aria-pressed="true"]')).toBeNull();
      panel().save();
      expect(attendanceServiceMock.batchUpdate).not.toHaveBeenCalled();
    });

    it('紀錄已是 present（上次按過有來）：載入就是「請假 · 有來」', async () => {
      await render([{ ...ON_LEAVE, status: 'present' }]);
      expect(rowOf('紀錄請假').querySelector('.data-chip')?.textContent?.trim()).toBe(
        '請假 · 有來',
      );
    });

    // #2751 審核席：on_leave 這半要單獨驗（上面 ON_LEAVE 同時帶 hasLeaveRequest）—— 假單已撤、紀錄還在
    it('紀錄是 on_leave、假單已撤：一樣是請假列（缺席停用、不算待標記、全部出席跳過）', async () => {
      const RECORD_ONLY = {
        ...ON_LEAVE,
        studentId: 'l3',
        studentName: '只有紀錄',
        hasLeaveRequest: false,
      };
      await render([NORMAL, RECORD_ONLY]);
      expect(btn(rowOf('只有紀錄'), '缺席')?.disabled).toBe(true);
      expect((component as never as { pendingCount(): number }).pendingCount()).toBe(1);
      panel().markAllPresent();
      expect(panel().getStatus('l3')).toBeNull();
    });

    // #2751 審核席：onLeaveCount 傳給課堂頁與老師課表 —— 兩種請假、扣掉按了有來的
    // 舊算法（只數 on_leave 紀錄）在這裡是 1：兩位只有假單的不算、按了有來的 on_leave 反而算
    it('存檔關閉時 onLeaveCount 只算沒按「有來」的請假者（兩種請假都算）', async () => {
      const NOT_SYNCED_2 = { ...NOT_SYNCED, studentId: 'l4', studentName: '只有假單二' };
      await render([NORMAL, NOT_SYNCED, NOT_SYNCED_2, ON_LEAVE]);
      panel().toggleCame('n1');
      panel().toggleCame('l1');
      panel().save();
      expect(dialogRefMock.close).toHaveBeenCalledWith(
        expect.objectContaining({ presentCount: 2, absentCount: 0, onLeaveCount: 2 }),
      );
    });

    // #2751：上次存過「有來」這次取消 —— 明確送 on_leave 改回請假，全班只剩他也照送
    it('已存的「有來」取消後存檔：送 on_leave 改回請假（名單只有他也照送）', async () => {
      await render([{ ...NOT_SYNCED, recordId: 'r2', status: 'present' }]);
      panel().toggleCame('l2');
      panel().save();
      expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
        eventId: 'event-1',
        updates: [{ studentId: 'l2', status: 'on_leave' }],
      });
    });

    it('沒存過有來、按了又取消：不送（交給後端補 on_leave）', async () => {
      await render([NORMAL, NOT_SYNCED]);
      panel().toggleCame('l2');
      panel().toggleCame('l2');
      panel().toggleCame('n1');
      panel().save();
      expect(attendanceServiceMock.batchUpdate).toHaveBeenCalledWith({
        eventId: 'event-1',
        updates: [{ studentId: 'n1', status: 'present' }],
      });
    });

    it('面板上沒有「他來了」（銷假會動假單；整張撤銷走管理端請假頁）', async () => {
      await render([ON_LEAVE]);
      expect(fixture.nativeElement.textContent).not.toContain('他來了');
      expect(fixture.nativeElement.textContent).not.toContain('一併取消');
    });
  });

  // 「零人」跟「零個待標記」是兩件事 —— 空名單落進「全部標記完成」是空話
  describe('空名單', () => {
    it('進度說沒有學生，不是「全部標記完成」', async () => {
      await render([]);

      const progress = fixture.nativeElement.querySelector('.roster-panel__progress');
      expect(progress.textContent.trim()).toBe('這堂課沒有學生');
    });

    it('存檔說沒有學生，不是「都在請假中」', async () => {
      await render([]);
      const c = component as never as { save(): void; notice(): { detail: string } | null };

      c.save();

      expect(attendanceServiceMock.batchUpdate).not.toHaveBeenCalled();
      expect(c.notice()?.detail).toContain('沒有學生');
    });

    it('列表區說明該去哪裡加人', async () => {
      await render([]);

      expect(fixture.nativeElement.querySelector('.roster-panel__empty')).not.toBeNull();
    });
  });

  /**
   * P1（Tester 抓到）：改了點名沒存就關閉，零提醒靜默丟棄。這裡的「改動」
   * 特指跟載入時的快照不同的部分——已經存過的紀錄不算未儲存。
   */
  describe('關閉前的未儲存改動提醒', () => {
    function stubConfirmDialog(confirmed: boolean) {
      const dialogService = fixture.debugElement.injector.get(DialogService);
      return vi
        .spyOn(dialogService, 'open')
        .mockReturnValue({ onClose: of(confirmed) } as ReturnType<DialogService['open']>);
    }

    it('沒有任何改動時直接關閉，不跳確認', async () => {
      await render();
      const openSpy = stubConfirmDialog(true);
      (component as never as { close(): void }).close();

      expect(openSpy).not.toHaveBeenCalled();
      expect(dialogRefMock.close).toHaveBeenCalledWith();
    });

    it('有未儲存的新標記時，關閉會先跳確認，取消就不關', async () => {
      const UNMARKED = [
        {
          studentId: 's1',
          studentName: '甲',
          grade: 'J1',
          school: '測試國中',
          recordId: null,
          status: null,
        },
      ];
      await render(UNMARKED);
      const openSpy = stubConfirmDialog(false);
      (component as never as { setStatus(id: string, s: 'present' | 'absent'): void }).setStatus(
        's1',
        'present',
      );
      (component as never as { close(): void }).close();

      expect(openSpy).toHaveBeenCalled();
      expect(dialogRefMock.close).not.toHaveBeenCalled();
    });

    it('確認離開後才真的關閉', async () => {
      const UNMARKED = [
        {
          studentId: 's1',
          studentName: '甲',
          grade: 'J1',
          school: '測試國中',
          recordId: null,
          status: null,
        },
      ];
      await render(UNMARKED);
      stubConfirmDialog(true);
      (component as never as { setStatus(id: string, s: 'present' | 'absent'): void }).setStatus(
        's1',
        'present',
      );
      (component as never as { close(): void }).close();

      expect(dialogRefMock.close).toHaveBeenCalledWith();
    });

    // 已經存過的紀錄（載入時就有的 status）不算「未儲存」，不該觸發確認
    it('已有紀錄的學生不算未儲存改動', async () => {
      await render(); // DEFAULT_STUDENTS 裡 student-present 載入時就是 present
      const openSpy = stubConfirmDialog(true);
      (component as never as { close(): void }).close();

      expect(openSpy).not.toHaveBeenCalled();
      expect(dialogRefMock.close).toHaveBeenCalledWith();
    });
  });
});
