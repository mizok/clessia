import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { Subject, of, throwError } from 'rxjs';
import { afterEach, beforeEach as viBeforeEach, vi } from 'vitest';

import { SchoolsService, type SchoolListResponse } from '@core/schools.service';

import { SetupProgressService } from '@core/setup-progress.service';
import { SchoolsPage } from './schools.page';
import { SchoolFormDialogComponent } from './school-form-dialog.component';
import type { ConfirmDialogData } from '@shared/components/confirm-dialog/confirm-dialog.component';

/**
 * 確認走共用 ConfirmDialog（#2290）：攔 DialogService.open，`result` 是使用者按的（true＝主鈕）。
 * `arg(i)` 把開窗端的 header 與 data 攤平成一個物件，斷言好寫
 */
function stubConfirm(fixture: ComponentFixture<SchoolsPage>, result?: boolean) {
  const spy = vi
    .spyOn(fixture.debugElement.injector.get(DialogService), 'open')
    .mockReturnValue({ onClose: of(result) } as never);
  const arg = (i = 0) => {
    const cfg = spy.mock.calls[i]![1] as { header: string; data: ConfirmDialogData };
    return { header: cfg.header, ...cfg.data };
  };
  return { spy, arg };
}

describe('SchoolsPage', () => {
  let component: SchoolsPage;
  let fixture: ComponentFixture<SchoolsPage>;

  const res = (names: string[]): SchoolListResponse =>
    ({
      data: names.map((name, i) => ({
        id: `school-${i}`,
        name,
        shortName: null,
        isActive: true,
      })),
      meta: { total: names.length },
    }) as unknown as SchoolListResponse;

  /** 每次呼叫都記下 search 參數，並回一個我們自己控制何時完成的 Subject */
  const pending: Array<{ search: string | undefined; subject: Subject<SchoolListResponse> }> = [];
  const schoolsServiceMock = {
    list: vi.fn((params: { search?: string } = {}) => {
      const subject = new Subject<SchoolListResponse>();
      pending.push({ search: params.search, subject });
      return subject.asObservable();
    }),
    delete: vi.fn(),
    update: vi.fn(),
  };

  viBeforeEach(() => {
    // 這個 app 是 zoneless（Angular 21 + signals），沒有 `fakeAsync` ——
    // 時間用 vitest 的假計時器控制。`debounceTime` 走 asyncScheduler 的 setTimeout。
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(async () => {
    pending.length = 0;
    schoolsServiceMock.list.mockClear();
    schoolsServiceMock.delete.mockReset();
    schoolsServiceMock.update.mockReset();

    await TestBed.configureTestingModule({
      imports: [SchoolsPage],
      // 這支 spec 原本**沒有任何 service mock**，於是元件打真的 HTTP。
      providers: [
        provideRouter([]),
        MessageService,
        { provide: SchoolsService, useValue: schoolsServiceMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SchoolsPage);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  /**
   * **#812：取數失敗時畫面不能說「還沒有學校」。** 實際有 24 所。
   * 斷言畫面主體，不是某個 signal —— 使用者看到的是畫面。
   */
  it('取數失敗時渲染「載入失敗」，不說「還沒有學校」', () => {
    pending[0].subject.error(new Error('boom'));
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('載入失敗');
    expect(host.textContent).not.toContain('還沒有學校');
  });

  it('沒有學校：說用途與可以之後再補，給〔新增學校〕與「看建置順序」', () => {
    pending[0].subject.next(res([]));
    fixture.detectChanges();
    const el = (fixture.nativeElement as HTMLElement).querySelector('app-empty-state')!;
    expect(el.textContent).toContain('還沒有學校');
    expect(
      (el as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-building-256.png');
    expect(el.textContent).toContain('可以之後再補');
    expect(el.querySelector('button')!.textContent!.trim()).toBe('新增學校');
    expect(el.querySelector('[data-testid="empty-prev"]')!.getAttribute('href')).toBe(
      '/admin/getting-started',
    );
  });

  it('沒有學校但建置已完成（學校這步略過了）：不給「看建置順序」——完成後「開始使用」不存在', () => {
    TestBed.inject(SetupProgressService).complete.set(true);
    pending[0].subject.next(res([]));
    fixture.detectChanges();
    const el = (fixture.nativeElement as HTMLElement).querySelector('app-empty-state')!;
    expect(el.textContent).toContain('還沒有學校');
    expect(el.querySelector('[data-testid="empty-prev"]')).toBeNull();
  });

  it('重試鈕真的重打，成功後清單回來', () => {
    pending[0].subject.error(new Error('boom'));
    fixture.detectChanges();
    const callsBefore = schoolsServiceMock.list.mock.calls.length;

    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('app-load-failed button')!
      .click();
    fixture.detectChanges();

    expect(schoolsServiceMock.list.mock.calls.length).toBe(callsBefore + 1);
    pending[pending.length - 1].subject.next(res(['大安高工']));
    fixture.detectChanges();

    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('載入失敗');
  });

  const type = (text: string) =>
    (component as unknown as { onSearch: (v: string) => void }).onSearch(text);

  /**
   * **把所有取數收進同一條 `switchMap` 會帶來一個新的失效模式：
   * 內層一 error，外層管線就終止 —— 之後這一頁永遠不會再載入任何東西。**
   *
   * 修改前每次取數是各自獨立的訂閱，錯一次只影響那一次；改成單一管線之後，
   * **一次網路錯誤會把搜尋框變成死的**，而畫面上只有一則 toast，
   * 看起來像「這次失敗了」而不是「這一頁壞了」。
   *
   * 這條釘住「錯過一次之後還能再查」。**沒有它，下一個重構的人會把
   * `catchError` 拿掉，而那個缺陷安靜到沒有人會回報。**
   */
  it('一次請求失敗之後，後續的搜尋仍然會送出（管線沒有被 error 終止）', () => {
    schoolsServiceMock.list.mockClear();
    pending.length = 0;

    type('建國');
    vi.advanceTimersByTime(300);
    expect(schoolsServiceMock.list).toHaveBeenCalledTimes(1);

    pending[0].subject.error(new Error('boom'));

    type('北一女');
    vi.advanceTimersByTime(300);

    expect(schoolsServiceMock.list).toHaveBeenCalledTimes(2);

    pending[1].subject.next(res(['北一女中']));
    pending[1].subject.complete();

    const names = (component as unknown as { schools: () => Array<{ name: string }> })
      .schools()
      .map((s) => s.name);
    expect(names).toEqual(['北一女中']);
  });

  /** 對照組：同樣的字不重複送（否則上面那條在「每次都送」的實作下也會過） */
  it('同樣的關鍵字不重複送出請求', () => {
    schoolsServiceMock.list.mockClear();
    pending.length = 0;

    type('建國');
    vi.advanceTimersByTime(300);
    type('建國');
    vi.advanceTimersByTime(300);

    expect(schoolsServiceMock.list).toHaveBeenCalledTimes(1);
  });

  /**
   * #728：這一頁是 `/admin/settings` tab 殼底下的四個 tab 之一，
   * 而**殼自己已經畫了 `<h1>系統設定</h1>` + tab 列**。
   *
   * 這一頁原本用 `<app-page-breadcrumb [items]="[{系統設定},{學校管理}]" />` 當頁首，
   * 於是切到「學校」時畫面由上而下是：
   *
   * ```
   * 系統設定            ← 殼的 h1
   * [分校][學校][科目][一般]
   * 系統設定 › 學校管理  ← 只有這一頁才有的麵包屑
   * ```
   *
   * **「系統設定」出現兩次**，而切到別的 tab 那條麵包屑又不見了。
   * 另外三個 tab 都是純標題（分校管理／科目管理／一般設定），沒有麵包屑。
   *
   * 成因推測：四頁**先各自存在、後來才被收進 tab 殼**
   * （`app.routes.ts` 留著四個舊網址的 redirect 可以佐證）。
   * 麵包屑在舊結構下是合理的，殼加上去之後它就變成重複的那一份。
   */
  describe('#728 tab 內不該有自己的麵包屑', () => {
    it('不再渲染麵包屑', () => {
      expect(fixture.nativeElement.querySelector('app-page-breadcrumb')).toBeNull();
    });

    it('頁面自己不再出現「系統設定」—— 那是殼的標題', () => {
      expect(fixture.nativeElement.textContent).not.toContain('系統設定');
    });

    // #1314 SE4（A6）：殼擁有標題與分頁，分頁內容不再放自己的標題（同分校分頁 #1755 之後的做法）
    it('分頁內不再有自己的標題 —— 標題交給殼', () => {
      expect(fixture.nativeElement.querySelector('h1, h2')).toBeNull();
    });

    /**
     * **反向對照**：標題不能是 `<h1>`。
     *
     * 殼已經擁有這個頁面的 `<h1>`（`系統設定`），tab 內容再放一個就是**兩個 h1**。
     * issue 原本建議「改成跟另外三頁一致的 `<h1>學校管理</h1>`」——
     * 而另外三頁裡，`分校` 與 `科目` 用 `<h1>`（**它們才是錯的那一邊**），
     * `一般` 用 `<h2>`（**對的那一邊**）。這裡照 `一般`。
     *
     * 樣式上四者完全相同（`--text-2xl` / bold / `--zinc-900`），
     * **所以這個選擇不會讓畫面長得不一樣**，只是不再多一個 h1。
     */
    it('標題不是 h1 —— 殼已經擁有頁面的 h1', () => {
      expect(fixture.nativeElement.querySelector('h1')).toBeNull();
    });
  });

  describe('#752 刪除確認框的按鈕要是中文', () => {
    /** 共用 ConfirmDialog 沒給文字時是「取消／確認」；這裡驗刪除這一處給的是「刪除」 */
    const zeroStudentSchool = {
      id: 'school-0',
      name: '示範可刪除國中',
      shortName: null,
      isActive: true,
      studentCount: 0,
    };

    it('開 ConfirmDialog：標題「確認刪除」、按鈕「刪除／取消」；✕ 關掉不刪', () => {
      const { spy, arg } = stubConfirm(fixture);

      (component as unknown as { onDelete: (s: unknown) => void }).onDelete(zeroStudentSchool);

      expect(spy).toHaveBeenCalledTimes(1);
      expect(arg()).toMatchObject({ header: '確認刪除', acceptLabel: '刪除', rejectLabel: '取消' });
      expect(schoolsServiceMock.delete).not.toHaveBeenCalled();
    });

    // #1314 SE4（A6）：有學生時跳說明＋「改成停用」，不是只出 toast；永遠不打刪除 API
    it('學生數 > 0 → 說明框給「改成停用」，按下去 PUT isActive=false，不刪', () => {
      const { arg } = stubConfirm(fixture, true);
      schoolsServiceMock.update.mockReturnValueOnce(of({ success: true }));

      (component as unknown as { onDelete: (s: unknown) => void }).onDelete({
        ...zeroStudentSchool,
        shortName: '示範國中',
        studentCount: 2,
      });

      expect(arg().header).toBe('「示範國中」不能刪除');
      expect(arg().message).toContain('還有 2 位學生');
      expect(arg().acceptLabel).toBe('改成停用');
      expect(schoolsServiceMock.update).toHaveBeenCalledWith('school-0', { isActive: false });
      expect(schoolsServiceMock.delete).not.toHaveBeenCalled();
    });

    it('已停用又有學生 → 說明框不再給停用動作', () => {
      const { arg } = stubConfirm(fixture, true);

      (component as unknown as { onDelete: (s: unknown) => void }).onDelete({
        ...zeroStudentSchool,
        isActive: false,
        studentCount: 2,
      });

      expect(arg().acceptLabel).toBe('它已經停用了');
      expect(schoolsServiceMock.update).not.toHaveBeenCalled();
    });
  });

  // #1641 5b：p-table 改成原生表格＋@for，每一列有穩定身分才能各自淡入淡出
  describe('列表與悲觀刪除（#1641 5b）', () => {
    const rowIds = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>('.vt-row'),
      ).map((tr) => tr.style.getPropertyValue('view-transition-name'));
    const loaded = () => {
      pending[0]!.subject.next(res(['甲國中', '乙國中']));
      fixture.detectChanges();
    };
    const deleteSecond = () => {
      stubConfirm(fixture, true);
      (component as unknown as { onDelete: (s: unknown) => void }).onDelete({
        id: 'school-1',
        name: '乙國中',
        studentCount: 0,
      });
      fixture.detectChanges();
    };

    it('每一列帶 vt-row 與以 id 為名的 view-transition-name', () => {
      loaded();
      expect(rowIds()).toEqual(['school-school-0', 'school-school-1']);
    });

    it('#1160：每一列有行事曆入口，連到 schools/:id/calendar', () => {
      loaded();
      const links = [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLAnchorElement>(
          '[data-part=school-calendar-link]',
        ),
      ];
      expect(links.map((a) => a.getAttribute('href'))).toEqual([
        '/school-0/calendar',
        '/school-1/calendar',
      ]);
    });

    it('刪除成功才拿掉那一列', () => {
      loaded();
      schoolsServiceMock.delete.mockReturnValueOnce(of(undefined));
      deleteSecond();
      expect(rowIds()).toEqual(['school-school-0']);
    });

    it('刪除失敗：那一列一直都在，並跳錯誤 toast', () => {
      loaded();
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      schoolsServiceMock.delete.mockReturnValueOnce(
        throwError(() => ({ error: { error: '這間學校還有學校考試', code: 'CONSTRAINT' } })),
      );
      deleteSecond();
      expect(rowIds()).toEqual(['school-school-0', 'school-school-1']);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });
  });

  // #1314 SE4（A6）：依學制分章，國小 → 國中 → 高中 → 未分類（null），空章不畫
  describe('依學制分章', () => {
    const chapterLabels = () =>
      Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll<HTMLElement>(
          '[data-part="school-chapter"]',
        ),
      ).map((el) => el.getAttribute('aria-label'));

    it('照學制順序分章、未分類放最後；空的學制不出章', () => {
      pending[0]!.subject.next({
        data: [
          {
            id: 'a',
            name: '某某高中',
            shortName: null,
            level: 'senior',
            isActive: true,
            studentCount: 0,
          },
          {
            id: 'b',
            name: '沒填學制',
            shortName: null,
            level: null,
            isActive: true,
            studentCount: 0,
          },
          {
            id: 'c',
            name: '明湖國小',
            shortName: null,
            level: 'elementary',
            isActive: true,
            studentCount: 0,
          },
        ],
        meta: { total: 3 },
      } as unknown as SchoolListResponse);
      fixture.detectChanges();
      expect(chapterLabels()).toEqual(['國小', '高中', '未分類']);
    });

    it('章頭寫這一章幾所', () => {
      pending[0]!.subject.next({
        data: [
          {
            id: 'a',
            name: '甲國中',
            shortName: null,
            level: 'junior',
            isActive: true,
            studentCount: 0,
          },
          {
            id: 'b',
            name: '乙國中',
            shortName: null,
            level: 'junior',
            isActive: false,
            studentCount: 2,
          },
        ],
        meta: { total: 2 },
      } as unknown as SchoolListResponse);
      fixture.detectChanges();
      const chap = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-part="school-chapter"]',
      )!;
      expect(chap.textContent?.replace(/\s+/g, '')).toContain('國中2所');
      // 統計句：N 所 · M 所停用
      expect((fixture.nativeElement as HTMLElement).textContent?.replace(/\s+/g, '')).toContain(
        '2所·1所停用',
      );
    });
  });

  // 審核席 #1816 二讀存活的突變（H1、H9、H10、H12、H14）
  describe('審核席補強', () => {
    const school = (over: Record<string, unknown>) => ({
      id: 'school-0',
      name: '示範國中',
      shortName: null,
      level: 'junior',
      isActive: true,
      studentCount: 2,
      ...over,
    });

    it('H1：分章完整順序 國小 → 國中 → 高中 → 未分類', () => {
      pending[0]!.subject.next({
        data: [
          school({ id: 'u', level: null }),
          school({ id: 's', level: 'senior' }),
          school({ id: 'j', level: 'junior' }),
          school({ id: 'e', level: 'elementary' }),
        ],
        meta: { total: 4 },
      } as unknown as SchoolListResponse);
      fixture.detectChanges();
      const labels = Array.from(
        (fixture.nativeElement as HTMLElement).querySelectorAll('[data-part="school-chapter"]'),
      ).map((el) => el.getAttribute('aria-label'));
      expect(labels).toEqual(['國小', '國中', '高中', '未分類']);
    });

    const confirmAccept = () => stubConfirm(fixture, true);

    it('H9：停用成功 → 重抓列表（列上的「已停用」才會出現）', () => {
      confirmAccept();
      schoolsServiceMock.update.mockReturnValueOnce(of({ success: true }));
      const before = schoolsServiceMock.list.mock.calls.length;
      (component as unknown as { onDelete: (s: unknown) => void }).onDelete(school({}));
      expect(schoolsServiceMock.list.mock.calls.length).toBe(before + 1);
    });

    it('H10：停用失敗 → 錯誤 toast「停用失敗」，不重抓', () => {
      confirmAccept();
      const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
      schoolsServiceMock.update.mockReturnValueOnce(
        throwError(() => ({ error: { error: '伺服器錯誤' } })),
      );
      const before = schoolsServiceMock.list.mock.calls.length;
      (component as unknown as { onDelete: (s: unknown) => void }).onDelete(school({}));
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error', summary: '停用失敗' }),
      );
      expect(schoolsServiceMock.list.mock.calls.length).toBe(before);
    });

    it('H14：已停用又有學生 → 說明框只有一顆鈕（不顯示「取消」）', () => {
      const { spy, arg } = stubConfirm(fixture);
      (component as unknown as { onDelete: (s: unknown) => void }).onDelete(
        school({ isActive: false }),
      );
      expect(arg().rejectVisible).toBe(false);
      spy.mockClear();
      (component as unknown as { onDelete: (s: unknown) => void }).onDelete(school({}));
      expect(arg().rejectVisible).toBe(true);
    });

    it('H12：清除搜尋 → 重抓時不帶關鍵字（框是空的、結果也不能是篩過的）', () => {
      const page = component as unknown as {
        onSearch: (v: string) => void;
        clearSearch: () => void;
      };
      page.onSearch('建國');
      vi.advanceTimersByTime(300);
      expect(pending[pending.length - 1]!.search).toBe('建國');
      page.clearSearch();
      expect(pending[pending.length - 1]!.search).toBeUndefined();
    });
  });

  // #3204 手機減法：手機沒有貼底欄，動作收進 ⋯；桌機照舊
  describe('手機減法（#3204）', () => {
    it('手機沒有底部主動作，⋯ 裡是新增學校；桌機照舊', () => {
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('.page-actions__dock')).toBeNull();
      const more = root.querySelector('[data-testid="schools-page-menu-mobile"]')!;
      expect(more.classList).toContain('min-[640.02px]:hidden');
      expect(more.querySelector('button')!.getAttribute('aria-label')).toBe('更多動作');
      const items = component['mobileMenuItems'] as { label: string }[];
      expect(items.map((i) => i.label)).toEqual(['新增學校']);
      expect(root.querySelector('.page-actions__header-primary')?.textContent).toContain(
        '新增學校',
      );
    });

    it('手機列上編輯、刪除收進每列一顆 ⋯', () => {
      component['schools'].set([
        { id: 's1', name: '明湖國小', shortName: '明湖', level: 'elementary', isActive: true },
      ] as never);
      component['loading'].set(false);
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      for (const label of ['編輯 明湖', '刪除 明湖']) {
        expect(root.querySelector(`[aria-label="${label}"]`)!.classList).toContain(
          'max-[640.02px]:hidden',
        );
      }
      const more = root.querySelector<HTMLButtonElement>('[data-part="school-row-menu"]')!;
      expect(more.getAttribute('aria-label')).toBe('明湖 的更多動作');
      expect(more.classList).toContain('min-[640.02px]:hidden');
      more.click();
      expect(component['rowMenuItems']().map((i) => i.label)).toEqual(['編輯', '刪除']);
    });

    /** 點開著的選單裡那一項（選單掛在 body 的 overlay） */
    const pick = (label: string) => {
      fixture.detectChanges();
      const item = [...document.querySelectorAll<HTMLElement>('.popup-menu__item')].find(
        (el) => el.textContent?.trim() === label,
      );
      item!.click();
    };
    const editingOf = (spy: ReturnType<typeof stubConfirm>['spy']) =>
      (spy.mock.calls[0]![1] as { data: { editing: { id: string } | null } }).data.editing;

    it('⋯ 的「新增學校」按下去開空白的新增對話框', () => {
      const { spy } = stubConfirm(fixture);
      (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>('[data-testid="schools-page-menu-mobile"] button')!
        .click();
      pick('新增學校');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).toBe(SchoolFormDialogComponent);
      expect(editingOf(spy)).toBeNull();
    });

    it('第二列 ⋯ 的「編輯」開的是第二列那間，不是第一列', () => {
      pending[0]!.subject.next(res(['甲國中', '乙國中']));
      fixture.detectChanges();
      const { spy } = stubConfirm(fixture);
      (fixture.nativeElement as HTMLElement)
        .querySelectorAll<HTMLButtonElement>('[data-part="school-row-menu"]')[1]!
        .click();
      pick('編輯');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![0]).toBe(SchoolFormDialogComponent);
      expect(editingOf(spy)!.id).toBe('school-1');
    });
  });
});
