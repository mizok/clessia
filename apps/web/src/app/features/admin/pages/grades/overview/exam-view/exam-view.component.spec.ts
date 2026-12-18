import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import {
  HttpTestingController,
  provideHttpClientTesting,
  type TestRequest,
} from '@angular/common/http/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';

import type { ExamAggregateRow } from '@core/scores.service';
import { CampusContextService } from '@core/campus-context.service';
import { SystemClockService } from '@core/system-clock.service';

import { ExamViewComponent } from './exam-view.component';
import { ReferenceDataService } from '@core/reference-data.service';

/** 考試視角（#3080）：列、就地展開（名單／分佈）、段考科目分頁與各班比較 */
describe('ExamViewComponent', () => {
  let fixture: ComponentFixture<ExamViewComponent>;
  let http: HttpTestingController;

  const row = (over: Partial<ExamAggregateRow>): ExamAggregateRow => ({
    kind: 'academy',
    examId: 'ae1',
    name: '第 8 週小考',
    examDate: '2026-12-08',
    classId: 'c1',
    targetLabel: '國二數學 A 班',
    grades: [],
    subjectNames: ['數學'],
    totalScore: 100,
    passScore: null,
    recordedCount: 3,
    expectedCount: 4,
    avgScore: 70,
    maxScore: 96,
    minScore: 52,
    failCount: 1,
    ...over,
  });
  const ROWS = [
    row({
      kind: 'school',
      examId: 'se1',
      name: '第二次段考',
      examDate: '2026-12-10',
      classId: null,
      targetLabel: '景美國中',
      grades: ['J2', 'J3'],
      subjectNames: ['國文', '數學'],
      totalScore: null,
      failCount: 9,
    }),
    row({ failCount: 1 }),
  ];

  const el = () => fixture.nativeElement as HTMLElement;
  /** 每個文字節點各自修剪、以空白串起（元素相鄰處模板沒有空白） */
  const text = (node: Element | null): string => {
    if (!node) return '';
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const parts: string[] = [];
    while (walker.nextNode()) {
      const t = walker.currentNode.textContent?.replace(/\s+/g, ' ').trim();
      if (t) parts.push(t);
    }
    return parts.join(' ');
  };
  const all = (testId: string) => [...el().querySelectorAll(`[data-testid="${testId}"]`)];
  const pending = (path: string): TestRequest[] =>
    http.match((r) => new URL(r.url).pathname === path);
  const examsReq = () => {
    const [req] = pending('/api/scores/exams');
    return req!;
  };
  const flushExams = (data = ROWS, failingExamCount = 2, req = examsReq()) => {
    req.flush({
      data,
      meta: { total: data.length, page: 1, pageSize: 20, failingExamCount },
    });
    fixture.detectChanges();
  };

  beforeEach(async () => {
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    await TestBed.configureTestingModule({
      imports: [ExamViewComponent],
      providers: [
        MessageService,
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        // 上學期中：本學期 2026-08-01～2027-01-31
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-12-16') } },
      ],
    }).compileComponents();
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(ExamViewComponent);
    fixture.detectChanges();
    pending('/api/subjects').forEach((r) => r.flush({ data: [] }));
  });

  afterEach(() => {
    http.match(() => true).forEach((r) => r.cancelled || r.flush({ data: [] }));
  });

  it('預設查本學期；期間選項帶年份（擁有者 12-17）', () => {
    const req = examsReq();
    expect(req.request.params.get('dateFrom')).toBe('2026-08-01');
    expect(req.request.params.get('dateTo')).toBe('2027-01-31');
    expect(req.request.params.has('kind')).toBe(false);
    const fields = (fixture.componentInstance as any).filterFields();
    expect(fields.map((f: any) => f.label)).toEqual(['期間', '種類', '科目']);
    expect(fields[0].options[0].label).toBe('本學期（2026/8/1–2027/1/31）');
    flushExams(ROWS, 2, req);
  });

  it('色面一句寫場數與有人不及格的場數；一場一列：名稱、日期、對象（段考帶年級）、不及格人數', () => {
    flushExams();
    expect(text(el().querySelector('[data-testid="headline"]'))).toBe(
      '這段期間 2 場考試，2 場有人不及格。',
    );
    expect(all('exam-name').map(text)).toEqual(['第二次段考', '第 8 週小考']);
    const first = text(all('exam-toggle')[0]!);
    expect(first).toContain('12/10 · 段考');
    expect(first).toContain('景美國中 · 國二、國三');
    expect(text(all('exam-fail')[0]!)).toBe('9 人');
  });

  it('都沒人不及格、沒有考試：色面句跟著換；空清單給空狀態', () => {
    flushExams([row({ failCount: 0 })], 0);
    expect(text(el().querySelector('[data-testid="headline"]'))).toBe(
      '這段期間 1 場考試，都沒有人不及格。',
    );
    (fixture.componentInstance as any).load();
    flushExams([], 0);
    expect(text(el().querySelector('[data-testid="headline"]'))).toBe('這段期間沒有考試。');
    expect(el().textContent).toContain('這段期間沒有考試');
  });

  it('還沒登任何成績的場次：寫「還沒登成績」，不寫平均 — 與不及格 0（擁有者 12-17）', () => {
    flushExams(
      [row({ recordedCount: 0, avgScore: null, maxScore: null, minScore: null, failCount: 0 })],
      0,
    );
    expect(text(el().querySelector('[data-testid="exam-avg"]'))).toBe('還沒登成績');
    expect(text(el().querySelector('[data-testid="exam-fail"]'))).toBe('');
    expect(text(el().querySelector('[data-testid="exam-toggle"]'))).not.toContain('不及格');
  });

  it('讀不到：失敗區塊、色面退回頁名', () => {
    examsReq().flush('boom', { status: 500, statusText: 'x' });
    fixture.detectChanges();
    expect(el().textContent).toContain('沒有讀到考試資料');
    expect(el().querySelector('[data-testid="headline"]')).toBeNull();
  });

  // #3108 計畫席 12-18：灰帶留期間、種類（主任最常切），科目收進「更多篩選」
  it('桌機灰帶：期間、種類在帶上，科目在「更多篩選」裡', () => {
    flushExams();
    fixture.detectChanges();
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    expect(q('filter-bar-period')).not.toBeNull();
    expect(q('filter-bar-kind')).not.toBeNull();
    expect(q('filter-bar-subject')).toBeNull();
    q('filter-bar-more')!.click();
    fixture.detectChanges();
    expect(q('filter-more-subject')!.querySelector('legend')!.textContent!.trim()).toBe('科目');
  });

  it('種類篩選帶 kind、回第一頁', () => {
    flushExams();
    (fixture.componentInstance as any).onFilterChange({ key: 'kind', value: 'school' });
    const req = examsReq();
    expect(req.request.params.get('kind')).toBe('school');
    flushExams(ROWS, 2, req);
  });

  it('校內考展開：整場名單（兩班都列）、分數高到低、缺考排最後；紅字照該場及格線；五格分佈數人數', () => {
    // 開給兩班、及格線 70：列上「不及格 2」與展開的紅字同一個口徑
    flushExams([
      ROWS[0]!,
      row({
        targetLabel: '國二數學 A 班、國二數學 B 班',
        passScore: 70,
        recordedCount: 5,
        expectedCount: 6,
        avgScore: 71.8,
        minScore: 52,
        failCount: 2,
      }),
    ]);
    (all('exam-toggle')[1] as HTMLElement).click();
    fixture.detectChanges();
    // 不打單班端點（那支只回第一班）
    expect(pending('/api/scores/class/c1/exam/ae1')).toHaveLength(0);
    const s = (
      studentId: string,
      studentName: string,
      score: number | null,
      status: string,
      classIds: string[],
    ) => ({
      studentId,
      studentName,
      studentGrade: 'J2',
      score,
      status,
      notes: null,
      updatedAt: '',
      classIds,
    });
    pending('/api/academy-exams/ae1/scores')[0]!.flush({
      data: [
        s('s1', '林冠宇', 52, 'scored', ['c1']),
        s('s2', '陳品妤', null, 'absent', ['c1']),
        s('s3', '王柏翰', 96, 'scored', ['c1']),
        s('s4', '張詠晴', 74, 'scored', ['c2']),
        s('s6', '李書豪', 65, 'scored', ['c2']), // 65 ≥ 60% 但 < 及格線 70 → 紅字
        s('s7', '吳思妤', 70, 'scored', ['c2']), // 剛好等於及格線 → 不紅
        s('s5', '還沒登', null, 'scored', ['c2']), // 考試日在籍、還沒登：不列
      ],
    });
    fixture.detectChanges();
    expect(all('exam-toggle')[1]!.getAttribute('aria-expanded')).toBe('true');
    expect(all('detail-student').map(text)).toEqual([
      '王柏翰 96',
      '張詠晴 74',
      '吳思妤 70',
      '李書豪 65 不及格',
      '林冠宇 52 不及格',
      '陳品妤 缺考',
    ]);
    // 分佈的格子照稿固定 <60（規格寫明與及格線不同口徑）
    const dist = text(el().querySelector('[data-testid="distribution"]'));
    expect(dist).toBe('分數分佈 <60 1 60–69 1 70–79 2 80–89 0 90+ 1');
    // 校內考沒有科目分頁、沒有各班比較；有登錄入口
    expect(all('subject-tab')).toHaveLength(0);
    expect(el().querySelector('[data-testid="class-compare"]')).toBeNull();
    expect(el().textContent).toContain('登錄／修正成績');
  });

  it('列上平均／最低：照該場及格線換成的 100 分制判斷「低於及格線」，不是固定 60', () => {
    flushExams([
      // 滿分 50、及格 40＝80%：平均 70 低於、最低 85 不低於
      row({ examId: 'hi', totalScore: 50, passScore: 40, avgScore: 70, minScore: 85 }),
      // 滿分 100、及格 50＝50%：平均 55、最低 50（剛好）都不低於
      row({ examId: 'lo', totalScore: 100, passScore: 50, avgScore: 55, minScore: 50 }),
      // 沒設線：照 60%，平均 59.9 低於
      row({ examId: 'none', passScore: null, avgScore: 59.9, minScore: 60 }),
    ]);
    expect(all('exam-avg').map((n) => n.textContent!.includes('低於及格線'))).toEqual([
      true,
      false,
      true,
    ]);
    expect(all('exam-min').map((n) => n.textContent!.includes('低於及格線'))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('校內考沒設及格線、滿分不是 100：紅字照滿分的 60% 換算', () => {
    flushExams([ROWS[0]!, row({ totalScore: 50, passScore: null })]);
    (all('exam-toggle')[1] as HTMLElement).click();
    fixture.detectChanges();
    const s = (studentId: string, studentName: string, score: number) => ({
      studentId,
      studentName,
      studentGrade: 'J2',
      score,
      status: 'scored',
      notes: null,
      updatedAt: '',
      classIds: ['c1'],
    });
    pending('/api/academy-exams/ae1/scores')[0]!.flush({
      data: [s('s1', '林冠宇', 40), s('s2', '陳品妤', 30), s('s3', '王柏翰', 29)],
    });
    fixture.detectChanges();
    // 40/50＝80% 不紅；30＝剛好 60% 不紅；29＝58% 紅
    expect(all('detail-student').map(text)).toEqual(['林冠宇 40', '陳品妤 30', '王柏翰 29 不及格']);
  });

  // #3114：成績總覽的三個視角共用同一條分校副行
  it('#3114：色面副行寫「只顯示 景美分校 的成績 · 切換分校」', () => {
    TestBed.inject(ReferenceDataService).campuses.set([
      { id: 'c3114-a', name: '文山旗艦校' },
      { id: 'c3114-b', name: '景美分校' },
    ] as never);
    TestBed.inject(CampusContextService).select('c3114-b');
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="campus-scope-line"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('只顯示 景美分校 的成績 · 切換分校');
    // c3114-cleanup：分校清單與頂欄選擇不漏到下一條（localStorage 跨測試留著）
    TestBed.inject(ReferenceDataService).campuses.set([] as never);
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    // 選分校觸發的重查不是這條要驗的，丟掉（afterEach 的 verify 才不會數到）
    TestBed.inject(HttpTestingController).match(() => true);
  });

  it('段考展開：科目分頁、每科名單與各班比較；換分頁換科；名單與摘要都帶頂欄分校', () => {
    TestBed.inject(CampusContextService).select('campus-9');
    fixture.detectChanges();
    const reqs = pending('/api/scores/exams').filter((r) => !r.cancelled);
    flushExams(ROWS, 2, reqs[reqs.length - 1]);
    (all('exam-toggle')[0] as HTMLElement).click();
    fixture.detectChanges();
    const [detailReq] = pending('/api/school-exams/se1');
    const [scoresReq] = pending('/api/school-exams/se1/scores');
    // 名單跟摘要同一個範圍：列上數字、各班比較、名單、分佈都是頂欄那一校
    expect(detailReq!.request.params.get('campusId')).toBe('campus-9');
    expect(scoresReq!.request.params.get('campusId')).toBe('campus-9');
    detailReq!.flush({
      data: {
        id: 'se1',
        summary: {
          totalRecordedCount: 4,
          bySubject: [
            { subjectId: 'zh', subjectName: '國文', averageScore: 70, recordedCount: 2 },
            { subjectId: 'ma', subjectName: '數學', averageScore: 80, recordedCount: 2 },
          ],
          byClass: [
            {
              classId: 'k1',
              className: '國二數學 A 班',
              subjectId: 'zh',
              averageScore: 78.4,
              recordedCount: 14,
              failCount: 1,
            },
            {
              classId: 'k2',
              className: '國二英文 B 班',
              subjectId: 'zh',
              averageScore: 55,
              recordedCount: 12,
              failCount: 3,
            },
            {
              classId: 'k1',
              className: '國二數學 A 班',
              subjectId: 'ma',
              averageScore: 81,
              recordedCount: 14,
              failCount: 0,
            },
          ],
        },
      },
    });
    scoresReq!.flush({
      data: [
        {
          studentId: 's1',
          studentName: '林冠宇',
          subjectId: 'zh',
          subjectName: '國文',
          score: 58,
          status: 'scored',
        },
        {
          studentId: 's2',
          studentName: '陳品妤',
          subjectId: 'zh',
          subjectName: '國文',
          score: 88,
          status: 'scored',
        },
        {
          studentId: 's3',
          studentName: '王柏翰',
          subjectId: 'zh',
          subjectName: '國文',
          score: 60, // 剛好 60 → 不紅
          status: 'scored',
        },
        {
          studentId: 's1',
          studentName: '林冠宇',
          subjectId: 'ma',
          subjectName: '數學',
          score: 91,
          status: 'scored',
        },
      ],
    });
    fixture.detectChanges();
    expect(all('subject-tab').map(text)).toEqual(['國文', '數學']);
    expect(all('subject-tab')[0]!.getAttribute('aria-selected')).toBe('true');
    expect(all('detail-student').map(text)).toEqual(['陳品妤 88', '王柏翰 60', '林冠宇 58 不及格']);
    expect(all('class-compare-row').map(text)).toEqual([
      '國二數學 A 班 78.4 平均 · 14 人 · 不及格 1',
      '國二英文 B 班 55 平均 · 12 人 · 不及格 3',
    ]);

    (all('subject-tab')[1] as HTMLElement).click();
    fixture.detectChanges();
    expect(all('detail-student').map(text)).toEqual(['林冠宇 91']);
    expect(all('class-compare-row').map(text)).toEqual([
      '國二數學 A 班 81 平均 · 14 人 · 不及格 0',
    ]);
  });

  it('同時只開一列：再點同一列收起', () => {
    flushExams();
    const toggle = all('exam-toggle')[1] as HTMLElement;
    toggle.click();
    fixture.detectChanges();
    expect(all('exam-detail')).toHaveLength(1);
    toggle.click();
    fixture.detectChanges();
    expect(all('exam-detail')).toHaveLength(0);
  });
});
