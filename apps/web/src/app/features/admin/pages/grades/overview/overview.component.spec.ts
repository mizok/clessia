import { AuthService } from '@core/auth.service';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { AcademyExamsService, type AcademyExam } from '@core/academy-exams.service';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { ScoresService, type ScoresOverview } from '@core/scores.service';
import { OverviewComponent } from './overview.component';

let permissions = ['basic_operations', 'manage_courses', 'manage_org_settings'];
afterEach(() => {
  permissions = ['basic_operations', 'manage_courses', 'manage_org_settings'];
});

describe('OverviewComponent（#991 grades G3）', () => {
  const exam = (id: string, scoreCount: number, expectedCount: number) =>
    ({ id, name: `小考 ${id}`, examDate: '2026-10-01', scoreCount, expectedCount }) as AcademyExam;
  const list = vi.fn();
  const overview = vi.fn();
  const studentAggregatesAll = vi.fn();
  const campusId = signal<string | null>('campus-1');
  const use = vi.fn();
  const summary = (over: Partial<ScoresOverview> = {}): ScoresOverview => ({
    windowDays: 30,
    exams: { count: 7, pendingCount: 1, avgScore: 72.6 },
    failingStudents: [],
    failingTotal: 0,
    lowestClasses: [],
    totalClasses: 0,
    recentExams: [],
    ...over,
  });

  function render(): HTMLElement {
    TestBed.configureTestingModule({
      imports: [OverviewComponent],
      providers: [
        provideRouter([]),
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        { provide: AcademyExamsService, useValue: { list } },
        { provide: ScoresService, useValue: { overview, studentAggregatesAll } },
        {
          provide: CampusContextService,
          useValue: {
            id: campusId,
            use,
            campuses: signal([
              { id: 'campus-1', name: '文山旗艦校' },
              { id: 'campus-2', name: '景美分校' },
            ]),
            name: () => '文山旗艦校',
          },
        },
        { provide: ReferenceDataService, useValue: { loadCampuses: vi.fn() } },
      ],
    });
    const fixture = TestBed.createComponent(OverviewComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  beforeEach(() => {
    list.mockReset();
    overview.mockReset().mockReturnValue(of(summary()));
    studentAggregatesAll
      .mockReset()
      .mockReturnValue(of({ data: [], meta: { total: 42, page: 1, pageSize: 1 } }));
    campusId.set('campus-1');
    use.mockReset();
  });

  // #3114：成績總覽與三個視角共用一條分校副行
  it('#3114：色面副行寫「只顯示 文山旗艦校 的成績 · 切換分校」', () => {
    list.mockReturnValue(of({ data: [], meta: { total: 0, page: 1, pageSize: 50 } }));
    const line = render().querySelector('[data-testid="campus-scope-line"]')!;
    expect(line.textContent!.replace(/\s+/g, ' ').trim()).toBe(
      '只顯示 文山旗艦校 的成績 · 切換分校',
    );
  });

  // #2962 第 10 列：場數是近 30 天、還沒登完的不限日期 —— 同一句裡兩個窗，句子要寫出來
  it('標題用近 30 天的場數與不限日期的還沒登完場數，範圍寫在句子裡；清單寫還差幾人', () => {
    list.mockReturnValue(
      of({ data: [exam('a', 3, 9)], meta: { total: 1, page: 1, pageSize: 50 } }),
    );
    const host = render();

    expect(overview).toHaveBeenCalledWith({ days: 30, campusId: 'campus-1' });
    expect(host.querySelector('h1')!.textContent!.replace(/\s+/g, '')).toBe(
      '近一個月7場考試；不限日期，還有1場沒登錄完。',
    );
    expect(host.textContent).toContain('這 7 場的平均是 73 分。');
    expect(host.textContent).toContain('6人還沒登錄');
    expect(host.querySelector('a[aria-label="去登錄 小考 a"]')).not.toBeNull();
  });

  it('都登完了就說登完了；取數失敗顯示載入失敗', () => {
    list.mockReturnValue(of({ data: [], meta: { total: 0, page: 1, pageSize: 1 } }));
    expect(render().textContent).toContain('成績都登錄完了');

    TestBed.resetTestingModule();
    list.mockReturnValue(throwError(() => new Error('x')));
    expect(render().querySelector('app-load-failed')).not.toBeNull();
  });

  it('彙總（#1314 G5）：不及格學生、班平均最低、最近的考試', () => {
    list.mockReturnValue(of({ data: [], meta: { total: 0, page: 1, pageSize: 50 } }));
    overview.mockReturnValue(
      of(
        summary({
          failingStudents: [
            {
              studentId: 's1',
              name: '王小明',
              grade: 'J2',
              className: '國二數學 A',
              examName: '第三次小考',
              examDate: '2026-10-01',
              score: 41,
              totalScore: 100,
            },
          ],
          failingTotal: 4,
          lowestClasses: [
            {
              classId: 'c1',
              className: '國二數學 A',
              courseId: 'k1',
              examId: 'e1',
              examName: '第三次小考',
              examDate: '2026-10-01',
              totalScore: 100,
              avgScore: 58.4,
              failCount: 5,
              absentCount: 1,
            },
          ],
          totalClasses: 9,
          recentExams: [
            {
              examId: 'e1',
              className: '國二數學 A',
              examName: '第三次小考',
              examDate: '2026-10-01',
              totalScore: 100,
              avgScore: null,
              failCount: 0,
              absentCount: 0,
              missingCount: 3,
            },
          ],
        }),
      ),
    );
    // 普通管理員進不了班級頁：班名改連那場考試的成績（#3705）
    permissions = ['basic_operations'];
    expect(render().querySelector('a[href^="/admin/courses"]')).toBeNull();
    TestBed.resetTestingModule();
    permissions = ['basic_operations', 'manage_courses'];
    const host = render();
    const text = host.textContent!.replace(/\s+/g, ' ');

    expect(text).toContain('最近一次考試不及格 4 位');
    expect(host.querySelector('a[href="/admin/students/s1"]')!.textContent).toContain('41 分');
    expect(text).toContain('看全部 42 位學生的成績');
    expect(text).toContain('第三次小考 · 不及格 5 人 · 缺考 1');
    expect(text).toContain('平均 58 分');
    // 班級列連班級頁（稿連 class.html，#2079 (a)）
    expect(host.querySelector('a[href="/admin/courses/k1/classes/c1"]')!.textContent).toContain(
      '平均 58 分',
    );
    expect(text).toContain('看全部 9 個班的考試統計');
    expect(text).toContain('1 場 · 近 30 天');
    expect(text).toContain('10/1（四） · 不及格 0 人 · 還差 3 人');
    expect(host.querySelector('a[aria-label="看成績 國二數學 A 第三次小考"]')).not.toBeNull();
  });

  // K4（#1314 盤點）：總覽接頂欄分校 —— 三支 API 都收分校，子頁「班級」「學生」早就接了
  describe('頂欄分校', () => {
    beforeEach(() => list.mockReturnValue(of({ data: [], meta: { total: 0 } })));

    it('接上頂欄（use），三支查詢都帶目前的分校', () => {
      render();
      expect(use).toHaveBeenCalled();
      expect(overview).toHaveBeenLastCalledWith({ days: 30, campusId: 'campus-1' });
      expect(studentAggregatesAll).toHaveBeenLastCalledWith({ pageSize: 1, campusId: 'campus-1' });
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ campusId: 'campus-1' }));
    });

    it('頂欄換分校就重查；分校還沒定下來時不查', () => {
      campusId.set(null);
      render();
      expect(overview).not.toHaveBeenCalled();

      campusId.set('campus-2');
      TestBed.tick();
      expect(overview).toHaveBeenLastCalledWith({ days: 30, campusId: 'campus-2' });
      expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ campusId: 'campus-2' }));
    });
  });
});
