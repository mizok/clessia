import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import { ClassesService } from '@core/classes.service';
import { SystemClockService, taipeiDateString } from '@core/system-clock.service';
import { ScheduleSplitDialogComponent } from './schedule-split-dialog.component';

// #1100 #22：一定先預覽（dryRun）才送得出去；改了欄位預覽就作廢
describe('ScheduleSplitDialogComponent', () => {
  const result = (dryRun: boolean) => ({
    dryRun,
    newSchedule: null,
    removedCount: 2,
    createdCount: 2,
    dates: [
      { sessionDate: '2099-02-05', skipReason: null },
      { sessionDate: '2099-02-12', skipReason: null },
    ],
    kept: [{ id: 's9', sessionDate: '2099-02-04', startTime: '09:00:00', reasons: ['attendance'] }],
  });
  const split = vi.fn((_c: string, _s: string, input: { dryRun?: boolean }) =>
    of({ data: result(!!input.dryRun) }),
  );
  const noCalendar = () => of({ data: [] as unknown[], meta: { studentCount: 3 } });
  const schoolCalendar = vi.fn(noCalendar as (c: string, f: string, t: string) => any);
  const close = vi.fn();

  const create = (sched: Record<string, unknown> = {}) => {
    TestBed.configureTestingModule({
      imports: [ScheduleSplitDialogComponent],
      providers: [
        { provide: ClassesService, useValue: { splitSchedule: split, schoolCalendar } },
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              classId: 'class-1',
              classroomOptions: [{ label: '不指定', value: null }],
              teacherOptions: [
                { label: '王老師', value: 't-1' },
                { label: '李老師', value: 't-2' },
              ],
              schedule: {
                id: 'sch-1',
                classId: 'class-1',
                weekday: 1,
                startTime: '09:00:00',
                endTime: '11:00:00',
                teacherId: 't-1',
                teacherName: '王老師',
                effectiveFrom: '2026-01-01',
                effectiveTo: null,
                classroomId: null,
                classroomName: null,
                ...sched,
              },
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(ScheduleSplitDialogComponent);
    fixture.detectChanges();
    lastFixture = fixture;
    return fixture.componentInstance as any;
  };
  let lastFixture: ReturnType<typeof TestBed.createComponent<ScheduleSplitDialogComponent>>;

  beforeEach(() => {
    split.mockClear();
    schoolCalendar.mockReset().mockImplementation(noCalendar);
    close.mockClear();
  });

  const text = () =>
    (lastFixture.nativeElement as HTMLElement)
      .querySelector('[data-part="split-effect"]')!
      .textContent!.replace(/\s+/g, ' ')
      .trim();
  /** 改完停手 300ms 才打 dryRun（K19） */
  const settle = () => {
    vi.advanceTimersByTime(300);
    lastFixture.detectChanges();
  };
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());

  it('最早從台灣的今天起改，不看裝置日期（R34，#3371）', () => {
    create();
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(ScheduleSplitDialogComponent).componentInstance as any;
    expect(c.minDate).toBe('2031-08-01');
  });

  // #2290：用共用殼 —— h2 標題、副標是改哪一筆，按 ✕ 等同取消（不回傳結果）
  it('共用殼：標題「從某天起改時段」、副標是哪一筆，按關閉＝取消', () => {
    create();
    const el = lastFixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-dialog-frame h2')?.textContent?.trim()).toBe('從某天起改時段');
    expect(el.querySelector('[data-part="dialog-lead"]')?.textContent?.trim()).toBe(
      '週一 09:00–11:00 · 王老師',
    );
    el.querySelector<HTMLButtonElement>('.dialog-header-inline__close')!.click();
    expect(close).toHaveBeenCalledWith();
  });

  it('K19 改了就用 dryRun 算「會發生什麼」（split 真數字）；確定才真的送', () => {
    const c = create();
    c.update('fromDate', '2099-02-01');
    c.update('weekday', 3);
    expect(split).not.toHaveBeenCalled();
    settle();
    expect(split).toHaveBeenCalledTimes(1);
    expect(split).toHaveBeenLastCalledWith(
      'class-1',
      'sch-1',
      expect.objectContaining({
        fromDate: '2099-02-01',
        weekday: 3,
        teacherId: 't-1',
        dryRun: true,
      }),
    );
    expect(text()).toContain('週一 09:00–11:00 上到 1/31，2/1 之前的課不動。');
    expect(text()).toContain('週三 09:00–11:00 從 2/1 起，到班期結束。');
    expect(text()).toContain('2/1 之後還沒上的 2 堂改到新時間，重新排 2 堂。');
    expect(text()).toContain('這 1 堂已經有資料，不會自動改，改完請用「批次改時間」處理');
    expect(text()).toContain('2/4 09:00：已點名');
    expect(close).not.toHaveBeenCalled();

    c.confirm();
    expect(split).toHaveBeenLastCalledWith(
      'class-1',
      'sch-1',
      expect.objectContaining({ dryRun: false }),
    );
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false }));
  });

  it('K19 之後還沒產生課堂：寫「之後再按產生課堂」', () => {
    split.mockReturnValueOnce(
      of({
        data: {
          dryRun: true,
          newSchedule: null,
          removedCount: 0,
          createdCount: 0,
          dates: [],
          kept: [],
        },
      }) as never,
    );
    const c = create();
    c.update('fromDate', '2099-02-01');
    c.update('startTime', '10:00');
    settle();
    expect(text()).toContain('2/1 之後還沒有產生課堂，要的話之後再按「產生課堂」。');
  });

  describe('放假日（#3482）', () => {
    const boxes = () => [
      ...(lastFixture.nativeElement as HTMLElement).querySelectorAll<HTMLInputElement>(
        'app-session-day-picker input',
      ),
    ];
    const rows = () =>
      boxes().map((b) => [b.checked, b.closest('label')!.textContent!.replace(/\s+/g, ' ').trim()]);
    const holidays = () =>
      split.mockReturnValueOnce(
        of({
          data: {
            ...result(true),
            removedCount: 1,
            createdCount: 1,
            dates: [
              { sessionDate: '2099-02-02', skipReason: null },
              { sessionDate: '2099-02-09', skipReason: 'no_session' },
              { sessionDate: '2099-02-16', skipReason: 'kept' },
            ],
          },
        }) as never,
      );
    const open = () => {
      holidays();
      const c = create();
      c.update('fromDate', '2099-02-01');
      c.update('startTime', '10:00');
      settle();
      return c;
    };

    it('列出每一天；原本沒有課、舊課留著的預設不勾並寫原因；預覽不帶 excludeDates', () => {
      open();
      expect(rows()).toEqual([
        [true, '2/2（一）'],
        [false, '2/9（一） 原本沒有課'],
        [false, '2/16（一） 原本的課會留著'],
      ]);
      expect(split.mock.calls[0]![2]).not.toHaveProperty('excludeDates');
      expect(text()).toContain('還沒上的 1 堂改到新時間，重新排 1 堂。');
    });

    it('改勾選：堂數跟著變、不重算預覽；確定時送畫面上沒勾的日子', () => {
      const c = open();
      boxes()[1]!.click();
      lastFixture.detectChanges();
      expect(text()).toContain('重新排 2 堂');
      boxes()[0]!.click();
      lastFixture.detectChanges();
      expect(text()).toContain('重新排 1 堂');
      boxes()[1]!.click();
      lastFixture.detectChanges();
      expect(text()).toContain('還沒上的 1 堂會刪掉，沒有重新排課。');
      boxes()[1]!.click();
      settle();
      expect(split).toHaveBeenCalledTimes(1);
      c.confirm();
      expect(split).toHaveBeenLastCalledWith(
        'class-1',
        'sch-1',
        expect.objectContaining({ dryRun: false, excludeDates: ['2099-02-16', '2099-02-02'] }),
      );
    });

    it('學校行事曆：查重排的那段日期、標在那天；改了欄位，晚到的舊回應不採用', () => {
      const late = new Subject<unknown>();
      schoolCalendar.mockReturnValueOnce(late);
      const c = open();
      expect(schoolCalendar).toHaveBeenCalledWith('class-1', '2099-02-02', '2099-02-16');
      const answer = {
        data: [
          {
            kind: 'winter_break',
            startDate: '2099-02-01',
            endDate: '2099-02-06',
            note: null,
            schoolId: 's1',
            schoolName: '○○國中',
            studentCount: 3,
          },
        ],
        meta: { studentCount: 3 },
      };
      late.next(answer);
      lastFixture.detectChanges();
      expect(rows()[0]![1]).toContain('○○國中（共 3 位學生）');
      expect(rows()[1]![1]).not.toContain('○○國中');

      const older = new Subject<unknown>();
      schoolCalendar.mockReturnValueOnce(older);
      c.update('endTime', '12:00');
      settle();
      c.update('endTime', '12:30');
      settle();
      // 這一輪的 2/5 在 2/1–2/6 裡：採用了舊回應就會標出來
      expect(rows()[0]![1]).toBe('2/5（一）');
      older.next(answer);
      lastFixture.detectChanges();
      expect(rows().some((r) => String(r[1]).includes('○○國中'))).toBe(false);
    });
  });

  it('只動日期（內容跟原本一樣）：不預覽、確定不送', () => {
    const c = create();
    c.update('fromDate', '2099-02-01');
    settle();
    expect(split).not.toHaveBeenCalled();
    c.confirm();
    expect(split).not.toHaveBeenCalled();
  });

  it('K20 日期錯在對話框裡擋：早於今天、晚於舊段止日都不送', () => {
    const c = create();
    c.update('weekday', 3);
    c.update('fromDate', '2020-01-01');
    settle();
    expect(c.invalid()).toContain('生效日最早');
    expect(lastFixture.nativeElement.textContent).toContain('生效日最早');
    expect(split).not.toHaveBeenCalled();
  });

  it('K20 下限：舊段起始在過去＝台北今天；起始在未來＝起始＋1 天', () => {
    expect(create().minDate).toBe(taipeiDateString(Date.now()));
    TestBed.resetTestingModule();
    expect(create({ effectiveFrom: '2099-01-10' }).minDate).toBe('2099-01-11');
  });

  it('K20 上限：選舊段止日之後，對話框寫原因、不送 dryRun', () => {
    const c = create({ effectiveTo: '2099-06-30' });
    c.update('weekday', 3);
    c.update('fromDate', '2099-07-01');
    settle();
    expect(c.invalid()).toBe('生效日最晚 6/30');
    expect(lastFixture.nativeElement.textContent).toContain('生效日最晚 6/30');
    expect(split).not.toHaveBeenCalled();
  });

  it('K19 預覽出來後再改欄位：預覽清掉、〔確定改〕不能按，直到新數字回來', () => {
    const c = create();
    c.update('fromDate', '2099-02-01');
    c.update('weekday', 3);
    settle();
    expect(c.preview()).not.toBeNull();
    c.update('startTime', '10:00');
    lastFixture.detectChanges();
    expect(c.preview()).toBeNull();
    const ok = [...(lastFixture.nativeElement as HTMLElement).querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === '確定改',
    )!;
    expect(ok.disabled).toBe(true);
    c.confirm();
    expect(split).toHaveBeenCalledTimes(1);
  });

  // #2049 (e)：換老師併進同一個動作（有生效日、留任期），換了要當場說前任會怎樣
  it('換老師：送新老師、顯示前任卸任的說明；沒換不顯示', () => {
    const c = create();
    const note = () => lastFixture.nativeElement.querySelector('[data-teacher-change-note]');
    expect(note()).toBeNull();

    c.update('fromDate', '2099-02-01');
    c.update('teacherId', 't-2');
    settle();
    expect(note()?.textContent).toContain('王老師從這天起卸任');
    expect(split).toHaveBeenLastCalledWith(
      'class-1',
      'sch-1',
      expect.objectContaining({ teacherId: 't-2' }),
    );
  });
});
