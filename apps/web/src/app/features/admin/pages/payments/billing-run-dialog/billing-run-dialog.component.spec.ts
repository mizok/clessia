import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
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
  type BillingRunDialogData,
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
  skipped: [],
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

// #3013（擁有者 12-11）：工具列鈕跟對話框同一份候選
describe('runButtonLabel', () => {
  it('一筆寫名字、兩筆以上寫筆數、沒有寫「開帳單」', () => {
    expect(runButtonLabel(['12 月'])).toBe('開 12 月的帳單');
    expect(runButtonLabel(['寒假班'])).toBe('開寒假班的帳單');
    expect(runButtonLabel(['11 月', '12 月'])).toBe('開帳單（2 筆要開）');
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
    detectChanges: () => void;
    whenStable: () => Promise<unknown>;
  };

  async function create(
    previews: Record<string, BillingRunPreview | 'error'>,
    data?: BillingRunDialogData,
    res: BillingRunResult = result,
    periods: BillingPeriod[] = [NEXT_TERM],
  ) {
    run.mockReset().mockReturnValue(of(res));
    previewFn.mockReset().mockImplementation((input: BillingRunInput) => {
      const p = previews[input.periodMonth ?? input.billingPeriodId ?? ''] ?? preview();
      return p === 'error' ? throwError(() => new Error('x')) : of(p);
    });
    await TestBed.configureTestingModule({
      imports: [BillingRunDialogComponent],
      providers: [
        provideRouter([]),
        MessageService,
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        { provide: DynamicDialogConfig, useValue: { data } },
        { provide: BillingRunsService, useValue: { run, preview: previewFn } },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-12-07' } },
        {
          provide: BillingPeriodsService,
          useValue: {
            list: () => of({ data: periods }),
          },
        },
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
  const statuses = () => [...el.querySelectorAll('[data-testid="run-choice"]')].map(words);
  const runButton = () =>
    [...el.querySelectorAll('button')].find((b) => /開.*帳單/.test(b.textContent ?? ''));

  // 易用性第 2 線③（擁有者 12-10）：預設只給這個月；前兩個月還有要開的（補開）才列，其他收進「進階」
  it('清單：這個月一定列；前兩個月只列還有要開的；各標還沒開／已開過 N 位（· 可補開 M 位）', async () => {
    await create({
      '2026-12': preview({ students: 38 }),
      '2026-11': preview({ students: 3, invoicesAlreadyOpened: 36, alreadyBilledStudents: 33 }),
      '2026-10': preview({ invoicesAlreadyOpened: 35 }),
    });
    expect(statuses()).toEqual([
      '12 月 · 月繳學費＋餐費 還沒開',
      '11 月 · 月繳學費＋餐費 已開過 33 位 · 可補開 3 位',
    ]);
    expect(previewFn).toHaveBeenCalledWith({ periodMonth: '2026-10' }, undefined);
    expect(el.querySelector('[data-testid="run-advanced"]')?.textContent?.trim()).toBe(
      '進階：其他月份或期…',
    );
  });

  it('這個月沒有要開的也照列（預選它），前兩個月都開完就只剩它', async () => {
    await create({
      '2026-11': preview({ invoicesAlreadyOpened: 36 }),
      '2026-10': preview({ invoicesAlreadyOpened: 35 }),
    });
    expect(statuses()).toEqual(['12 月 · 月繳學費＋餐費 沒有要開的']);
    expect(runButton()?.textContent?.trim()).toBe('開帳單');
  });

  it('進階：點開才有其他月份與期繳；挑了接在清單尾、預覽與開帳照舊', async () => {
    await create({ '2026-10': preview({ students: 0 }), '2026-09': preview({ students: 4 }) });
    expect(el.querySelector('[data-testid="run-other"]')).toBeNull();
    (el.querySelector('[data-testid="run-advanced"]') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="run-other"]')).not.toBeNull();
    const cmp = (
      fixture as unknown as { componentInstance: { pickOtherMonth: (m: string) => void } }
    ).componentInstance;
    cmp.pickOtherMonth('2026-09');
    fixture.detectChanges();
    expect(statuses().at(-1)).toBe('9 月 · 月繳學費＋餐費 還沒開');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-09' }, undefined);
  });

  it('沒有開帳開的帳單、但有人已經開過：寫「已開過 N 位」，不寫「還沒開」', async () => {
    await create({ '2026-12': preview({ students: 6, alreadyBilledStudents: 32 }) });
    expect(statuses()[0]).toBe('12 月 · 月繳學費＋餐費 已開過 32 位 · 可補開 6 位');
  });

  // #2962 第 3 列（計畫席 12-10）：列尾跟預覽同單位（位）、同一次回應同一個數
  it('列尾「已開過 N 位」的 N＝預覽「N 位…已經開過，不會重開」的 N；手動開的也算', async () => {
    await create({
      '2026-12': preview({ students: 4, invoicesAlreadyOpened: 10, alreadyBilledStudents: 12 }),
    });
    expect(statuses()[0]).toBe('12 月 · 月繳學費＋餐費 已開過 12 位 · 可補開 4 位');
    expect(el.textContent).toMatch(/12 位.*已經開過，不會重開/);
    expect(statuses()[0]).not.toContain('張');
  });

  it('開帳開過、但那些人這次都要補開（已開過 0 位）：寫「可補開 M 位」，不寫「還沒開」', async () => {
    await create({ '2026-12': preview({ students: 5, invoicesAlreadyOpened: 5 }) });
    expect(statuses()[0]).toBe('12 月 · 月繳學費＋餐費 可補開 5 位');
  });

  it('預選要開的那筆，預覽寫張數、學費、餐費、已開過、略過的人', async () => {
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

  // #3013（擁有者 12-11）：沒帶月／期進來時，預選跟工具列鈕同一個口徑——要開的筆裡最早到期（繳費期間最早開始）那筆
  describe('預選跟工具列鈕同一個口徑（#3013）', () => {
    const TERM = period('p27', '2027 年 1–5 月期', '2027-01-19', '2027-05-31');
    const opened = preview({ alreadyBilledStudents: 24 });
    const h2 = () => el.querySelector('h2')?.textContent?.trim();

    it('只一筆要開：預選它（12 月已開過、只剩期繳 → 期繳，跟鈕上寫的名字一樣）', async () => {
      await create({ '2026-12': opened, p27: preview({ students: 20 }) }, undefined, result, [
        TERM,
      ]);
      expect(h2()).toBe('開 2027 年 1–5 月期的帳單');
      expect(runButton()?.textContent?.trim()).toBe('開 20 張帳單');
    });

    it('兩筆以上：預選最早到期的那筆（11 月補開早於 12 月與期繳），不是清單第一筆', async () => {
      await create(
        {
          '2026-12': preview({ students: 38 }),
          '2026-11': preview({ students: 3 }),
          p27: preview({ students: 20 }),
        },
        undefined,
        result,
        [TERM],
      );
      expect(h2()).toBe('開 11 月的帳單');
      expect(runButton()?.textContent?.trim()).toBe('開 3 張帳單');
    });

    // 二讀 B5／B6：月算 1 日、期算開始日，月與期互比
    it('期比月早到期：11/15 起的期與 12 月都待開 → 預選期', async () => {
      const early = period('p1115', '冬季期', '2026-11-15', '2027-05-31');
      await create(
        { '2026-12': preview({ students: 38 }), p1115: preview({ students: 20 }) },
        undefined,
        result,
        [early],
      );
      expect(h2()).toBe('開冬季期的帳單');
    });

    it('同月：12 月與 12/15 起的期都待開 → 預選 12 月（月算 1 日）', async () => {
      const mid = period('p1215', '寒假班', '2026-12-15', '2027-02-28');
      await create(
        { '2026-12': preview({ students: 38 }), p1215: preview({ students: 20 }) },
        undefined,
        result,
        [mid],
      );
      expect(h2()).toBe('開 12 月的帳單');
    });

    it('都開過了：停在 12 月，列尾寫已開過，主鈕「開帳單」停用', async () => {
      await create({ '2026-12': opened, p27: opened }, undefined, result, [TERM]);
      expect(h2()).toBe('開 12 月的帳單');
      expect(statuses()[0]).toBe('12 月 · 月繳學費＋餐費 已開過 24 位');
      expect(runButton()?.textContent?.trim()).toBe('開帳單');
      expect(runButton()?.disabled).toBe(true);
    });
  });

  // 易用性第 2 線（擁有者 12-10）：標題跟著選的那一筆，同工具列鈕、儀表板待辦
  it('標題「開 12 月的帳單」；點別月跟著換、跨年寫年', async () => {
    await create({ '2025-11': preview({ students: 2 }) }, { month: '2025-11' });
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('開 2025 年 11 月的帳單');
    (el.querySelectorAll('[data-testid="run-choice"] input')[0] as HTMLInputElement).click();
    fixture.detectChanges();
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('開 12 月的帳單');
    expect(el.textContent).not.toContain('整批開帳');
  });

  it('沒有要開的：寫出來、鈕不能按、不送', async () => {
    await create({});
    expect(text('[data-testid="run-preview"]')).toContain('沒有要開的帳單');
    expect(runButton()?.disabled).toBe(true);
  });

  it('預覽讀不到：寫原因＋重試，鈕不能按', async () => {
    await create({ '2026-12': 'error', '2026-11': 'error', '2026-10': 'error' });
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

  // #2856 二讀 W7：開完重讀那一筆的預覽 —— 回到清單時狀態是「已開過 N 位」，不是開帳前的「還沒開」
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
    const cmp = (
      fixture as unknown as { componentInstance: { pickOtherMonth: (m: string) => void } }
    ).componentInstance;
    previewFn.mockClear();
    cmp.pickOtherMonth('2026-0');
    fixture.detectChanges();
    expect(previewFn).not.toHaveBeenCalled();
    expect(runButton()?.textContent?.trim()).toBe('開 1 張帳單');
    cmp.pickOtherMonth('2026-05');
    fixture.detectChanges();
    expect(previewFn).toHaveBeenCalledWith({ periodMonth: '2026-05' }, undefined);
    expect(runButton()?.textContent?.trim()).toBe('開 2 張帳單');
  });

  // #2924 A8：先填「其他月份」再選期 → 月份清掉（兩欄都有值看不出用哪個）；新挑的接在清單尾
  it('其他月份與期繳只留一個；改點清單裡別筆兩個都清', async () => {
    await create(
      { '2026-12': preview({ students: 1 }), '2026-05': preview({ students: 2 }) },
      undefined,
      result,
      [NEXT_TERM, period('p-old', '上學期', '2026-02-01', '2026-07-31')],
    );
    const cmp = (
      fixture as unknown as {
        componentInstance: {
          pickOtherMonth: (m: string) => void;
          pickOtherPeriod: (id: string) => void;
          otherMonth: string;
          otherPeriodId: string | null;
        };
      }
    ).componentInstance;
    const before = statuses().length;
    cmp.pickOtherMonth('2026-05');
    fixture.detectChanges();
    expect(statuses()[0]).toBe('12 月 · 月繳學費＋餐費 還沒開');
    expect(statuses().at(-1)).toBe('5 月 · 月繳學費＋餐費 還沒開');
    cmp.pickOtherPeriod('p-old');
    fixture.detectChanges();
    expect(cmp.otherMonth).toBe('');
    expect(statuses().length).toBe(before + 1);
    expect(statuses().at(-1)).toContain('上學期 · 期繳學費');
    cmp.pickOtherMonth('2026-05');
    expect(cmp.otherPeriodId).toBeNull();
    (el.querySelectorAll('[data-testid="run-choice"] input')[0] as HTMLInputElement).click();
    expect(cmp.otherMonth).toBe('');
    expect(cmp.otherPeriodId).toBeNull();
  });

  // 開帳窗：月最多到下個月（今天 2026-12-07 → 2027-01）
  it('其他月份：輸入框 max 是下個月；超過下個月的值不預覽不換', async () => {
    await create({ '2026-12': preview({ students: 1 }) });
    // 「其他月份或期…」收著時沒有輸入框，先展開
    const open = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find(
      (b) => b.textContent?.includes('其他月份或期'),
    );
    open!.click();
    fixture.detectChanges();
    const input = (fixture.nativeElement as HTMLElement).querySelector('input[type="month"]');
    const cmp = (
      fixture as unknown as {
        componentInstance: { pickOtherMonth: (m: string) => void; maxMonth: string };
      }
    ).componentInstance;
    expect(cmp.maxMonth).toBe('2027-01');
    expect(input!.getAttribute('max')).toBe('2027-01');
    previewFn.mockClear();
    // 手打超過下個月（瀏覽器的 max 只擋選單、不擋手打）
    (input as HTMLInputElement).value = '2027-02';
    input!.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(previewFn).not.toHaveBeenCalled();
    expect(runButton()?.textContent?.trim()).toBe('開 1 張帳單');
    // 下個月本身可以
    (input as HTMLInputElement).value = '2027-01';
    input!.dispatchEvent(new Event('input'));
    await fixture.whenStable();
    expect(previewFn).toHaveBeenCalledWith({ periodMonth: '2027-01' }, undefined);
  });

  // 期全在 45 天外：「其他」裡不出現期繳下拉（不是一個空的下拉）
  it('其他月份或期…：期全都在 45 天外 → 沒有期繳下拉', async () => {
    await create({ '2026-12': preview({ students: 1 }) }, undefined, result, [
      period('far', '下學期', '2027-03-01', '2027-07-31'),
    ]);
    const open = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find(
      (b) => b.textContent?.includes('其他月份或期'),
    );
    open!.click();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('input[type="month"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('p-select')).toBeNull();
  });

  // W10：不是今年的月份要寫年（「11 月」會被讀成今年 11 月）
  it('跨年的月份寫年：「2025 年 11 月」', async () => {
    await create({ '2025-11': preview({ students: 2 }) }, { month: '2025-11' });
    expect(statuses().at(-1)).toBe('2025 年 11 月 · 月繳學費＋餐費 還沒開');
  });

  it('點別筆就換那一筆的預覽與送出', async () => {
    await create({
      '2026-12': preview({ students: 1 }),
      '2026-10': preview({ students: 4 }),
    });
    // 10 月還有要開的才列（③），排在這個月後面
    (el.querySelectorAll('[data-testid="run-choice"] input')[1] as HTMLInputElement).click();
    fixture.detectChanges();
    expect(runButton()?.textContent?.trim()).toBe('開 4 張帳單');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-10' }, undefined);
  });

  // #2924 A8：清單外的接在清單尾，不插最上面把整串往下推
  it('帶 { month } 進來預選那個月；清單外的月份接在清單尾', async () => {
    await create({ '2026-06': preview({ students: 2 }) }, { month: '2026-06' });
    expect(statuses()[0]).toBe('12 月 · 月繳學費＋餐費 沒有要開的');
    expect(statuses().at(-1)).toBe('6 月 · 月繳學費＋餐費 還沒開');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-06' }, undefined);
  });

  it('儀表板待開單帶期進來（#1293）→ 預選那一期、送 billingPeriodId', async () => {
    await create({ 'p-1': preview({ students: 5 }) }, { mode: 'period', periodId: 'p-1' });
    // 還沒開始的期：先講什麼時候進入繳費期間（④）
    expect(statuses().at(-1)).toBe('下學期 · 期繳學費 2/1 起繳費期間 · 還沒開');
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('開下學期的帳單');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ billingPeriodId: 'p-1' }, undefined);
  });

  // 開帳入口搬家④＋易用性第 2 線③：清單的期＝ 45 天內開始或正在期內（跟「進階」期選單同一條）
  it('清單列 45 天內開始或正在期內的期（依開始日）；已結束、太遠的不列', async () => {
    await create(
      {
        'p-now': preview({ students: 3 }),
        'p-soon': preview({ students: 7 }),
        'p-done': preview({ invoicesAlreadyOpened: 12, alreadyBilledStudents: 12 }),
      },
      undefined,
      result,
      [
        period('p-soon', '寒假班', '2027-01-21', '2027-02-10'), // 今天 12/07 ＋45 天＝最後一天
        period('p-now', '秋季', '2026-09-01', '2027-01-31'),
        period('p-done', '冬令營', '2026-12-01', '2026-12-07'), // 今天結束：還在期內
        period('p-ended', '暑期', '2026-07-01', '2026-12-06'),
        period('p-far', '春季', '2027-01-22', '2027-06-30'),
      ],
    );
    // 前兩個月沒有要開的不列（③）：清單第一筆是這個月，接著是期
    expect(statuses().slice(1)).toEqual([
      '秋季 · 期繳學費 還沒開',
      '冬令營 · 期繳學費 已開過 12 位',
      '寒假班 · 期繳學費 1/21 起繳費期間 · 還沒開',
    ]);
  });

  it('其他月份或期…：期依期制分組（期制名讀不到寫「期制」）', async () => {
    await create({}, undefined, result, [
      period('a', '上學期', '2026-09-01', '2027-01-31'),
      period('b', '會考班', '2027-01-10', '2027-05-31', 'cal-exam'),
      period('c', '下學期', '2027-02-01', '2027-07-31'), // 開始日超過 45 天：不列
      period('d', '舊的', '2025-01-01', '2025-06-30', 'cal-gone'),
    ]);
    const groups = (
      fixture as unknown as {
        componentInstance: { periodGroups: () => { label: string; items: BillingPeriod[] }[] };
      }
    ).componentInstance.periodGroups();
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
      await create({ '2026-12': preview({ students: 4 }) }, undefined, partial);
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
    await create({ '2026-12': preview({ students: 1 }) }, undefined, {
      ...result,
      anomalies: [{ invoiceItemId: 'i1', itemAmount: 0, stampedTotal: 650, expectedAmount: 650 }],
    });
    runButton()!.click();
    fixture.detectChanges();
    expect(text('[data-testid="run-anomalies"]')).toContain(
      '這 1 張的餐費金額跟便當紀錄對不上，到帳單裡核對',
    );
  });

  it('續課異動略過（#1122）：中性灰、寫幾位與名字，不是 alert', async () => {
    await create({ '2026-12': preview({ students: 1 }) }, undefined, {
      ...result,
      pausedStudents: [{ studentId: 's-3', studentName: '林子晴' }],
    });
    runButton()!.click();
    fixture.detectChanges();
    expect(text('[data-testid="run-paused"]')).toContain('1 位續課異動處理中，這次先不開');
    expect(text('[data-testid="run-paused"]')).toContain('林子晴');
    expect(el.querySelector('[role="alert"]')).toBeNull();
  });

  // #2924 A2（擁有者 12-09 裁）：開帳只開頂欄那間分校，標題與按鈕上方都講出來
  it('帶分校：標題寫分校名、按鈕上方寫「這次只開…其他分校請切換後再開」；預覽與開帳都帶那間', async () => {
    await create({ '2026-12': preview({ students: 6 }) }, { campusId: 'c-jm', campusName: '景美' });
    expect(el.querySelector('h2')?.textContent?.trim()).toBe('開 12 月的帳單 · 景美');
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
