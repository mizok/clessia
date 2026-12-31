import { EnrollmentsService } from '@core/enrollments.service';
import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NEVER, of, throwError } from 'rxjs';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { Subject } from 'rxjs';
import { vi } from 'vitest';

import {
  ClassFormDialogComponent,
  classSaveErrorText,
  slotPeriodLabel,
} from './class-form-dialog.component';
import { ClassEndDialogComponent } from '../class-end-dialog/class-end-dialog.component';
import { ClassReopenDialogComponent } from '../class-reopen-dialog/class-reopen-dialog.component';
import { SystemClockService, taipeiDateString } from '@core/system-clock.service';
import { ClassesService } from '@core/classes.service';
import { AuthService } from '@core/auth.service';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { CampusesService } from '@core/campuses.service';

describe('ClassFormDialogComponent', () => {
  let fixture: ComponentFixture<ClassFormDialogComponent>;
  let component: ClassFormDialogComponent;
  let classesServiceMock: Partial<ClassesService>;
  let messageServiceMock: Pick<MessageService, 'add'>;
  const dialogRefMock = { close: vi.fn() };
  // 排課衝突警告是另一支 DynamicDialog。用一個可控的 onClose 才測得到
  // 「使用者按了什麼」對應「有沒有真的儲存」。
  let conflictClose$: Subject<boolean | undefined>;
  let dialogServiceMock: { open: ReturnType<typeof vi.fn> };
  /** #1175：目錄參考價要 `manage_finance` —— 預設沒有（大多數既有測試的情境） */
  let canManageFinance = false;
  let feeTemplatesMock: { list: ReturnType<typeof vi.fn> };

  const enrollmentsMock = { list: vi.fn() };
  let campusesMock: { listClassrooms: ReturnType<typeof vi.fn> };
  beforeEach(async () => {
    campusesMock = {
      listClassrooms: vi.fn().mockReturnValue(
        of({
          data: [
            { id: 'room-a', name: 'A 教室' },
            { id: 'room-b', name: 'B 教室' },
          ],
        }),
      ),
    };
    classesServiceMock = {
      // 編輯時表單重讀詳情（#1100 #22）：回傳開表單時給的那份
      get: vi.fn(() => of({ data: TestBed.inject(DynamicDialogConfig).data.cls })),
      checkScheduleConflicts: vi.fn().mockReturnValue(of({ conflicts: [] })),
      create: vi.fn().mockReturnValue(of({ data: { id: 'class-1' } as any })),
      update: vi.fn().mockReturnValue(of({ data: { id: 'class-1' } as any })),
      deleteSchedule: vi.fn().mockReturnValue(of({ success: true })),
      updateSchedule: vi.fn().mockReturnValue(of({ data: {} })),
      addSchedule: vi.fn().mockReturnValue(
        of({
          data: {
            id: 'sch-1',
            classId: 'class-1',
            weekday: 1,
            startTime: '09:00:00',
            endTime: '11:00:00',
            teacherId: null,
            effectiveTo: null,
          },
        }),
      ),
    };

    messageServiceMock = {
      add: vi.fn(),
    };

    // `dialogRefMock` 是模組層的 const，`vi.fn()` 不會自己重置 ——
    // 不清的話「這條測試有沒有關閉對話框」實際上是在問
    // 「**前面所有測試加起來**有沒有關過」，而那會隨測試順序改變答案。
    dialogRefMock.close.mockClear();

    canManageFinance = false;
    feeTemplatesMock = {
      list: vi.fn().mockReturnValue(
        of({
          data: [
            { id: 'fee-1', name: '國中月繳', billingMode: 'monthly', amount: 4500, isActive: true },
          ],
        }),
      ),
    };

    conflictClose$ = new Subject<boolean | undefined>();
    dialogServiceMock = { open: vi.fn().mockReturnValue({ onClose: conflictClose$ }) };

    await TestBed.configureTestingModule({
      imports: [ClassFormDialogComponent],
      providers: [
        { provide: ClassesService, useValue: classesServiceMock },
        { provide: MessageService, useValue: messageServiceMock },
        { provide: DynamicDialogRef, useValue: dialogRefMock },
        { provide: DialogService, useValue: dialogServiceMock },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => p === 'manage_finance' && canManageFinance },
        },
        { provide: FeeTemplatesService, useValue: feeTemplatesMock },
        { provide: CampusesService, useValue: campusesMock },
        { provide: EnrollmentsService, useValue: enrollmentsMock },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              cls: null,
              course: {
                id: 'course-1',
                campusId: 'campus-1',
                subjectId: 'subject-1',
                name: '測試課程',
              },
              staff: [],
              campuses: [],
            },
          },
        },
      ],
    })
      // **元件層的 `providers: [DialogService]` 會遮蔽 TestBed 的 provider** ——
      // 不 override 的話元件拿到的是真的 service，mock 永遠不會被呼叫，
      // 而「沒被呼叫」在只斷言 not.toHaveBeenCalled 的測試裡看起來像通過。
      .overrideComponent(ClassFormDialogComponent, {
        set: { providers: [{ provide: DialogService, useValue: dialogServiceMock }] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(ClassFormDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    // A6：新增班級一開就有一筆時段 —— 建班的測試先替它選好老師（老師選填，這只是讓情境接近實際）
    if (!(component as any).isEditing())
      (component as any).updateScheduleEntry(0, 'teacherId', 't-1');
  });

  describe('送出被擋：捲到出問題的那一欄並放進游標（#3566）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const settle = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      await new Promise((r) => requestAnimationFrame(r));
    };
    const label = (e: Element) =>
      e.id || e.closest('label')?.textContent?.trim() || e.getAttribute('aria-labelledby');
    type Form = any;
    const good = (c: Form) => {
      c.updateForm('name', '國中數學 A 班');
      c.updateScheduleEntry(0, 'weekday', 1);
      c.updateScheduleEntry(0, 'startTime', '09:00');
      c.updateScheduleEntry(0, 'endTime', '11:00');
    };

    it.each<[string, (c: Form) => void, string]>([
      ['沒有名稱', (c) => c.updateForm('name', ' '), 'class-name'],
      ['人數 0', (c) => c.updateForm('maxStudents', 0), 'class-cap'],
      ['沒有開始時間', (c) => c.updateScheduleEntry(0, 'startTime', ''), '開始'],
      ['沒有結束時間', (c) => c.updateScheduleEntry(0, 'endTime', ''), '結束'],
      ['結束早於開始', (c) => c.updateScheduleEntry(0, 'endTime', '08:00'), '結束'],
      ['開始日期太早', (c) => c.onStartDateChange('2000-01-01'), 'class-start'],
      [
        '結束日期早於開始日期',
        (c) => {
          c.onStartDateChange('2999-02-01');
          c.onEndDateChange('2999-01-01');
        },
        'class-end',
      ],
    ])('%s', async (_, spoil, field) => {
      const c = component as Form;
      good(c);
      spoil(c);
      await settle();
      expect(el().querySelector('[aria-invalid="true"]')).toBeNull();
      c.save();
      await settle();
      const at = document.activeElement!;
      expect(label(at)).toBe(field);
      expect(at.getAttribute('aria-invalid')).toBe('true');
      const why = el().querySelector(`#${at.getAttribute('aria-describedby')}`);
      expect(why?.textContent?.trim()).toBe(c.formValidationMessage());
      expect(classesServiceMock.create).not.toHaveBeenCalled();
    });

    it('沒選星期：游標在星期那個下拉', async () => {
      const c = component as Form;
      good(c);
      c.updateScheduleEntry(0, 'weekday', null);
      c.save();
      await settle();
      const at = document.activeElement!;
      expect(at.getAttribute('role')).toBe('combobox');
      expect(el().querySelector(`#${at.getAttribute('aria-labelledby')}`)?.textContent).toContain(
        '星期',
      );
    });

    it('時段重疊：到兩筆裡第一筆可以改的，已存的那筆跳過', async () => {
      const c = component as Form;
      good(c);
      c.addScheduleEntry();
      c.updateScheduleEntry(1, 'weekday', 1);
      c.updateScheduleEntry(1, 'startTime', '10:00');
      c.updateScheduleEntry(1, 'endTime', '12:00');
      c.scheduleEntries.update((list: Form[]) => [{ ...list[0], id: 'saved' }, list[1]]);
      await settle();
      expect(c.formValidationMessage()).toContain('重疊');
      c.save();
      await settle();
      expect(label(document.activeElement!)).toBe('開始');
      expect((document.activeElement as HTMLInputElement).value).toBe('10:00');
    });

    it('改好那一欄就不標了；下一個問題要再按送出才標', async () => {
      const c = component as Form;
      good(c);
      c.updateForm('name', '');
      c.updateForm('maxStudents', 0);
      c.save();
      await settle();
      expect(document.activeElement?.id).toBe('class-name');
      c.updateForm('name', 'A 班');
      await settle();
      expect(el().querySelector('[aria-invalid="true"]')).toBeNull();
      c.save();
      await settle();
      expect(document.activeElement?.id).toBe('class-cap');
    });
  });

  it('新時段的生效日是台灣的今天，不看裝置日期（R34，#3371）', () => {
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(ClassFormDialogComponent).componentInstance as any;
    expect(c.today).toBe('2031-08-01');
  });

  describe('A6 .fdlg 動作列（還沒填不鎖死）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const why = () => el().querySelector('.form-dialog__why')!.textContent!.trim();
    const submit = () =>
      [...el().querySelectorAll<HTMLButtonElement>('.form-dialog__footer button')].find(
        (b) => b.textContent!.trim() === '建立班級',
      )!;

    it('班名空著：送出鈕不 disabled、只標 aria-disabled，按了寫「還沒填」、不送出', () => {
      expect(submit().disabled).toBe(false);
      expect(submit().getAttribute('aria-disabled')).toBe('true');
      expect(why()).toBe('還沒填：開課班名稱');
      submit().click();
      expect(classesServiceMock.create).not.toHaveBeenCalled();
    });

    it('人數上限清空：寫「人數上限要大於 0」', () => {
      (component as any).updateForm('name', 'A 班');
      (component as any).updateForm('maxStudents', null);
      fixture.detectChanges();
      expect(why()).toBe('人數上限要大於 0');
    });

    // #3060：狀態不在表單裡（停用只走列上「⋯」的停用對話框）；建班不帶 isActive
    it('沒有狀態控制項；填了日期：建班不帶 isActive，日期是 yyyy-MM-dd 字串', () => {
      (component as any).updateForm('name', 'A 班');
      fixture.detectChanges();
      expect(el().querySelector('input[name="class-status"]')).toBeNull();
      expect(el().querySelector('#class-status')).toBeNull();
      (component as any).onStartDateChange('2099-01-05');
      fixture.detectChanges();
      submit().click();
      const input = (classesServiceMock.create as any).mock.calls[0][0];
      expect(input).not.toHaveProperty('isActive');
      expect(input.startDate).toBe('2099-01-05');
      expect(input.endDate).toBeNull();
    });
  });

  describe('A6 .slot 時段列（#2089）', () => {
    const c = () => component as any;

    // 計畫席 11-02（R5）：時段老師選填 —— D4 以來時段可以沒有老師，必選會擋住還沒有該科老師的分校建班
    it('時段沒選老師：照樣送出，動作列提示「第 N 筆時段還沒排老師」', () => {
      c().updateForm('name', 'A 班');
      c().updateScheduleEntry(0, 'teacherId', null);
      expect(c().formValidationMessage()).toBeNull();
      expect(c().whyText()).toBe('第 1 筆時段還沒排老師，可以之後再排');
      c().save();
      expect(classesServiceMock.create).toHaveBeenCalled();
    });

    it('只剩一筆時按刪除：不刪，寫「至少要有一個時段」', () => {
      c().removeScheduleEntry(0);
      expect(c().scheduleEntries()).toHaveLength(1);
      expect(c().whyText()).toBe('至少要有一個時段');
    });

    it('K17 新增班級：時段沒有日期欄，生效期間送班期（沒結束日＝null）', async () => {
      c().onStartDateChange('2099-02-01');
      c().endDate.set('2099-06-30');
      c().updateForm('name', 'A 班');
      c().updateScheduleEntry(0, 'weekday', 3);
      c().addScheduleEntry();
      const added = c().scheduleEntries()[1];
      expect([added.weekday, added.teacherId, added.startTime]).toEqual([3, 't-1', '']);
      expect(c().formValidationMessage()).toBe('第 2 筆時段的結束要晚於開始');
      c().updateScheduleEntry(1, 'startTime', '14:00');
      c().updateScheduleEntry(1, 'endTime', '15:00');
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('#class-schedules input[type=date]')).toBeNull();
      c().save();
      await fixture.whenStable();
      const sent = (classesServiceMock.addSchedule as any).mock.calls.map((x: any[]) => x[1]);
      expect(sent[1]).toEqual(
        expect.objectContaining({
          effectiveFrom: '2099-02-01',
          effectiveTo: '2099-06-30',
          teacherId: 't-1',
        }),
      );
    });

    it('下一階班級：「沒有」＋同分校的其他班，不含自己', () => {
      TestBed.inject(DynamicDialogConfig).data.classes = [
        { id: 'k1', campusId: 'campus-1', courseName: '國一數學', name: 'A 班' },
        { id: 'k2', campusId: 'campus-2', courseName: '國一數學', name: 'B 班' },
      ];
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      expect(fixture.componentInstance['nextClassOptions']().map((o: any) => o.label)).toEqual([
        '沒有（不設升班路徑）',
        '國一數學 · A 班',
      ]);
      TestBed.inject(DynamicDialogConfig).data.classes = undefined;
    });
  });

  it('should block save when schedule entries overlap in same weekday', () => {
    (component as any).formData.set({
      name: '測試班級',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
    });
    (component as any).scheduleEntries.set([
      { weekday: 1, startTime: '09:00', endTime: '11:00', teacherId: 't-1', effectiveTo: null },
      { weekday: 1, startTime: '10:00', endTime: '12:00', teacherId: 't-1', effectiveTo: null },
    ]);

    (component as any).save();

    expect(classesServiceMock.create as any).not.toHaveBeenCalled();
    expect((component as any).formValidationMessage()).toContain('時段重疊');
  });

  describe('排課衝突警告', () => {
    const conflict = {
      scheduleIndex: 0,
      teacherName: '王老師',
      conflictingClassId: 'c-9',
      conflictingClassName: '八年級 A 班',
      conflictingCourseName: '數學',
      conflictingWeekday: 3,
      conflictingStartTime: '17:00:00',
      conflictingEndTime: '19:00:00',
    };

    const saveWithConflict = () => {
      (classesServiceMock.checkScheduleConflicts as any).mockReturnValue(
        of({ conflicts: [conflict] }),
      );
      (component as any).formData.set({
        name: '測試班級',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
      });
      (component as any).scheduleEntries.set([
        { weekday: 3, startTime: '17:00', endTime: '19:00', teacherId: 't-1', effectiveTo: null },
      ]);
      (component as any).save();
    };

    it('有衝突時開警告對話框，而且還沒儲存', () => {
      saveWithConflict();
      expect(dialogServiceMock.open).toHaveBeenCalledTimes(1);
      // 衝突資料要真的帶進去 —— 帶不進去對話框就是空的，
      // 而空的警告跟沒有警告一樣沒用
      expect(dialogServiceMock.open.mock.calls[0][1].data).toEqual({ conflicts: [conflict] });
      expect(classesServiceMock.create as any).not.toHaveBeenCalled();
    });

    it('按「仍要儲存」才會送出', () => {
      saveWithConflict();
      conflictClose$.next(true);
      expect(classesServiceMock.create as any).toHaveBeenCalled();
    });

    it('按「返回修改」不送出', () => {
      saveWithConflict();
      conflictClose$.next(false);
      expect(classesServiceMock.create as any).not.toHaveBeenCalled();
    });

    // **這一條是重點。** 按遮罩或 Esc 關掉時 PrimeNG 回傳 undefined ——
    // 把「沒有回答」讀成「答應了」，正是這個警告要防的事。
    it('按 Esc／點遮罩關掉（undefined）不能當成同意', () => {
      saveWithConflict();
      conflictClose$.next(undefined);
      expect(classesServiceMock.create as any).not.toHaveBeenCalled();
    });
  });

  describe('K18 時段期間小字（只在設過期間的時段寫日期）', () => {
    it.each([
      ['2026-02-02', null, '2026-02-02', '2026-06-26', '整個班期'],
      ['2026-02-02', '2026-06-26', '2026-02-02', '2026-06-26', '整個班期'],
      ['2026-03-01', null, '2026-02-02', '2026-06-26', '3/1 起'],
      ['2026-02-02', '2026-02-28', '2026-02-02', '2026-06-26', '到 2/28'],
      ['2026-03-01', '2026-05-31', '2026-02-02', null, '3/1 起，到 5/31'],
      ['2026-03-01', null, null, null, '整個班期'],
    ])('%s～%s（班 %s～%s）→ %s', (from, to, start, end, label) => {
      expect(slotPeriodLabel(from, to, start, end)).toBe(label);
    });
  });

  /** 課程管理規格 K 節（排課）；describe 名＝狀態 ID */
  describe('K 排課', () => {
    const why = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('.form-dialog__why')!
        .textContent!.trim();
    const mainLabel = () =>
      [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')]
        .at(-1)!
        .textContent!.trim();
    const fillNew = () => {
      (component as any).formData.set({
        name: '新班',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
      });
      (component as any).scheduleEntries.set([
        {
          key: 1,
          weekday: 3,
          startTime: '17:00',
          endTime: '19:00',
          teacherId: 't-1',
          effectiveTo: null,
        },
      ]);
    };
    const existing = {
      id: 'class-1',
      name: '舊班',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
      hasUpcomingSessions: true,
      schedules: [
        {
          id: 'sch-1',
          weekday: 1,
          startTime: '09:00:00',
          endTime: '11:00:00',
          teacherId: null,
          effectiveFrom: null,
          effectiveTo: null,
          classroomId: null,
        },
      ],
    };
    const recreate = (data: Record<string, unknown>) => {
      Object.assign(TestBed.inject(DynamicDialogConfig).data, data);
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
    };
    afterEach(() => {
      const d = TestBed.inject(DynamicDialogConfig).data;
      d.cls = null;
      delete d.addSchedule;
      delete d.onGenerate;
    });

    it('K17／K18 編輯：既有時段唯讀一行＋「從某天起改」；新加的從今天起到班期結束', async () => {
      recreate({
        cls: { ...existing, startDate: '2020-01-01', endDate: '2099-06-30' },
      });
      fixture.detectChanges();
      const row = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-part="slot-existing"]',
      )!;
      expect(row.textContent).toContain('週一 09:00–11:00');
      expect(row.querySelector('[data-part="slot-period"]')!.textContent!.trim()).toBe('整個班期');
      expect(row.querySelector('input')).toBeNull();
      expect([...row.querySelectorAll('button')].map((b) => b.textContent!.trim())).toContain(
        '從某天起改',
      );
      (component as any).addScheduleEntry();
      (component as any).updateScheduleEntry(1, 'startTime', '14:00');
      (component as any).updateScheduleEntry(1, 'endTime', '15:00');
      (component as any).save();
      await fixture.whenStable();
      expect((classesServiceMock.addSchedule as any).mock.calls[0][1]).toEqual(
        expect.objectContaining({
          effectiveFrom: taipeiDateString(Date.now()),
          effectiveTo: '2099-06-30',
        }),
      );
    });

    it('K17 撞課檢查：新時段帶班期送出', () => {
      fillNew();
      (component as any).onStartDateChange('2099-02-01');
      (component as any).endDate.set('2099-06-30');
      (component as any).save();
      expect((classesServiceMock.checkScheduleConflicts as any).mock.calls[0][0]).toEqual([
        expect.objectContaining({ effectiveFrom: '2099-02-01', effectiveTo: '2099-06-30' }),
      ]);
    });

    // R29（#3365）：結束日改早要先過提前結束視窗（取消之後的課、結束報名）；取消視窗＝什麼都不存
    describe('結束日改早（R29，#3365）', () => {
      const preview = {
        className: '舊班',
        campusName: '本校',
        fromDate: '2099-06-30',
        endDate: '2099-03-31',
        sessions: { count: 3, first: '2099-04-06', last: '2099-04-20' },
        ending: [],
        meals: [],
        paidAfter: [],
        paidAfterCount: 0,
      };
      beforeEach(() => {
        (classesServiceMock as any).endPreview = vi.fn(() => of({ data: preview }));
        recreate({ cls: { ...existing, startDate: '2020-01-01', endDate: '2099-06-30' } });
      });

      it('先開提前結束視窗；按取消不存', () => {
        (component as any).endDate.set('2099-03-31');
        (component as any).save();
        expect((classesServiceMock as any).endPreview).toHaveBeenCalledWith('class-1', {
          endDate: '2099-03-31',
        });
        expect(dialogServiceMock.open).toHaveBeenCalledWith(
          ClassEndDialogComponent,
          expect.objectContaining({
            data: expect.objectContaining({ mode: 'end', via: 'shorten', toDate: '2099-03-31' }),
          }),
        );
        conflictClose$.next(undefined);
        expect(classesServiceMock.update).not.toHaveBeenCalled();
        expect(dialogRefMock.close).not.toHaveBeenCalled();
      });

      it('處理完才存其餘欄位，不再開第二次', () => {
        (component as any).endDate.set('2099-03-31');
        (component as any).save();
        (conflictClose$ as Subject<unknown>).next({ mode: 'end' });
        // 結束日提前結束已經寫了，不再送
        expect(classesServiceMock.update).toHaveBeenCalledTimes(1);
        expect((classesServiceMock.update as any).mock.calls[0][1]).not.toHaveProperty('endDate');
        expect((classesServiceMock as any).endPreview).toHaveBeenCalledTimes(1);
      });

      it('處理完但其餘欄位存失敗，再改得更早：要再開一次視窗（R6）', () => {
        (classesServiceMock.update as any).mockReturnValueOnce(
          throwError(() => ({ error: { error: '存不進去' } })),
        );
        (component as any).endDate.set('2099-03-31');
        (component as any).save();
        (conflictClose$ as Subject<unknown>).next({ mode: 'end' });
        (component as any).endDate.set('2099-03-15');
        (component as any).save();
        expect((classesServiceMock as any).endPreview).toHaveBeenLastCalledWith('class-1', {
          endDate: '2099-03-15',
        });
        expect((classesServiceMock as any).endPreview).toHaveBeenCalledTimes(2);
      });

      it('原本沒設結束日、第一次設：也先開提前結束視窗', () => {
        recreate({ cls: { ...existing, startDate: '2020-01-01', endDate: null } });
        (component as any).endDate.set('2099-03-31');
        (component as any).save();
        expect((classesServiceMock as any).endPreview).toHaveBeenCalledWith('class-1', {
          endDate: '2099-03-31',
        });
        expect(classesServiceMock.update).not.toHaveBeenCalled();
      });

      it('沒改結束日：不送結束日，別人剛改過時不會蓋回去（#3522）', () => {
        (component as any).save();
        expect(classesServiceMock.update).toHaveBeenCalledTimes(1);
        expect((classesServiceMock.update as any).mock.calls[0][1]).not.toHaveProperty('endDate');
      });

      describe('改晚或清空（#3469）', () => {
        const required = () =>
          throwError(() => ({ status: 409, error: { code: 'CLASS_REOPEN_REQUIRED' } }));
        const sent = (i: number) => (classesServiceMock.update as any).mock.calls[i][1];
        beforeEach(() => {
          (classesServiceMock as any).reopenPreview = vi.fn(() =>
            of({ data: { className: '班', stage: 'running' } }),
          );
        });

        it('後端說不用問（還沒開課、沒人報名）：直接存，不開視窗', () => {
          (component as any).endDate.set('2099-12-31');
          (component as any).save();
          expect(dialogServiceMock.open).not.toHaveBeenCalled();
          expect(sent(0)).toMatchObject({ endDate: '2099-12-31' });
        });

        it.each([
          ['2099-12-31', '2099-12-31'],
          ['', null],
        ])(
          '要先問誰繼續上（改成「%s」）：開視窗一次，做完再存其餘欄位、不送結束日',
          (value, end) => {
            (classesServiceMock.update as any).mockReturnValueOnce(required());
            (component as any).endDate.set(value);
            (component as any).save();
            expect(dialogServiceMock.open).toHaveBeenCalledWith(
              ClassReopenDialogComponent,
              expect.objectContaining({ data: expect.objectContaining({ endDate: end }) }),
            );
            (conflictClose$ as Subject<unknown>).next({
              endDate: end,
              sessionIds: [],
              generate: false,
            });
            expect(dialogServiceMock.open).toHaveBeenCalledTimes(1);
            expect(classesServiceMock.update).toHaveBeenCalledTimes(2);
            expect(sent(1)).not.toHaveProperty('endDate');
          },
        );

        it('視窗取消：不再存、表單留著', () => {
          (classesServiceMock.update as any).mockReturnValueOnce(required());
          (component as any).endDate.set('2099-12-31');
          (component as any).save();
          conflictClose$.next(undefined);
          expect(classesServiceMock.update).toHaveBeenCalledTimes(1);
          expect(dialogRefMock.close).not.toHaveBeenCalled();
          expect((component as any).loading()).toBe(false);
        });

        it('同一次存檔又改了時段的時間：不送時段的結束日，延好的不被蓋回', () => {
          (component as any).updateScheduleEntry(0, 'endTime', '11:30');
          (component as any).save();
          const patch = (classesServiceMock as any).updateSchedule.mock.calls.at(-1)[2];
          expect(patch).toMatchObject({ endTime: '11:30' });
          expect(patch).not.toHaveProperty('effectiveTo');
        });
      });
    });

    it('K17 本地重疊看班期：新時段跟一段在班期開始前就結束的舊時段同時間，不算重疊', () => {
      const old = {
        ...existing.schedules[0],
        id: 'old',
        effectiveFrom: '2099-01-01',
        effectiveTo: '2099-02-28',
      };
      (classesServiceMock.get as any) = vi.fn(() =>
        of({ data: { ...existing, startDate: '2099-03-01', schedules: [old] } }),
      );
      recreate({ cls: { ...existing, startDate: '2099-03-01', schedules: [old] } });
      (component as any).addScheduleEntry();
      (component as any).updateScheduleEntry(1, 'weekday', 1);
      (component as any).updateScheduleEntry(1, 'startTime', '09:00');
      (component as any).updateScheduleEntry(1, 'endTime', '11:00');
      expect((component as any).formValidationMessage()).toBeNull();
      // 班期改成跟舊段重疊 → 才算重疊
      (component as any).onStartDateChange('');
      (component as any).startDate.set('2099-02-01');
      expect((component as any).formValidationMessage()).toContain('時段重疊');
    });

    it('K4 按了「直接儲存」就清旗標：失敗回來後主鈕變回原字，下次照樣檢查撞課', () => {
      (classesServiceMock.checkScheduleConflicts as any).mockReturnValue(
        throwError(() => ({ status: 0 })),
      );
      fillNew();
      (component as any).save();
      (classesServiceMock.create as any).mockReturnValue(throwError(() => ({ status: 0 })));
      (component as any).save();
      fixture.detectChanges();
      expect((component as any).conflictCheckFailed()).toBe(false);
      expect(mainLabel()).toBe('建立班級');
      (classesServiceMock.checkScheduleConflicts as any).mockClear();
      (component as any).save();
      expect(classesServiceMock.checkScheduleConflicts).toHaveBeenCalledTimes(1);
    });

    it('K7 重送時把上次的錯誤字清掉', () => {
      (classesServiceMock.create as any).mockReturnValue(throwError(() => ({ status: 403 })));
      fillNew();
      (component as any).save();
      expect((component as any).submitError()).toBe('你沒有這個分校的權限。');
      // 沒存成要跟一般說明長得不一樣
      fixture.detectChanges();
      const why = (fixture.nativeElement as HTMLElement).querySelector('.form-dialog__why')!;
      expect(why.classList).toContain('text-error-700');
      (classesServiceMock.create as any).mockReturnValue(NEVER);
      (component as any).save();
      expect((component as any).submitError()).toBeNull();
    });

    it('上過課的班開始日改晚：照後端的句子寫，不能只寫沒有送出（#3529）', () => {
      const error = '這班 9/3 就有人來上課，開始日不能晚於這天。';
      expect(classSaveErrorText({ status: 400, error: { error } })).toBe(error);
    });

    it('K7／K14 原因句：404＝已經不在了', () => {
      expect(classSaveErrorText({ status: 404 })).toBe('這個班或課程已經不在了，重新整理後再試。');
    });

    it('K6 有未來課堂、但沒改時段（只改名稱）：不提醒', async () => {
      recreate({ cls: existing, onGenerate: vi.fn() });
      (component as any).updateForm('name', '新名字');
      (component as any).save();
      await fixture.whenStable();
      expect(dialogRefMock.close).toHaveBeenCalled();
      expect(messageServiceMock.add).not.toHaveBeenCalled();
    });

    it('K6 新增班級：不提醒', async () => {
      recreate({ cls: null, onGenerate: vi.fn() });
      fillNew();
      (component as any).save();
      await fixture.whenStable();
      expect(dialogRefMock.close).toHaveBeenCalled();
      expect(messageServiceMock.add).not.toHaveBeenCalled();
    });

    it('K1 從「加時段」進來、時段是空的：新增一筆', () => {
      (classesServiceMock.get as any) = vi.fn(() => of({ data: { ...existing, schedules: [] } }));
      recreate({ cls: { ...existing, schedules: [] }, addSchedule: true });
      expect((component as any).scheduleEntries().length).toBe(1);
    });

    it('K4 撞課檢查讀不到：不存、寫原因、主鈕「直接儲存」；再按才存', () => {
      (classesServiceMock.checkScheduleConflicts as any).mockReturnValue(
        throwError(() => ({ status: 0 })),
      );
      fillNew();
      (component as any).save();
      fixture.detectChanges();
      expect(classesServiceMock.create as any).not.toHaveBeenCalled();
      expect(why()).toBe('沒有檢查到老師有沒有撞課，可能是連線問題。');
      expect(mainLabel()).toBe('直接儲存');
      (component as any).save();
      expect(classesServiceMock.create as any).toHaveBeenCalledTimes(1);
    });

    it.each([
      [0, '沒有送出，可能是連線問題，請再按一次。'],
      [403, '你沒有這個分校的權限。'],
      [409, '時段重疊'],
    ])('K7 寫入失敗 %s：對話框不關、底部寫原因', (status, text) => {
      (classesServiceMock.create as any).mockReturnValue(
        throwError(() => ({ status, error: { error: '時段重疊' } })),
      );
      fillNew();
      (component as any).save();
      fixture.detectChanges();
      expect(dialogRefMock.close).not.toHaveBeenCalled();
      expect(why()).toBe(text);
    });

    it('K6 改了時段、這班有未來的課堂：toast 帶〔產生課堂〕，按了開產生課堂', async () => {
      const onGenerate = vi.fn();
      recreate({ cls: existing, onGenerate });
      (component as any).updateScheduleEntry(0, 'endTime', '12:00');
      (component as any).save();
      await fixture.whenStable();
      const msg = (messageServiceMock.add as any).mock.calls.at(-1)[0];
      expect(msg.detail).toBe('已經產生的課堂不會自己變，要補新時段的課按「產生課堂」');
      expect(msg.data.action.label).toBe('產生課堂');
      msg.data.action.run();
      expect(onGenerate).toHaveBeenCalledWith('class-1');
      expect(dialogRefMock.close).toHaveBeenCalled();
    });

    it('K6 只改名稱、或沒有未來的課堂：不發這句', async () => {
      recreate({ cls: existing, onGenerate: vi.fn() });
      (component as any).updateForm('name', '新名字');
      (component as any).save();
      recreate({ cls: { ...existing, hasUpcomingSessions: false }, onGenerate: vi.fn() });
      (component as any).updateScheduleEntry(0, 'endTime', '12:00');
      (component as any).save();
      await fixture.whenStable();
      expect(dialogRefMock.close).toHaveBeenCalledTimes(2);
      expect(messageServiceMock.add).not.toHaveBeenCalled();
    });
  });

  /** #1796：時段指定教室（A6 courses.html 時段「教室 · 不指定」） */
  describe('時段的教室', () => {
    const recreate = (cls: Record<string, unknown> | null) => {
      TestBed.inject(DynamicDialogConfig).data.cls = cls;
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
    };
    const existing = (classroomId: string | null, classroomName: string | null) => ({
      id: 'class-1',
      name: '舊班',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
      schedules: [
        {
          id: 'sch-1',
          classId: 'class-1',
          weekday: 1,
          startTime: '09:00:00',
          endTime: '11:00:00',
          teacherId: null,
          effectiveTo: null,
          classroomId,
          classroomName,
        },
      ],
    });
    const labels = () =>
      (component as any).classroomOptions().map((o: { label: string }) => o.label);

    it('選項：「不指定」＋這個班分校的教室', () => {
      expect(campusesMock.listClassrooms).toHaveBeenCalledWith('campus-1');
      expect(labels()).toEqual(['不指定', 'A 教室', 'B 教室']);
    });

    it('新增時段選了教室：送出帶 classroomId', async () => {
      (component as any).formData.set({
        name: '測試班級',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
      });
      // 一開就有的那一筆（beforeEach 已選老師）
      (component as any).updateScheduleEntry(0, 'classroomId', 'room-b');
      (component as any).save();
      await fixture.whenStable();
      expect(classesServiceMock.addSchedule).toHaveBeenCalledWith(
        'class-1',
        expect.objectContaining({ classroomId: 'room-b' }),
      );
    });

    // 原本是一條（沒改不送＋只換教室要送），一條裡渲染元件 3 次，高負載時逾時 5s（不穩定測試盤點）。
    // 拆成兩條、斷言不變，每條只多渲染一次
    it('編輯：沒改不送 updateSchedule', async () => {
      recreate(existing('room-a', 'A 教室'));
      (component as any).save();
      await fixture.whenStable();
      expect(classesServiceMock.updateSchedule).not.toHaveBeenCalled();
    });

    it('編輯：只換教室也算改了，送 updateSchedule', async () => {
      recreate(existing('room-a', 'A 教室'));
      (component as any).updateScheduleEntry(0, 'classroomId', null);
      (component as any).save();
      await fixture.whenStable();
      expect(classesServiceMock.updateSchedule).toHaveBeenCalledWith(
        'class-1',
        'sch-1',
        expect.objectContaining({ classroomId: null }),
      );
    });

    it('教室清單讀失敗：下拉照樣能用，已選的那間照樣有名字', () => {
      campusesMock.listClassrooms.mockReturnValue(throwError(() => new Error('x')));
      recreate(existing('room-old', '舊教室'));
      expect(labels()).toEqual(['不指定', '舊教室']);
    });
  });

  // #2445：Esc 修在共用殼上，語意＝✕（各對話框的 closed 處理）—— 表單對話框改過欄位時兩者結果要一樣
  it('Esc 與 ✕ 走同一條路：改過欄位後兩者都只呼叫一次 close、參數相同', () => {
    const el = fixture.nativeElement as HTMLElement;
    const input = el.querySelector<HTMLInputElement>('input')!;
    input.value = '改過的名字';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    el.querySelector<HTMLButtonElement>('.dialog-header-inline__close')!.click();
    const viaX = dialogRefMock.close.mock.calls.slice();
    dialogRefMock.close.mockClear();

    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    expect(dialogRefMock.close.mock.calls).toEqual(viaX);
    expect(viaX).toHaveLength(1);
  });

  it('should not close dialog when add schedule API fails', async () => {
    (classesServiceMock.addSchedule as any).mockReturnValueOnce(
      throwError(() => ({ error: { error: '時段重疊' } })),
    );

    (component as any).formData.set({
      name: '測試班級',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
    });
    (component as any).scheduleEntries.set([
      { weekday: 1, startTime: '09:00', endTime: '11:00', teacherId: 't-1', effectiveTo: null },
    ]);

    (component as any).save();
    await fixture.whenStable();

    expect(dialogRefMock.close).not.toHaveBeenCalled();
    fixture.detectChanges();
    // K7：原因寫在對話框底部（不是 toast）
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('.form-dialog__why')!.textContent,
    ).toContain('沒有送出，可能是連線問題');
  });

  /**
   * #1175：班級的目錄參考價。沒有 `manage_finance` 時**不畫、不送這個 key** ——
   * 送了 API 會 403 整張表單（連改名都存不了）。編輯時沒改就不送：原本掛的範本可能已停用，
   * 照送會被 API 以 INVALID_FEE_TEMPLATE 擋下。
   */
  describe('目錄參考價（defaultFeeTemplateId）', () => {
    const recreate = (cls: Record<string, unknown> | null = null) => {
      TestBed.inject(DynamicDialogConfig).data.cls = cls;
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      if (!cls) (component as any).updateScheduleEntry(0, 'teacherId', 't-1');
    };
    const fill = () =>
      (component as any).formData.set({
        name: '測試班級',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
      });
    const existing = {
      id: 'class-1',
      name: '舊班',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
      defaultFeeTemplateId: 'fee-old',
      schedules: [],
    };

    afterEach(() => {
      TestBed.inject(DynamicDialogConfig).data.cls = null;
    });

    it('沒有 manage_finance：不讀價目表、不畫欄位、送出不帶 key', () => {
      fill();
      (component as any).save();

      expect(feeTemplatesMock.list).not.toHaveBeenCalled();
      expect(fixture.nativeElement.textContent).not.toContain('目錄參考價');
      expect((classesServiceMock.create as any).mock.calls[0][0]).not.toHaveProperty(
        'defaultFeeTemplateId',
      );
    });

    it('有 manage_finance：只讀使用中的範本，選了就帶上', () => {
      canManageFinance = true;
      recreate();

      expect(feeTemplatesMock.list).toHaveBeenCalledWith({ isActive: true });
      expect(fixture.nativeElement.textContent).toContain('目錄參考價');
      fill();
      (component as any).defaultFeeTemplateId.set('fee-1');
      (component as any).save();

      expect((classesServiceMock.create as any).mock.calls[0][0].defaultFeeTemplateId).toBe(
        'fee-1',
      );
    });

    it('編輯時沒改：不送 key（原本的範本可能已停用）', () => {
      canManageFinance = true;
      recreate(existing);
      fill();
      (component as any).save();

      expect((classesServiceMock.update as any).mock.calls[0][1]).not.toHaveProperty(
        'defaultFeeTemplateId',
      );
    });

    it('編輯時清空：送 null', () => {
      canManageFinance = true;
      recreate(existing);
      fill();
      (component as any).defaultFeeTemplateId.set(null);
      (component as any).save();

      expect((classesServiceMock.update as any).mock.calls[0][1].defaultFeeTemplateId).toBeNull();
    });
  });

  /** #1118：家長端推薦加選的人工標記 —— 門檻跟班級本身一樣（manage_courses），永遠送 */
  describe('hasChanges（#2396 L4 整頁的離開保護）', () => {
    const existing = {
      id: 'class-1',
      name: '舊班',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
      schedules: [
        { id: 'sch-1', weekday: 1, startTime: '09:00:00', endTime: '11:00:00', teacherId: null },
      ],
    };
    const recreate = (cls: Record<string, unknown> | null) => {
      TestBed.inject(DynamicDialogConfig).data.cls = cls;
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
    };
    afterEach(() => {
      TestBed.inject(DynamicDialogConfig).data.cls = null;
    });

    // 擁有者 12-08：編輯帶出班現在的開放試聽；切掉算改過、送出帶 false
    it('編輯：帶出 isTrialOpen=false；切回開算改過、送出帶 true', () => {
      recreate({ ...existing, isTrialOpen: false });
      expect((component as any).isTrialOpen()).toBe(false);
      expect(component.hasChanges()).toBe(false);
      (component as any).isTrialOpen.set(true);
      expect(component.hasChanges()).toBe(true);
      (component as any).save();
      expect((classesServiceMock.update as any).mock.calls[0][1].isTrialOpen).toBe(true);
    });

    it('新增：一開沒改過；改班名、改時段各算改過', () => {
      recreate(null);
      expect(component.hasChanges()).toBe(false);
      (component as any).updateForm('name', 'A 班');
      expect(component.hasChanges()).toBe(true);
      recreate(null);
      (component as any).updateScheduleEntry(0, 'startTime', '18:00');
      expect(component.hasChanges()).toBe(true);
    });

    /** 列表傳進來的班只帶今天有效的段；詳情多一段未來的（#1100 #22 的實際形狀） */
    const sched = (id: string, weekday: number, effectiveFrom: string | null) => ({
      id,
      weekday,
      startTime: '09:00:00',
      endTime: '11:00:00',
      teacherId: null,
      effectiveFrom,
      effectiveTo: null,
      classroomId: null,
    });
    const withDetail = (schedules: unknown[]) =>
      ((classesServiceMock.get as any) = vi.fn(() => of({ data: { ...existing, schedules } })));

    it('編輯：讀完詳情（時段換成伺服器版：多一段未來的）不算改過；之後改欄位才算', () => {
      withDetail([sched('sch-1', 1, null), sched('sch-2', 3, '2099-01-01')]);
      recreate(existing);
      expect((component as any).scheduleEntries().length).toBe(2);
      expect(component.hasChanges()).toBe(false);
      (component as any).isRecommended.set(true);
      expect(component.hasChanges()).toBe(true);
    });

    it('「從某日起改時段」存完重讀（時段換掉）不算改過；之前改過的欄位照樣算', () => {
      withDetail([sched('sch-1', 1, null)]);
      recreate(existing);
      expect(component.hasChanges()).toBe(false);
      withDetail([sched('sch-1', 1, null), sched('sch-3', 5, '2099-02-01')]);
      (component as any).openSplit((component as any).scheduleEntries()[0]);
      conflictClose$.next({ kept: [] } as any);
      expect((component as any).scheduleEntries().length).toBe(2);
      expect(component.hasChanges()).toBe(false);
      (component as any).updateForm('name', '改過的班名');
      withDetail([sched('sch-1', 1, null)]);
      (component as any).openSplit((component as any).scheduleEntries()[0]);
      conflictClose$.next({ kept: [] } as any);
      expect(component.hasChanges()).toBe(true);
    });

    it('刪一列再加回內容一模一樣的一列（key 不同）不算改過', async () => {
      recreate(null);
      (component as any).addScheduleEntry();
      await fixture.whenStable();
      (component as any).updateScheduleEntry(1, 'startTime', '19:00');
      (component as any).updateScheduleEntry(1, 'endTime', '20:30');
      (component as any).removeScheduleEntry(0);
      await fixture.whenStable();
      const [only] = (component as any).scheduleEntries();
      expect(only.key).not.toBe(0);
      expect(component.hasChanges()).toBe(false);
    });

    it('只改目錄參考價（保留類欄位）也算改過 —— 離開要問', () => {
      recreate(existing);
      (component as any).defaultFeeTemplateId.set('fee-1');
      expect(component.hasChanges()).toBe(true);
    });
  });

  it('推薦加選：預設關，打開後送出帶 isRecommended: true', () => {
    expect(fixture.nativeElement.textContent).toContain('家長端推薦加選');
    expect((component as any).isRecommended()).toBe(false);
    (component as any).formData.set({
      name: '測試班級',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
    });
    (component as any).isRecommended.set(true);
    (component as any).save();

    expect((classesServiceMock.create as any).mock.calls[0][0].isRecommended).toBe(true);
  });

  /** #1665 Q5′：新班預設開放公開報名（跟 DB 預設一致）；關掉後送出帶 false */
  it('開放公開報名：預設開、有說明文字，關掉後送出帶 isPublicEnrollment: false', () => {
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('開放公開報名');
    expect(text).toContain('關掉之後，公開的報名、試聽表單看不到這一班');
    expect((component as any).isPublicEnrollment()).toBe(true);
    (component as any).formData.set({
      name: '測試班級',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
    });
    (component as any).isPublicEnrollment.set(false);
    (component as any).save();

    expect((classesServiceMock.create as any).mock.calls[0][0].isPublicEnrollment).toBe(false);
  });

  /** 擁有者 12-08：開放試聽跟公開報名並排；預設開、關掉後送出帶 false */
  it('開放試聽：預設開、有說明文字，關掉後送出帶 isTrialOpen: false', () => {
    const text = fixture.nativeElement.textContent;
    expect(text).toContain('開放試聽');
    expect(text).toContain('關掉之後，公開表單和家長端都不能申請試聽這一班');
    expect(fixture.nativeElement.querySelector('[data-testid=trial-open]')).not.toBeNull();
    expect((component as any).isTrialOpen()).toBe(true);
    (component as any).formData.set({
      name: '測試班級',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
    });
    (component as any).isTrialOpen.set(false);
    (component as any).save();

    expect((classesServiceMock.create as any).mock.calls[0][0].isTrialOpen).toBe(false);
  });

  // #1641 項 5：原本 track $index —— 刪中間一列時 Angular 移掉的是最後一個節點，
  // 再把其餘節點重綁，所以「被刪的那一列淡出」會播在錯的列上
  it('刪掉中間的時段：其餘時段的 DOM 節點不換（track 用穩定 key）', () => {
    const c = component as unknown as {
      addScheduleEntry: () => void;
      removeScheduleEntry: (i: number) => void;
    };
    // 一開就有一筆，再加兩筆＝3 筆
    c.addScheduleEntry();
    c.addScheduleEntry();
    fixture.detectChanges();
    const rows = () =>
      Array.from(fixture.nativeElement.querySelectorAll('.vt-row')) as HTMLElement[];
    const [, , third] = rows();
    expect(rows()).toHaveLength(3);
    c.removeScheduleEntry(1);
    fixture.detectChanges();
    expect(rows()).toHaveLength(2);
    expect(rows()[1]).toBe(third);
  });

  // #1100 #22：同一個時段可以前後接續（舊段止於 X−1、新段起於 X）
  // #2089 適用年級：A6 `.grades` 12 個勾選框；送出照年級順序
  it('適用年級：按「自訂」後勾國二再勾國一，送出 gradeLevels 照年級順序', () => {
    fixture.nativeElement.querySelector('[data-testid="grades-custom"]').click();
    fixture.detectChanges();
    const boxes = [
      ...fixture.nativeElement.querySelectorAll('[aria-labelledby="class-grades-label"] input'),
    ] as HTMLInputElement[];
    expect(boxes).toHaveLength(12);
    for (const i of [7, 6]) {
      boxes[i].checked = true;
      boxes[i].dispatchEvent(new Event('change'));
    }
    (component as any).formData.set({
      name: '測試班級',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
    });
    (component as any).save();
    expect((classesServiceMock.create as any).mock.calls[0][0].gradeLevels).toEqual(['J1', 'J2']);
  });

  // #2122 之後：班級自己沒存年級＝沿用課程。表單不能拿合併值當初值，否則編輯一次就把沿用的班存成副本
  describe('適用年級沿用課程', () => {
    const editing = (own: string[], courseGrades = ['J1', 'J2']) => {
      const data = TestBed.inject(DynamicDialogConfig).data;
      data.course = { ...data.course, gradeLevels: courseGrades };
      data.cls = {
        id: 'class-1',
        name: '國一數學 A',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
        startDate: null,
        endDate: null,
        gradeLevels: own.length ? own : courseGrades,
        ownGradeLevels: own,
        schedules: [],
      };
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
    };
    const el = () => fixture.nativeElement as HTMLElement;
    const sent = () => (classesServiceMock.update as any).mock.calls[0][1].gradeLevels;

    it('沿用中的班：只寫「沿用課程：國一、國二」不畫勾選框；不碰年級就存檔，送出 []', () => {
      editing([]);
      expect(el().querySelector('[data-testid="grades-inherit"]')?.textContent).toContain(
        '沿用課程：國一、國二',
      );
      expect(el().querySelectorAll('[aria-labelledby="class-grades-label"] input')).toHaveLength(0);
      (component as any).save();
      expect(sent()).toEqual([]);
    });

    it('自己存了跟課程一樣的年級：照樣是自己那份，存檔後不變成沿用', () => {
      editing(['J1', 'J2']);
      expect(el().querySelector('[data-testid="grades-inherit"]')).toBeNull();
      (component as any).save();
      expect(sent()).toEqual(['J1', 'J2']);
    });

    it('自訂時全部取消勾選：下面寫「全部不勾就會改回沿用課程（目前是：國一、國二）」，存檔送 []', () => {
      editing(['J3']);
      const hint = () => el().querySelector('[data-testid="grades-empty-hint"]');
      // live region 常駐（先在、後換字），報讀器才會念
      const region = hint();
      expect(region?.getAttribute('aria-live')).toBe('polite');
      expect(region?.textContent?.trim()).toBe('');
      const box = [...el().querySelectorAll('[aria-labelledby="class-grades-label"] input')].find(
        (b) => (b as HTMLInputElement).checked,
      ) as HTMLInputElement;
      box.checked = false;
      box.dispatchEvent(new Event('change'));
      fixture.detectChanges();
      expect(hint()).toBe(region);
      expect(hint()?.textContent?.trim()).toBe('全部不勾就會改回沿用課程（目前是：國一、國二）');
      (component as any).save();
      expect(sent()).toEqual([]);
    });

    // #2135 邊角：課程沒設年級時，按「自訂」一進來就是全部不勾 —— 提示要寫進「按之前就在」的 live region，
    // 跟著 @else 一起插進 DOM 的 aria-live 有些報讀器不念
    it('課程沒設年級時按「自訂」：提示的 live region 按之前就在，按下後同一個元素換上文字', () => {
      editing([], []);
      const hint = () => el().querySelector('[data-testid="grades-empty-hint"]');
      const region = hint();
      expect(region?.getAttribute('aria-live')).toBe('polite');
      expect(region?.textContent?.trim()).toBe('');
      (el().querySelector('[data-testid="grades-custom"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect(hint()).toBe(region);
      expect(hint()?.textContent?.trim()).toBe('全部不勾就會改回沿用課程（目前是：不限年級）');
    });

    it('按「自訂」從課程的年級開始勾；按「改回沿用課程」又送 []', () => {
      editing([]);
      (el().querySelector('[data-testid="grades-custom"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      expect((component as any).gradeLevels()).toEqual(['J1', 'J2']);
      (el().querySelector('[data-testid="grades-inherit-reset"]') as HTMLButtonElement).click();
      fixture.detectChanges();
      (component as any).save();
      expect(sent()).toEqual([]);
    });
  });

  // #2110／#2115 二讀：日期下限原本只有 [min] 提示
  it('改結束日期時提醒有人預定退班（#3405）：改回原值就收起來，只問一次；沒人預定不寫', () => {
    const edit = (days: string[]) => {
      enrollmentsMock.list.mockReset().mockReturnValue(
        of({
          data: [
            { scheduledWithdrawal: null },
            ...days.map((lastDay) => ({ scheduledWithdrawal: { lastDay, reason: 'x' } })),
          ],
        }),
      );
      TestBed.inject(DynamicDialogConfig).data.cls = {
        id: 'class-1',
        name: '班',
        maxStudents: 20,
        nextClassId: null,
        startDate: '2099-01-01',
        endDate: '2099-06-30',
        gradeLevels: [],
        schedules: [],
      };
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      fixture.detectChanges();
      return (date: string) => {
        const input = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
          '#class-end',
        )!;
        input.value = date;
        input.dispatchEvent(new Event('input'));
        fixture.detectChanges();
        return (fixture.nativeElement as HTMLElement).textContent!;
      };
    };
    const change = edit(['2099-03-31', '2099-01-31']);
    expect(enrollmentsMock.list).not.toHaveBeenCalled();
    expect(change('2099-04-30')).toContain('這班有 2 位預定退班（最晚上到 3/31），日期不會跟著改');
    // 預定上到新結束日之後的會被提前結束截掉（#3459），不算在「不會跟著改」裡
    const both = change('2099-02-28');
    expect(both).toContain('這班有 1 位預定退班（最晚上到 1/31）');
    expect(both).toContain('另有 1 位會改成上到新的結束日');
    expect(change('2099-04-30')).not.toContain('另有');
    expect(change('2099-01-15')).toContain('這班有 2 位預定退班會改成上到新的結束日');
    expect(change('2099-06-30')).not.toContain('預定退班');
    expect(change('2099-05-31')).toContain('預定退班');
    expect(enrollmentsMock.list).toHaveBeenCalledTimes(1);
    expect(edit([])('2099-02-28')).not.toContain('預定退班');
  });

  describe('日期下限', () => {
    const msg = () => (component as any).formValidationMessage();
    beforeEach(() =>
      (component as any).formData.set({
        name: '測試班級',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
      }),
    );

    it('K17 開始日往後調：新時段跟著班期，不報錯', () => {
      (component as any).onStartDateChange('2099-03-01');
      expect((component as any).entriesWithRange()[0].effectiveFrom).toBe('2099-03-01');
      expect(msg()).toBeNull();
    });

    it('開始日早於今天、結束日早於開始日：各自擋下', () => {
      (component as any).onStartDateChange('2000-01-01');
      expect(msg()).toContain('開始日期不能早於');
      (component as any).onStartDateChange('2099-03-01');
      (component as any).endDate.set('2099-02-01');
      expect(msg()).toBe('結束日期不能早於開始日期');
      (component as any).save();
      expect(classesServiceMock.create).not.toHaveBeenCalled();
    });

    it('編輯不限開始日：原本空白的班補填過去的日期，送得出去（#3529）', () => {
      const min = () =>
        (fixture.nativeElement as HTMLElement).querySelector('#class-start')!.getAttribute('min');
      expect(min()).toMatch(/^\d{4}-/);
      TestBed.inject(DynamicDialogConfig).data.cls = {
        id: 'class-1',
        name: '舊班',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
        startDate: null,
        endDate: null,
        gradeLevels: ['J1'],
        schedules: [],
      };
      (classesServiceMock.update as any).mockReturnValue(NEVER);
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      (component as any).onStartDateChange('2020-09-01');
      fixture.detectChanges();
      expect(min()).toBeNull();
      expect(msg()).toBeNull();
      (component as any).save();
      expect(classesServiceMock.update).toHaveBeenCalledWith(
        'class-1',
        expect.objectContaining({ startDate: '2020-09-01' }),
      );
    });

    it('編輯已結束的班：沒改的過去日期不擋', () => {
      TestBed.inject(DynamicDialogConfig).data.cls = {
        id: 'class-1',
        name: '舊班',
        maxStudents: 20,
        nextClassId: null,
        isActive: true,
        startDate: '2025-01-01',
        endDate: '2025-06-30',
        gradeLevels: ['J1'],
        schedules: [],
      };
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      expect(msg()).toBeNull();
      expect((component as any).gradeLevels()).toEqual(['J1']);
      // 只改開始日、改到比結束日還晚（#3529）
      (component as any).onStartDateChange('2025-07-01');
      expect(msg()).toBe('結束日期不能早於開始日期');
      (component as any).save();
      expect((component as any).badField()).toBe('class-end');
    });
  });

  describe('時段生效區間', () => {
    const recreate = (cls: Record<string, unknown> | null) => {
      TestBed.inject(DynamicDialogConfig).data.cls = cls;
      fixture = TestBed.createComponent(ClassFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
    };
    const sch = (
      id: string,
      weekday: number,
      effectiveFrom: string,
      effectiveTo: string | null,
    ) => ({
      id,
      classId: 'class-1',
      weekday,
      startTime: '09:00:00',
      endTime: '11:00:00',
      teacherId: null,
      effectiveFrom,
      effectiveTo,
      classroomId: null,
      classroomName: null,
    });
    const cls = (schedules: unknown[]) => ({
      id: 'class-1',
      name: '舊班',
      maxStudents: 20,
      nextClassId: null,
      isActive: true,
      schedules,
    });

    it('同星期同時間、日期前後接續：不算重疊，存得進去', async () => {
      recreate(
        cls([sch('now', 1, '2026-01-01', '2099-01-31'), sch('next', 1, '2099-02-01', null)]),
      );
      (component as any).save();
      await fixture.whenStable();
      expect((component as any).formValidationMessage()).toBeNull();
      expect(classesServiceMock.update).toHaveBeenCalled();
    });

    it('從列表開（只帶今天有效的段）：重讀詳情後列出未來段', async () => {
      const detail = cls([
        sch('now', 1, '2026-01-01', '2099-01-31'),
        sch('next', 1, '2099-02-01', null),
      ]);
      (classesServiceMock.get as any).mockReturnValueOnce(of({ data: detail }));
      recreate(cls([sch('now', 1, '2026-01-01', '2099-01-31')]));
      expect((component as any).scheduleEntries().map((e: { id: string }) => e.id)).toEqual([
        'now',
        'next',
      ]);
    });

    // 最容易壞的地方：存檔的「表單裡沒有＝刪掉」不能把已結束的舊段算進去
    it('存檔不會刪掉已結束的舊段（即使改了其他時段）', async () => {
      recreate(cls([sch('old', 1, '2026-01-01', '2026-01-31'), sch('now', 3, '2026-02-01', null)]));
      (component as any).updateScheduleEntry(0, 'startTime', '10:00');
      (component as any).save();
      await fixture.whenStable();
      expect(classesServiceMock.updateSchedule).toHaveBeenCalledWith(
        'class-1',
        'now',
        expect.objectContaining({ startTime: '10:00' }),
      );
      expect(classesServiceMock.deleteSchedule).not.toHaveBeenCalled();
    });

    it('已經結束的舊段不列、存檔也不會把它刪掉；未來的段標「X 起」', async () => {
      recreate({
        ...cls([sch('old', 1, '2026-01-01', '2026-01-31'), sch('next', 3, '2099-02-01', null)]),
        startDate: '2026-01-01',
      });
      const entries = (component as any).scheduleEntries();
      expect(entries.map((e: { id: string }) => e.id)).toEqual(['next']);
      expect((component as any).periodLabel(entries[0])).toBe('2/1 起');
      (component as any).save();
      await fixture.whenStable();
      expect(classesServiceMock.deleteSchedule).not.toHaveBeenCalled();
    });
  });
});
