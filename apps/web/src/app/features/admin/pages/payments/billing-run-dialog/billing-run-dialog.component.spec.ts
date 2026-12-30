import { signal } from '@angular/core';
import type { Injector } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { BillingCalendarsService } from '@core/billing-calendars.service';
import { BillingPeriodsService, type BillingPeriod } from '@core/billing-periods.service';
import {
  BillingRunsService,
  type BillingRunInput,
  type BillingRunPreview,
  type BillingRunResult,
} from '@core/billing-runs.service';
import { SystemClockService } from '@core/system-clock.service';

import {
  BillingRunDialogComponent,
  maxBillableMonth,
  pickablePeriods,
  recentMonths,
  runButtonLabel,
  runChoices,
  type BillingRunDialogData,
  type RunCandidate,
} from './billing-run-dialog.component';

/**
 * 開帳單（開帳入口搬家 12-07）：挑一筆 → 預覽 → 「開 N 張帳單」→「開了 N 張，合計 X 元」。
 * 數的是畫面上的狀態與文案。
 */
const preview = (over: Partial<BillingRunPreview> = {}): BillingRunPreview => ({
  students: 0,
  tuitionEnrollments: 0,
  tuitionTotal: 0,
  mealRecords: 0,
  mealTotal: 0,
  alreadyBilledStudents: 0,
  invoicesAlreadyOpened: 0,
  endingClasses: [],
  suspendedUncounted: [],
  unscheduledClasses: [],
  periodMoves: [],
  skipped: [],
  invoices: over.students ?? 0,
  ...over,
});
const result: BillingRunResult = {
  invoicesCreated: 38,
  tuitionItems: 30,
  mealItems: 12,
  mealRecordsSettled: 150,
  totalAmount: 161750,
  anomalies: [],
  failedStudents: [],
  pausedStudents: [],
};

describe('recentMonths', () => {
  it('本月與前兩個月，跨年也對', () => {
    expect(recentMonths('2026-12-07')).toEqual(['2026-12', '2026-11', '2026-10']);
    expect(recentMonths('2027-01-05')).toEqual(['2027-01', '2026-12', '2026-11']);
  });
});

// #3013（擁有者 12-11）：工具列鈕跟對話框同一份候選；#3023（擁有者 12-12）：兩筆以上只寫「開帳單」（徽章頁面畫）
describe('runButtonLabel', () => {
  it('一筆寫名字、兩筆以上與沒有都寫「開帳單」', () => {
    expect(runButtonLabel(['12 月'])).toBe('開 12 月的帳單');
    expect(runButtonLabel(['寒假班'])).toBe('開寒假班的帳單');
    expect(runButtonLabel(['11 月', '12 月'])).toBe('開帳單');
    expect(runButtonLabel([])).toBe('開帳單');
  });
});

describe('開帳窗（月最多到下個月、期開始日 45 天內）', () => {
  it('maxBillableMonth：今天所在月的下個月，跨年也對', () => {
    expect(maxBillableMonth('2026-12-07')).toBe('2027-01');
    expect(maxBillableMonth('2026-05-31')).toBe('2026-06');
  });

  it('pickablePeriods：開始日 ≤ 今天＋45 天（含第 45 天），過去的期照列', () => {
    const ps = [
      period('in', '第 45 天', '2027-01-21', '2027-06-30'),
      period('out', '第 46 天', '2027-01-22', '2027-06-30'),
      period('past', '舊的', '2025-01-01', '2025-06-30'),
    ];
    expect(pickablePeriods(ps, '2026-12-07').map((p) => p.id)).toEqual(['in', 'past']);
  });
});

/** 期（清單看開始日、結束日；分組看期制） */
const period = (
  id: string,
  name: string,
  startDate: string,
  endDate: string,
  calendarId = 'cal-term',
): BillingPeriod => ({
  id,
  orgId: 'o',
  calendarId,
  name,
  startDate,
  endDate,
  createdAt: '',
  updatedAt: '',
});
const NEXT_TERM = period('p-1', '下學期', '2027-02-01', '2027-07-31');

