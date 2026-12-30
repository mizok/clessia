import { ComponentFixture, TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { convertToParamMap, provideRouter, Router, type ParamMap } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { Subject, of, throwError } from 'rxjs';
import { afterEach, beforeEach as viBeforeEach, vi } from 'vitest';

import { ListReturnService } from '@core/list-return.service';
import { ParentsService, type ParentListResponse } from '@core/parents.service';
import { AuthService } from '@core/auth.service';

import { signal, type WritableSignal } from '@angular/core';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import { ParentDetailDialogComponent } from './parent-detail-dialog/parent-detail-dialog.component';
import { ParentsPage } from './parents.page';

/** 分校 chip 的選項（授權過的分校） */
const campusList = signal([
  { id: 'campus-1', name: '東區分校' },
  { id: 'campus-2', name: '西區分校' },
]);

describe('ParentsPage', () => {
  let component: ParentsPage;
  let fixture: ComponentFixture<ParentsPage>;

  // `studentNames` / `studentCount` 不能省 —— 模板讀它們，少了會在測試輸出裡噴
  // TypeError 而**不讓任何一條測試紅**（students.page.spec 記過同一個坑）。
  const res = (names: string[]): ParentListResponse =>
    ({
      data: names.map((name, i) => ({
        id: `p${i}`,
        name,
        phone: null,
        email: null,
        status: 'active',
        studentCount: 0,
        studentNames: [],
      })),
      meta: { total: names.length, page: 1, pageSize: 20, totalPages: 1 },
      summary: {
        total: names.length,
        activeCount: names.length,
        inactiveCount: 0,
        archivedCount: 0,
      },
    }) as unknown as ParentListResponse;

  /** 每次呼叫都記下 search 參數，並回一個我們自己控制何時完成的 Subject */
  const pending: Array<{ search: string | undefined; subject: Subject<ParentListResponse> }> = [];
  let permissions = ['manage_students'];
  const authMock = {
    user: () => ({ id: 'me' }),
    refreshRoles: vi.fn(async () => true),
    hasPermission: (p: string) => permissions.includes(p),
  };
  const parentsServiceMock = {
    list: vi.fn((params: { search?: string }) => {
      const subject = new Subject<ParentListResponse>();
      pending.push({ search: params.search, subject });
      return subject.asObservable();
    }),
    get: vi.fn((id: string) => of({ data: { id, name: '王媽媽' } })),
    createLoginLink: vi.fn(() => of({ url: 'https://x', expiresInSeconds: 1 })),
  };

  viBeforeEach(() => {
    // 這個 app 是 zoneless（Angular 21 + signals），沒有 `fakeAsync` ——
    // 時間用 vitest 的假計時器控制。`debounceTime` 走 asyncScheduler 的 setTimeout。
    vi.useFakeTimers();
  });

  afterEach(() => {
    authMock.refreshRoles.mockClear();
    permissions = ['manage_students'];
    vi.useRealTimers();
  });

  beforeEach(async () => {
    pending.length = 0;
    parentsServiceMock.list.mockClear();
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
    campusList.set([
      { id: 'campus-1', name: '東區分校' },
      { id: 'campus-2', name: '西區分校' },
    ]);

    await TestBed.configureTestingModule({
      imports: [ParentsPage],
      providers: [
        provideRouter([]),
        // 這支 spec 原本**沒有任何 service mock**，於是元件打真的 HTTP。
        { provide: ParentsService, useValue: parentsServiceMock },
        {
          provide: ReferenceDataService,
          useValue: { loadCampuses: vi.fn(), campuses: campusList },
        },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DialogService, useValue: { open: vi.fn(() => ({ onClose: of(null) })) } },
        { provide: AuthService, useValue: authMock },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ParentsPage);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('page', {
      label: 'Test',
      relativePath: '',
      absolutePath: '',
      role: undefined,
      icon: '',
      showInMenu: true,
    });
    fixture.detectChanges();
  });

  const READY = [
    ['loading', false],
    ['loadFailed', false],
  ] as const;
  // #3551：按返回回到名單，資料畫好才捲回離開時的位置
  it.each([
    ['loading', true],
    ['loadFailed', true],
  ] as const)('接回原位：%s 是 %s 時還不捲，等它好了才捲', (flag, notReady) => {
    const page = component as unknown as Record<string, WritableSignal<boolean>>;
    for (const [name, value] of READY) page[name].set(value);
    page[flag].set(notReady);
    const lists = TestBed.inject(ListReturnService);
    lists.apply(document.createElement('main'), 400);
    fixture.detectChanges();
    expect(lists.pending()).not.toBeNull();
    page[flag].set(!notReady);
    fixture.detectChanges();
    expect(lists.pending()).toBeNull();
  });

  // #2920：人員那邊的「也是家長」連過來帶 ?open=<id>：直接打開那一位的詳情，打開後把參數拿掉
  it('?open=：查那一位、打開他的詳情（標題是家長名），網址拿掉 open；查不到只停在列表', () => {
    const nav = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    const page = component as unknown as {
      dialogService: { open: ReturnType<typeof vi.fn> };
      route: { snapshot: { queryParamMap: ParamMap } };
      openFromLink: () => void;
    };
    const open = vi.spyOn(page.dialogService, 'open').mockReturnValue(null as never);
    page.route = { snapshot: { queryParamMap: convertToParamMap({ open: 'parent-9' }) } };
    page.openFromLink();
    expect(parentsServiceMock.get).toHaveBeenCalledWith('parent-9');
    expect(nav).toHaveBeenCalledWith([], { queryParams: { open: null }, replaceUrl: true });
    expect(open).toHaveBeenCalledWith(
      ParentDetailDialogComponent,
      expect.objectContaining({ header: '王媽媽', data: { parentId: 'parent-9' } }),
    );

    open.mockClear();
    parentsServiceMock.get.mockReturnValueOnce(throwError(() => new Error('404')) as never);
    page.route = { snapshot: { queryParamMap: convertToParamMap({ open: 'gone' }) } };
    page.openFromLink();
    expect(open).not.toHaveBeenCalled();
  });

  it('should create', () => {
    expect(component).toBeTruthy();
  });

  // #2924 A4：新增、匯入家長的 API 要 manage_students；沒有就不畫那兩顆（不讓人選完檔才 403）
  // #3108 計畫席 12-18：匯入收進頁面「⋯」，跟學生頁同一個位置
  it('工具列：有 manage_students 才有「新增家長」與「⋯」；只有 basic_operations 都沒有', () => {
    const labels = (f: typeof fixture) =>
      Array.from((f.nativeElement as HTMLElement).querySelectorAll('button')).map((b) =>
        b.textContent!.replace(/\s+/g, ''),
      );
    const menu = (f: typeof fixture) =>
      (f.nativeElement as HTMLElement).querySelector('[data-testid="parents-page-menu"]');
    expect(labels(fixture)).toContain('新增家長');
    expect(labels(fixture)).not.toContain('匯入學生與家長');
    expect(menu(fixture)).not.toBeNull();
    permissions = ['basic_operations'];
    const other = TestBed.createComponent(ParentsPage);
    other.componentRef.setInput('page', {
      label: 'Test',
      relativePath: '',
      absolutePath: '',
      role: undefined,
      icon: '',
      showInMenu: true,
    });
    other.detectChanges();
    expect(labels(other)).not.toContain('新增家長');
    expect(menu(other)).toBeNull();
    expect(
      (other.nativeElement as HTMLElement).querySelector(
        '[data-testid="parents-page-menu-mobile"]',
      ),
    ).toBeNull();
  });

  const type = (text: string) =>
    (component as unknown as { onSearchChange: (v: string) => void }).onSearchChange(text);
  const shownNames = () =>
    (component as unknown as { parents: () => Array<{ name: string }> })
      .parents()
      .map((p) => p.name);

  it('連續打字只送出一次請求（最後那個字）', () => {
    parentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳');
    type('陳小');
    type('陳小華');
    vi.advanceTimersByTime(300);

    expect(parentsServiceMock.list).toHaveBeenCalledTimes(1);
    expect(pending.at(-1)?.search).toBe('陳小華');
  });

  /**
   * #661：這一頁原本就有 `debounceTime` + `distinctUntilChanged`，**所以它看起來是
   * 修好的** —— 而 `debounce` 只解一半。打字間隔超過 300ms 的人仍然會送出多支請求，
   * 回來的順序不保證，先發的後到就蓋掉畫面。
   *
   * 這條**故意讓兩支請求都真的送出**（中間 tick 過 debounce），然後讓**先發的後回**。
   * 有 `switchMap` 的話先發的那支已經被取消，它的結果不該出現在畫面上。
   *
   * ⚠️ **這個時序實機演不到** —— 本機 API 太快，兩支照順序回來，
   * 修好前與修好後的畫面結果一模一樣（#661 的驗收條件因此改看送出的請求數）。
   */
  it('先發的請求後回時不會蓋掉畫面（switchMap 取消）', () => {
    parentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳');
    vi.advanceTimersByTime(300);
    type('陳小華');
    vi.advanceTimersByTime(300);

    expect(parentsServiceMock.list).toHaveBeenCalledTimes(2);

    // 後發的先回 —— 畫面應該是「陳小華」的結果
    pending[1].subject.next(res(['陳小華']));
    pending[1].subject.complete();

    // 先發的那支現在才回。它已經被取消，這一筆不該被採用。
    pending[0].subject.next(res(['陳一', '陳二', '陳三']));
    pending[0].subject.complete();

    expect(shownNames()).toEqual(['陳小華']);
  });

  /** 對照組：同樣的字不重複送（否則上面兩條在「每次都送」的實作下也會過） */
  it('同樣的關鍵字不重複送出請求', () => {
    parentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳小華');
    vi.advanceTimersByTime(300);
    type('陳小華');
    vi.advanceTimersByTime(300);

    expect(parentsServiceMock.list).toHaveBeenCalledTimes(1);
  });

  /**
   * **把所有取數收進同一條 `switchMap` 會帶來一個新的失效模式：
   * 內層一 error，外層管線就終止 —— 之後這一頁永遠不會再載入任何東西。**
   *
   * 修改前每次取數是各自獨立的訂閱，錯一次只影響那一次；改成單一管線之後，
   * **一次網路錯誤會把搜尋框變成死的**，而畫面上只有一則 toast，
   * 看起來像「這次失敗了」而不是「這一頁壞了」。
   *
   * 這條釘住「錯過一次之後還能再查」。
   */
  it('一次請求失敗之後，後續的搜尋仍然會送出（管線沒有被 error 終止）', () => {
    parentsServiceMock.list.mockClear();
    pending.length = 0;

    type('陳');
    vi.advanceTimersByTime(300);
    expect(parentsServiceMock.list).toHaveBeenCalledTimes(1);

    pending[0].subject.error(new Error('boom'));

    type('林');
    vi.advanceTimersByTime(300);

    expect(parentsServiceMock.list).toHaveBeenCalledTimes(2);

    pending[1].subject.next(res(['林大明']));
    pending[1].subject.complete();
    expect(shownNames()).toEqual(['林大明']);
  });

  /**
   * **#788：取數失敗時畫面不能渲染成「尚未有資料」。**
   * 斷言**畫面主體**而不是某個 signal —— 使用者看到的是畫面。
   */
  it('搜尋沒有結果 → 搜尋無結果的圖（#2701 h1）', () => {
    type('不存在的人');
    vi.advanceTimersByTime(300);
    pending.at(-1)?.subject.next(res([]));
    fixture.detectChanges();

    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-results-256.png');
  });

  // #2924 A4（#2935 二讀 E5／E6）：沒有家長的空狀態也一樣 —— 沒權限不出〔新增家長〕，說明也不叫人去點它
  it('空名單的空狀態：說明與上一步都有；有 manage_students 才有〔新增家長〕，說明不叫人點它', () => {
    const emptyState = (f: typeof fixture) => {
      pending.at(-1)!.subject.next(res([]));
      f.detectChanges();
      const el = (f.nativeElement as HTMLElement).querySelector('app-empty-state')!;
      return {
        title: el.textContent!,
        buttons: Array.from(el.querySelectorAll('button')).map((b) =>
          b.textContent!.replace(/\s+/g, ''),
        ),
        description: el.querySelector('.empty-state__description')?.textContent?.trim() ?? null,
        prev: el.querySelector('[data-testid="empty-prev"]')?.textContent?.trim() ?? null,
        prevHref: el.querySelector('[data-testid="empty-prev"]')?.getAttribute('href') ?? null,
        who: el.querySelector('[data-testid="empty-who"]')?.textContent?.trim() ?? null,
      };
    };
    const allowed = emptyState(fixture);
    expect(allowed.title).toContain('還沒有家長');
    expect(
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-people-256.png');
    expect(allowed.buttons).toContain('新增家長');
    // 空狀態的主鈕開的是同一個新增（同工具列）
    const openCreate = vi
      .spyOn(
        fixture.componentInstance as unknown as { openCreateDialog: () => void },
        'openCreateDialog',
      )
      .mockImplementation(() => {});
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('app-empty-state button')!
      .click();
    expect(openCreate).toHaveBeenCalledTimes(1);
    openCreate.mockRestore();
    // 三要素：為什麼空（說明不叫人點鈕，沒權限的人也看得懂）＋上一步
    expect(allowed.description).toBe('家長和孩子一起建：孩子報名到班上，家長才看得到課表與帳單。');
    expect(allowed.prev).toBe('上一步：學生');
    expect(allowed.prevHref).toBe('/admin/students');

    permissions = ['basic_operations'];
    const other = TestBed.createComponent(ParentsPage);
    other.componentRef.setInput('page', {
      label: 'Test',
      relativePath: '',
      absolutePath: '',
      role: undefined,
      icon: '',
      showInMenu: true,
    });
    other.detectChanges();
    const denied = emptyState(other);
    expect(denied.title).toContain('還沒有家長');
    expect(denied.buttons).not.toContain('新增家長');
    expect(denied.description).not.toContain('新增家長');
    // 沒權限：不放鈕，寫誰可以做（interaction-conventions 四-3）
    expect(denied.who).toContain('需要「學生管理」權限的管理員才能新增家長');
    expect(allowed.who).toBeNull();
  });

  it('取數失敗時渲染「載入失敗」而不是「還沒有家長」', () => {
    parentsServiceMock.list.mockReturnValueOnce(throwError(() => new Error('boom')));
    (component as unknown as { loadParents: () => void }).loadParents();
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';
    expect(text).toContain('載入失敗');
    expect(text).not.toContain('還沒有家長');
  });

  /**
   * #1007：同一頁其他操作都有 toast，只有編輯沒有；匯入要在成功當下就刷新列表。
   * 元件自己 `providers: [MessageService, DialogService]`，TestBed 那層的 mock 蓋不到 ——
   * 從元件的 injector 拿實際那一個來 spy。
   */
  describe('#1007', () => {
    const injected = <T>(token: new (...args: never[]) => T) =>
      fixture.debugElement.injector.get(token);

    // #1641 5b（使用者 10-16 裁定第 1 點）：封存是樂觀的 —— 按下就淡出；失敗要放回去並說明
    type Page = {
      parents: { set: (v: unknown[]) => void; (): { id: string }[] };
      changeStatus: (p: unknown, a: string, m: string) => void;
    };
    const page = () => component as unknown as Page;
    const ids = () =>
      page()
        .parents()
        .map((p) => p.id);

    it('封存失敗：那一列放回原位，並跳錯誤 toast（#1641 5b）', () => {
      const add = vi.spyOn(injected(MessageService), 'add');
      page().parents.set([
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ]);
      Object.assign(parentsServiceMock, {
        archive: vi.fn(() => throwError(() => new HttpErrorResponse({ status: 500 }))),
      });
      page().changeStatus({ id: 'b', name: '乙' }, 'archive', '已封存');
      expect(ids()).toEqual(['a', 'b']);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });

    it('封存成功：維持拿掉，背景重抓不變淡（#1641 5b）', () => {
      page().parents.set([
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ]);
      // 這支 spec 的列表請求由測試手動完成；先當作第一次已經載完
      (component as unknown as { loading: { set: (v: boolean) => void } }).loading.set(false);
      Object.assign(parentsServiceMock, { archive: vi.fn(() => of({})) });
      page().changeStatus({ id: 'b', name: '乙' }, 'archive', '已封存');
      expect(ids()).toEqual(['a']);
      expect((component as unknown as { loading: () => boolean }).loading()).toBe(false);
    });

    it('停用：等伺服器回來才動，不先拿掉（#1641 5b）', () => {
      page().parents.set([
        { id: 'a', name: '甲' },
        { id: 'b', name: '乙' },
      ]);
      Object.assign(parentsServiceMock, { deactivate: vi.fn(() => new Subject()) });
      page().changeStatus({ id: 'b', name: '乙' }, 'deactivate', '已停用');
      expect(ids()).toEqual(['a', 'b']);
    });

    // #3398（擁有者 R45）：停用／封存前提醒沒人收通知；只提醒，視窗照開
    describe('停用／封存前提醒沒人收通知（#3398）', () => {
      const askWith = (action: 'confirmDeactivate' | 'confirmArchive', check: unknown) => {
        const open = vi
          .spyOn(injected(DialogService), 'open')
          .mockReturnValue({ onClose: new Subject() } as never);
        const deactivateCheck = vi.fn(() => check);
        Object.assign(parentsServiceMock, { deactivateCheck });
        (component as unknown as Record<string, (p: unknown) => void>)[action]!({
          id: 'b',
          name: '乙',
        });
        expect(deactivateCheck).toHaveBeenCalledWith('b');
        expect(open).toHaveBeenCalledTimes(1);
        return (open.mock.calls[0]![1] as { data: { message: string } }).data.message;
      };

      it.each([
        ['confirmDeactivate', '停用後，小明、小華的停課、調課、繳費通知都沒有家長會收到。'],
        ['confirmArchive', '封存後，小明、小華的停課、調課、繳費通知都沒有家長會收到。'],
      ] as const)('%s：有孩子會沒人收，視窗列名字', (action, line) => {
        const message = askWith(action, of({ childrenWithoutReachableParent: ['小明', '小華'] }));
        expect(message).toContain('「乙」');
        expect(message).toContain(line);
      });

      it('都有別的家長會收：不多寫', () => {
        const message = askWith('confirmDeactivate', of({ childrenWithoutReachableParent: [] }));
        expect(message).toBe('確定要停用「乙」嗎？停用後該家長將無法登入系統。');
      });

      it('查失敗：視窗照開，寫沒查到', () => {
        const message = askWith(
          'confirmArchive',
          throwError(() => new Error('boom')),
        );
        expect(message).toContain('「乙」');
        expect(message).toContain('沒查到孩子有沒有其他家長會收通知，請先自己確認。');
      });
    });

    // #1314 PA8（A6 parents：停用可以復原）：停用的 toast 帶「復原」＝打啟用；封存、啟用不給
    it.each([
      ['deactivate', true],
      ['activate', false],
      ['archive', false],
    ])('%s 成功的 toast 帶復原：%s', (action, hasUndo) => {
      const add = vi.spyOn(injected(MessageService), 'add');
      Object.assign(parentsServiceMock, {
        [action]: vi.fn(() => of({})),
        activate: vi.fn(() => of({})),
      });
      page().changeStatus({ id: 'b', name: '乙' }, action, '已處理');
      const msg = add.mock.calls.at(-1)![0] as { data?: { undo?: () => void } };
      expect(typeof msg.data?.undo === 'function').toBe(hasUndo);
    });

    it('停用後按復原：打啟用並重抓；復原失敗才報錯', () => {
      const add = vi.spyOn(injected(MessageService), 'add');
      const activate = vi.fn(() => of({}));
      Object.assign(parentsServiceMock, { deactivate: vi.fn(() => of({})), activate });
      page().changeStatus({ id: 'b', name: '乙' }, 'deactivate', '已停用');
      const undo = (add.mock.calls.at(-1)![0] as { data: { undo: () => void } }).data.undo;
      const listCalls = parentsServiceMock.list.mock.calls.length;
      undo();
      expect(activate).toHaveBeenCalledWith('b');
      expect(parentsServiceMock.list.mock.calls.length).toBe(listCalls + 1);

      activate.mockReturnValueOnce(throwError(() => new Error('boom')) as never);
      undo();
      expect(add).toHaveBeenLastCalledWith(
        expect.objectContaining({ severity: 'error', summary: '復原失敗，請再試一次' }),
      );
    });

    it('編輯家長成功 → 成功 toast，並重抓列表', () => {
      vi.spyOn(injected(DialogService), 'open').mockReturnValue({
        onClose: of({ type: 'updated' }),
      } as never);
      const add = vi.spyOn(injected(MessageService), 'add');
      const listCalls = parentsServiceMock.list.mock.calls.length;

      (component as unknown as { openEditDialog: (p: unknown) => void }).openEditDialog({
        id: 'p1',
        name: '王媽媽',
      });

      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'success' }));
      expect(parentsServiceMock.list.mock.calls.length).toBe(listCalls + 1);
    });

    // #1844 二讀：設為家長的人已經有帳號，loginUrl 是 null —— 不能照新家長的路去開登入連結對話框
    it('新增時把教職員設為家長（linkedStaff）→ 成功 toast、重抓列表，不開登入連結對話框', () => {
      const open = vi.spyOn(injected(DialogService), 'open').mockReturnValue({
        onClose: of({
          type: 'created',
          data: { id: 'p9', name: '王老師' },
          loginUrl: null,
          linkedStaff: true,
        }),
      } as never);
      const add = vi.spyOn(injected(MessageService), 'add');
      const listCalls = parentsServiceMock.list.mock.calls.length;

      (component as unknown as { openCreateDialog: () => void }).openCreateDialog();

      expect(open).toHaveBeenCalledTimes(1); // 只有表單本身，沒有第二個（登入連結）對話框
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'success', summary: '已把 王老師 設為家長' }),
      );
      expect(parentsServiceMock.list.mock.calls.length).toBe(listCalls + 1);
      expect(authMock.refreshRoles).not.toHaveBeenCalled(); // 別人：我的身分不用重讀
    });

    // 12-05 擁有者實機：把自己設為家長後要重新整理才切得到家長 —— 設的是自己就當場重讀 /api/me
    it('把自己設為家長 → 重讀自己的身分、提示從帳戶選單切換', () => {
      vi.spyOn(injected(DialogService), 'open').mockReturnValue({
        onClose: of({
          type: 'created',
          data: { id: 'p9', name: '林主任', userId: 'me' },
          loginUrl: null,
          linkedStaff: true,
        }),
      } as never);
      const add = vi.spyOn(injected(MessageService), 'add');

      (component as unknown as { openCreateDialog: () => void }).openCreateDialog();

      expect(authMock.refreshRoles).toHaveBeenCalledTimes(1);
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '可以從右上角帳戶選單切到家長身分' }),
      );
    });

    it('#1006 產生登入連結失敗 → toast 依錯誤碼說明成因，不是一律「請稍後再試」', () => {
      parentsServiceMock.createLoginLink.mockReturnValueOnce(
        throwError(
          () => new HttpErrorResponse({ status: 422, error: { error: 'x', code: 'NO_EMAIL' } }),
        ),
      );
      const add = vi.spyOn(injected(MessageService), 'add');

      (component as unknown as { issueLoginLink: (p: unknown) => void }).issueLoginLink({
        id: 'p1',
        userId: 'u1',
        name: '王媽媽',
      });

      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'error', detail: expect.stringContaining('Email') }),
      );
    });

    it('#1008 列表預設不含封存；選了狀態就改用該狀態（含封存）', () => {
      const lastParams = () =>
        parentsServiceMock.list.mock.calls.at(-1)![0] as {
          status?: string;
          excludeArchived?: boolean;
        };
      vi.advanceTimersByTime(0);
      expect(lastParams()).toMatchObject({ status: undefined, excludeArchived: true });

      (component as unknown as { onStatusChange: (s: string | null) => void }).onStatusChange(
        'archived',
      );
      expect(lastParams()).toMatchObject({ status: 'archived', excludeArchived: false });
    });

    it('匯入對話框拿到 onImported，呼叫它就重抓列表（不靠關閉時回傳的值）', () => {
      const open = vi.spyOn(injected(DialogService), 'open').mockReturnValue(null as never);
      (component as unknown as { openImportDialog: () => void }).openImportDialog();
      const config = open.mock.calls.at(-1)![1] as { data: { onImported: () => void } };
      const listCalls = parentsServiceMock.list.mock.calls.length;

      config.data.onImported();

      expect(parentsServiceMock.list.mock.calls.length).toBe(listCalls + 1);
    });

    // #2849：匯入結果頁每位家長一列 —— 點名字開詳情、〔登入連結〕直接產生（不用回列表一個個找）
    describe('匯入結果頁的家長列（#2849）', () => {
      type ImportData = {
        openParent: (p: { id: string; name: string }) => void;
        issueLoginLink: (p: { id: string; name: string }) => void;
      };
      const importData = (open: ReturnType<typeof vi.spyOn>) => {
        (component as unknown as { openImportDialog: () => void }).openImportDialog();
        return (open.mock.calls.at(-1)![1] as { data: ImportData }).data;
      };

      it('點名字 → 開那位家長的詳情', () => {
        const open = vi.spyOn(injected(DialogService), 'open').mockReturnValue(null as never);
        const data = importData(open);
        open.mockClear();

        data.openParent({ id: 'p9', name: '李大華' });

        expect(open).toHaveBeenCalledTimes(1);
        expect(open.mock.calls[0]![1]).toMatchObject({
          header: '李大華',
          data: { parentId: 'p9' },
        });
      });

      it('〔登入連結〕→ 讀那位家長拿帳號，產生連結並打開 QR／連結', () => {
        const open = vi.spyOn(injected(DialogService), 'open').mockReturnValue(null as never);
        const data = importData(open);
        open.mockClear();
        parentsServiceMock.get.mockReturnValueOnce(
          of({ data: { id: 'p9', name: '李大華', userId: 'u9' } }) as never,
        );
        parentsServiceMock.createLoginLink.mockClear();

        data.issueLoginLink({ id: 'p9', name: '李大華' });

        expect(parentsServiceMock.get).toHaveBeenCalledWith('p9');
        expect(parentsServiceMock.createLoginLink).toHaveBeenCalledWith('u9');
        expect(open.mock.calls.at(-1)![1]).toMatchObject({
          data: { loginUrl: 'https://x', personName: '李大華' },
        });
      });
    });
  });
  describe('#1314 PA1／PA2 分章與識別帳號', () => {
    const mixed = (): ParentListResponse =>
      ({
        data: [
          {
            id: 'a1',
            name: '王媽媽',
            phone: '0912000111',
            email: 'wang@example.com',
            status: 'active',
            studentCount: 2,
            studentNames: ['小明', '小華'],
            students: [
              { id: 's1', name: '小明', grade: 'P5' },
              { id: 's2', name: '小華', grade: null },
            ],
          },
          {
            id: 'a2',
            name: '李媽媽',
            phone: '0922333444',
            email: null,
            status: 'active',
            studentCount: 0,
            studentNames: [],
            students: [],
          },
          {
            id: 'i1',
            name: '陳爸爸',
            phone: null,
            email: null,
            status: 'inactive',
            studentCount: 1,
            studentNames: ['小美'],
          },
        ],
        meta: { total: 3, page: 1, pageSize: 20, totalPages: 1 },
        summary: { total: 9, activeCount: 6, inactiveCount: 3, archivedCount: 0 },
      }) as unknown as ParentListResponse;

    const load = () => {
      pending[0].subject.next(mixed());
      pending[0].subject.complete();
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    };

    it('依狀態分章：每章一個章頭，章名旁是 summary 的全量人數', () => {
      const heads = [...load().querySelectorAll('section[data-chapter] > app-chapter-head')].map(
        (e) => (e.textContent ?? '').replace(/\s+/g, ' ').trim(),
      );
      expect(heads).toEqual(['啟用中 6 位', '停用 3 位']);
    });

    // A6 parents.html:167-169：停用／封存的家長名字變淡（600→500、zinc-600），名字旁加狀態小標
    it('停用的家長：名字變淡、旁邊有「停用」小標；啟用中的沒有', () => {
      const host = load();
      const nameOf = (id: string) =>
        host.querySelector(`[data-parent="${id}"] [data-part="name"]`) as HTMLElement;
      const quiet = nameOf('i1');
      expect(quiet.classList).toContain('font-medium');
      expect(quiet.classList).toContain('text-zinc-600');
      expect(quiet.querySelector('[data-part="status-flag"]')?.textContent?.trim()).toBe('停用');
      // #3653：放不下時小標換到姓名下面，不壓姓名
      expect(quiet.classList).toContain('flex-wrap');
      expect(quiet.querySelector('span.wrap-anywhere')).not.toBeNull();

      const active = nameOf('a1');
      expect(active.classList).toContain('font-semibold');
      expect(active.querySelector('[data-part="status-flag"]')).toBeNull();
    });

    // #3049 二讀 P7：封存不是啟用／停用，維持「已封存」文字標，不用 pill
    it('封存的家長：寫「已封存」，沒有狀態 pill', () => {
      const base = mixed();
      pending[0].subject.next({
        ...base,
        data: [...base.data, { ...base.data[0], id: 'z1', name: '林媽媽', status: 'archived' }],
      } as unknown as ParentListResponse);
      pending[0].subject.complete();
      fixture.detectChanges();
      const row = (fixture.nativeElement as HTMLElement).querySelector('[data-parent="z1"]')!;
      expect(row.querySelector('[data-part="status-flag"]')?.textContent?.trim()).toBe('已封存');
      expect(row.querySelector('app-status-pill')).toBeNull();
    });

    it('搜尋中章名不帶人數（summary 不受搜尋影響），改顯示 meta.total', () => {
      type('王');
      vi.advanceTimersByTime(300);
      pending.at(-1)!.subject.next(mixed());
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const heads = [...el.querySelectorAll('section[data-chapter] > app-chapter-head')].map((e) =>
        (e.textContent ?? '').replace(/\s+/g, ' ').trim(),
      );
      expect(heads).toEqual(['啟用中', '停用']);
      expect(el.textContent).toMatch(/顯示\s*3\s*位/);
    });

    it('桌機 Email 優先、沒有才用手機；兩者都沒有顯示破折號', () => {
      const el = load();
      const desk = [...el.querySelectorAll('[data-testid="parent-ident"]')].map((n) =>
        n.textContent?.trim(),
      );
      expect(desk).toContain('wang@example.com');
      expect(desk).not.toContain('0912000111');
      expect(desk).toContain('0922333444');
      // 桌機那份只在 wide 以上看得到
      el.querySelectorAll('[data-testid="parent-ident"]').forEach((n) =>
        expect(n.classList).toContain('max-wide:hidden'),
      );
    });

    it('手機：列上換成手機號碼＋撥號鈕（#3155）；沒有手機才退回 Email', () => {
      const el = load();
      const mobile = [...el.querySelectorAll('[data-testid="parent-ident-mobile"]')];
      expect(mobile.map((n) => n.textContent?.trim())).toContain('0912000111');
      expect(mobile.map((n) => n.textContent?.trim())).not.toContain('wang@example.com');
      mobile.forEach((n) => expect(n.classList).toContain('wide:hidden'));
      const calls = [...el.querySelectorAll<HTMLAnchorElement>('[data-testid="parent-call"]')];
      expect(calls.map((a) => a.getAttribute('href'))).toContain('tel:0912000111');
      calls.forEach((a) => expect(a.classList).toContain('wide:hidden'));
      // 新增家長手機沒有底部欄（收進 ⋯），桌機標頭照有
      expect(el.querySelector('.page-actions__dock')).toBeNull();
      expect(el.querySelector('.page-actions__header-primary')?.textContent).toContain('新增家長');
    });

    it('「還沒登入過」：只對 hasLoggedIn=false 且啟用中的家長；登入過、沒帶欄位、停用的都沒有', () => {
      const data = [
        { ...mixed().data[0], id: 'n1', name: '甲', hasLoggedIn: false },
        { ...mixed().data[0], id: 'n2', name: '乙', hasLoggedIn: true },
        { ...mixed().data[0], id: 'n3', name: '丙' },
        { ...mixed().data[0], id: 'n4', name: '丁', hasLoggedIn: false, status: 'inactive' },
      ];
      pending[0].subject.next({ ...mixed(), data } as unknown as ParentListResponse);
      pending[0].subject.complete();
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const pillOf = (name: string) =>
        [...el.querySelectorAll('li')]
          .find((li) => li.querySelector(`button[aria-label="${name} 的詳情"]`))
          ?.textContent?.includes('還沒登入過');
      expect(pillOf('甲')).toBe(true);
      expect(pillOf('乙')).toBe(false);
      expect(pillOf('丙')).toBe(false);
      expect(pillOf('丁')).toBe(false);
    });

    // #2920：也是人員＝員工子女。看得到那位人員才連（連過去直接打開他），看不到只標字；不是人員不標
    it('「也是人員」：看得到就連到人員頁並打開他，看不到只標字，不是人員不標', () => {
      const base = mixed().data[0];
      const data = [
        { ...base, id: 's1', name: '甲', staffId: 'st-1', staffInScope: true },
        { ...base, id: 's2', name: '乙', staffId: 'st-2', staffInScope: false },
        { ...base, id: 's3', name: '丙', staffId: null, staffInScope: false },
      ];
      pending[0].subject.next({ ...mixed(), data } as unknown as ParentListResponse);
      pending[0].subject.complete();
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const chipOf = (name: string) =>
        [...el.querySelectorAll('li')]
          .find((li) => li.querySelector(`button[aria-label="${name} 的詳情"]`))
          ?.querySelector('[data-testid="identity-chip"]');
      expect(chipOf('甲')?.textContent?.trim()).toBe('也是人員');
      expect(chipOf('甲')?.getAttribute('href')).toBe('/admin/staff?open=st-1');
      expect(chipOf('乙')?.textContent?.trim()).toBe('也是人員');
      expect(chipOf('乙')?.getAttribute('href')).toBeNull();
      expect(chipOf('丙')).toBeNull();
    });

    it('「孩子未報名」（#2801）：只對孩子一筆報名都沒有、而且有掛孩子的列；沒孩子的列只寫「還沒有關聯學生」', () => {
      const base = mixed().data[0];
      const data = [
        { ...base, id: 'u1', name: '甲', childrenUnenrolled: true },
        { ...base, id: 'u2', name: '乙', childrenUnenrolled: false },
        { ...base, id: 'u3', name: '丙' },
        {
          ...base,
          id: 'u4',
          name: '丁',
          childrenUnenrolled: true,
          studentCount: 0,
          studentNames: [],
          students: [],
        },
      ];
      pending[0].subject.next({ ...mixed(), data } as unknown as ParentListResponse);
      pending[0].subject.complete();
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const rowOf = (name: string) =>
        [...el.querySelectorAll('li')].find((li) =>
          li.querySelector(`button[aria-label="${name} 的詳情"]`),
        );
      const flagOf = (name: string) =>
        rowOf(name)?.querySelector('[data-part="unenrolled-flag"]')?.textContent?.trim() ?? null;
      expect(flagOf('甲')).toBe('孩子未報名');
      expect(flagOf('乙')).toBeNull();
      expect(flagOf('丙')).toBeNull();
      expect(flagOf('丁')).toBeNull();
      expect(rowOf('丁')?.textContent).toContain('還沒有關聯學生');
    });

    it('孩子名帶淡底線（A6，看得出可點）；章頭手機也堆疊', () => {
      const el = load();
      const link = el.querySelector('a[href="/admin/students/s1"]') as HTMLElement;
      expect(link.classList.contains('underline')).toBe(true);
      expect(link.classList.contains('no-underline')).toBe(false);
      expect(el.querySelector('section[data-chapter] app-chapter-head .flex-col')).not.toBeNull();
    });

    it('搜尋框 placeholder 照稿；「⋯」念得出「更多動作」，裡面是（手機才有的）新增家長＋匯入學生與家長，按了各開各的', () => {
      const el = load();
      const input = el.querySelector('input[aria-label="搜尋家長"]') as HTMLInputElement;
      expect(input.placeholder).toBe('找姓名、Email 或手機');
      const more = el.querySelector('[data-testid="parents-page-menu"]')!;
      expect(more.querySelector('button')!.getAttribute('aria-label')).toBe('更多動作');
      // 手機（<640）的入口在搜尋那一行，開的是同一份選單
      const mobile = el.querySelector<HTMLElement>('[data-testid="parents-page-menu-mobile"]')!;
      expect(mobile.getAttribute('aria-label')).toBe('更多動作');
      expect(mobile.closest('.filter-bar__search')).not.toBeNull();
      const page = component as unknown as {
        pageMenuItems: Array<{ label?: string; styleClass?: string; command?: () => void }>;
        openImportDialog: () => void;
        openCreateDialog: () => void;
      };
      expect(page.pageMenuItems.map((i) => i.label)).toEqual(['新增家長', '匯入學生與家長']);
      // #3155：新增家長只在手機（手機沒有底部欄）；匯入兩種寬度都有
      expect(page.pageMenuItems[0]!.styleClass).toBe('min-[640.02px]:hidden');
      expect(page.pageMenuItems[1]!.styleClass).toBeUndefined();
      const create = vi.spyOn(page, 'openCreateDialog').mockImplementation(() => undefined);
      page.pageMenuItems[0]!.command!();
      expect(create).toHaveBeenCalled();
      const open = vi.spyOn(page, 'openImportDialog').mockImplementation(() => undefined);
      page.pageMenuItems[1]!.command!();
      expect(open).toHaveBeenCalled();
    });

    it('孩子名字連到學生檔案；列表沒帶 students 時退回純文字', () => {
      const el = load();
      // A6 `.prow__kids a`：年級接在連結裡（王柏翰 · 小五）
      const links = [...el.querySelectorAll('a[href^="/admin/students"]')].map((a) => [
        a.textContent?.replace(/\s+/g, ' ').trim(),
        a.getAttribute('href'),
      ]);
      expect(links).toEqual([
        ['小明 · 小五', '/admin/students/s1'],
        ['小華', '/admin/students/s2'],
      ]);
      expect(el.textContent).toContain('小美');
    });

    // A6「王柏翰 · 小五」：年級是中文，不是 P5；沒有年級（null）就只有名字，不印 null／代碼
    it('孩子名旁顯示中文年級；沒有年級的只有名字', () => {
      const el = load();
      const li = el.querySelector('section[data-chapter] li') as HTMLElement;
      // 年級是連結裡的灰字
      const grades = [...li.querySelectorAll('span.text-zinc-500')].map((e) =>
        e.textContent?.trim(),
      );
      expect(grades).toEqual(['· 小五']);
      const text = (li.textContent ?? '').replace(/\s+/g, ' ');
      expect(text).not.toContain('P5');
      expect(text).not.toContain('null');
    });
  });
  describe('#1314 視覺對齊：章頭左欄、無表格、列攤開、數字句標題', () => {
    const resp = (n = 3): ParentListResponse =>
      ({
        data: [
          {
            id: 'a1',
            name: '王媽媽',
            phone: null,
            email: 'wang@example.com',
            status: 'active',
            studentCount: 1,
            studentNames: ['小明'],
            students: [{ id: 's1', name: '小明' }],
          },
        ],
        meta: { total: n, page: 1, pageSize: 20, totalPages: 1 },
        summary: { total: 106, activeCount: 98, inactiveCount: 5, archivedCount: 3 },
      }) as unknown as ParentListResponse;
    const load = (r = resp()) => {
      pending[0].subject.next(r);
      pending[0].subject.complete();
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    };
    const norm = (e: Element | null) => (e?.textContent ?? '').replace(/\s+/g, ' ').trim();

    // 標題不含封存（同 chip「全部 N」與清單預設的口徑）：106 位裡 3 位封存 → 103
    it('色面標題是數字句：N 位家長（不含封存），N 位啟用中；副行與統計磚都沒有', () => {
      const el = load();
      expect(norm(el.querySelector('h1'))).toBe('103 位家長，98 位啟用中。');
      expect(el.textContent).not.toContain('管理家長帳號');
      expect(el.querySelector('.rounded-lg.bg-zinc-50')).toBeNull();
    });

    it('搜尋／篩選中標題改「符合篩選的 N 位家長」（summary 不受搜尋影響，不拿它講符合數）', () => {
      type('王');
      vi.advanceTimersByTime(300);
      pending.at(-1)!.subject.next(resp(7));
      fixture.detectChanges();
      expect(norm((fixture.nativeElement as HTMLElement).querySelector('h1'))).toBe(
        '符合篩選的 7 位家長。',
      );
    });

    it('不再是表格：沒有 table／thead，也沒有頭像圓章', () => {
      const el = load();
      expect(el.querySelector('table')).toBeNull();
      expect(el.querySelector('thead')).toBeNull();
      expect(el.querySelector('.rounded-full.select-none')).toBeNull();
    });

    it('列攤開：Email 與關聯學生都直接顯示，沒有展開鈕（aria-expanded）', () => {
      const el = load();
      const li = el.querySelector('section[data-chapter] li') as HTMLElement;
      expect(li.textContent).toContain('wang@example.com');
      expect(li.textContent).toContain('小明');
      expect(li.querySelector('[aria-expanded]')).toBeNull();
    });

    it('姓名是按鈕、開詳情；「⋯」是更多動作', () => {
      const el = load();
      const detail = vi.spyOn(
        component as unknown as { openDetailDialog: (p: unknown) => void },
        'openDetailDialog',
      );
      detail.mockImplementation(() => undefined);
      (el.querySelector('button[aria-label="王媽媽 的詳情"]') as HTMLButtonElement).click();
      expect(detail).toHaveBeenCalledTimes(1);
      expect(el.querySelector('button[aria-label="王媽媽 的更多動作"]')).not.toBeNull();
    });

    it('超過一頁才出現頁尾分頁器；翻頁會帶新的 page 重新取數', () => {
      let el = load(resp(5));
      expect(el.querySelector('app-pager nav')).toBeNull();

      component['loadParents']();
      pending.at(-1)!.subject.next(resp(45));
      fixture.detectChanges();
      el = fixture.nativeElement as HTMLElement;
      // #1314 Z 批：A6 精簡版分頁器，不再是 PrimeNG 的 p-paginator
      expect(el.querySelector('p-paginator')).toBeNull();
      expect(el.querySelector('app-pager [data-part="status"]')?.textContent?.trim()).toBe(
        `第 1／${Math.ceil(45 / LIST_PAGE_SIZE)} 頁 · 每頁 ${LIST_PAGE_SIZE} 位`,
      );

      const before = parentsServiceMock.list.mock.calls.length;
      Array.from(el.querySelectorAll<HTMLButtonElement>('app-pager button'))
        .find((b) => b.textContent?.includes('下一頁'))!
        .click();
      expect(parentsServiceMock.list.mock.calls.length).toBe(before + 1);
      expect(parentsServiceMock.list.mock.calls.at(-1)?.[0]).toMatchObject({ page: 2 });
    });
  });

  // #3082（擁有者 12-17）：舊的「篩選：全部」浮層＋已套用 chip 換成共用 app-filter-bar
  describe('工具列（app-filter-bar）', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const sheetOption = (label: string) =>
      [...q('filter-sheet-status')!.querySelectorAll('button')].find(
        (b) => b.textContent!.trim() === label,
      )!;
    const openSheet = () => {
      q('filter-bar-toggle')!.click();
      fixture.detectChanges();
    };
    const apply = () => {
      q('filter-sheet-apply')!.click();
      fixture.detectChanges();
    };

    it('預設：桌機鈕寫「狀態 啟用＋停用」（預設值本身是條件，不寫「全部」）；手機沒有條件 chip、「篩選」不帶數字', () => {
      fixture.detectChanges();
      expect(el().querySelector('[data-testid="filter-bar-status"]')!.textContent).toContain(
        '啟用＋停用',
      );
      expect(q('filter-bar-conditions')).toBeNull();
      expect(q('filter-bar-toggle')!.textContent!.trim()).toBe('篩選');
      expect(
        el().querySelector('app-filter-toggle, app-filter-panel, app-active-filters'),
      ).toBeNull();
    });

    it('sheet 選「停用」套用：重抓只看停用，手機出「狀態：停用」chip、「篩選 1」', () => {
      fixture.detectChanges();
      openSheet();
      expect(
        [...q('filter-sheet-status')!.querySelectorAll('button')].map((b) => b.textContent!.trim()),
      ).toEqual(['啟用＋停用', '啟用', '停用', '封存']);
      sheetOption('停用').click();
      apply();
      expect(parentsServiceMock.list.mock.calls.at(-1)![0]).toMatchObject({
        status: 'inactive',
        excludeArchived: false,
      });
      expect(q('filter-chip-status')!.textContent!.replace(/\s+/g, '')).toBe('狀態：停用');
      expect(q('filter-bar-count')!.textContent!.trim()).toBe('1');
    });

    it('sheet 的「清除」只清狀態，搜尋框不動', () => {
      (component as unknown as { searchQuery: { set: (v: string) => void } }).searchQuery.set('王');
      (component as unknown as { onStatusChange: (s: string) => void }).onStatusChange('archived');
      fixture.detectChanges();
      openSheet();
      q('filter-sheet-clear')!.click();
      apply();
      expect((component as unknown as { searchQuery: () => string }).searchQuery()).toBe('王');
      expect(
        (component as unknown as { selectedStatus: () => unknown }).selectedStatus(),
      ).toBeNull();
      expect(parentsServiceMock.list.mock.calls.at(-1)![0]).toMatchObject({
        status: undefined,
        excludeArchived: true,
      });
    });
  });

  // #1651：API 把 ALREADY_ARCHIVED 放在 `code`，`error` 是給人看的字 —— 比對錯欄位，友善提示從來沒出現過
  it('封存已封存的家長：顯示「帳號已封存」而不是「請稍後再試」（#1651）', () => {
    const add = TestBed.inject(MessageService).add as ReturnType<typeof vi.fn>;
    Object.assign(parentsServiceMock, {
      archive: vi.fn(() =>
        throwError(
          () =>
            new HttpErrorResponse({
              status: 400,
              error: { error: '家長已封存', code: 'ALREADY_ARCHIVED' },
            }),
        ),
      ),
    });
    (
      component as unknown as { changeStatus: (p: unknown, a: string, m: string) => void }
    ).changeStatus({ id: 'p0', name: '王媽媽' }, 'archive', '已封存');
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'error', detail: '帳號已封存，無法再次操作' }),
    );
  });

  // #3108 擁有者 12-18（取代 12-05 的頁內分校 chip）：分校跟頂欄走，頂欄可選「全部分校」＝不篩
  describe('分校跟頂欄走', () => {
    const el = () => fixture.nativeElement as HTMLElement;
    const ctx = () => TestBed.inject(CampusContextService);
    const pickCampus = (id: string | null) => {
      ctx().select(id);
      TestBed.tick();
      fixture.detectChanges();
    };
    const line = () => el().querySelector('[data-testid="campus-line"]')?.textContent?.trim();
    const answer = (campusCounts: unknown, names: string[] = ['王媽媽']) => {
      const r = res(names);
      pending.at(-1)!.subject.next({ ...r, summary: { ...r.summary, campusCounts } } as never);
      fixture.detectChanges();
    };
    const open = { total: 30, unassigned: 3, byCampus: { 'campus-1': 18, 'campus-2': 12 } };

    it('接上頂欄、可選全部分校；頁內沒有分校 chip 列', () => {
      expect(ctx().inUse()).toBe(true);
      expect(ctx().allowAll()).toBe(true);
      answer(open);
      expect(el().querySelector('[data-testid="campus-chips"]')).toBeNull();
    });

    it('頂欄全部分校：第一次就載、不帶分校；色面寫各校人數與沒報名的人數', () => {
      expect(parentsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusIds: [], page: 1 }),
      );
      expect(parentsServiceMock.list.mock.lastCall![0]).not.toHaveProperty('includeUnassigned');
      answer(open);
      expect(line()).toBe('全部分校 · 東區分校 18、西區分校 12，3 位的孩子還沒報名。');
    });

    it('頂欄換成西區：回第 1 頁、帶西區重查；色面寫「只顯示 西區分校 的家長 · 切換分校」', () => {
      answer(open);
      (component as unknown as { currentPage: { set: (n: number) => void } }).currentPage.set(3);
      parentsServiceMock.list.mockClear();
      pickCampus('campus-2');
      expect(parentsServiceMock.list).toHaveBeenCalledTimes(1);
      expect(parentsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusIds: ['campus-2'], page: 1 }),
      );
      answer(open);
      // 選了一間：同課程頁的「只顯示 X 的… · 切換分校」（#3108 計畫席 12-18），各校人數那行不出
      expect(el().querySelector('[data-testid="campus-line"]')).toBeNull();
      // 頂欄講的是一間，副行不能還寫各校（模板有擋，computed 本身也要是 null，審核席 P4／S4／A4）
      expect((component as unknown as { campusLine: () => string | null }).campusLine()).toBeNull();
      expect(el().textContent).not.toContain('全部分校 ·');
      const scope = el().querySelector('[data-testid="campus-scope-line"]')!;
      expect(scope.textContent!.replace(/\s+/g, ' ').trim()).toBe(
        '只顯示 西區分校 的家長 · 切換分校',
      );
      expect(scope.querySelector('button')!.getAttribute('popovertarget')).toBe('shell-campus');
      pickCampus(null);
      expect(parentsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusIds: [] }),
      );
    });

    it('受限只有一間（API 不給未報名）：色面寫「只顯示 X 的家長」', () => {
      campusList.set([{ id: 'campus-1', name: '東區分校' }]);
      answer({ total: 18, unassigned: null, byCampus: { 'campus-1': 18 } });
      expect(line()).toBe('只顯示 東區分校 的家長');
    });

    it('清除篩選只清搜尋與狀態，頂欄分校不動', () => {
      pickCampus('campus-2');
      answer(open, []);
      (component as unknown as { clearFilters: () => void }).clearFilters();
      TestBed.tick();
      expect(ctx().id()).toBe('campus-2');
      expect(parentsServiceMock.list).toHaveBeenLastCalledWith(
        expect.objectContaining({ campusIds: ['campus-2'] }),
      );
    });
  });

  describe('#2396 L4：家長頁「新增學生」手機整頁', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('手機：導到 /admin/students/new，帶 parentId 與給 toast 的家長名', () => {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: true, media: q }));
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      (component as any).openAddStudentDialog({ id: 'par-1', name: '王大明' });
      expect(navigate).toHaveBeenCalledWith(['/admin/students/new'], {
        queryParams: { parentId: 'par-1' },
        state: { parentName: '王大明' },
      });
    });

    it('離開再回來：搜尋、狀態、頁碼還原', async () => {
      (component as any).searchQuery.set('王');
      (component as any).selectedStatus.set('active');
      (component as any).currentPage.set(2);
      fixture.destroy();
      fixture = TestBed.createComponent(ParentsPage);
      component = fixture.componentInstance;
      fixture.componentRef.setInput('page', {
        label: 'Test',
        relativePath: '',
        absolutePath: '',
        role: undefined,
        icon: '',
        showInMenu: true,
      });
      fixture.detectChanges();
      await fixture.whenStable();
      expect((component as any).searchQuery()).toBe('王');
      expect((component as any).selectedStatus()).toBe('active');
      expect((component as any).currentPage()).toBe(2);
    });
  });
});
