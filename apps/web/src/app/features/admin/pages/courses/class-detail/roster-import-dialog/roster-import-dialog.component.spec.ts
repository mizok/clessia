import { signal } from '@angular/core';
import { SystemClockService } from '@core/system-clock.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { format } from 'date-fns';
import { DatePicker } from 'primeng/datepicker';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { EnrollmentsService, type BatchMatchResultItem } from '@core/enrollments.service';
import { AppVersionService } from '@core/app-version.service';
import { SchoolsService } from '@core/schools.service';

import { RosterImportDialogComponent } from './roster-import-dialog.component';
import type { RosterRow } from './roster-import.util';

const CLASS_ID = 'class-1';
/** 一律開單（12-07 ②）：整批一個方案 */
const PLAN = { billingMode: 'monthly', feeTemplateId: 'ft-1' } as const;
const INVOICE = { id: 'inv-1', invoiceNo: 'INV-1', amount: 3000, dueDate: '2026-06-15' };

const SCHOOLS = [
  {
    id: 's1',
    name: '台北市立文山國中',
    shortName: '文山',
    isActive: true,
    studentCount: 0,
    createdAt: '',
    updatedAt: '',
  },
  {
    id: 's2',
    name: '新北市立景美國中',
    shortName: null,
    isActive: true,
    studentCount: 0,
    createdAt: '',
    updatedAt: '',
  },
];

function row(index: number, name: string, school: string): RosterRow {
  return { index, name, school, error: null };
}

