import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { BillingPeriodsService } from '@core/billing-periods.service';
import {
  BillingRunsService,
  type BillingRunInput,
  type BillingRunPreview,
  type BillingRunResult,
} from '@core/billing-runs.service';
import { SystemClockService } from '@core/system-clock.service';

import {
  BillingRunDialogComponent,
  recentMonths,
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
            list: () =>
              of({
                data: [
                  { id: 'p-1', name: '下學期', startDate: '2027-02-01', endDate: '2027-07-31' },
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

  it('清單列本月與前兩個月，各標還沒開／已開 N 張（· 可補開）／沒有要開的', async () => {
    await create({
      '2026-12': preview({ students: 38 }),
      '2026-11': preview({ students: 3, invoicesAlreadyOpened: 36 }),
      '2026-10': preview({ invoicesAlreadyOpened: 35 }),
    });
    expect(statuses()).toEqual([
      '12 月 · 月繳學費＋餐費 還沒開',
      '11 月 · 月繳學費＋餐費 已開 36 張 · 可補開 3 張',
      '10 月 · 月繳學費＋餐費 已開 35 張',
    ]);
    expect(el.textContent).toContain('其他月份或期…');
  });

  it('沒有開帳開的帳單、但有人已經開過：寫「已開過 N 位」，不寫「還沒開」', async () => {
    await create({ '2026-12': preview({ students: 6, alreadyBilledStudents: 32 }) });
    expect(statuses()[0]).toBe('12 月 · 月繳學費＋餐費 已開過 32 位 · 可補開 6 張');
  });

  it('預選第一筆還有要開的，預覽寫張數、學費、餐費、已開過、略過的人', async () => {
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
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-12' });
    expect(text('[data-testid="run-done"]')).toBe('開了 38 張，合計 161,750 元');
    expect(el.textContent).toContain('看這批帳單');
  });

  // #2856 二讀 W7：開完重讀那一筆的預覽 —— 回到清單時狀態是「已開 N 張」，不是開帳前的「還沒開」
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
    expect(previewFn).toHaveBeenCalledWith({ periodMonth: '2026-05' });
    expect(runButton()?.textContent?.trim()).toBe('開 2 張帳單');
  });

  // W10：不是今年的月份要寫年（「11 月」會被讀成今年 11 月）
  it('跨年的月份寫年：「2025 年 11 月」', async () => {
    await create({ '2025-11': preview({ students: 2 }) }, { month: '2025-11' });
    expect(statuses()[0]).toBe('2025 年 11 月 · 月繳學費＋餐費 還沒開');
  });

  it('點別筆就換那一筆的預覽與送出', async () => {
    await create({
      '2026-12': preview({ students: 1 }),
      '2026-10': preview({ students: 4 }),
    });
    (el.querySelectorAll('[data-testid="run-choice"] input')[2] as HTMLInputElement).click();
    fixture.detectChanges();
    expect(runButton()?.textContent?.trim()).toBe('開 4 張帳單');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-10' });
  });

  it('帶 { month } 進來預選那個月；清單外的月份放最上面', async () => {
    await create({ '2026-06': preview({ students: 2 }) }, { month: '2026-06' });
    expect(statuses()[0]).toBe('6 月 · 月繳學費＋餐費 還沒開');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ periodMonth: '2026-06' });
  });

  it('儀表板待開單帶期進來（#1293）→ 預選那一期、送 billingPeriodId', async () => {
    await create(
      { 'p-1': preview({ students: 5, invoicesAlreadyOpened: null }) },
      { mode: 'period', periodId: 'p-1' },
    );
    expect(statuses()[0]).toBe('下學期 · 期繳學費 還沒開');
    runButton()!.click();
    expect(run).toHaveBeenCalledWith({ billingPeriodId: 'p-1' });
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
});
