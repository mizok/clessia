import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';
import { signal } from '@angular/core';
import { StudentsService, type Student } from '@core/students.service';
import { ParentsService } from '@core/parents.service';
import { InvoicesService } from '@core/invoices.service';
import { ClassesService } from '@core/classes.service';
import { CoursesService } from '@core/courses.service';
import { AuthService } from '@core/auth.service';
import {
  GlobalSearchComponent,
  formatPhone,
  groupHits,
  toSearchTerm,
  type SearchHit,
} from './global-search.component';

describe('toSearchTerm / formatPhone', () => {
  it('電話樣子的輸入收成純數字；名字照原樣（去頭尾空白）', () => {
    expect(toSearchTerm(' 0912-345 678 ')).toBe('0912345678');
    expect(toSearchTerm(' 王小明 ')).toBe('王小明');
    expect(toSearchTerm('王5678')).toBe('王5678');
  });

  it('手機號碼排成 4-3-3，其他照原樣', () => {
    expect(formatPhone('0912345678')).toBe('0912-345-678');
    expect(formatPhone('02-2345-6789')).toBe('02-2345-6789');
  });
});

describe('groupHits（易用性第 7 線④）', () => {
  const hit = (kind: SearchHit['kind'], id: string): SearchHit => ({
    kind,
    id,
    title: id,
    sub: '',
    link: ['/x'],
  });
  it('依 學生／家長／帳單／班級／課程 排組，沒命中的類不出現，讀不到的類另外列', () => {
    const r = groupHits({
      course: [hit('course', 'c1')],
      student: [hit('student', 's1')],
      parent: [],
      class: null,
    });
    expect(r.groups.map((g) => [g.label, g.hits.map((h) => h.id)])).toEqual([
      ['學生', ['s1']],
      ['課程', ['c1']],
    ]);
    expect(r.failed).toEqual(['class']);
  });
});