describe('BillingRunDialogComponent', () => {
  const run = vi.fn();
  const previewFn = vi.fn();
  let el: HTMLElement;
  let fixture: {
    nativeElement: HTMLElement;
    debugElement: { injector: Injector };
    detectChanges: () => void;
    whenStable: () => Promise<unknown>;
  };
  type Previews = Record<string, BillingRunPreview | 'error' | 'pending'>;
  const pick = (previews: Previews, input: BillingRunInput) =>
    previews[input.periodMonth ?? input.billingPeriodId ?? ''] ?? preview();

  /**
   * 頁面傳進來的候選（#3017）：跟頁面同一支 `runChoices`，預覽取 `previews`。
   * 對話框自己只讀「會開 N 張」那塊（`fresh` 蓋過 `previews`；'pending'＝還沒回來）
   */
  async function create(
    previews: Previews,
    data: BillingRunDialogData = {},
    res: BillingRunResult = result,
    periods: BillingPeriod[] = [NEXT_TERM],
    fresh: Previews = {},
  ) {
    run.mockReset().mockReturnValue(of(res));
    previewFn.mockReset().mockImplementation((input: BillingRunInput) => {
      const p = pick({ ...previews, ...fresh }, input);
      return p === 'error' ? throwError(() => new Error('x')) : p === 'pending' ? NEVER : of(p);
    });
    const candidates = runChoices(periods, '2026-12-07').map((c) => {
      const p = pick(previews, c.input);
      return { ...c, preview: typeof p === 'object' ? p : preview() };
    });
    await TestBed.configureTestingModule({
      imports: [BillingRunDialogComponent],
      providers: [
        provideRouter([]),
        MessageService,
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { candidates: signal(candidates), ...data } },
        },
        { provide: BillingRunsService, useValue: { run, preview: previewFn } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-07' } },
        { provide: BillingPeriodsService, useValue: { list: () => of({ data: periods }) } },
        {
          provide: BillingCalendarsService,
          useValue: {
            list: () =>
              of({
                data: [
                  { id: 'cal-term', name: '學期制' },
                  { id: 'cal-exam', name: '會考衝刺' },
                ],
              }),
          },
        },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(BillingRunDialogComponent);
    await fixture.whenStable();
    fixture.detectChanges();
    el = fixture.nativeElement;
  }

  /** 元素裡每個葉節點的字用一個空白接起來（版面上分開的兩塊字，比對時也分開） */
  const words = (node: Element | null): string =>
    (node && node.children.length === 0 ? [node] : [...(node?.querySelectorAll('*') ?? [])])
      .filter((n) => n.children.length === 0)
      .map((n) => n.textContent?.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' ');
  const text = (sel: string) => words(el.querySelector(sel));
  /** 上面的 radio（進階裡的另外數） */
  const statuses = () =>
    [...el.querySelectorAll('fieldset > [data-testid="run-choice"]')].map(words);
  /** ①②的段標題（空段不畫） */
  const groupTitles = () =>
    [...el.querySelectorAll('[data-testid="run-group"]')].map((n) => n.textContent?.trim());
  /** ③摺疊（沒東西要開）裡的列 */
  const openedRows = () => [...el.querySelectorAll('[data-testid="run-opened-row"]')].map(words);
  const openedFold = () => el.querySelector<HTMLDetailsElement>('[data-testid="run-opened"]');
  const advancedRows = () =>
    [...el.querySelectorAll('[data-testid="run-other"] [data-testid="run-choice"]')].map(words);
  const target = () =>
    el.querySelector('[data-testid="run-target"]')?.firstChild?.textContent?.trim();
  const h2 = () => el.querySelector('h2')?.textContent?.trim();
  const runButton = () =>
    [...el.querySelectorAll('button')].find((b) => /開.*帳單$/.test(b.textContent?.trim() ?? ''));
  const openAdvanced = () => {
    (el.querySelector('[data-testid="run-advanced"]') as HTMLButtonElement).click();
    fixture.detectChanges();
  };
  const cmp = <T>() => (fixture as unknown as { componentInstance: T }).componentInstance;

  const TERM = period('p27', '2027 年 1–5 月期', '2027-01-19', '2027-05-31');
  const opened = preview({ alreadyBilledStudents: 24 });

  // #3017（擁有者 12-11）：每次打開 radio 都延遲出現 —— 候選由頁面傳入，打開就在，只有預覽那塊等
  it('打開當下 radio 已在、不打候選的預覽；只讀選的那一筆，回來前是骨架', async () => {
    await create(
      { '2026-12': preview({ students: 38 }), '2026-11': preview({ students: 3 }) },
      {},
      result,
      [NEXT_TERM],
      { '2026-11': 'pending' },
    );
    expect(statuses()).toEqual(['11 月 · 月繳學費＋餐費 還沒開', '12 月 · 月繳學費＋餐費 還沒開']);
    expect(previewFn.mock.calls).toEqual([[{ periodMonth: '2026-11' }, undefined]]);
    expect(el.querySelector('[data-testid="run-preview-loading"]')).not.toBeNull();
    expect(runButton()?.disabled).toBe(true);
  });

  /** 上面每一列的 radio 有沒有選 */
  const checked = () =>
    [...el.querySelectorAll<HTMLInputElement>('fieldset input[type="radio"]')].map(
      (r) => r.checked,
    );

  // #3023（擁有者 12-12）：候選一律一次整份出現 —— 要嘛全部候選都在、要嘛只有骨架，不存在部分候選
  it('頁面還在讀候選：整塊骨架、沒有任何一列、主鈕停用、不讀預覽；讀到後全部候選同一拍出現', async () => {
    const state = signal<readonly RunCandidate[] | 'error' | null>(null);
    await create(
      { '2026-12': opened, p27: preview({ students: 20 }) },
      { candidates: state },
      result,
      [TERM],
    );
    // 兩塊都是骨架（#3025 二讀 B3）：radio 區與預覽區各一塊，讀屏念的是 role=status 的名稱
    const loadingNames = () =>
      [...el.querySelectorAll('[role="status"][aria-label]')].map((n) =>
        n.getAttribute('aria-label'),
      );
    expect(loadingNames()).toEqual(['讀取要開哪一筆', '讀取這次會開的帳單']);
    expect(statuses()).toEqual([]);
    expect(el.querySelector('legend')).toBeNull();
    expect(el.querySelector('[data-testid="run-advanced"]')).toBeNull();
    expect(el.querySelector('[data-testid="run-preview"]')).toBeNull();
    expect(h2()).toBe('開帳單');
    expect(runButton()?.disabled).toBe(true);
    expect(previewFn).not.toHaveBeenCalled();

    state.set(
      runChoices([TERM], '2026-12-07').map((c) => ({
        ...c,
        preview:
          c.key === 'p:p27'
            ? preview({ students: 20 })
            : c.key === 'm:2026-12'
              ? opened
              : preview(),
      })),
    );
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="run-loading"]')).toBeNull();
    expect(loadingNames()).not.toContain('讀取要開哪一筆');
    expect(statuses()).toEqual(['2027 年 1–5 月期 · 期繳學費 1/19 起繳費期間 · 還沒開']);
    expect(openedRows()).toEqual(['12 月 · 月繳學費＋餐費 已開過 24 位']);
    expect(checked()).toEqual([true]);
    expect(runButton()?.textContent?.trim()).toBe('開 20 張帳單');
  });

  describe('要開哪一筆（提案 B，擁有者 12-12：①還沒開 ②開過了又有新報名 ③沒東西要開收進摺疊）', () => {
    it('只一筆能開：仍出一列、已選、再點也不會取消；已開過的收進摺疊', async () => {
      await create({ '2026-12': opened, p27: preview({ students: 20 }) }, {}, result, [TERM]);
      expect(el.querySelector('legend')?.textContent?.trim()).toBe('要開哪一筆');
      expect(groupTitles()).toEqual(['還沒開']);
      expect(statuses()).toEqual(['2027 年 1–5 月期 · 期繳學費 1/19 起繳費期間 · 還沒開']);
      expect(checked()).toEqual([true]);
      (el.querySelector('fieldset input[type="radio"]') as HTMLInputElement).click();
      fixture.detectChanges();
      expect(checked()).toEqual([true]);
      expect(h2()).toBe('開 2027 年 1–5 月期的帳單');
      expect(runButton()?.textContent?.trim()).toBe('開 20 張帳單');
      expect(el.querySelector('[data-testid="run-target"]')).toBeNull();
    });

    it('已開過的：摺疊預設收起、標題寫「沒東西要開（N）」、列尾「已開過 N 位」、裡面沒有 radio', async () => {
      await create({ '2026-12': opened, p27: preview({ students: 20 }) }, {}, result, [TERM]);
      const fold = openedFold()!;
      expect(fold.open).toBe(false);
      expect(fold.querySelector('summary')?.textContent?.trim()).toBe('沒東西要開（1）');
      expect(openedRows()).toEqual(['12 月 · 月繳學費＋餐費 已開過 24 位']);
      expect(fold.querySelectorAll('input').length).toBe(0);
    });

    it('三段：①還沒開 ②開過了又有新報名（「已開過 N 位 · 補開 M 位」）都有 radio；③摺疊；預選①②最早到期', async () => {
      await create(
        {
          '2026-12': preview({ students: 38 }),
          '2026-11': preview({ students: 3, invoicesAlreadyOpened: 36, alreadyBilledStudents: 33 }),
          '2026-10': preview({ invoicesAlreadyOpened: 35 }),
          p27: opened,
        },
        {},
        result,
        [TERM],
      );
      expect(groupTitles()).toEqual(['還沒開', '開過了，又有新報名']);
      expect(statuses()).toEqual([
        '12 月 · 月繳學費＋餐費 還沒開',
        '11 月 · 月繳學費＋餐費 已開過 33 位 · 補開 3 位',
      ]);
      expect(openedRows()).toEqual(['2027 年 1–5 月期 · 期繳學費 已開過 24 位']);
      expect(checked()).toEqual([false, true]);
      expect(h2()).toBe('開 11 月的帳單');
      expect(runButton()?.textContent?.trim()).toBe('開 3 張帳單');
    });

    it('前兩個月開完了不列（摺疊也不列）；這個月開過了收進摺疊', async () => {
      await create(
        {
          '2026-12': opened,
          '2026-11': preview({ students: 3 }),
          '2026-10': preview({ invoicesAlreadyOpened: 35 }),
          p27: preview({ students: 20 }),
        },
        {},
        result,
        [TERM],
      );
      expect(statuses()).toEqual([
        '11 月 · 月繳學費＋餐費 還沒開',
        '2027 年 1–5 月期 · 期繳學費 1/19 起繳費期間 · 還沒開',
      ]);
      expect(openedRows()).toEqual(['12 月 · 月繳學費＋餐費 已開過 24 位']);
      expect(checked()).toEqual([true, false]);
    });

    it('期比月早到期：11/15 起的期與 12 月都待開 → 預選期', async () => {
      const early = period('p1115', '冬季期', '2026-11-15', '2027-05-31');
      await create(
        { '2026-12': preview({ students: 38 }), p1115: preview({ students: 20 }) },
        {},
        result,
        [early],
      );
      expect(h2()).toBe('開冬季期的帳單');
    });

    it('同月：12 月與 12/15 起的期都待開 → 預選 12 月（月算 1 日）', async () => {
      const mid = period('p1215', '寒假班', '2026-12-15', '2027-02-28');
      await create(
        { '2026-12': preview({ students: 38 }), p1215: preview({ students: 20 }) },
        {},
        result,
        [mid],
      );
      expect(h2()).toBe('開 12 月的帳單');
    });

    it('都開過：沒有 radio、寫「這個月都開過了」、摺疊照列、主鈕「開帳單」停用、不讀預覽', async () => {
      await create({ '2026-12': opened, p27: opened }, {}, result, [TERM]);
      expect(statuses()).toEqual([]);
      expect(groupTitles()).toEqual([]);
      expect(el.querySelector('legend')).toBeNull();
      expect(openedRows()).toEqual([
        '12 月 · 月繳學費＋餐費 已開過 24 位',
        '2027 年 1–5 月期 · 期繳學費 已開過 24 位',
      ]);
      expect(openedFold()?.open).toBe(false);
      expect(target()).toBe('這個月都開過了');
      expect(h2()).toBe('開帳單');
      expect(runButton()?.textContent?.trim()).toBe('開帳單');
      expect(runButton()?.disabled).toBe(true);
      expect(el.querySelector('[data-testid="run-preview"]')).toBeNull();
      expect(previewFn).not.toHaveBeenCalled();
    });

    it('進階只留清單外的：其他月份與期繳，沒有候選列', async () => {
      await create({ '2026-12': opened, p27: preview({ students: 20 }) }, {}, result, [TERM]);
      openAdvanced();
      expect(advancedRows()).toEqual([]);
      expect(el.querySelector('[data-testid="run-other"] input[type="month"]')).not.toBeNull();
    });

    it('頁面讀不到候選：寫「沒有讀到…從「進階」挑」、進階直接打開', async () => {
      await create({}, { candidates: undefined });
      expect(target()).toBe('沒有讀到要開哪幾筆，從「進階」挑');
      expect(el.querySelector('[data-testid="run-other"]')).not.toBeNull();
      expect(runButton()?.disabled).toBe(true);
    });
  });

  describe('列尾狀態（數位不數張，#2962 第 3 列）', () => {
    const two = (p12: BillingRunPreview) =>
      create({ '2026-12': p12, '2026-11': preview({ students: 1 }) });

    it('沒有開帳開的帳單、但有人已經開過：算「開過了，又有新報名」、寫「已開過 N 位 · 補開 M 位」', async () => {
      await two(preview({ students: 6, alreadyBilledStudents: 32 }));
      expect(groupTitles()).toEqual(['還沒開', '開過了，又有新報名']);
      expect(statuses()[1]).toBe('12 月 · 月繳學費＋餐費 已開過 32 位 · 補開 6 位');
    });

    it('列尾「已開過 N 位」的 N＝預覽「N 位…已經開過，不會重開」的 N；手動開的也算', async () => {
      await two(preview({ students: 4, invoicesAlreadyOpened: 10, alreadyBilledStudents: 12 }));
      expect(statuses()[1]).toBe('12 月 · 月繳學費＋餐費 已開過 12 位 · 補開 4 位');
      (el.querySelectorAll('[data-testid="run-choice"] input')[1] as HTMLInputElement).click();
      fixture.detectChanges();
      expect(el.textContent).toMatch(/12 位.*已經開過，不會重開/);
      expect(statuses()[1]).not.toContain('張');
    });

    it('開帳開過、但那些人這次都要補開（已開過 0 位）：在第二段、寫「補開 M 位」', async () => {
      await two(preview({ students: 5, invoicesAlreadyOpened: 5 }));
      expect(statuses()[1]).toBe('12 月 · 月繳學費＋餐費 補開 5 位');
    });
  });

  // R26（擁有者 12-25）：班在這期當中結束照原價開，預覽提醒只上幾堂，由行政決定要不要少收
  it('班級這個月當中結束：預覽寫班名、結束日、只上幾堂、幾位，提醒照原價開', async () => {
    await create({
      '2026-11': preview({
        students: 3,
        tuitionEnrollments: 3,
        tuitionTotal: 9000,
        endingClasses: [
          {
            classId: 'k1',
            className: '衝刺班',
            endDate: '2026-11-10',
            sessions: 2,
            enrollments: 2,
          },
        ],
      }),
    });
    const ending = text('[data-testid="run-ending"]');
    expect(ending).toContain('衝刺班 11/10 結束，11 月只上 2 堂（2 位）');
    expect(ending).toContain('照原價開；要少收的，開完到帳單加一筆「折扣」');
    // 只提醒不擋：照樣開 3 張
    expect(runButton()?.textContent?.trim()).toBe('開 3 張帳單');
  });

  it('停權過、還沒排課數不出停幾堂：寫名字與班，提醒照原價開（#3455）', async () => {
    await create({
      '2026-11': preview({
        students: 1,
        suspendedUncounted: [
          { studentName: '王小明', className: '國一數學', uncounted: 'none_scheduled' },
          { studentName: '李小華', className: '國二英文', uncounted: 'open_ended' },
        ],
      }),
    });
    const line = text('[data-testid="run-suspended"]');
    expect(line).toContain(
      '王小明（國一數學）停權過，但這期還沒排課，算不出停幾堂；停權沒上的堂先沒扣',
    );
    expect(line).toContain(
      '李小華（國二英文）停權過，但後面的課還沒排，算不出停幾堂；停權沒上的堂先沒扣',
    );
  });

  it('期繳：寫「這期只上 N 堂」', async () => {
    await create(
      {
        'p-1': preview({
          students: 1,
          tuitionEnrollments: 1,
          endingClasses: [
            {
              classId: 'k1',
              className: '國三衝刺班',
              endDate: '2027-01-30',
              sessions: 6,
              enrollments: 1,
            },
          ],
        }),
      },
      { mode: 'period', periodId: 'p-1' },
      result,
      [period('p-1', '寒假班', '2026-12-20', '2027-02-10')],
    );
    expect(text('[data-testid="run-ending"]')).toContain(
      '國三衝刺班 1/30 結束，這期只上 6 堂（1 位）',
    );
  });

  it('沒有當中結束的班：不出現那行提醒', async () => {
    await create({ '2026-11': preview({ students: 3, tuitionEnrollments: 3 }) });
    expect(el.querySelector('[data-testid="run-ending"]')).toBeNull();
  });

  // #3501（討論席 12-27）：開帳前就看得到哪一班的堂數是照固定課表數的，行政才來得及先排課
  it('有還沒排的課：一班一行寫幾堂、其中幾堂照固定課表數、幾位，照樣可以開；沒有就不出現', async () => {
    const cls = {
      classId: 'k1',
      className: '國三班',
      sessions: 12,
      unscheduled: 8,
      enrollments: 2,
    };
    await create(
      { 'p-1': preview({ students: 2, tuitionEnrollments: 2, unscheduledClasses: [cls] }) },
      { mode: 'period', periodId: 'p-1' },
      result,
      [period('p-1', '秋季班', '2026-09-07', '2026-11-29')],
    );
    const note = text('[data-testid="run-unscheduled"]');
    expect(note).toContain('國三班 這期 12 堂，其中 8 堂還沒排，照固定課表數（2 位不是整期在讀）');
    expect(note).toContain('要照實際堂數算的，先排好課再開');
    expect(runButton()?.textContent?.trim()).toBe('開 2 張帳單');
  });

  it('月繳有還沒排的課：寫月份；沒有的不出現那一塊', async () => {
    await create({
      '2026-11': preview({
        students: 1,
        tuitionEnrollments: 1,
        unscheduledClasses: [
          { classId: 'k1', className: '數學班', sessions: 4, unscheduled: 2, enrollments: 1 },
        ],
      }),
    });
    expect(text('[data-testid="run-unscheduled"]')).toContain(
      '數學班 11 月 4 堂，其中 2 堂還沒排，照固定課表數（1 位不是整個月在讀）',
    );
  });

  it('班延期、學費還沒改期的（#3529）：一班一行寫這次先不開，旁邊可以處理', async () => {
    await create({
      '2026-11': preview({
        students: 1,
        tuitionEnrollments: 1,
        periodMoves: [
          {
            classId: 'k1',
            className: '數學班',
            opensOn: '2026-11-05',
            enrollments: 2,
            billingChanged: 0,
            leaving: 0,
          },
        ],
      }),
    });
    const note = text('[data-testid="run-period-moves"]');
    expect(note).toContain('數學班 改到 11/5 開課，2 位的學費先前開過了，還掛在舊的那期');
    expect(note).toContain('處理學費改期');

    // 改完要重讀預覽，不然還寫著先不開；沒改就關掉的不重讀
    const open = vi.spyOn(fixture.debugElement.injector.get(DialogService), 'open');
    const handle = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>('[data-testid="run-period-moves"] button')!
        .click();
    const before = previewFn.mock.calls.length;
    open.mockReturnValueOnce({ onClose: of(false) } as never);
    handle();
    expect(previewFn).toHaveBeenCalledTimes(before);
    open.mockReturnValueOnce({ onClose: of(true) } as never);
    handle();
    expect(open.mock.lastCall![1]).toMatchObject({ data: { classId: 'k1' } });
    expect(previewFn).toHaveBeenCalledTimes(before + 1);
  });

  it('改過計費方式的寫要先處理、有鈕；開課前就離開的只寫這次不開、沒有鈕（#3529）', async () => {
    const cls = { classId: 'k1', className: '數學班', opensOn: '2026-11-05', enrollments: 0 };
    const show = async (billingChanged: number, leaving: number) => {
      TestBed.resetTestingModule();
      await create({
        '2026-11': preview({ students: 1, periodMoves: [{ ...cls, billingChanged, leaving }] }),
      });
      const box = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="run-period-moves"]',
      )!;
      return {
        lines: [...box.querySelectorAll('p')].map((p) => p.textContent!.trim()),
        button: box.querySelector('button') !== null,
      };
    };
    const changed = '數學班 有 1 位改過計費方式，舊的那期學費要先處理。處理好之前先不開新的學費';
    const leaves = '數學班 有 2 位開課前就會離開，這次不開學費';
    expect(await show(1, 2)).toEqual({ lines: [changed, leaves], button: true });
    expect(await show(0, 2)).toEqual({ lines: [leaves], button: false });
  });

  it('後面沒有固定課表的班：同一區塊寫照天數算，照樣可以開', async () => {
    await create(
      {
        'p-1': preview({
          students: 2,
          tuitionEnrollments: 2,
          unscheduledClasses: [
            {
              classId: 'k1',
              className: '國三班',
              sessions: null,
              unscheduled: null,
              enrollments: 2,
            },
          ],
        }),
      },
      { mode: 'period', periodId: 'p-1' },
      result,
      [period('p-1', '秋季班', '2026-09-07', '2026-11-29')],
    );
    const note = text('[data-testid="run-unscheduled"]');
    expect(note).toContain('國三班 後面的課還沒排，照天數算（2 位不是整期在讀）');
    expect(note).toContain('要照實際堂數算的，先排好課再開');
    expect(note).not.toContain('null');
    expect(runButton()?.textContent?.trim()).toBe('開 2 張帳單');
  });

  it('這期一堂都沒有的班：寫這段期間還沒排課，照天數算', async () => {
    await create({
      '2026-11': preview({
        students: 1,
        tuitionEnrollments: 1,
        unscheduledClasses: [
          { classId: 'k1', className: '數學班', sessions: 0, unscheduled: null, enrollments: 1 },
        ],
      }),
    });
    expect(text('[data-testid="run-unscheduled"]')).toContain(
      '數學班 這段期間還沒排課，照天數算（1 位不是整個月在讀）',
    );
    expect(runButton()?.textContent?.trim()).toBe('開 1 張帳單');
  });

  it('課都排好了：不出現還沒排的提醒', async () => {
    await create({ '2026-11': preview({ students: 3, tuitionEnrollments: 3 }) });
    expect(el.querySelector('[data-testid="run-unscheduled"]')).toBeNull();
  });

  it('預覽寫張數、學費、餐費、已開過、略過的人', async () => {
    await create({
      '2026-11': preview({
        students: 38,
        tuitionEnrollments: 30,
        tuitionTotal: 152000,
        mealRecords: 150,
        mealTotal: 9750,
        alreadyBilledStudents: 12,
        skipped: [
          { studentId: 's1', studentName: '王小明', reason: 'RENEWAL_PENDING' },
          { studentId: 's2', studentName: '李小花', reason: 'RENEWAL_PENDING' },
        ],
      }),
    });
    const p = text('[data-testid="run-preview"]');
    expect(p).toContain('會開 38 張帳單給 38 位學生 161,750 元');
    expect(p).toContain('學費 · 30 個月繳報名 152,000 元');
    expect(p).toContain('餐費 · 150 份便當 9,750 元');
    expect(p).toContain('12 位這個月已經開過，不會重開');
    expect(p).toContain('2 位續課異動處理中，這次先不開：王小明、李小花');
    expect(runButton()?.textContent?.trim()).toBe('開 38 張帳單');
    expect(el.textContent).toContain(
      '可以重複按：已經開過帳單的不會再開，之後補登的便當下次會一起開。',
    );
  });

  it('候選有要開、打開時讀到已經沒有了（別人剛開完）：寫「沒有要開的帳單」、鈕不能按', async () => {
    await create({ '2026-12': preview({ students: 3 }) }, {}, result, [NEXT_TERM], {
      '2026-12': preview({ alreadyBilledStudents: 3 }),
    });
    expect(text('[data-testid="run-preview"]')).toContain('沒有要開的帳單');
    expect(runButton()?.disabled).toBe(true);
  });

  it('預覽讀不到：寫原因＋重試，鈕不能按', async () => {
    await create({ '2026-12': preview({ students: 3 }) }, {}, result, [NEXT_TERM], {
      '2026-12': 'error',
    });
    expect(text('[data-testid="run-preview"]')).toContain('沒有讀到這次會開的帳單');
    expect(runButton()?.disabled).toBe(true);
  });

  it('按「開 N 張帳單」送那一筆；做完寫「開了 N 張，合計 X 元」＋看這批帳單', async () => {
    await create({ '2026-12': preview({ students: 38, tuitionTotal: 161750 }) });
    runButton()!.click();
    fixture.detectChanges();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-12' }, undefined);
    expect(text('[data-testid="run-done"]')).toBe('開了 38 張，合計 161,750 元');
    expect(el.textContent).toContain('看這批帳單');
  });

  // #2856 二讀 W7：開完重讀那一筆的預覽
  it('開完重讀那一筆的預覽', async () => {
    await create({ '2026-12': preview({ students: 38 }) });
    const calls = () =>
      previewFn.mock.calls.filter((c) => (c[0] as BillingRunInput).periodMonth === '2026-12')
        .length;
    expect(calls()).toBe(1);
    runButton()!.click();
    fixture.detectChanges();
    expect(calls()).toBe(2);
  });

  // W11：開帳失敗 → 收起「執行中」，鈕能再按（不卡死）
  it('開帳失敗：toast 之外鈕回到可按，再按會再送一次', async () => {
    await create({ '2026-12': preview({ students: 38 }) });
    run.mockReturnValue(throwError(() => ({ error: { error: '壞了' } })));
    runButton()!.click();
    fixture.detectChanges();
    expect(runButton()?.disabled).toBe(false);
    expect(runButton()?.textContent?.trim()).toBe('開 38 張帳單');
    runButton()!.click();
    expect(run).toHaveBeenCalledTimes(2);
  });

  // W6：「其他月份」打到一半（不是 yyyy-MM）不拿去預覽、不換選取；打完整才換
  it('其他月份：格式不完整不預覽不換；完整的才預選', async () => {
    await create({ '2026-12': preview({ students: 1 }), '2026-05': preview({ students: 2 }) });
    const c = cmp<{ pickOtherMonth: (m: string) => void }>();
    previewFn.mockClear();
    c.pickOtherMonth('2026-0');
    fixture.detectChanges();
    expect(previewFn).not.toHaveBeenCalled();
    expect(runButton()?.textContent?.trim()).toBe('開 1 張帳單');
    c.pickOtherMonth('2026-05');
    fixture.detectChanges();
    expect(previewFn).toHaveBeenCalledWith({ periodMonth: '2026-05' }, undefined);
    expect(target()).toBe('要開：5 月 · 月繳學費＋餐費');
    expect(runButton()?.textContent?.trim()).toBe('開 2 張帳單');
  });

  // #2924 A8：月份與期繳只留一個；改點候選兩個都清
  it('其他月份與期繳只留一個；改點候選兩個都清', async () => {
    await create(
      { '2026-12': preview({ students: 1 }), '2026-11': preview({ students: 2 }) },
      {},
      result,
      [NEXT_TERM, period('p-old', '上學期', '2026-02-01', '2026-07-31')],
    );
    const c = cmp<{
      pickOtherMonth: (m: string) => void;
      pickOtherPeriod: (id: string) => void;
      otherMonth: string;
      otherPeriodId: string | null;
    }>();
    c.pickOtherMonth('2026-05');
    c.pickOtherPeriod('p-old');
    fixture.detectChanges();
    expect(c.otherMonth).toBe('');
    expect(h2()).toBe('開上學期的帳單');
    c.pickOtherMonth('2026-05');
    expect(c.otherPeriodId).toBeNull();
    (el.querySelectorAll('[data-testid="run-choice"] input')[0] as HTMLInputElement).click();
    expect(c.otherMonth).toBe('');
    expect(c.otherPeriodId).toBeNull();
  });

  // 開帳窗：月最多到下個月（今天 2026-12-07 → 2027-01）
  it('其他月份：輸入框 max 是下個月；超過下個月的值不預覽不換', async () => {
    await create({ '2026-12': preview({ students: 1 }) });
    openAdvanced();
    const input = el.querySelector('input[type="month"]') as HTMLInputElement;
    expect(cmp<{ maxMonth: string }>().maxMonth).toBe('2027-01');
    expect(input.getAttribute('max')).toBe('2027-01');
    previewFn.mockClear();
    // 手打超過下個月（瀏覽器的 max 只擋選單、不擋手打）
    input.value = '2027-02';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(previewFn).not.toHaveBeenCalled();
    expect(runButton()?.textContent?.trim()).toBe('開 1 張帳單');
    input.value = '2027-01';
    input.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(previewFn).toHaveBeenCalledWith({ periodMonth: '2027-01' }, undefined);
  });

  it('其他月份或期…：期全都在 45 天外 → 沒有期繳下拉', async () => {
    await create({ '2026-12': preview({ students: 1 }) }, {}, result, [
      period('far', '下學期', '2027-03-01', '2027-07-31'),
    ]);
    openAdvanced();
    expect(el.querySelector('input[type="month"]')).not.toBeNull();
    expect(el.querySelector('p-select')).toBeNull();
  });

  // W10：不是今年的月份要寫年（「11 月」會被讀成今年 11 月）
  it('帶 { month } 進來預選那個月，跨年寫年：「2025 年 11 月」', async () => {
    await create(
      { '2025-11': preview({ students: 2 }), '2026-12': preview({ students: 1 }) },
      { month: '2025-11' },
    );
    expect(target()).toBe('要開：2025 年 11 月 · 月繳學費＋餐費');
    expect(h2()).toBe('開 2025 年 11 月的帳單');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2025-11' }, undefined);
  });

  it('點別筆就換標題、預覽與送出', async () => {
    await create({ '2026-12': preview({ students: 1 }), '2026-10': preview({ students: 4 }) });
    expect(h2()).toBe('開 10 月的帳單');
    (el.querySelectorAll('[data-testid="run-choice"] input')[1] as HTMLInputElement).click();
    fixture.detectChanges();
    expect(h2()).toBe('開 12 月的帳單');
    expect(runButton()?.textContent?.trim()).toBe('開 1 張帳單');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-12' }, undefined);
    expect(el.textContent).not.toContain('整批開帳');
  });

  it('儀表板待開單帶期進來（#1293）→ 預選那一期、送 billingPeriodId', async () => {
    await create({ 'p-1': preview({ students: 5 }) }, { mode: 'period', periodId: 'p-1' }, result, [
      period('p-1', '下學期', '2026-06-01', '2026-07-31'), // 已結束還沒開：不在候選
    ]);
    expect(h2()).toBe('開下學期的帳單');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ billingPeriodId: 'p-1' }, undefined);
  });

  it('候選的期＝ 45 天內開始或正在期內（依開始日）；已結束、太遠的不列', async () => {
    await create(
      {
        'p-now': preview({ students: 3 }),
        'p-soon': preview({ students: 7 }),
        'p-done': preview({ invoicesAlreadyOpened: 12, alreadyBilledStudents: 12 }),
      },
      {},
      result,
      [
        period('p-soon', '寒假班', '2027-01-21', '2027-02-10'), // 今天 12/07 ＋45 天＝最後一天
        period('p-now', '秋季', '2026-09-01', '2027-01-31'),
        period('p-done', '冬令營', '2026-12-01', '2026-12-07'), // 今天結束：還在期內
        period('p-ended', '暑期', '2026-07-01', '2026-12-06'),
        period('p-far', '春季', '2027-01-22', '2027-06-30'),
      ],
    );
    expect(statuses()).toEqual([
      '秋季 · 期繳學費 還沒開',
      '寒假班 · 期繳學費 1/21 起繳費期間 · 還沒開',
    ]);
    expect(openedRows()).toEqual([
      '12 月 · 月繳學費＋餐費 沒有要開的',
      '冬令營 · 期繳學費 已開過 12 位',
    ]);
  });

  it('其他月份或期…：期依期制分組（期制名讀不到寫「期制」）', async () => {
    await create({}, {}, result, [
      period('a', '上學期', '2026-09-01', '2027-01-31'),
      period('b', '會考班', '2027-01-10', '2027-05-31', 'cal-exam'),
      period('c', '下學期', '2027-02-01', '2027-07-31'), // 開始日超過 45 天：不列
      period('d', '舊的', '2025-01-01', '2025-06-30', 'cal-gone'),
    ]);
    const groups = cmp<{
      periodGroups: () => { label: string; items: BillingPeriod[] }[];
    }>().periodGroups();
    expect(groups.map((g) => [g.label, g.items.map((p) => p.name)])).toEqual([
      ['學期制', ['上學期']],
      ['會考衝刺', ['會考班']],
      ['期制', ['舊的']],
    ]);
  });

  describe('有學生沒開成（#1943）', () => {
    const partial = {
      ...result,
      invoicesCreated: 2,
      failedStudents: [
        { studentId: 's-1', studentName: '王小明', code: 'WRITE_FAILED' as const },
        { studentId: 's-2', studentName: null, code: 'WRITE_FAILED' as const },
      ],
    };

    it('結果頁列出名字、寫「再按一次會補開」；再按一次送同一筆', async () => {
      await create({ '2026-12': preview({ students: 4 }) }, {}, partial);
      runButton()!.click();
      fixture.detectChanges();
      const alert = text('[role="alert"]');
      expect(alert).toContain('2 位學生這次沒開成帳單');
      expect(alert).toContain('王小明');
      expect(alert).toContain('（讀不到姓名）');
      expect(alert).toContain('再按一次會補開');
      [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('再按一次'))!.click();
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1]).toEqual(run.mock.calls[0]);
    });
  });

  it('金額對不上：這 N 張的餐費金額跟便當紀錄對不上，到帳單裡核對', async () => {
    await create(
      { '2026-12': preview({ students: 1 }) },
      {},
      {
        ...result,
        anomalies: [{ invoiceItemId: 'i1', itemAmount: 0, stampedTotal: 650, expectedAmount: 650 }],
      },
    );
    runButton()!.click();
    fixture.detectChanges();
    expect(text('[data-testid="run-anomalies"]')).toContain(
      '這 1 張的餐費金額跟便當紀錄對不上，到帳單裡核對',
    );
  });

  it('續課異動略過（#1122）：中性灰、寫幾位與名字，不是 alert', async () => {
    await create(
      { '2026-12': preview({ students: 1 }) },
      {},
      {
        ...result,
        pausedStudents: [{ studentId: 's-3', studentName: '林子晴' }],
      },
    );
    runButton()!.click();
    fixture.detectChanges();
    expect(text('[data-testid="run-paused"]')).toContain('1 位續課異動處理中，這次先不開');
    expect(text('[data-testid="run-paused"]')).toContain('林子晴');
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  // #2924 A2（擁有者 12-09 裁）：開帳只開頂欄那間分校，標題與按鈕上方都講出來
  it('帶分校：標題寫分校名、按鈕上方寫「這次只開…其他分校請切換後再開」；預覽與開帳都帶那間', async () => {
    await create({ '2026-12': preview({ students: 6 }) }, { campusId: 'c-jm', campusName: '景美' });
    expect(h2()).toBe('開 12 月的帳單 · 景美');
    expect(text('[data-testid="run-campus"]')).toContain(
      '這次只開景美的帳單，其他分校請切換後再開',
    );
    expect(previewFn).toHaveBeenCalledWith({ periodMonth: '2026-12' }, 'c-jm');
    runButton()!.click();
    fixture.detectChanges();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-12' }, 'c-jm');
  });

  it('沒分校（機構沒有分校）：不出那句，標題照舊', async () => {
    await create({ '2026-12': preview({ students: 6 }) });
    expect(el.querySelector('[data-testid="run-campus"]')).toBeNull();
    expect(el.textContent).not.toContain('其他分校請切換後再開');
  });
});
