import { signal } from '@angular/core';
import { SystemClockService } from '@core/system-clock.service';
import { HttpErrorResponse } from '@angular/common/http';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import * as XLSX from 'xlsx';

import { ParentsService, type BatchCheckResponse } from '@core/parents.service';
import { AppVersionService } from '@core/app-version.service';
import { AuthService } from '@core/auth.service';
import { ClassesService } from '@core/classes.service';

import { ParentImportDialogComponent } from './parent-import-dialog.component';

/**
 * 這支對話框吃的是**真的檔案**，所以測試也餵真的檔案 —— 用 `xlsx` 現場寫出
 * 一個 workbook 再讀回來，而不是 mock 掉解析。
 *
 * 這件事在 xlsx 改成動態載入（`await import('xlsx')`）之後特別重要：
 * 那個改動沒有任何測試守著，而它動到的正是「檔案進來之後發生什麼」。
 * 靜態或動態載入對這裡的斷言都一樣 —— 測的是行為不是實作。
 */
function xlsxFile(rows: unknown[][], name = '家長匯入.xlsx'): File {
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
  const buffer = XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new File([buffer], name);
}

function csvFile(rows: string[][], name = '家長匯入.csv'): File {
  return new File([rows.map((r) => r.join(',')).join('\n')], name, { type: 'text/csv' });
}

// 前兩列是範本的標題與說明，解析從第三列開始
const HEADER: unknown[][] = [
  ['家長姓名', '家長電話', '家長Email', '備註', '學生姓名', '年級', '學校', '生日', '性別'],
  ['必填', '', '', '', '必填', '必填', '必填', '', ''],
];