describe('GlobalSearchComponent', () => {
  let fixture: ComponentFixture<GlobalSearchComponent>;
  let el: HTMLElement;
  const list = vi.fn();
  const parents = vi.fn();
  const invoices = vi.fn();
  const classes = vi.fn();
  const courses = vi.fn();
  const permissions = signal<string[]>([]);
  const student = (id: string, name: string, extra: Partial<Student> = {}) =>
    ({
      id,
      name,
      isActive: true,
      parentNames: ['王媽'],
      primaryParentPhone: '0912345678',
      ...extra,
    }) as Student;

  beforeEach(() => {
    vi.useFakeTimers();
    permissions.set(['basic_operations', 'manage_students', 'manage_courses']);
    list
      .mockReset()
      .mockReturnValue(of({ data: [student('s1', '王小明'), student('s2', '王大明')] }));
    for (const f of [parents, invoices, classes, courses])
      f.mockReset().mockReturnValue(of({ data: [] }));
    TestBed.configureTestingModule({
      imports: [GlobalSearchComponent],
      providers: [
        provideRouter([]),
        { provide: StudentsService, useValue: { list } },
        { provide: ParentsService, useValue: { list: parents } },
        { provide: InvoicesService, useValue: { list: invoices } },
        { provide: ClassesService, useValue: { list: classes } },
        { provide: CoursesService, useValue: { list: courses } },
        {
          provide: AuthService,
          useValue: {
            activeRole: signal('admin'),
            hasPermission: (p: string) => permissions().includes(p),
          },
        },
      ],
    });
    fixture = TestBed.createComponent(GlobalSearchComponent);
    el = fixture.nativeElement;
    // jsdom 沒有 popover API
    const panel = el.querySelector<HTMLElement>('[popover]')!;
    // （瀏覽器開關時會發 toggle，元件靠它知道面板開著）
    const toggle = (newState: string) => () =>
      panel.dispatchEvent(Object.assign(new Event('toggle'), { newState }));
    panel.showPopover = vi.fn(toggle('open'));
    panel.hidePopover = vi.fn(toggle('closed'));
    fixture.detectChanges();
  });

  afterEach(() => vi.useRealTimers());

  const head = () => el.querySelector<HTMLInputElement>('input[aria-label="全站搜尋"]')!;
  function type(value: string) {
    head().value = value;
    head().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    vi.advanceTimersByTime(250);
    fixture.detectChanges();
  }
  const key = (k: string) => {
    head().dispatchEvent(new KeyboardEvent('keydown', { key: k }));
    fixture.detectChanges();
  };

  it('空白時提示怎麼搜，不打 API', () => {
    expect(el.textContent).toContain('打學生或家長名字、家長電話後四碼、帳單編號、班名或課程名');
    expect(list).not.toHaveBeenCalled();
  });

  it('普通管理員（#3705）：只找學生，字也只寫學生，別類的 API 不打', () => {
    permissions.set(['basic_operations']);
    list.mockReturnValue(of({ data: [] }));
    fixture.detectChanges();
    const inputs = [...el.querySelectorAll('input')];
    expect(inputs.map((i) => i.placeholder)).toEqual(['找學生', '找學生']);
    expect(el.textContent).toContain('打學生或家長的名字，或家長電話後四碼');
    type('王');
    expect(list).toHaveBeenCalledTimes(1);
    for (const f of [parents, invoices, classes, courses]) expect(f).not.toHaveBeenCalled();
    expect(el.textContent).toContain('試試只打姓氏或家長電話的後四碼。');
    expect(el.textContent).not.toContain('帳單編號');
  });

  it('停手 250ms 才查一次（每類最多 4 筆）；電話去掉 - 再送', () => {
    // signal → observable 要經過一次變更偵測（真的瀏覽器裡每個事件後都會有）
    head().value = '0912';
    head().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    vi.advanceTimersByTime(100);
    head().value = '0912-345';
    head().dispatchEvent(new Event('input'));
    fixture.detectChanges();
    vi.advanceTimersByTime(250);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({ search: '0912345', page: 1, pageSize: 4 });
    expect(parents).toHaveBeenCalledWith({ search: '0912345', page: 1, pageSize: 4 });
    expect(classes).toHaveBeenCalledWith({ search: '0912345', page: 1, pageSize: 4 });
    expect(courses).toHaveBeenCalledWith({ search: '0912345', page: 1, pageSize: 4 });
    // 沒有 manage_finance：帳單不查（API 必 403）
    expect(invoices).not.toHaveBeenCalled();
  });

  it('結果：學生名＋主要家長與電話', () => {
    type('王');
    const opts = el.querySelectorAll('[role="option"]');
    expect(opts).toHaveLength(2);
    expect(opts[0].textContent).toContain('王小明');
    expect(opts[0].textContent).toContain('王媽 0912-345-678');
    expect(opts[0].getAttribute('aria-selected')).toBe('true');
  });

  it('↓ 移到下一筆、Enter 開那位的學生檔案並清空', () => {
    const router = TestBed.inject(Router);
    const nav = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    type('王');
    key('ArrowDown');
    expect(head().getAttribute('aria-activedescendant')).toBe('global-search-opt-1');
    key('Enter');
    expect(nav).toHaveBeenCalledWith(['/admin/students', 's2'], { queryParams: undefined });
    expect(head().value).toBe('');
  });

  it('沒有結果與連線失敗各有自己的說法', () => {
    list.mockReturnValueOnce(of({ data: [] }));
    type('趙');
    expect(el.textContent).toContain('找不到「趙」');
    for (const f of [list, parents, classes, courses])
      f.mockReturnValueOnce(throwError(() => new Error('x')));
    type('錢');
    expect(el.textContent).toContain('沒有搜到，可能是連線問題。再打一次試試。');
  });

  it('依類型分組：組名、每組的項目與連結；鍵盤上下跨組走，Enter 帶 queryParams 導過去', () => {
    permissions.update((p) => [...p, 'manage_finance']);
    parents.mockReturnValue(of({ data: [{ id: 'p1', name: '王媽', phone: '0912345678' }] }));
    invoices.mockReturnValue(
      of({
        data: [
          { id: 'i1', invoiceNo: 'INV-王-001', studentName: '王小明', total: 4800 },
          // search 也比學生姓名：編號沒中的那張不列（名字找人在學生組）
          { id: 'i2', invoiceNo: 'INV-0002', studentName: '王大明', total: 100 },
        ],
      }),
    );
    classes.mockReturnValue(
      of({
        data: [
          {
            id: 'k1',
            name: '王牌數學班',
            courseId: 'c1',
            courseName: '國二數學',
            campusName: '景美分校',
          },
        ],
      }),
    );
    courses.mockReturnValue(
      of({ data: [{ id: 'c1', name: '王牌數學', subjectName: '數學', campusName: '景美分校' }] }),
    );
    const router = TestBed.inject(Router);
    const nav = vi.spyOn(router, 'navigate').mockResolvedValue(true);
    type('王');

    const groups = [...el.querySelectorAll('[role="group"]')];
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual([
      '學生',
      '家長',
      '帳單',
      '班級',
      '課程',
    ]);
    const hrefs = [...el.querySelectorAll('[role="option"]')].map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([
      '/admin/students/s1',
      '/admin/students/s2',
      '/admin/parents?open=p1',
      '/admin/payments?invoice=i1',
      '/admin/courses/c1/classes/k1',
      '/admin/courses?search=%E7%8E%8B%E7%89%8C%E6%95%B8%E5%AD%B8',
    ]);
    expect(groups[2].textContent).toContain('王小明 · NT$ 4,800');
    expect(groups[3].textContent).toContain('國二數學 · 景美分校');

    // ↓ 三次：學生 2 → 家長 → 帳單（跨組）
    key('ArrowDown');
    key('ArrowDown');
    key('ArrowDown');
    expect(head().getAttribute('aria-activedescendant')).toBe('global-search-opt-3');
    // 跨組：id 不重複、只有帳單組第一筆被選，activedescendant 指的就是它
    const opts = [...el.querySelectorAll('[role="option"]')];
    expect(new Set(opts.map((o) => o.id)).size).toBe(opts.length);
    const selected = opts.filter((o) => o.getAttribute('aria-selected') === 'true');
    expect(selected).toHaveLength(1);
    expect(selected[0].id).toBe(head().getAttribute('aria-activedescendant'));
    expect(groups[2].contains(selected[0])).toBe(true);
    key('Enter');
    expect(nav).toHaveBeenCalledWith(['/admin/payments'], { queryParams: { invoice: 'i1' } });
  });

  it('只有一類讀不到：其他類照列，另外寫哪一類沒搜到', () => {
    classes.mockReturnValueOnce(throwError(() => new Error('x')));
    type('王');
    expect(el.querySelectorAll('[role="option"]')).toHaveLength(2);
    expect(el.querySelector('[data-part="partial-failed"]')?.textContent?.trim()).toBe(
      '班級沒有搜到，可能是連線問題。再打一次試試。',
    );
  });

  /** #1314 殼層：A6 `.top__search` 高 34、input 預設 padding 1px 2px；手機鈕 44px、padding 6。
   *  手機鈕本身透明；滑過的灰底由 hover-pad 畫在 before 上，小圓角跟頂欄其他鈕同一個值（#3597，原本方角、無 hover 底） */
  it('A6 幾何：桌機框 34px、input 1px 2px；手機鈕 44px（A27）、padding 6、滑過有小圓角灰底', () => {
    const cls = (e: Element | null) => (e as HTMLElement).className.split(/\s+/);
    const label = head().closest('label')!;
    expect(cls(label)).toContain('h-[34px]');
    expect(cls(label)).toContain('w-60');
    expect(cls(label)).toContain('wide:flex');
    expect(cls(head())).toContain('px-0.5');
    expect(cls(head())).toContain('py-px');
    const btn = el.querySelector('button[aria-label="全站搜尋"]')!;
    for (const c of ['size-11', 'p-1.5', 'wide:hidden', 'hover-pad', 'hover:before:bg-zinc-800'])
      expect(cls(btn)).toContain(c);
    // 底色只畫在 before；直接上在鈕上會多一塊方底
    expect(cls(btn).some((c) => c.startsWith('hover:bg'))).toBe(false);
  });

  /** #1889：手機開鍵盤後整頁可滑 —— 面板高度跟可視區（扣 --keyboard-inset），只有結果列表自己捲 */
  it('手機面板：底部讓出鍵盤、高度上限扣鍵盤；列表自己捲且不把捲動傳到背後', () => {
    const cls = (e: Element | null) => (e as HTMLElement).className.split(/\s+/);
    const panel = el.querySelector('[popover]')!;
    expect(cls(panel)).toContain('max-wide:bottom-(--keyboard-inset)');
    expect(
      cls(panel).some((c) => c.startsWith('max-wide:max-h-') && c.includes('--keyboard-inset')),
    ).toBe(true);
    // #1905（iOS 面板高度歸 0）：高度上限不能靠 --window-height —— 它在 iOS 上某些時刻是 0，calc 變負數，
    // max-height 0 再加 overflow-hidden 整塊不見。改用 100%（popover 的包含區塊就是視窗），並有 max() 下限
    const maxH = cls(panel).find((c) => c.startsWith('max-wide:max-h-'))!;
    expect(maxH).not.toContain('--window-height');
    expect(maxH).toMatch(/^max-wide:max-h-\[max\(\d+px,/);
    expect(cls(panel)).toContain('max-wide:overflow-hidden');
    // display 只在打開時給 —— 寫死 flex 會蓋掉 UA 的 [popover]:not(:popover-open){display:none}
    expect(cls(panel)).toContain('max-wide:open:flex');
    expect(cls(panel)).not.toContain('max-wide:flex');
    // flex 預設橫向：沒有 flex-col 的話把手、輸入框、列表會排成一列（第二審核席 #1893）
    expect(cls(panel)).toContain('max-wide:flex-col');
    // 把手與輸入框：不被列表擠扁、拖它們不會帶動版面視窗
    const handle = panel.querySelector('[aria-hidden="true"].rounded-full')!;
    const inputBox = panel.querySelector('input')!.closest('label')!;
    for (const e of [handle, inputBox]) {
      expect(cls(e)).toContain('shrink-0');
      expect(cls(e)).toContain('touch-none');
    }
    const list = el.querySelector('#global-search-list')!;
    for (const c of [
      'max-wide:min-h-0',
      // flex-auto 不是 flex-1：WebKit 在高度不定的直向 flex 裡可能把 flex-basis 0% 當 0，列表塌掉（#1905）
      'max-wide:flex-auto',
      'max-wide:overflow-y-auto',
      'overscroll-contain',
    ])
      expect(cls(list)).toContain(c);
    expect(cls(list)).not.toContain('max-wide:flex-1');
  });
});
