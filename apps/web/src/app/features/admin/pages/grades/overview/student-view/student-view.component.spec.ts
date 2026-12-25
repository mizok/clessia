import { ToastComponent } from '@shared/components/toast/toast.component';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { vi } from 'vitest';

import { CampusContextService } from '@core/campus-context.service';
import { signal } from '@angular/core';
import { SystemClockService } from '@core/system-clock.service';

import { StudentViewComponent } from './student-view.component';
import { ReferenceDataService } from '@core/reference-data.service';

describe('StudentViewComponent', () => {
  let fixture: ComponentFixture<StudentViewComponent>;
  let component: StudentViewComponent;
  let http: HttpTestingController;

  beforeEach(async () => {
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    await TestBed.configureTestingModule({
      imports: [StudentViewComponent],
      providers: [
        MessageService,
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        // 釘在上學期中（12-16）：本學期 2026-08-01～2027-01-31、上學期 2026-02-01～07-31
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-12-16') } },
      ],
    }).compileComponents();

    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(StudentViewComponent);
    component = fixture.componentInstance;
  });

  afterEach(() => {
    // 學生名單回來才發成績摘要（G8）—— 多收幾輪，直到沒有新請求
    for (let round = 0; round < 3; round++) {
      http
        .match(() => true)
        .forEach((req) => {
          if (!req.cancelled) {
            req.flush({ data: [], meta: { total: 0, page: 1, pageSize: 20, totalPages: 1 } });
          }
        });
    }
    http.verify();
  });

  it('日常頁：頂欄沒有「全部分校」（#1607）', () => {
    const ctx = TestBed.inject(CampusContextService);
    expect(ctx.inUse()).toBe(true);
    expect(ctx.allowAll()).toBe(false);
  });

  // #3114：色面寫這頁在看哪個分校（一個出口 app-campus-scope-line）
  it('#3114：色面副行寫「只顯示 景美分校 的成績 · 切換分校」', () => {
    TestBed.inject(ReferenceDataService).campuses.set([
      { id: 'c3114-a', name: '文山旗艦校' },
      { id: 'c3114-b', name: '景美分校' },
    ] as never);
    TestBed.inject(CampusContextService).select('c3114-b');
    fixture.detectChanges();
    const scopeLine = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="campus-scope-line"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim();
    expect(scopeLine()).toBe('只顯示 景美分校 的成績 · 切換分校');
    // c3114-cleanup：分校清單與頂欄選擇不漏到下一條（localStorage 跨測試留著）
    TestBed.inject(ReferenceDataService).campuses.set([] as never);
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    // 選分校觸發的重查不是這條要驗的，丟掉（afterEach 的 verify 才不會數到）
    TestBed.inject(HttpTestingController).match(() => true);
  });

  /**
   * #809 → #1615：toast 的出口是全站唯一的 `<app-toast>`（掛在 App）。元件要是自己
   * `providers: [MessageService]`，`add()` 就只進那一層，全站出口收不到 —— 畫面上零訊號。
   * 查的是**出口渲染出來的訊息**，不是「add 有沒有被呼叫」—— 後者是意圖，前者是結果。
   */
  it('發出的 toast 到得了全站出口 —— 出口裡真的長出訊息（#1615）', () => {
    fixture.detectChanges();

    const outlet = TestBed.createComponent(ToastComponent);
    fixture.debugElement.injector
      .get(MessageService)
      .add({ severity: 'error', summary: '載入失敗', detail: '無法載入學生列表' });
    fixture.detectChanges();

    outlet.detectChanges();
    expect((outlet.nativeElement as HTMLElement).querySelector('.toast')).not.toBeNull();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  it('色面沒有說明副行（#3078）', () => {
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('app-page-open h1 + p')!
        .textContent!.trim(),
    ).toBe('');
  });

  // #1314 Z 批：A6 grades-student 的精簡分頁器（靠右「第 x／y 頁 · 每頁 N 位」＋上一頁／下一頁）
  it('超過一頁：精簡版分頁器寫每頁人數，下一頁換頁', () => {
    const students = Array.from(
      { length: (component as any).pageSize + 5 },
      (_, i) =>
        ({ id: `s${i}`, name: `s${i}`, grade: 'J1', school: null, classNames: [] }) as never,
    );
    fixture.detectChanges(); // 第一次 render 會觸發載入（loadingList=true），之後再塞資料
    (component as any).rawStudents.set(students);
    (component as any).loadingList.set(false);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('p-paginator')).toBeNull();
    expect(el.querySelector('app-pager [data-part="status"]')?.textContent?.trim()).toBe(
      `第 1／2 頁 · 每頁 ${(component as any).pageSize} 位`,
    );
    Array.from(el.querySelectorAll<HTMLButtonElement>('app-pager button'))
      .find((b) => b.textContent?.includes('下一頁'))!
      .click();
    expect((component as any).currentPage()).toBe(2);
  });

  // #1100 #40：匯出成績（A6 工具列下載圖示＋面板）
  describe('匯出成績', () => {
    const student = (id: string, schoolId: string) =>
      ({ id, name: id, grade: 'J1', school: { id: schoolId, name: schoolId } }) as never;
    const panel = { hidePopover: vi.fn() } as never;

    beforeEach(() => {
      URL.createObjectURL = vi.fn(() => 'blob:x');
      URL.revokeObjectURL = vi.fn();
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      // jsdom 的 Blob 沒有 text()（瀏覽器都有）
      Blob.prototype.text ??= function (this: Blob) {
        return new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result));
          reader.readAsText(this);
        });
      };
      (component as any).rawStudents.set([student('s1', 'sch-a'), student('s2', 'sch-b')]);
    });

    // #3204 手機減法：匯出收進搜尋列的 ⋯，工具列那顆只在桌機
    it('手機：匯出在搜尋列的 ⋯ 裡，按了開匯出面板', () => {
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="export-toggle"]')!.classList).toContain(
        'max-[640.02px]:hidden',
      );
      const more = el.querySelector('[data-testid="grades-page-menu-mobile"]')!;
      expect(more.closest('.filter-bar__search')).not.toBeNull();
      const show = vi.fn();
      el.querySelector<HTMLElement>('[data-testid="export-panel"]')!.showPopover = show;
      const items = component['mobileMenuItems'];
      expect(items.map((i) => i.label)).toEqual(['匯出']);
      items[0]!.command!({});
      expect(show).toHaveBeenCalled();
    });

    it('匯出面板是原生 popover（A6 .xp，同報表／帳單／餐費）：觸發鈕指向它', () => {
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="export-toggle"]')?.getAttribute('popovertarget')).toBe(
        'sv-export',
      );
      expect(el.querySelector('#sv-export')?.hasAttribute('popover')).toBe(true);
    });

    it('照目前的篩選：帶畫面上的學生（科目篩過的）與頂欄分校；面板寫的人數一致', () => {
      TestBed.inject(CampusContextService).select('campus-9');
      (component as any).subjectFilter.set('sub-math');
      (component as any).aggregates.set(new Map([['s1', {}]]));
      expect((component as any).totalStudents()).toBe(1);

      (component as any).exportScores(panel);
      const req = http.expectOne((r) => r.url.endsWith('/api/scores/export'));
      expect(req.request.method).toBe('POST');
      expect(req.request.responseType).toBe('blob');
      expect(req.request.body).toEqual({ studentIds: ['s1'], campusId: 'campus-9' });
      req.flush(new Blob(['csv']));
      expect((component as any).exporting()).toBe(false);
      // 成功才收起原生 popover（#2290 匯出系列換成 .xp）
      expect(
        (panel as unknown as { hidePopover: ReturnType<typeof vi.fn> }).hidePopover,
      ).toHaveBeenCalled();
    });

    it('全部學生：不帶 studentIds（範圍由後端決定）', () => {
      (component as any).exportRange.set('all');
      (component as any).exportScores(panel);
      const req = http.expectOne((r) => r.url.endsWith('/api/scores/export'));
      expect(req.request.body.studentIds).toBeUndefined();
      req.flush(new Blob(['csv']));
    });

    it.each([
      [413, '筆數超過 20000 筆，請先篩選再匯出'],
      [403, '不在你管理的分校'],
    ])('後端擋下（%i）：顯示後端的訊息', async (status, error) => {
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      (component as any).exportScores(panel);
      http
        .expectOne((r) => r.url.endsWith('/api/scores/export'))
        .flush(new Blob([JSON.stringify({ error })]), { status, statusText: 'Blocked' });
      await vi.waitFor(() => expect(add).toHaveBeenCalled());
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error', detail: error }),
      );
      expect((component as any).exporting()).toBe(false);
    });
  });

  /**
   * **#812：取數失敗時畫面不能說「請嘗試調整篩選條件或搜尋關鍵字」** ——
   * 那是叫使用者去做一件不會有用的事。#809 讓這支的 toast 出得來了，
   * 但 toast 會消失，而退化畫面留著。
   */
  it('取數失敗時渲染「載入失敗」，不叫使用者調整篩選條件', () => {
    fixture.detectChanges();
    http
      .expectOne((req) => req.url.includes('/api/students'))
      .flush(null, { status: 500, statusText: 'Server Error' });
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('載入失敗');
    expect(host.textContent).not.toContain('請嘗試調整篩選條件');
  });

  it('進場只看在學學生；摘要帶本學期起迄（固定校曆 8/1–1/31）', () => {
    fixture.detectChanges();

    const studentsReq = http.expectOne((req) => req.url.includes('/api/students'));
    expect(studentsReq.request.params.get('isActive')).toBe('true');
    studentsReq.flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } });
    // 成績摘要回來之前名單還在載入（列上的數字要一起出現，不先畫「—」再跳）
    expect((component as any).loadingList()).toBe(true);
    const agg = http.expectOne((req) => req.url.endsWith('/api/scores/students'));
    expect(agg.request.params.get('scope')).toBe('all');
    expect(agg.request.params.get('dateFrom')).toBe('2026-08-01');
    expect(agg.request.params.get('dateTo')).toBe('2027-01-31');
    agg.flush({ data: [], meta: { total: 0, page: 1, pageSize: 200, examCountByGrade: {} } });

    expect((component as any).loadingList()).toBe(false);
  });

  it('分校跟頂欄走：頂欄換分校帶 campusIds 重查學生（#1138）', () => {
    fixture.detectChanges();
    http
      .match((req) => req.url.includes('/api/students'))
      .forEach((r) =>
        r.flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } }),
      );

    TestBed.inject(CampusContextService).select('campus-9');
    fixture.detectChanges();

    const reqs = http.match((req) => req.url.includes('/api/students'));
    expect(reqs.map((r) => r.request.params.get('campusIds'))).toEqual(['campus-9']);
    reqs.forEach((r) =>
      r.flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } }),
    );
  });

  /** 學生名單＋摘要（第 1 頁）一起回；`examCountByGrade` 給年級標題 */
  const load = (
    students: Array<{ id: string; name: string; grade: string }>,
    aggregates: object[],
    examCountByGrade: Record<string, number> = {},
  ) => {
    http
      .expectOne((r) => r.url.includes('/api/students'))
      .flush({
        data: students.map((s) => ({ ...s, school: null, classNames: [] })),
        meta: { total: students.length, page: 1, pageSize: 100, totalPages: 1 },
      });
    http
      .expectOne((r) => r.url.endsWith('/api/scores/students'))
      .flush({
        data: aggregates,
        meta: { total: aggregates.length, page: 1, pageSize: 200, examCountByGrade },
      });
    fixture.detectChanges();
  };
  const agg = (studentId: string, over: object = {}) => ({
    studentId,
    academySum: 130,
    academyTotalSum: 200,
    schoolAvg: null,
    latest: null,
    latestAny: null,
    deltaVsPrev: null,
    recentAbsentCount: 0,
    failingCount: 0,
    ...over,
  });
  /** 去掉所有空白（模板換行會插空白，斷言只看字） */
  const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, '');
  const host = () => fixture.nativeElement as HTMLElement;
  const rows = () => Array.from(host().querySelectorAll('[data-part="student-row"]'));
  const cell = (row: Element, id: string) => text(row.querySelector(`[data-testid="${id}"]`));

  describe('學生列三欄（#3063）', () => {
    it('最近一次（含段考）、本期平均、不及格場數；低於 60 與不及格標紅', () => {
      fixture.detectChanges();
      load(
        [
          { id: 's1', name: '王小明', grade: 'J1' },
          { id: 's2', name: '李小華', grade: 'J1' },
        ],
        [
          agg('s1', {
            academySum: 110,
            academyTotalSum: 200,
            latestAny: {
              type: 'academy',
              score: 41,
              totalScore: 100,
              examName: '第三次小考',
              examDate: '2026-10-01',
              failing: true,
            },
            failingCount: 2,
          }),
          // 只有段考：沒有校內考 → 平均退回段考平均
          agg('s2', {
            academySum: null,
            academyTotalSum: null,
            schoolAvg: 81.25,
            latestAny: {
              type: 'school',
              score: 77,
              totalScore: null,
              examName: '期中評量',
              examDate: '2026-11-09',
              failing: false,
            },
          }),
        ],
        { J1: 3 },
      );
      const [r1, r2] = rows();
      expect(cell(r1, 'latest')).toBe('最近一次·10/1第三次小考41');
      expect(cell(r1, 'average')).toBe('本期平均55');
      expect(cell(r1, 'failing')).toBe('不及格2場');
      expect(r1.querySelector('[data-testid="latest"] b')?.classList).toContain('text-error-700');
      expect(r1.querySelector('[data-testid="average"] b')?.classList).toContain('text-error-700');
      expect(r1.querySelector('[data-testid="failing"] b')?.classList).toContain('text-error-700');
      expect(cell(r2, 'latest')).toBe('最近一次·11/9期中評量77');
      expect(cell(r2, 'average')).toBe('本期平均81.3');
      expect(cell(r2, 'failing')).toBe('不及格0場');
      expect(r2.querySelector('[data-testid="average"] b')?.classList).not.toContain(
        'text-error-700',
      );
    });

    it('本期沒考試：灰字「本期沒考試」、平均與不及格「—」；年級標題「N 位 · 本期 M 場考試」', () => {
      fixture.detectChanges();
      load(
        [
          { id: 's1', name: '王小明', grade: 'J1' },
          { id: 's2', name: '李小華', grade: 'J1' },
        ],
        [agg('s1')],
        { J1: 4 },
      );
      expect(text(host().querySelector('[data-testid="chapter-meta"]'))).toBe('2位·本期4場考試');
      const r2 = rows()[1];
      expect(cell(r2, 'latest')).toBe('最近一次本期沒考試');
      expect(cell(r2, 'average')).toBe('本期平均—');
      expect(cell(r2, 'failing')).toBe('不及格—');
    });

    it('摘要超過一頁（total 250、每頁 200）：第 2 頁也抓，第 201 位起的學生有數字（#3067 二讀 S12）', () => {
      fixture.detectChanges();
      http
        .expectOne((r) => r.url.includes('/api/students'))
        .flush({
          data: [
            { id: 's1', name: '王小明', grade: 'J1', school: null, classNames: [] },
            { id: 's2', name: '李小華', grade: 'J1', school: null, classNames: [] },
          ],
          meta: { total: 2, page: 1, pageSize: 100, totalPages: 1 },
        });
      const first = http.expectOne(
        (r) => r.url.endsWith('/api/scores/students') && r.params.get('page') === '1',
      );
      first.flush({
        data: [agg('s1')],
        meta: { total: 250, page: 1, pageSize: 200, examCountByGrade: { J1: 2 } },
      });
      http
        .expectOne((r) => r.url.endsWith('/api/scores/students') && r.params.get('page') === '2')
        .flush({
          data: [agg('s2', { failingCount: 1 })],
          meta: { total: 250, page: 2, pageSize: 200, examCountByGrade: { J1: 2 } },
        });
      fixture.detectChanges();
      const r2 = rows()[1];
      expect(cell(r2, 'average')).toBe('本期平均65');
      expect(cell(r2, 'failing')).toBe('不及格1場');
    });

    it('整個年級本期 0 場：標題寫 0 場，每列不重複「本期沒考試」這句', () => {
      fixture.detectChanges();
      load([{ id: 's1', name: '王小明', grade: 'J1' }], []);
      expect(text(host().querySelector('[data-testid="chapter-meta"]'))).toBe('1位·本期0場考試');
      expect(cell(rows()[0], 'latest')).toBe('最近一次—');
    });
  });

  describe('點列原地展開（#3063）', () => {
    const detailReqs = () => ({
      summary: http.expectOne((r) => /\/api\/scores\/student\/s1\/summary$/.test(r.url)),
      list: http.expectOne(
        (r) => r.url.endsWith('/api/scores') && r.params.get('studentId') === 's1',
      ),
    });
    const toggles = () =>
      Array.from(host().querySelectorAll<HTMLButtonElement>('[data-testid="student-toggle"]'));

    beforeEach(() => {
      fixture.detectChanges();
      load(
        [
          { id: 's1', name: '王小明', grade: 'J1' },
          { id: 's2', name: '李小華', grade: 'J1' },
        ],
        [agg('s1'), agg('s2')],
        { J1: 2 },
      );
    });

    it('點列：aria-expanded 變 true，帶本學期起迄取每科平均與逐場；明細依日期新到舊、低於班平均寫差距', () => {
      toggles()[0].click();
      fixture.detectChanges();
      expect(toggles()[0].getAttribute('aria-expanded')).toBe('true');
      expect(toggles()[1].getAttribute('aria-expanded')).toBe('false');

      const { summary, list } = detailReqs();
      expect(summary.request.params.get('dateFrom')).toBe('2026-08-01');
      expect(summary.request.params.get('dateTo')).toBe('2027-01-31');
      expect(list.request.params.get('dateFrom')).toBe('2026-08-01');
      expect(list.request.params.get('dateTo')).toBe('2027-01-31');
      summary.flush({
        data: {
          subjects: [
            { subjectName: '數學', academySum: 100, academyTotalSum: 200, schoolAvg: null },
            { subjectName: '國文', academySum: null, academyTotalSum: null, schoolAvg: 88 },
          ],
          latestAcademy: null,
        },
      });
      const rec = (id: string, over: object) => ({
        id,
        type: 'academy',
        examName: '小考',
        examDate: '2026-10-01',
        subjectName: '數學',
        score: 80,
        totalScore: 100,
        status: 'scored',
        classAvg: 70,
        ...over,
      });
      list.flush({
        data: [
          rec('r1', { examName: '第一次小考', examDate: '2026-09-10', score: 42, classAvg: 70.4 }),
          rec('r2', { examName: '第二次小考', examDate: '2026-10-01', score: 90, classAvg: 70 }),
          rec('r3', {
            examName: '期中評量',
            examDate: '2026-11-09',
            subjectName: '國文',
            score: 88,
            totalScore: null,
            type: 'school',
            classAvg: null,
          }),
        ],
        meta: { total: 3, page: 1, pageSize: 200 },
      });
      fixture.detectChanges();

      const detail = host().querySelector('[data-testid="student-detail"]')!;
      expect(Array.from(detail.querySelectorAll('[data-testid="subject-card"]')).map(text)).toEqual(
        ['數學50', '國文88'],
      );
      expect(detail.querySelector('[data-testid="subject-card"] b')?.classList).toContain(
        'text-error-700',
      );
      const examRows = Array.from(detail.querySelectorAll('[data-testid="exam-row"]')).map((tr) =>
        Array.from(tr.querySelectorAll('td')).map(text),
      );
      expect(examRows).toEqual([
        ['11/9', '期中評量', '國文', '88', '—', ''],
        ['10/1', '第二次小考', '數學', '90', '70', ''],
        ['9/10', '第一次小考', '數學', '42', '70.4', '低於班平均28分'],
      ]);
    });

    it('同時只開一列：開第二列時第一列收起；再點同一列收起', () => {
      toggles()[0].click();
      fixture.detectChanges();
      toggles()[1].click();
      fixture.detectChanges();
      expect(toggles().map((b) => b.getAttribute('aria-expanded'))).toEqual(['false', 'true']);
      expect(host().querySelectorAll('[data-testid="student-detail"]').length).toBe(1);
      toggles()[1].click();
      fixture.detectChanges();
      expect(host().querySelectorAll('[data-testid="student-detail"]').length).toBe(0);
    });

    it('明細讀不到：就地寫「沒有讀到成績明細」', () => {
      toggles()[0].click();
      fixture.detectChanges();
      const { summary } = detailReqs();
      summary.flush(null, { status: 500, statusText: 'Server Error' });
      fixture.detectChanges();
      expect(text(host().querySelector('[data-testid="student-detail"]'))).toContain(
        '沒有讀到成績明細',
      );
    });
  });

  describe('工具列（#3063）', () => {
    const aggReq = () => http.expectOne((r) => r.url.endsWith('/api/scores/students'));
    const flushStudents = () =>
      http
        .match((r) => r.url.includes('/api/students'))
        .filter((r) => !r.cancelled)
        .forEach((r) =>
          r.flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } }),
        );

    it('只有 期間／年級／科目 三個下拉；期間寫實際日期', () => {
      fixture.detectChanges();
      const fields = (component as any).filterFields();
      expect(fields.map((f: any) => f.label)).toEqual(['期間', '年級', '科目']);
      expect(fields[0].options.map((o: any) => o.label)).toEqual([
        '本學期（2026/8/1–2027/1/31）',
        '上個學期（2026/2/1–7/31）',
        '自訂區間…',
      ]);
    });

    // #3108 計畫席 12-18：灰帶留期間、年級，科目收進「更多篩選」
    it('桌機灰帶：期間、年級在帶上，科目在「更多篩選」裡', () => {
      fixture.detectChanges();
      const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      expect(q('filter-bar-period')).not.toBeNull();
      expect(q('filter-bar-grade')).not.toBeNull();
      expect(q('filter-bar-subject')).toBeNull();
      q('filter-bar-more')!.click();
      fixture.detectChanges();
      expect(q('filter-more-subject')!.querySelector('legend')!.textContent!.trim()).toBe('科目');
    });

    it('上個學期：摘要帶上學期起迄、算有篩選；清除篩選回本學期', () => {
      const vm = component as any;
      fixture.detectChanges();
      flushStudents();
      aggReq().flush({
        data: [],
        meta: { total: 0, page: 1, pageSize: 200, examCountByGrade: {} },
      });

      vm.onFilterChange({ key: 'period', value: 'previous' });
      flushStudents();
      const prev = aggReq();
      expect(prev.request.params.get('dateFrom')).toBe('2026-02-01');
      expect(prev.request.params.get('dateTo')).toBe('2026-07-31');
      prev.flush({ data: [], meta: { total: 0, page: 1, pageSize: 200, examCountByGrade: {} } });
      expect(vm.hasFilters()).toBe(true);

      vm.clearFilters();
      flushStudents();
      expect(aggReq().request.params.get('dateFrom')).toBe('2026-08-01');
      expect(vm.hasFilters()).toBe(false);
    });

    it('自訂：選完起迄才查，帶那段日期；選項文字換成實際日期', () => {
      const vm = component as any;
      fixture.detectChanges();
      flushStudents();
      aggReq().flush({
        data: [],
        meta: { total: 0, page: 1, pageSize: 200, examCountByGrade: {} },
      });

      vm.onFilterChange({ key: 'period', value: 'custom' });
      expect(http.match((r) => r.url.includes('/api/students')).length).toBe(0);
      vm.onCustomRangeChange([new Date(2026, 9, 1), null]);
      expect(http.match((r) => r.url.includes('/api/students')).length).toBe(0);
      vm.onCustomRangeChange([new Date(2026, 9, 1), new Date(2026, 10, 15)]);
      flushStudents();
      const req = aggReq();
      expect(req.request.params.get('dateFrom')).toBe('2026-10-01');
      expect(req.request.params.get('dateTo')).toBe('2026-11-15');
      expect(vm.filterFields()[0].options[2].label).toBe('自訂（2026/10/1–11/15）');
    });

    it('科目：摘要帶 subjectId，名單只留這科有成績的學生', () => {
      const vm = component as any;
      fixture.detectChanges();
      flushStudents();
      aggReq().flush({
        data: [],
        meta: { total: 0, page: 1, pageSize: 200, examCountByGrade: {} },
      });

      vm.onFilterChange({ key: 'subject', value: 'sub-math' });
      http
        .expectOne((r) => r.url.includes('/api/students'))
        .flush({
          data: [
            { id: 's1', name: '王小明', grade: 'J1', school: null, classNames: [] },
            { id: 's2', name: '李小華', grade: 'J1', school: null, classNames: [] },
          ],
          meta: { total: 2, page: 1, pageSize: 100, totalPages: 1 },
        });
      // 聚合也只算這一科（#3067 二讀 S5）：failingCount／latestAny／平均都跟著科目
      const req = aggReq();
      expect(req.request.params.get('subjectId')).toBe('sub-math');
      req.flush({
        data: [agg('s2')],
        meta: { total: 1, page: 1, pageSize: 200, examCountByGrade: {} },
      });
      fixture.detectChanges();
      expect(rows().map((r) => cell(r, 'student-name'))).toEqual(['李小華']);
    });
  });

  it('renders paged students rows', () => {
    const vm = component as any;

    fixture.detectChanges();
    http
      .match(() => true)
      .forEach((req) =>
        req.flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } }),
      );

    vm.loadingList.set(false);
    vm.rawStudents.set([
      {
        id: 's1',
        name: '王小明',
        grade: 'J1',
        campusNames: [],
        isActive: true,
        school: null,
        classNames: [],
      },
      {
        id: 's2',
        name: '李小華',
        grade: 'J2',
        campusNames: [],
        isActive: true,
        school: null,
        classNames: [],
      },
    ]);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    const rows = host.querySelectorAll('[data-part=student-row]');
    expect(rows.length).toBe(2);
    expect(rows[0].textContent).toContain('王小明');
    // 年級改成分章標題（A6，#991 grades Q7）
    const chapters = host.querySelectorAll('[data-part=grade-chapter]');
    expect(chapters.length).toBe(2);
    expect(chapters[0].textContent).toContain('國一');
    expect(chapters[0].textContent).toContain('王小明');
  });

  /**
   * **把所有取數收進同一條 `switchMap` 會帶來一個新的失效模式：
   * 內層一 error，外層管線就終止 —— 之後這一頁永遠不會再載入任何東西。**
   *
   * 修改前每次取數是各自獨立的訂閱，錯一次只影響那一次；改成單一管線之後，
   * **一次網路錯誤會把篩選器變成死的**，而畫面上只有一則 toast，
   * 看起來像「這次失敗了」而不是「這一頁壞了」。
   *
   * 這條釘住「錯過一次之後還能再查」。**沒有它，下一個重構的人會把
   * `catchError` 拿掉，而那個缺陷安靜到沒有人會回報。**
   *
   * 用 `onGradeChange` 觸發而不是搜尋框 —— 它不經 `debounceTime`，
   * 打到的是**同一條管線**，而這支 spec 沒有假計時器。
   */
  describe('取數管線的錯誤復原（#689）', () => {
    const internals = () =>
      component as unknown as {
        onGradeChange: (grade: 'J1' | 'J2' | null | '') => void;
      };

    /** 進場的第一發：學生 + 摘要，把它們清掉，讓斷言只看後續的請求 */
    const settleInitialLoad = () => {
      fixture.detectChanges();
      http
        .expectOne((req) => req.url.includes('/api/students'))
        .flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } });
      http
        .expectOne((req) => req.url.endsWith('/api/scores/students'))
        .flush({ data: [], meta: { total: 0, page: 1, pageSize: 200, examCountByGrade: {} } });
    };

    it('第一頁請求失敗之後，後續的取數仍然會送出（管線沒有被 error 終止）', () => {
      settleInitialLoad();

      internals().onGradeChange('J1');
      http
        .expectOne((req) => req.url.includes('/api/students'))
        .flush({ error: 'boom' }, { status: 500, statusText: 'Server Error' });

      internals().onGradeChange('J2');

      // 管線還活著才會有這一支；沒有 `catchError` 的話這裡會是 0 支
      const retry = http.expectOne((req) => req.url.includes('/api/students'));
      expect(retry.request.params.get('grade')).toBe('J2');
      retry.flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } });
    });

    /**
     * **這一支的管線是巢狀的：第一頁回來之後才用 `forkJoin` 撈剩下的分頁。**
     *
     * `catchError` 若只掛在最內層那支 `list({ page: 1 })` 上，**`forkJoin` 那半的
     * 失敗收不到** —— 管線照樣死，而第一頁的測試會是綠的。
     * 所以這條專門讓**第二頁**失敗。
     */
    it('分頁 forkJoin 失敗之後，後續的取數仍然會送出', () => {
      settleInitialLoad();

      internals().onGradeChange('J1');
      // 第一頁說「總共兩頁」→ 元件接著用 forkJoin 去撈第 2 頁
      http
        .expectOne((req) => req.url.includes('/api/students'))
        .flush({
          data: [],
          meta: { total: 150, page: 1, pageSize: 100, totalPages: 2 },
        });

      http
        .expectOne((req) => req.url.includes('/api/students'))
        .flush({ error: 'boom' }, { status: 500, statusText: 'Server Error' });

      internals().onGradeChange('J2');

      const retry = http.expectOne((req) => req.url.includes('/api/students'));
      expect(retry.request.params.get('grade')).toBe('J2');
      retry.flush({ data: [], meta: { total: 0, page: 1, pageSize: 100, totalPages: 1 } });
    });
  });
});