describe('RosterImportDialogComponent', () => {
  let fixture: ComponentFixture<RosterImportDialogComponent>;
  let component: RosterImportDialogComponent;

  const batchMatchMock = vi.fn();
  const batchCreateMock = vi.fn();
  const schoolsListMock = vi.fn();
  const closeMock = vi.fn();

  async function setup(data: Record<string, unknown> = {}) {
    batchMatchMock.mockReset();
    batchCreateMock.mockReset();
    schoolsListMock.mockReset();
    closeMock.mockReset();

    schoolsListMock.mockReturnValue(of({ data: SCHOOLS, meta: { total: SCHOOLS.length } }));
    batchMatchMock.mockReturnValue(of({ results: [] }));
    batchCreateMock.mockReturnValue(of({ results: [] }));

    await TestBed.configureTestingModule({
      imports: [RosterImportDialogComponent],
      providers: [
        {
          provide: EnrollmentsService,
          useValue: { batchMatch: batchMatchMock, batchCreate: batchCreateMock },
        },
        { provide: SchoolsService, useValue: { list: schoolsListMock } },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        { provide: DynamicDialogConfig, useValue: { data: { classId: CLASS_ID, ...data } } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(RosterImportDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  /** 直接把解析結果塞進去，跳過 FileReader —— 解析本身在 util 的測試裡驗過了 */
  function seedRows(rows: RosterRow[]) {
    component['rows'].set(rows);
    component['schools'] = SCHOOLS.map((s) => ({ id: s.id, name: s.name, shortName: s.shortName }));
    component['prepareSchoolStep']();
    component['plan'].set({ ...PLAN });
  }

  it('生效日預設台灣的今天，不看裝置日期（R34，#3371）', async () => {
    await setup();
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(RosterImportDialogComponent).componentInstance as any;
    expect(c.effectiveFromText()).toBe('2031-08-01');
  });

  it('班有結束日：生效日最晚選到那天、寫出來；沒有結束日不寫（#3392）', async () => {
    const line = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="roster-import-max"]')
        ?.textContent?.trim();
    const review = () => {
      seedRows([row(1, '陳大同', '文山國中')]);
      fixture.componentRef.changeDetectorRef.markForCheck();
      fixture.detectChanges();
    };
    await setup({ endDate: '2027-02-10' });
    review();
    expect(line()).toContain('這班 2/10 結束，最晚選 2/10');
    const picker = fixture.debugElement.query(By.directive(DatePicker)).componentInstance;
    expect(format(picker.maxDate, 'yyyy-MM-dd')).toBe('2027-02-10');

    TestBed.resetTestingModule();
    await setup();
    review();
    expect(line()).toBeUndefined();
  });

  it('學校全部只有唯一解時直接跳過對照步驟', async () => {
    await setup();

    seedRows([row(1, '陳大同', '文山國中')]);

    expect(component['step']()).toBe('review');
    expect(batchMatchMock).toHaveBeenCalled();
  });

  it('學校對不到時停在對照步驟，不往下走', async () => {
    await setup();

    seedRows([row(1, '陳大同', '不存在國中')]);

    expect(component['step']()).toBe('schools');
    expect(batchMatchMock).not.toHaveBeenCalled();
  });

  // #2396 dialog-frame.md「操作量分級」L3：固定 4 步的步驟標示；底部列「上一步」取代「重新選檔」
  describe('步驟標示與上一步（#2396）', () => {
    const steps = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('app-dialog-steps')!
        .textContent!.replace(/\s+/g, ' ')
        .trim();
    const render = () => {
      fixture.componentRef.changeDetectorRef.markForCheck();
      fixture.detectChanges();
    };
    // 點底部列的「上一步」鈕（不直接呼叫方法：鈕綁錯函式也要測得出來，#2406 突變 R1）
    const clickBack = () => {
      const btn = [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>(
          '.form-dialog__footer button',
        ),
      ].find((b) => b.textContent!.trim() === '上一步')!;
      btn.click();
      render();
    };
    const footerLabels = () =>
      [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll('.form-dialog__footer button'),
      ].map((b) => b.textContent!.trim());

    it('經過對應學校：確認名單的上一步回對應學校，學校的選擇保留', async () => {
      await setup();
      expect(steps()).toBe('第 1／4 步 · 選檔');
      seedRows([row(1, '陳大同', '不存在國中')]);
      render();
      expect(steps()).toBe('第 2／4 步 · 對應學校');
      expect(footerLabels()).toContain('上一步');
      expect(footerLabels()).not.toContain('重新選檔');

      component['onSchoolChoice']('不存在國中', SCHOOLS[0]!.id);
      component['runMatch']();
      render();
      expect(steps()).toBe('第 3／4 步 · 確認名單');
      expect(footerLabels()).not.toContain('重新選檔');

      clickBack();
      expect(component['step']()).toBe('schools');
      expect(component['schoolChoice']()['不存在國中']).toBe(SCHOOLS[0]!.id);
      expect(component['rows']()).toHaveLength(1);
    });

    it('學校都對得上（跳過對應學校）：直接第 3／4 步，上一步回選檔', async () => {
      await setup();
      seedRows([row(1, '陳大同', '文山國中')]);
      render();
      expect(steps()).toBe('第 3／4 步 · 確認名單');
      clickBack();
      expect(component['step']()).toBe('upload');
      expect(component['rows']()).toHaveLength(0);
    });
  });

  // 這是整個功能的關鍵：後端拿 schools.name 完全相符去查，送簡稱進去每列都會 not_found
  it('送出比對時把學校簡稱換成系統裡的全名', async () => {
    await setup();

    seedRows([row(1, '陳大同', '文山國中')]);

    expect(batchMatchMock).toHaveBeenCalledWith(CLASS_ID, [
      { name: '陳大同', school: '台北市立文山國中' },
    ]);
  });

  it('只送比對成功與人工指定過的學生', async () => {
    await setup();
    const results: BatchMatchResultItem[] = [
      { index: 0, status: 'matched', studentId: 'stu-1' },
      { index: 1, status: 'not_found' },
      { index: 2, status: 'already_enrolled' },
      {
        index: 3,
        status: 'ambiguous',
        candidates: [
          { id: 'stu-4a', name: '林小美', grade: 'J1', school: '文山' },
          { id: 'stu-4b', name: '林小美', grade: 'J2', school: '文山' },
        ],
      },
    ];
    batchMatchMock.mockReturnValue(of({ results }));

    seedRows([
      row(1, 'A', '文山國中'),
      row(2, 'B', '文山國中'),
      row(3, 'C', '文山國中'),
      row(4, '林小美', '文山國中'),
    ]);

    expect(component['selectedStudentIds']()).toEqual(['stu-1']);

    component['onCandidateChoice'](4, 'stu-4b');

    expect(component['selectedStudentIds']()).toEqual(['stu-1', 'stu-4b']);
    expect(component['blockedCount']()).toBe(2);
  });

  it('匯入時帶上生效日', async () => {
    await setup();
    batchMatchMock.mockReturnValue(
      of({ results: [{ index: 0, status: 'matched', studentId: 'stu-1' }] }),
    );
    batchCreateMock.mockReturnValue(
      of({ results: [{ studentId: 'stu-1', status: 'enrolled', invoice: INVOICE }] }),
    );

    seedRows([row(1, '陳大同', '文山國中')]);
    component['effectiveFrom'].set(new Date(2026, 5, 1));
    component['submit']();

    expect(batchCreateMock).toHaveBeenCalledWith({
      classId: CLASS_ID,
      studentIds: ['stu-1'],
      skipConflictCheck: false,
      effectiveFrom: '2026-06-01',
      ...PLAN,
    });
    expect(component['step']()).toBe('done');
    expect(component['enrolledCount']()).toBe(1);
    expect(component['invoicedTotal']()).toBe(3000);
  });

  it('比對時班已結束（#3367）、已停用（#3487）：照伺服器的話說；其他錯誤仍是比對失敗', async () => {
    await setup();
    seedRows([row(1, '陳大同', '文山國中')]);
    batchMatchMock.mockReturnValue(
      throwError(() => ({ error: { code: 'CLASS_ENDED', error: '這班 2/10 已結束' } })),
    );
    component['runMatch']();
    expect(component['submitError']()).toBe('這班 2/10 已結束');

    batchMatchMock.mockReturnValue(
      throwError(() => ({ error: { code: 'CLASS_INACTIVE', error: '這班已停用' } })),
    );
    component['runMatch']();
    expect(component['submitError']()).toBe('這班已停用');

    batchMatchMock.mockReturnValue(throwError(() => ({ error: { code: 'SERVER_ERROR' } })));
    component['runMatch']();
    expect(component['submitError']()).toBe('比對失敗，請稍後再試');
  });

  // 一律開單（擁有者 12-07 ②）：沒選方案不送
  it('沒選方案時不打 API', async () => {
    await setup();
    batchMatchMock.mockReturnValue(
      of({ results: [{ index: 0, status: 'matched', studentId: 'stu-1' }] }),
    );
    seedRows([row(1, '陳大同', '文山國中')]);
    component['plan'].set(null);
    component['submit']();
    expect(batchCreateMock).not.toHaveBeenCalled();
  });

  it.each([
    'CLASS_ENDED',
    'CLASS_INACTIVE',
    'NO_BILLING_PERIOD',
    'NO_LESSONS_LEFT',
    'ZERO_AMOUNT_NOTE_REQUIRED',
    'INVALID_FEE_TEMPLATE',
  ])('伺服器回 %s（整批沒寫）：照伺服器的話說，留在確認名單', async (code) => {
    await setup();
    batchMatchMock.mockReturnValue(
      of({ results: [{ index: 0, status: 'matched', studentId: 'stu-1' }] }),
    );
    batchCreateMock.mockReturnValue(
      throwError(() => ({ error: { code, error: '伺服器說的下一步' } })),
    );
    seedRows([row(1, '陳大同', '文山國中')]);
    component['submit']();
    expect(component['submitError']()).toBe('伺服器說的下一步');
    expect(component['step']()).toBe('review');
  });

  it('衝堂時不寫入，攤開衝突讓人決定', async () => {
    await setup();
    batchMatchMock.mockReturnValue(
      of({ results: [{ index: 0, status: 'matched', studentId: 'stu-1' }] }),
    );
    batchCreateMock.mockReturnValue(
      throwError(() => ({
        error: {
          code: 'SCHEDULE_CONFLICT',
          warnings: [
            {
              studentId: 'stu-1',
              conflictingClassId: 'c9',
              conflictingClassName: '英文班',
              conflictingCourseName: '英文',
              weekday: 3,
              startTime: '19:00',
              endTime: '21:00',
            },
          ],
        },
      })),
    );

    seedRows([row(1, '陳大同', '文山國中')]);
    component['submit']();

    expect(component['conflicts']()).toHaveLength(1);
    expect(component['step']()).toBe('review');
  });

  it('確認後強制匯入會帶 skipConflictCheck', async () => {
    await setup();
    batchMatchMock.mockReturnValue(
      of({ results: [{ index: 0, status: 'matched', studentId: 'stu-1' }] }),
    );
    batchCreateMock.mockReturnValue(of({ results: [{ studentId: 'stu-1', status: 'enrolled' }] }));

    seedRows([row(1, '陳大同', '文山國中')]);
    component['submitForce']();

    expect(batchCreateMock.mock.calls[0][0]).toMatchObject({ skipConflictCheck: true });
  });

  it('人數上限的錯誤訊息要帶出數字', async () => {
    await setup();
    batchMatchMock.mockReturnValue(
      of({ results: [{ index: 0, status: 'matched', studentId: 'stu-1' }] }),
    );
    batchCreateMock.mockReturnValue(
      throwError(() => ({
        error: { code: 'OVER_QUOTA', quota: 20, currentActive: 12, adding: 30 },
      })),
    );

    seedRows([row(1, '陳大同', '文山國中')]);
    component['submit']();

    const message = component['submitError']();
    expect(message).toContain('20');
    expect(message).toContain('12');
    expect(message).toContain('30');
  });

  it('沒有任何可匯入的人時不打 API', async () => {
    await setup();
    batchMatchMock.mockReturnValue(of({ results: [{ index: 0, status: 'not_found' }] }));

    seedRows([row(1, '陳大同', '文山國中')]);
    component['submit']();

    expect(batchCreateMock).not.toHaveBeenCalled();
  });

  it('有匯入才通知呼叫端重新載入名單', async () => {
    await setup();
    batchMatchMock.mockReturnValue(
      of({ results: [{ index: 0, status: 'matched', studentId: 'stu-1' }] }),
    );
    batchCreateMock.mockReturnValue(of({ results: [{ studentId: 'stu-1', status: 'enrolled' }] }));

    seedRows([row(1, '陳大同', '文山國中')]);
    component['submit']();
    component['close']();

    expect(closeMock).toHaveBeenCalledWith('imported');
  });

  // #1718：舊分頁要不到 xlsx 的 chunk —— 不是檔案的問題，不叫人去檢查檔案
  it('xlsx 的 chunk 要不到：不顯示「檔案讀取失敗」，亮新版提示條', async () => {
    await setup();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(
      component as never as { parseWorkbook(f: File): Promise<unknown[][]> },
      'parseWorkbook',
    ).mockRejectedValue(
      new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js'),
    );
    await (component as never as { readFile(f: File): Promise<void> }).readFile(
      new File(['x'], 'a.xlsx'),
    );
    expect(component['parseError']()).toBeNull();
    expect(component['busy']()).toBe(false);
    expect(TestBed.inject(AppVersionService).isStale()).toBe(true);
  });

  // #2540 補償控制：超大檔不進 SheetJS 解析器
  it('超過 2MB：不解析，直接說檔案太大', async () => {
    await setup();
    const parseSpy = vi.spyOn(
      component as never as { parseWorkbook(f: File): Promise<unknown[][]> },
      'parseWorkbook',
    );
    await (component as never as { readFile(f: File): Promise<void> }).readFile(
      new File([new Uint8Array(2 * 1024 * 1024 + 1)], '大檔.xlsx'),
    );
    expect(parseSpy).not.toHaveBeenCalled();
    expect(component['parseError']()).toContain('檔案太大');
  });
});
