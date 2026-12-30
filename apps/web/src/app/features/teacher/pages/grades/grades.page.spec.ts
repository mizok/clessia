import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { NEVER, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { AcademyExamsService, type AcademyExamListItem } from '@core/academy-exams.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { StudentsService } from '@core/students.service';

import { GradesPage, toTeacherExamRow } from './grades.page';

function exam(over: Partial<AcademyExamListItem> & { id: string }): AcademyExamListItem {
  return {
    name: `考試 ${over.id}`,
    examType: 'quiz',
    status: 'active',
    examDate: '2026-12-17',
    totalScore: 100,
    passScore: 60,
    scopeNote: null,
    campusId: null,
    subjectId: null,
    subjectName: '數學',
    classCount: 1,
    classes: [{ id: 'c-2a', name: '國二數學 A 班', courseId: 'k1', myAccess: 'edit' }],
    scoreCount: 0,
    expectedCount: 18,
    expectedCountMissing: false,
    createdAt: '',
    updatedAt: '',
    ...over,
  } as AcademyExamListItem;
}

const MY_STUDENTS = [
  { id: 's1', classes: [{ id: 'c-2a', name: '國二數學 A 班' }] },
  { id: 's2', classes: [{ id: 'c-3a', name: '國三數學 A 班' }] },
];

describe('老師端成績登錄（#3122）', () => {
  let fixture: ComponentFixture<GradesPage>;
  let list: ReturnType<typeof vi.fn>;
  let taught: ReturnType<typeof vi.fn>;
  const el = () => fixture.nativeElement as HTMLElement;
  const text = () => el().textContent?.replace(/\s+/g, ' ') ?? '';
  const rows = () => [...el().querySelectorAll<HTMLElement>('[data-part="exam-row"]')];

  async function render(opts: { pending?: AcademyExamListItem[]; all?: AcademyExamListItem[] }) {
    const pending = opts.pending ?? [];
    const all = opts.all ?? pending;
    list = vi.fn((params: { todo?: boolean }) =>
      of(
        params.todo
          ? { data: pending, meta: { total: pending.length, page: 1, pageSize: 200 } }
          : { data: all, meta: { total: all.length, page: 1, pageSize: 20 } },
      ),
    );
    await TestBed.configureTestingModule({
      imports: [GradesPage],
      providers: [
        provideRouter([]),
        { provide: AcademyExamsService, useValue: { list } },
        { provide: StudentsService, useValue: { listAllTaughtByMe: taught } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(GradesPage);
    fixture.componentRef.setInput('page', RoutesCatalog.TEACHER_GRADES);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  beforeEach(() => {
    taught = vi.fn(() => of(MY_STUDENTS));
  });

  it('待處理分「還沒登」「登到一半」兩章；色面一句、副行只放班數與場數', async () => {
    await render({
      pending: [
        exam({ id: 'e1' }),
        exam({ id: 'e2', examDate: '2026-12-18' }),
        exam({ id: 'e3', scoreCount: 9 }),
      ],
      all: [exam({ id: 'e1' }), exam({ id: 'e2' }), exam({ id: 'e3' }), exam({ id: 'e4' })],
    });

    const chapters = [...el().querySelectorAll<HTMLElement>('[data-chapter]')];
    expect(chapters.map((c) => c.dataset['chapter'])).toEqual(['none', 'partial']);
    expect(chapters[0].querySelectorAll('[data-part="exam-row"]')).toHaveLength(2);
    expect(chapters[1].querySelectorAll('[data-part="exam-row"]')).toHaveLength(1);
    expect(text()).toContain('2 場還沒開始登成績， 1 場登到一半。');
    expect(text()).toContain('你任課的 2 個班 · 共 4 場考試');
  });

  it('只有一級時只寫那一句', async () => {
    await render({ pending: [exam({ id: 'e1', scoreCount: 3 })] });
    expect(text()).toContain('1 場登到一半。');
    expect(text()).not.toContain('還沒開始登');
  });

  // #3545：點進去寫「只能看」，列表就不能寫「進行中」
  it.each([
    ['active', ['read'], '小考 · 只能看'],
    ['active', ['read', 'none'], '小考 · 只能看'],
    ['active', ['read', 'edit'], '小考 · 進行中'],
    ['closed', ['read'], '小考 · 已完成'],
  ] as const)('考試 %s、各班 %j → 寫「%s」', async (status, access, want) => {
    const classes = access.map((myAccess, i) => ({
      id: `c${i}`,
      name: `班${i}`,
      courseId: 'k',
      myAccess,
    }));
    await render({ pending: [], all: [exam({ id: 'e1', status, classes })] });
    el().querySelector<HTMLButtonElement>('[data-tab="all"]')!.click();
    fixture.detectChanges();
    expect(rows()[0].textContent).toContain(want);
  });

  // #3545：他登不了的永遠清不掉，不能算在待處理裡
  it('只能看的考試不進待處理，也不算進分頁數字與標題；跨班有一班能改就照算', async () => {
    const cls = (id: string, myAccess: 'edit' | 'read') => ({
      id,
      name: id,
      courseId: 'k',
      myAccess,
    });
    const list = [
      exam({ id: 'ro-none', name: '只能看沒登', classes: [cls('a', 'read')] }),
      exam({ id: 'ro-partial', name: '只能看登一半', scoreCount: 5, classes: [cls('a', 'read')] }),
      exam({ id: 'mixed', name: '跨班', classes: [cls('a', 'read'), cls('b', 'edit')] }),
    ];
    await render({ pending: list });
    expect(rows().map((r) => r.querySelector('a')?.textContent?.trim())).toEqual(['跨班']);
    expect(text()).toContain('1 場還沒開始登成績。');
    expect(text()).not.toContain('登到一半');
    expect(el().querySelector('[data-tab="pending"] span')?.textContent?.trim()).toBe('1');
    el().querySelector<HTMLButtonElement>('[data-tab="all"]')!.click();
    fixture.detectChanges();
    expect(rows()).toHaveLength(3);
  });

  it('考試列：連到老師的登分頁；跨班只寫自己的班＋「另 N 個班」、進度標「（全場）」；單班不標', async () => {
    await render({
      pending: [
        exam({
          id: 'mock',
          name: '國三第二次模擬考',
          scoreCount: 21,
          expectedCount: 40,
          classes: [
            { id: 'c-3a', name: '國三數學 A 班', courseId: 'k', myAccess: 'edit' },
            { id: 'c-3b', name: '國三數學 B 班', courseId: 'k' },
            { id: 'c-3e', name: '國三英文 A 班', courseId: 'k' },
          ],
        }),
        exam({ id: 'quiz', name: '國二數學小考：二次函數' }),
      ],
    });

    // 還沒登那章在前：單班的小考先、登到一半的模擬考後
    const [single, crossClass] = rows();
    expect(crossClass.querySelector('a')?.getAttribute('href')).toBe('/teacher/grades/mock');
    expect(crossClass.textContent).toContain('國三數學 A 班');
    expect(crossClass.textContent).not.toContain('國三英文 A 班');
    expect(crossClass.textContent).toContain('另 2 個班');
    expect(crossClass.querySelector('[data-part="progress"]')?.textContent).toContain(
      '21／40 已登錄（全場）',
    );
    expect(single.querySelector('[data-part="progress"]')?.textContent?.trim()).toBe(
      '0／18 已登錄',
    );
    expect(single.textContent).toContain('數學 · 12/17（四）');
  });

  it('都登完了：色面說結論、內容區是待處理的空狀態；沒有「新增考試」', async () => {
    await render({ pending: [], all: [exam({ id: 'e1', scoreCount: 18 })] });
    expect(text()).toContain('你班上的考試成績都登完了。');
    expect(text()).toContain('沒有等著登成績的考試。');
    expect(text()).not.toContain('新增考試');
  });

  it('沒有任課班：色面寫頁名、內容區說考試會跟著班出現', async () => {
    taught = vi.fn(() => of([]));
    await render({ pending: [], all: [] });
    expect(el().querySelector('h1')?.textContent?.trim()).toBe('成績登錄');
    expect(text()).toContain('你目前沒有任課的班，考試會跟著班出現在這裡。');
  });

  it('全部分頁：列全部考試；換班級篩選帶 classId 重查、回第一頁', async () => {
    await render({ pending: [], all: [exam({ id: 'e1' }), exam({ id: 'e2' })] });
    el().querySelector<HTMLButtonElement>('[data-tab="all"]')!.click();
    fixture.detectChanges();
    expect(rows()).toHaveLength(2);

    // 審核席 G7：先翻到第 2 頁再換篩選，才驗得到「回第一頁」
    fixture.componentInstance['onPage'](2);
    expect(list).toHaveBeenLastCalledWith({ classId: undefined, page: 2, pageSize: 20 });
    fixture.componentInstance['onFilterChange']({ key: 'class', value: 'c-3a' });
    expect(list).toHaveBeenLastCalledWith({ classId: 'c-3a', page: 1, pageSize: 20 });
  });

  // 審核席 G2：考試的班一個都不是我現任的（前任的班），班名寫全部、不留白，也不說「另 N 個班」
  it('對不上任課班時班名寫全部、others 是 0', () => {
    const row = toTeacherExamRow(
      exam({
        id: 'old',
        classes: [
          { id: 'c-x', name: '國一數學 B 班', courseId: 'k' },
          { id: 'c-y', name: '國一數學 C 班', courseId: 'k' },
        ],
      }),
      new Set(['c-2a']),
    );
    expect(row.classes).toBe('國一數學 B 班、國一數學 C 班');
    expect(row.others).toBe(0);
  });

  it('讀不到考試：說沒讀到、給重試，不說「都登完了」', async () => {
    list = vi.fn();
    await TestBed.configureTestingModule({
      imports: [GradesPage],
      providers: [
        provideRouter([]),
        { provide: AcademyExamsService, useValue: { list: () => throwError(() => new Error()) } },
        { provide: StudentsService, useValue: { listAllTaughtByMe: taught } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(GradesPage);
    fixture.componentRef.setInput('page', RoutesCatalog.TEACHER_GRADES);
    fixture.detectChanges();
    expect(text()).toContain('沒有讀到考試');
    expect(text()).not.toContain('都登完了');
  });

  describe('分頁常駐（#3195）', () => {
    it('resume：三塊各安靜重抓一次——考試列留著不回骨架', async () => {
      await render({
        pending: [exam({ id: 'e1' })],
        all: [exam({ id: 'e1' }), exam({ id: 'e2' })],
      });
      const before = rows().length;
      list.mockReturnValue(NEVER); // 重抓還沒回的那段
      taught.mockReturnValue(NEVER);
      list.mockClear();
      taught.mockClear();
      fixture.componentInstance.onTabPause();
      fixture.componentInstance.onTabResume();
      fixture.detectChanges();
      expect(list).toHaveBeenCalledTimes(2); // 待處理＋全部
      expect(taught).toHaveBeenCalledTimes(1);
      expect(el().querySelector('app-skeleton')).toBeNull();
      expect(rows()).toHaveLength(before);
    });

    it('resume 重抓失敗：留著舊的考試，不換成讀不到', async () => {
      await render({ pending: [exam({ id: 'e1' })] });
      list.mockReturnValue(throwError(() => new Error('x')));
      taught.mockReturnValue(throwError(() => new Error('x')));
      fixture.componentInstance.onTabResume();
      fixture.detectChanges();
      expect(text()).not.toContain('沒有讀到考試');
      expect(rows().length).toBeGreaterThan(0);
      // 「全部考試」那塊預設沒顯示，畫面斷言看不到它被蓋成讀不到——直接看狀態
      const page = fixture.componentInstance as unknown as {
        all: () => unknown;
        pending: () => unknown;
      };
      expect(page.all()).not.toBeNull();
      expect(page.pending()).not.toBeNull();
    });

    it('resume 時任課班重抓失敗：班級留著原本的，不換成讀不到', async () => {
      await render({ pending: [exam({ id: 'e1' })] });
      const page = fixture.componentInstance as unknown as { myClasses: () => unknown };
      const before = page.myClasses();
      expect(before).toEqual([
        { id: 'c-2a', name: '國二數學 A 班' },
        { id: 'c-3a', name: '國三數學 A 班' },
      ]);
      taught.mockReturnValue(throwError(() => new Error('x')));
      fixture.componentInstance.onTabResume();
      fixture.detectChanges();
      expect(page.myClasses()).toEqual(before);
    });
  });
});