describe('ParentImportDialogComponent', () => {
  let fixture: ComponentFixture<ParentImportDialogComponent>;
  let component: ParentImportDialogComponent;

  const parentsServiceMock = {
    batchCheck: vi.fn((_rows: unknown) => of<BatchCheckResponse>({ warnings: [], errors: [] })),
    batchImport: vi.fn(),
  };
  const onImported = vi.fn();
  const openParent = vi.fn();
  const issueLoginLink = vi.fn();
  /** 預設不受分校限制；#2849 的受限案例改成 false */
  let allCampuses = true;

  async function parse(file: File) {
    await (component as never as { processFile(f: File): Promise<void> }).processFile(file);
    return (component as never as { rows(): Array<Record<string, unknown>> }).rows();
  }

  beforeEach(async () => {
    parentsServiceMock.batchCheck.mockClear();
    parentsServiceMock.batchImport.mockReset();
    onImported.mockClear();
    openParent.mockClear();
    issueLoginLink.mockClear();
    allCampuses = true;
    await setup();
  });

  async function setup() {
    TestBed.resetTestingModule();

    await TestBed.configureTestingModule({
      imports: [ParentImportDialogComponent],
      providers: [
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { onImported, openParent, issueLoginLink } },
        },
        { provide: ParentsService, useValue: parentsServiceMock },
        { provide: AuthService, useValue: { hasPermission: () => allCampuses } },
        {
          provide: ClassesService,
          useValue: {
            list: () =>
              of({
                data: [{ id: 'class-1', name: 'A 班', courseName: '國一數學', campusName: '景美' }],
              }),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ParentImportDialogComponent);
    component = fixture.componentInstance;
  }

  it('報名生效日是台灣的今天，不看裝置日期（R34，#3371）', () => {
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(ParentImportDialogComponent).componentInstance as any;
    expect(c.today).toBe('2031-08-01');
  });

  // 易用性策略 A（計畫席 12-10）：入口叫「匯入學生與家長」；班與方案不進 Excel，說清楚一次一班一方案
  it('預設標題「匯入學生與家長」；第一步寫明一次匯入報同一班同一方案、不同班分次匯', () => {
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('匯入學生與家長');
    expect(el.querySelector('[data-testid="import-enroll-note"]')!.textContent).toContain(
      '一次匯入的人報同一個班、同一個費用方案（下一步選）；不同班請分次匯入。',
    );
  });

  describe('真的 .xlsx', () => {
    it('讀得出每一欄，而且對到正確的欄位', async () => {
      const rows = await parse(
        xlsxFile([
          ...HEADER,
          ['王大明', '0912345678', 'a@b.com', '晚上聯絡', '王小明', '國一', '測試國中', '', '男'],
        ]),
      );

      expect(rows.length).toBe(1);
      expect(rows[0]).toMatchObject({
        parentName: '王大明',
        parentPhone: '0912345678',
        parentEmail: 'a@b.com',
        studentName: '王小明',
        studentSchool: '測試國中',
      });
      expect(rows[0]['errors']).toEqual([]);
    });

    // Excel 把日期存成序號，不轉的話會變成「40318」這種東西寫進生日欄
    it('Excel 的日期序號轉得回真正的日期', async () => {
      const sheet = XLSX.utils.aoa_to_sheet([
        ...HEADER,
        ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', new Date(2010, 4, 20), '男'],
      ]);
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
      const buffer = XLSX.write(book, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;

      const rows = await parse(new File([buffer], '生日.xlsx'));

      expect(rows[0]['studentBirthday']).toBe('2010-05-20');
      expect(rows[0]['errors']).toEqual([]);
    });

    it('缺必填欄位時把錯誤講出來，而不是靜靜跳過那一列', async () => {
      const rows = await parse(
        xlsxFile([...HEADER, ['', '0912345678', '', '', '王小明', '國一', '測試國中', '', '']]),
      );

      expect(rows.length).toBe(1);
      expect(rows[0]['errors']).toContain('家長姓名不可空白');
    });

    // #3356：後端遇到不存在的日期會整批擋下，要在這一列就標出來
    it.each([
      ['2010-02-30', ['學生生日格式錯誤（需為 YYYY-MM-DD，如 2010-05-20）']],
      ['2010-02-28', []],
    ])('生日 %s：錯誤只標在那一列', async (birthday, errors) => {
      const rows = await parse(
        xlsxFile([
          ...HEADER,
          ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', birthday, '男'],
        ]),
      );
      expect(rows[0]['errors']).toEqual(errors);
    });

    it('只有標題沒有資料列時回空陣列，不是丟例外', async () => {
      expect(await parse(xlsxFile(HEADER))).toEqual([]);
    });
  });

  describe('真的 .csv', () => {
    it('走的是另一條讀檔路徑（readAsText），結果要一樣', async () => {
      const rows = await parse(
        csvFile([
          ['家長姓名', '家長電話', '家長Email', '備註', '學生姓名', '年級', '學校', '生日', '性別'],
          ['必填', '', '', '', '必填', '必填', '必填', '', ''],
          ['李大華', '0987654321', '', '', '李小華', '國二', '示範國中', '2011/03/08', '女'],
        ]),
      );

      expect(rows.length).toBe(1);
      expect(rows[0]).toMatchObject({
        parentName: '李大華',
        parentPhone: '0987654321',
        studentName: '李小華',
        // CSV 沒有日期型別，只有字串 —— 斜線格式要正規化成 YYYY-MM-DD
        studentBirthday: '2011-03-08',
      });
      expect(rows[0]['errors']).toEqual([]);
    });
  });

  // API 掛掉不該讓整份檔案讀不進來 —— 衝突預檢是加分項不是前提
  it('衝突預檢失敗時照樣解析得出資料', async () => {
    parentsServiceMock.batchCheck.mockReturnValueOnce(throwError(() => new Error('boom')));

    const rows = await parse(
      xlsxFile([...HEADER, ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', '', '']]),
    );

    expect(rows.length).toBe(1);
  });

  // #2232：預檢失敗原本被吞成「沒有衝突」—— 重複檢查無聲消失、照樣匯入。現在要明說，並能重新檢查
  it('衝突預檢失敗：預覽上方明說沒檢查到重複，按「重新檢查」再查一次、成功就收起', async () => {
    parentsServiceMock.batchCheck.mockReturnValueOnce(throwError(() => new Error('boom')));
    const file = xlsxFile([
      ...HEADER,
      ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', '', ''],
    ]);
    await parse(file);
    fixture.detectChanges();
    const notice = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="db-check-failed"]');
    expect(notice()?.textContent).toContain('沒檢查到跟系統裡既有的家長是否重複');

    parentsServiceMock.batchCheck.mockClear();
    await (component as never as { recheck(): Promise<void> }).recheck();
    fixture.detectChanges();
    expect(parentsServiceMock.batchCheck).toHaveBeenCalledTimes(1);
    expect(notice()).toBeNull();
  });

  // #2924 A4：403 原本也寫成「連線出了問題」—— 原因照實說
  it('衝突預檢 403：寫沒有權限，不寫連線出了問題', async () => {
    parentsServiceMock.batchCheck.mockReturnValueOnce(
      throwError(() => new HttpErrorResponse({ status: 403, error: { error: 'Forbidden' } })),
    );
    await parse(
      xlsxFile([...HEADER, ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', '', '']]),
    );
    fixture.detectChanges();
    const notice = (fixture.nativeElement as HTMLElement).querySelector(
      '[data-testid="db-check-failed"]',
    );
    expect(notice?.textContent).toContain('你沒有檢查重複的權限，請找有權限的管理員。');
    expect(notice?.textContent).not.toContain('連線出了問題');
  });

  /**
   * #1007：匯入成功之後，家長列表要在**匯入當下**就刷新 —— 不能等使用者按「完成」。
   * 對話框右上的 X 是 PrimeNG 內建的，以 `undefined` 關閉、不經過 `onDone()`，
   * 所以「按完成才回 'imported'」那條路會讓按 X 的人看到舊列表。
   */
  describe('匯入成功就通知頁面刷新（#1007）', () => {
    const csv = () =>
      csvFile([
        ['家長姓名', '家長電話', '家長Email', '備註', '學生姓名', '年級', '學校', '生日', '性別'],
        ['必填', '', '', '', '必填', '必填', '必填', '', ''],
        ['李大華', '0987654321', '', '', '李小華', '國二', '示範國中', '2011/03/08', '女'],
      ]);
    const submit = () => (component as never as { onSubmit(): void }).onSubmit();

    it('至少一筆成功 → 立刻通知（不等按「完成」）', async () => {
      await parse(csv());
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({ results: [{ rowIndex: 0, status: 'success' }] }),
      );
      submit();

      expect(onImported).toHaveBeenCalledTimes(1);
    });

    it('全部失敗 → 不通知（列表沒有變）', async () => {
      await parse(csv());
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({ results: [{ rowIndex: 0, status: 'failed', error: 'x' }] }),
      );
      submit();

      expect(onImported).not.toHaveBeenCalled();
    });
  });

  // #1718：舊分頁要不到 xlsx 的 chunk —— 亮新版提示條，不當成解析錯誤記 console.error
  it('xlsx 的 chunk 要不到：亮新版提示條、退回選檔那一步、不記成解析錯誤', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(
      component as never as { parseExcelFile(f: File): Promise<unknown[][]> },
      'parseExcelFile',
    ).mockRejectedValue(
      new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js'),
    );
    const rows = await parse(new File(['x'], 'a.xlsx'));
    expect(rows).toEqual([]);
    expect(TestBed.inject(AppVersionService).isStale()).toBe(true);
    expect(error).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });

  // #2540 補償控制：SheetJS 讀檔有過原型污染／ReDoS 公告，超大檔不進解析器
  describe('匯入上限（#2540）', () => {
    const fileError = () => (component as never as { fileError(): string | null }).fileError();

    it('超過 2MB：不解析，選檔那一步說檔案太大', async () => {
      const parseSpy = vi.spyOn(
        component as never as { parseExcelFile(f: File): Promise<unknown[][]> },
        'parseExcelFile',
      );
      const big = new File([new Uint8Array(2 * 1024 * 1024 + 1)], '大檔.xlsx');

      expect(await parse(big)).toEqual([]);
      expect(parseSpy).not.toHaveBeenCalled();
      expect(fileError()).toContain('檔案太大');
      vi.restoreAllMocks();
    });

    it('超過 2000 列：整份擋下、帶出列數，不做預檢', async () => {
      const row = ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', '', ''];
      const rows = await parse(xlsxFile([...HEADER, ...Array.from({ length: 2001 }, () => row)]));

      expect(rows).toEqual([]);
      expect(fileError()).toContain('2000');
      expect(fileError()).toContain('2001');
      expect(parentsServiceMock.batchCheck).not.toHaveBeenCalled();
    });

    it('剛好 2000 列照常解析', async () => {
      const row = ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', '', ''];
      const rows = await parse(xlsxFile([...HEADER, ...Array.from({ length: 2000 }, () => row)]));

      expect(rows.length).toBe(2000);
      expect(fileError()).toBeNull();
    });
  });
  /** #3301：檔內重複列與資料不同的列（伺服器預檢回的），預覽標出來、不送出 */
  it('重複列標「無需匯入」不送；同一位學生資料不同標「錯誤」不送；送出的列帶畫面上的序號', async () => {
    parentsServiceMock.batchCheck.mockReturnValueOnce(
      of({
        warnings: [
          { rowIndex: 1, type: 'duplicate_in_file', message: '跟第 1 列重複，只會匯入一次' },
        ],
        errors: [
          {
            rowIndex: 2,
            type: 'student_data_conflict',
            message: '跟第 4 列是同一位學生，但資料不同',
          },
        ],
      }),
    );
    const kid = (name: string, grade = '國一') => [
      ...['王大明', '0912345678', '', '', name, grade, '測試國中', '', ''],
    ];
    await parse(
      xlsxFile([...HEADER, kid('王小明'), kid('王小明'), kid('王小華'), kid('王小美', '國二')]),
    );
    fixture.detectChanges();
    expect(parentsServiceMock.batchCheck).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ rowNumber: 4, studentGrade: 'J2', studentSchool: '測試國中' }),
      ]),
    );
    const el = fixture.nativeElement as HTMLElement;
    // 狀態在第二欄，不用橫向捲就看得到
    const status = [...el.querySelectorAll('tbody tr')].map(
      (tr) => tr.querySelectorAll('td')[1]!.textContent ?? '',
    );
    expect(status[1]).toContain('無需匯入');
    expect(status[1]).toContain('跟第 1 列重複，只會匯入一次');
    expect(status[2]).toContain('錯誤');
    expect(status[2]).toContain('跟第 4 列是同一位學生，但資料不同');
    expect(el.textContent).toContain('確認匯入 2 筆');

    parentsServiceMock.batchImport.mockReturnValueOnce(of({ results: [] }));
    (component as never as { onSubmit(): void }).onSubmit();
    expect(
      parentsServiceMock.batchImport.mock.calls[0]![0].map(
        (r: { studentName: string; rowNumber: number }) => [r.studentName, r.rowNumber],
      ),
    ).toEqual([
      ['王小明', 1],
      ['王小美', 4],
    ]);
  });

  /** #3301（走查 H20）：原本固定跳過前兩列，少了標題列第一位學生就無聲消失 */
  describe('標題列用內容認', () => {
    const KID = ['王大明', '0912345678', '', '', '王小明', '國一', '測試國中', '', ''];
    const fileError = () => (component as never as { fileError(): string | null }).fileError();

    it.each([
      ['整個沒有標題', [KID, KID]],
      ['只剩說明列', [HEADER[1]!, KID]],
      ['欄位順序不對', [['學生姓名', '年級', '學校', '生日', '家長姓名'], KID]],
    ])('%s：擋下、說找不到標題列，不進預覽、不預檢', async (_name, sheet) => {
      expect(await parse(xlsxFile(sheet))).toEqual([]);
      expect(fileError()).toContain('找不到標題列');
      expect(parentsServiceMock.batchCheck).not.toHaveBeenCalled();
    });

    it('有標題、沒有說明列：第一位學生留著；標題寫「家長姓名 *」、上面有空白列也認得', async () => {
      const header = HEADER[0]!.map((h) => `${h as string} *`);
      const rows = await parse(xlsxFile([[''], header, KID]));
      expect(fileError()).toBeNull();
      expect(rows.map((r) => r['studentName'])).toEqual(['王小明']);
    });
  });

  /** #2849：受分校限制的人匯入一定要選班（孩子報名後他才找得到）；不受限的可以先不報名 */
  describe('匯入時報名到哪個班（#2849）', () => {
    const csv = () =>
      csvFile([
        ['家長姓名', '家長電話', '家長Email', '備註', '學生姓名', '年級', '學校', '生日', '性別'],
        ['必填', '', '', '', '必填', '必填', '必填', '', ''],
        ['李大華', '0987654321', '', '', '李小華', '國二', '示範國中', '', ''],
        ['李大華', '0987654321', '', '', '李小明', '國一', '示範國中', '', ''],
      ]);
    const PLAN = { billingMode: 'monthly' as const, feeTemplateId: 'fee-1' };
    type Internals = {
      onSubmit(): void;
      classId: { set(v: string | null): void };
      plan: { set(v: unknown): void };
      classOptions(): Array<{ label: string; value: string }>;
      step(): number;
    };
    const internals = () => component as never as Internals;
    const text = () => (fixture.nativeElement as HTMLElement).textContent ?? '';
    const submitButton = () =>
      [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].find((b) =>
        /匯入/.test(b.textContent ?? ''),
      )!;

    it('受限：沒選班不能送，寫「還沒選班」；選項裡沒有「先不報名」', async () => {
      allCampuses = false;
      await setup();
      await parse(csv());
      fixture.detectChanges();
      expect(text()).toContain('還沒選班');
      expect(text()).toContain('孩子要報名到班上，匯入後你才找得到他們');
      expect(submitButton().disabled).toBe(true);
      expect(
        internals()
          .classOptions()
          .map((o) => o.label),
      ).toEqual(['國一數學 A 班（景美）']);
      internals().onSubmit();
      expect(parentsServiceMock.batchImport).not.toHaveBeenCalled();
    });

    it('受限：選了班、方案填齊 → 帶 enroll 送，鈕寫「匯入並報名 2 筆」', async () => {
      allCampuses = false;
      await setup();
      await parse(csv());
      internals().classId.set('class-1');
      // 方案欄（子元件）先畫出來，再當作它填齊了回報方案
      fixture.detectChanges();
      internals().plan.set(PLAN);
      fixture.detectChanges();
      expect(submitButton().textContent).toContain('匯入並報名 2 筆');
      expect(submitButton().disabled).toBe(false);
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({
          parentsCreated: 1,
          studentsCreated: 2,
          enrolledCount: 2,
          invoicedTotal: 0,
          results: [],
        }),
      );
      internals().onSubmit();
      expect(parentsServiceMock.batchImport).toHaveBeenCalledWith(expect.any(Array), {
        classId: 'class-1',
        ...PLAN,
      });
    });

    it('選了班但方案沒填齊 → 不能送', async () => {
      await parse(csv());
      internals().classId.set('class-1');
      fixture.detectChanges();
      expect(submitButton().disabled).toBe(true);
    });

    it('不受限：可以先不報名，不帶 enroll 送', async () => {
      await parse(csv());
      fixture.detectChanges();
      expect(internals().classOptions()[0]!.label).toBe('先不報名，只建家長和孩子');
      expect(submitButton().textContent).toContain('確認匯入 2 筆');
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({
          parentsCreated: 1,
          studentsCreated: 2,
          enrolledCount: 0,
          invoicedTotal: 0,
          results: [],
        }),
      );
      internals().onSubmit();
      expect(parentsServiceMock.batchImport).toHaveBeenCalledWith(expect.any(Array), undefined);
    });

    it('伺服器整批擋下 → 留在名單這一步，原因照原文', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await parse(csv());
      parentsServiceMock.batchImport.mockReturnValueOnce(
        throwError(() => ({ error: { error: '班級名額不夠：上限 20 人、已報 20 人、這次 2 人' } })),
      );
      internals().onSubmit();
      fixture.detectChanges();
      expect(internals().step()).toBe(2);
      expect(text()).toContain('班級名額不夠：上限 20 人、已報 20 人、這次 2 人');
    });

    it('結果頁：寫報名與帳單合計，每位家長一列（孩子合在一起），名字與〔登入連結〕交給頁面', async () => {
      await parse(csv());
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({
          parentsCreated: 1,
          studentsCreated: 2,
          enrolledCount: 2,
          invoicedTotal: 6200,
          results: [
            { rowIndex: 0, status: 'success', parentId: 'p-1', studentId: 's-1' },
            { rowIndex: 1, status: 'success', parentId: 'p-1', studentId: 's-2' },
          ],
        }),
      );
      internals().onSubmit();
      fixture.detectChanges();
      expect(text()).toContain('2 位孩子已報名，開了 2 張帳單，合計 NT$6,200');
      const items = (fixture.nativeElement as HTMLElement).querySelectorAll(
        '[data-testid="import-parents"] li',
      );
      expect(items.length).toBe(1);
      expect(items[0]!.textContent).toContain('李大華');
      expect(items[0]!.textContent).toContain('李小華、李小明');
      const [nameBtn, linkBtn] = [...items[0]!.querySelectorAll('button')];
      nameBtn!.click();
      linkBtn!.click();
      expect(openParent).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'p-1', name: '李大華' }),
      );
      expect(issueLoginLink).toHaveBeenCalledWith(expect.objectContaining({ id: 'p-1' }));
    });

    it('沒報名的匯入：不寫報名那一行', async () => {
      await parse(csv());
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({
          parentsCreated: 1,
          studentsCreated: 1,
          enrolledCount: 0,
          invoicedTotal: 0,
          results: [{ rowIndex: 0, status: 'success', parentId: 'p-1' }],
        }),
      );
      internals().onSubmit();
      fixture.detectChanges();
      expect(text()).not.toContain('已報名');
    });
  });

  describe('孩子同名要先問（#3762）', () => {
    const csv = () =>
      csvFile([
        ['家長姓名', '家長電話', '家長Email', '備註', '學生姓名', '年級', '學校', '生日', '性別'],
        ['必填', '', '', '', '必填', '必填', '必填', '', ''],
        ['李大華', '0987654321', '', '', '王小明', '國二', '示範國中', '', ''],
        ['陳美玲', '0911222333', '', '', '林小華', '國一', '示範國中', '', ''],
      ]);
    const wang = {
      studentId: 'old-1',
      name: '王小明',
      grade: 'J2',
      schoolName: '景美國中',
      parentNames: [],
      birthday: null,
      isActive: true,
    };
    const checked = (existingChildId: string | null = null) =>
      of<BatchCheckResponse>({
        warnings: [],
        errors: [],
        sameName: [
          { rowIndex: 0, students: [wang as never], hiddenElsewhere: false, existingChildId },
        ],
      });
    const c = () => component as any;
    const el = () => fixture.nativeElement as HTMLElement;
    const submitButton = () =>
      [...el().querySelectorAll('button')].find((b) =>
        /確認匯入|匯入並報名/.test(b.textContent ?? ''),
      )!;
    const press = (label: string) => {
      ([...el().querySelectorAll('[data-testid="import-same-name"] button')] as HTMLButtonElement[])
        .find((b) => b.textContent?.trim() === label)!
        .click();
      fixture.detectChanges();
    };

    it('預檢有同名：那一列要選了才能送，寫還有幾列沒確認', async () => {
      parentsServiceMock.batchCheck.mockReturnValueOnce(checked());
      await parse(csv());
      fixture.detectChanges();
      expect(el().textContent).toContain('還有 1 列的孩子跟系統裡的學生同名');
      expect(el().textContent).toContain('同名待確認');
      // 待確認的那列不能同時寫「可匯入」；另一列照寫
      expect(el().textContent!.match(/可匯入/g)).toHaveLength(1);
      expect(el().querySelector('.import-dialog__summary')!.textContent!.trim()).toMatch(
        /^檔案裡有 \d+ 列，一共 \d+ 位家長。$/,
      );
      expect(submitButton().disabled).toBe(true);
      c().onSubmit();
      expect(parentsServiceMock.batchImport).not.toHaveBeenCalled();
    });

    it('選「就是這位」：縮成一行可改選；送出那列帶 studentId，另一列不帶', async () => {
      parentsServiceMock.batchCheck.mockReturnValueOnce(checked());
      await parse(csv());
      fixture.detectChanges();
      press('就是這位');
      expect(el().textContent).toContain('王小明是這位：國二 · 景美國中 · 編號 OLD1');
      expect(el().textContent).not.toContain('王小明：');
      expect(submitButton().disabled).toBe(false);
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({
          parentsCreated: 2,
          studentsCreated: 1,
          enrolledCount: 0,
          invoicedTotal: 0,
          results: [],
        }),
      );
      c().onSubmit();
      const [rows] = parentsServiceMock.batchImport.mock.calls[0]!;
      expect(rows[0].sameName).toEqual({ studentId: 'old-1' });
      expect(rows[1]).not.toHaveProperty('sameName');
    });

    it('要併進的家長本來就有這位孩子：直接當作就是他，不用問', async () => {
      parentsServiceMock.batchCheck.mockReturnValueOnce(checked('old-1'));
      await parse(csv());
      fixture.detectChanges();
      expect(submitButton().disabled).toBe(false);
      expect(el().textContent).not.toContain('同名待確認');
    });

    it('送出時才撞到同名（預檢之後有人新增）：回名單那一步、那列要重選', async () => {
      await parse(csv());
      parentsServiceMock.batchImport.mockReturnValueOnce(
        throwError(() => ({
          status: 409,
          error: {
            code: 'SAME_NAME_STUDENTS',
            rows: [{ rowIndex: 1, students: [wang], hiddenElsewhere: true }],
          },
        })),
      );
      c().onSubmit();
      fixture.detectChanges();
      expect(c().step()).toBe(2);
      expect(el().textContent).toContain('第 2 列（家長 陳美玲）');
      expect(el().textContent).toContain('別的分校也有同名的學生');
      expect(submitButton().disabled).toBe(true);
    });

    it('結果頁：掛到原本學生的列寫這次沒有報名、要報名去學生頁', async () => {
      parentsServiceMock.batchCheck.mockReturnValueOnce(checked());
      await parse(csv());
      fixture.detectChanges();
      press('就是這位');
      c().classId.set('class-1');
      c().plan.set({ billingMode: 'monthly', feeTemplateId: 'fee-1' });
      parentsServiceMock.batchImport.mockReturnValueOnce(
        of({
          parentsCreated: 2,
          studentsCreated: 1,
          enrolledCount: 1,
          invoicedTotal: 0,
          results: [
            {
              rowIndex: 0,
              status: 'success',
              parentId: 'p1',
              studentId: 'old-1',
              linkedExisting: true,
            },
            { rowIndex: 1, status: 'success', parentId: 'p2', studentId: 's2' },
          ],
        }),
      );
      c().onSubmit();
      fixture.detectChanges();
      expect(el().querySelector('[data-testid="import-linked"]')!.textContent).toContain(
        '第 1 列：李大華已經加到原本那位王小明，沒有再建一位學生。這次沒有報名。要報名的話，請到學生頁。',
      );
    });
  });
});
