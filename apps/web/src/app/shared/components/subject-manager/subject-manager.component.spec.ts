import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { Subject as RxSubject, of, throwError } from 'rxjs';
import { vi } from 'vitest';

import { ReferenceDataService } from '@core/reference-data.service';
import { SubjectsService } from '@core/subjects.service';
import type { Subject } from '@core/subjects.service';
import { SubjectManagerComponent } from './subject-manager.component';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';

describe('SubjectManagerComponent', () => {
  let fixture: ComponentFixture<SubjectManagerComponent>;
  let component: SubjectManagerComponent;

  const subjects: Subject[] = [
    { id: 'subject-1', name: '數學', sortOrder: 0, courseCount: 0, academyExamCount: 0 },
  ];
  const subjectsServiceMock = {
    list: vi.fn(() => of({ data: subjects })),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };

  beforeEach(async () => {
    subjectsServiceMock.list.mockClear();
    subjectsServiceMock.create.mockReset();
    subjectsServiceMock.update.mockReset();
    subjectsServiceMock.delete.mockReset();
    subjectsServiceMock.list.mockReturnValue(of({ data: subjects }));

    await TestBed.configureTestingModule({
      imports: [SubjectManagerComponent],
      providers: [
        { provide: SubjectsService, useValue: subjectsServiceMock },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        { provide: DynamicDialogConfig, useValue: { data: {} } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(SubjectManagerComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  function stubConfirmDialog(confirmed: boolean) {
    const dialogService = fixture.debugElement.injector.get(DialogService);
    return vi
      .spyOn(dialogService, 'open')
      .mockReturnValue({ onClose: of(confirmed) } as ReturnType<DialogService['open']>);
  }

  // `confirmDelete` 曾經名不副實——名字說要確認，實際上直接呼叫刪除 API，
  // 一次點擊沒有反悔機會。這條釘住「一定要先走過確認對話框」。
  /**
   * **#812：取數失敗時畫面不能說「尚無科目，請新增」。**
   * 那句話在失敗時是謊話，而底下的「新增」欄位會邀請使用者建出重複的科目。
   * 斷言畫面主體，不是某個 signal —— 使用者看到的是畫面。
   */
  it('對話框模式：共用殼的 h2「科目管理」當名稱，✕ 關窗（#2290）', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-dialog-frame h2')!.textContent).toContain('科目管理');
    el.querySelector<HTMLButtonElement>('app-dialog-frame button[aria-label="關閉"]')!.click();
    expect(TestBed.inject(DynamicDialogRef).close).toHaveBeenCalled();
  });

  it('取數失敗時渲染「載入失敗」，不說「還沒有科目」也不給新增欄位', async () => {
    subjectsServiceMock.list.mockReturnValue(throwError(() => new Error('boom')));
    (component as unknown as { loadSubjects: () => void }).loadSubjects();
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('載入失敗');
    expect(host.textContent).not.toContain('還沒有科目');
    expect(host.querySelector('.subject-manager__add')).toBeNull();
  });

  it('重試鈕真的重打 —— 成功後清單就回來了', async () => {
    subjectsServiceMock.list.mockReturnValue(throwError(() => new Error('boom')));
    (component as unknown as { loadSubjects: () => void }).loadSubjects();
    fixture.detectChanges();
    const callsBefore = subjectsServiceMock.list.mock.calls.length;

    subjectsServiceMock.list.mockReturnValue(of({ data: subjects }));
    (fixture.nativeElement as HTMLElement)
      .querySelector<HTMLButtonElement>('app-load-failed button')!
      .click();
    fixture.detectChanges();

    expect(subjectsServiceMock.list.mock.calls.length).toBe(callsBefore + 1);
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('載入失敗');
  });

  describe('沒有科目：載入常見科目（12-10 ⑤）', () => {
    const emptyFixture = async (data: Subject[] = []) => {
      subjectsServiceMock.list.mockReturnValue(of({ data }));
      const f = TestBed.createComponent(SubjectManagerComponent);
      f.detectChanges();
      await f.whenStable();
      f.detectChanges();
      return f;
    };
    const created = (name: string, i: number) =>
      of({ data: { id: `s-${i}`, name, sortOrder: i, courseCount: 0, academyExamCount: 0 } });

    it('說為什麼要有科目、列出會載入哪些；按了依序建好每一個', async () => {
      const f = await emptyFixture();
      const el = f.nativeElement as HTMLElement;
      const empty = el.querySelector('[data-testid="subjects-empty"]')!;
      expect(empty.textContent).toContain('每門課程都要掛一個科目');
      expect(empty.textContent).toContain('國語、國文、英文、數學');
      let i = 0;
      subjectsServiceMock.create.mockImplementation((name: string) => created(name, i++));

      empty
        .querySelector<HTMLButtonElement>('[data-testid="load-common-subjects"] button')!
        .click();
      f.detectChanges();

      expect(subjectsServiceMock.create.mock.calls.map((c) => c[0])).toEqual([
        '國語',
        '國文',
        '英文',
        '數學',
        '自然',
        '社會',
        '理化',
        '生物',
        '地科',
        '歷史',
        '地理',
        '公民',
        '作文',
      ]);
      expect(el.querySelector('[data-testid="subjects-empty"]')).toBeNull();
    });

    it('中途失敗：停下、已建的留著，告訴人再按會補缺的', async () => {
      const f = await emptyFixture();
      subjectsServiceMock.create
        .mockReturnValueOnce(created('國語', 0))
        .mockReturnValueOnce(throwError(() => new Error('boom')));
      (f.componentInstance as unknown as { loadCommonSubjects: () => void }).loadCommonSubjects();
      f.detectChanges();
      expect(subjectsServiceMock.create).toHaveBeenCalledTimes(2);
      expect((f.nativeElement as HTMLElement).textContent).toContain('再按一次會從缺的補上');
    });

    type Internals = { loadingCommon: () => boolean };
    const watch = (f: ComponentFixture<SubjectManagerComponent>) => {
      const invalidate = vi.spyOn(TestBed.inject(ReferenceDataService), 'invalidate');
      const emitted: Subject[][] = [];
      f.componentInstance.changed.subscribe((list) => emitted.push(list));
      return { invalidate, emitted };
    };
    const fillButton = (f: ComponentFixture<SubjectManagerComponent>) =>
      (f.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        '[data-testid="fill-common-subjects"] button',
      );

    it('中途失敗後出〔補上常見科目〕；再按只建缺的，補完消失——之後刪掉一個也不再出現', async () => {
      const f = await emptyFixture();
      let i = 0;
      subjectsServiceMock.create
        .mockReturnValueOnce(created('國語', i++))
        .mockReturnValueOnce(throwError(() => new Error('boom')));
      (f.nativeElement as HTMLElement)
        .querySelector<HTMLButtonElement>('[data-testid="load-common-subjects"] button')!
        .click();
      f.detectChanges();

      const btn = fillButton(f)!;
      expect(btn.textContent).toContain('還缺 12 個');
      subjectsServiceMock.create.mockReset();
      subjectsServiceMock.create.mockImplementation((name: string) => created(name, i++));
      btn.click();
      f.detectChanges();

      const names = subjectsServiceMock.create.mock.calls.map((c) => c[0]);
      expect(names).toHaveLength(12);
      expect(names).not.toContain('國語');
      expect(fillButton(f)).toBeNull();

      // 補完後照提示刪掉用不到的：鈕不回來（不能靠「缺常見科目」判斷）
      (
        f.componentInstance as unknown as {
          subjects: { update: (fn: (l: Subject[]) => Subject[]) => void };
        }
      ).subjects.update((l) => l.filter((x) => x.name !== '作文'));
      f.detectChanges();
      expect(fillButton(f)).toBeNull();
    });

    it('建完：通知外層重讀科目（invalidate＋changed），訊息的數字是實際建的筆數', async () => {
      const have = (name: string, i: number) =>
        ({ id: `h-${i}`, name, sortOrder: i, courseCount: 0, academyExamCount: 0 }) as Subject;
      const f = await emptyFixture([have('國語', 0), have('國文', 1)]);
      const { invalidate, emitted } = watch(f);
      let i = 10;
      subjectsServiceMock.create.mockImplementation((name: string) => created(name, i++));
      (f.componentInstance as unknown as { loadCommonSubjects: () => void }).loadCommonSubjects();
      f.detectChanges();

      expect(subjectsServiceMock.create).toHaveBeenCalledTimes(11);
      expect((f.nativeElement as HTMLElement).textContent).toContain('已載入 11 個科目');
      expect(invalidate).toHaveBeenCalledWith('subjects');
      expect(emitted.at(-1)).toHaveLength(13);
    });

    it('失敗：一樣通知外層（已建的要讓課程表單看得到），按鈕不卡在載入中', async () => {
      const f = await emptyFixture();
      const { invalidate, emitted } = watch(f);
      subjectsServiceMock.create
        .mockReturnValueOnce(created('國語', 0))
        .mockReturnValueOnce(throwError(() => new Error('boom')));
      (f.componentInstance as unknown as { loadCommonSubjects: () => void }).loadCommonSubjects();
      f.detectChanges();

      expect(invalidate).toHaveBeenCalledWith('subjects');
      expect(emitted.at(-1)!.map((s) => s.name)).toEqual(['國語']);
      expect((f.componentInstance as unknown as Internals).loadingCommon()).toBe(false);
    });

    it('有科目、缺常見科目但沒載入失敗過（例：刪掉用不到的）：不出〔補上常見科目〕', async () => {
      const have = { id: 'h-0', name: '國語', sortOrder: 0, courseCount: 0, academyExamCount: 0 };
      const f = await emptyFixture([have]);
      expect(fillButton(f)).toBeNull();
    });

    it('依序建：前一個還沒回來，不送下一個（後端用筆數當排序）', async () => {
      const f = await emptyFixture();
      const pending: RxSubject<unknown>[] = [];
      subjectsServiceMock.create.mockImplementation(() => {
        const s = new RxSubject<unknown>();
        pending.push(s);
        return s;
      });
      (f.componentInstance as unknown as { loadCommonSubjects: () => void }).loadCommonSubjects();
      expect(subjectsServiceMock.create).toHaveBeenCalledTimes(1);

      pending[0]!.next({
        data: { id: 's-0', name: '國語', sortOrder: 0, courseCount: 0, academyExamCount: 0 },
      });
      pending[0]!.complete();
      expect(subjectsServiceMock.create).toHaveBeenCalledTimes(2);
      expect(subjectsServiceMock.create.mock.calls[1]![0]).toBe('國文');
    });
  });

  it('點刪除會先跳確認對話框，取消就不呼叫刪除 API', () => {
    const openSpy = stubConfirmDialog(false);

    (component as unknown as { confirmDelete: (subject: Subject) => void }).confirmDelete(
      subjects[0],
    );

    expect(openSpy).toHaveBeenCalledWith(
      ConfirmDialogComponent,
      expect.objectContaining({
        data: expect.objectContaining({
          message: expect.stringContaining('此操作無法復原'),
        }),
      }),
    );
    expect(subjectsServiceMock.delete).not.toHaveBeenCalled();
  });

  // #392 補了 courseCount/academyExamCount 之後，用量在事先就查得到——不用再
  // 等 409 才知道，文案也能從「可能影響」升級成確定的說法
  describe('deleteBlockReason —— 用量欄位到位後的事先判斷', () => {
    function reason(subject: Subject): string | null {
      return (
        component as unknown as { deleteBlockReason: (s: Subject) => string | null }
      ).deleteBlockReason(subject);
    }

    it('課程數與校內考數都是 0 時不擋', () => {
      expect(
        reason({ id: 's', name: '國文', sortOrder: 0, courseCount: 0, academyExamCount: 0 }),
      ).toBeNull();
    });

    it('只有課程在用時，只提課程', () => {
      expect(
        reason({ id: 's', name: '國文', sortOrder: 0, courseCount: 2, academyExamCount: 0 }),
      ).toBe('已被 2 個課程使用中，無法刪除');
    });

    // 這正是 M8 那個洞本身——舊版 API 只查 courses，courseCount 為 0 但
    // academyExamCount > 0 的組合會被放行。兩個數字都要顯示，缺一個就漏掉這個情境。
    it('只有校內考在用時，也要擋（不能只看課程數）', () => {
      expect(
        reason({ id: 's', name: '國文', sortOrder: 0, courseCount: 0, academyExamCount: 1 }),
      ).toBe('已被 1 場校內考使用中，無法刪除');
    });

    it('兩者都在用時，兩個數字都要列出來', () => {
      expect(
        reason({ id: 's', name: '國文', sortOrder: 0, courseCount: 2, academyExamCount: 1 }),
      ).toBe('已被 2 個課程、1 場校內考使用中，無法刪除');
    });
  });

  // A6：被用到的科目按刪除跳說明（不是只灰掉），說明裡給改名的出口；永遠不打刪除 API
  it('被用到的科目按刪除 → 跳說明，選「改名」就進行內編輯，不呼叫刪除', () => {
    const openSpy = stubConfirmDialog(true);
    const used: Subject = {
      id: 'subject-2',
      name: '英文',
      sortOrder: 1,
      courseCount: 11,
      academyExamCount: 14,
    };

    (component as unknown as { confirmDelete: (subject: Subject) => void }).confirmDelete(used);

    expect(openSpy).toHaveBeenCalledWith(
      ConfirmDialogComponent,
      expect.objectContaining({
        header: '「英文」不能刪除',
        data: expect.objectContaining({
          message: expect.stringContaining('已被 11 個課程、14 場校內考使用中'),
          acceptLabel: '改名',
        }),
      }),
    );
    expect(subjectsServiceMock.delete).not.toHaveBeenCalled();
    expect((component as unknown as { editingId: () => string | null }).editingId()).toBe(
      'subject-2',
    );
  });

  // 審核席 #1813 二讀：讀屏與淡色是這張的設計點，用屬性斷言釘住
  describe('列上的圖示鈕', () => {
    const used: Subject = {
      id: 'subject-2',
      name: '英文',
      sortOrder: 1,
      courseCount: 3,
      academyExamCount: 0,
    };

    function renderBoth(): HTMLButtonElement[] {
      subjectsServiceMock.list.mockReturnValue(of({ data: [subjects[0]!, used] }));
      (component as unknown as { loadSubjects: () => void }).loadSubjects();
      fixture.detectChanges();
      return [...fixture.nativeElement.querySelectorAll('.subject-manager__row button')];
    }
    const byLabel = (buttons: HTMLButtonElement[], label: string) =>
      buttons.find((b) => b.getAttribute('aria-label') === label);

    it('改名鈕的 aria-label 帶科目名 —— 一頁好幾顆「改名」，讀屏要分得出是哪一列', () => {
      const buttons = renderBoth();
      expect(byLabel(buttons, '改名 數學')).toBeTruthy();
      expect(byLabel(buttons, '改名 英文')).toBeTruthy();
    });

    it('使用中的刪除鈕 aria-label 說明「不能刪，按了看原因」；沒被用到的只說刪除', () => {
      const buttons = renderBoth();
      expect(byLabel(buttons, '刪除 英文（使用中，不能刪，按了看原因）')).toBeTruthy();
      expect(byLabel(buttons, '刪除 數學')).toBeTruthy();
    });

    it('使用中的刪除圖示降成淡色（text-zinc-400），沒被用到的不降', () => {
      const buttons = renderBoth();
      const usedBtn = byLabel(buttons, '刪除 英文（使用中，不能刪，按了看原因）')!;
      const freeBtn = byLabel(buttons, '刪除 數學')!;
      expect(usedBtn.classList).toContain('text-zinc-400');
      expect(freeBtn.classList).not.toContain('text-zinc-400');
      // 不灰掉：仍然可以按（按了跳說明）
      expect(usedBtn.disabled).toBe(false);
    });
  });

  it('沒被用到的科目列常駐「還沒被用到」', () => {
    expect(fixture.nativeElement.textContent).toContain('還沒被用到');
  });

  it('新增同名科目 → 前端先擋並提示，不打 API', () => {
    (component as unknown as { newSubjectName: { set: (v: string) => void } }).newSubjectName.set(
      '數學',
    );
    (component as unknown as { addSubject: () => void }).addSubject();
    fixture.detectChanges();

    expect(subjectsServiceMock.create).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('已經有「數學」了');
  });

  it('確認後才呼叫刪除 API', () => {
    stubConfirmDialog(true);
    subjectsServiceMock.delete.mockReturnValue(of(undefined));

    (component as unknown as { confirmDelete: (subject: Subject) => void }).confirmDelete(
      subjects[0],
    );

    expect(subjectsServiceMock.delete).toHaveBeenCalledWith('subject-1');
  });

  // 空值送出過去完全靜默：按鈕雖 disabled，但在輸入框按 Enter 仍會呼叫 addSubject()
  it('新增科目名稱留空時顯示提示，而不是什麼都不做', () => {
    (component as unknown as { newSubjectName: { set: (v: string) => void } }).newSubjectName.set(
      '   ',
    );

    (component as unknown as { addSubject: () => void }).addSubject();
    fixture.detectChanges();

    expect(subjectsServiceMock.create).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('尚未輸入科目名稱');
  });

  // A6：「新增」鈕不灰掉；空著按 → 提示＋游標回到輸入框（settings.html data-add-subj）
  it('名稱留空時「新增」鈕仍可按，按了提示並聚焦輸入框', () => {
    const host: HTMLElement = fixture.nativeElement;
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('新增'));
    expect(btn?.disabled).toBe(false);

    btn!.click();
    fixture.detectChanges();

    expect(subjectsServiceMock.create).not.toHaveBeenCalled();
    expect(host.textContent).toContain('尚未輸入科目名稱');
    expect(document.activeElement).toBe(host.querySelector('input[placeholder="新增科目名稱"]'));
  });

  it('新增成功後顯示成功提示，而不是靜默把新列加到清單底部', () => {
    subjectsServiceMock.create.mockReturnValue(
      of({ data: { id: 'subject-2', name: '英文', sortOrder: 1 } }),
    );
    (component as unknown as { newSubjectName: { set: (v: string) => void } }).newSubjectName.set(
      '英文',
    );

    (component as unknown as { addSubject: () => void }).addSubject();
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('已新增');
    expect(fixture.nativeElement.textContent).toContain('「英文」已新增');
  });

  it('renders an inline error notice when delete fails', () => {
    stubConfirmDialog(true);
    subjectsServiceMock.delete.mockReturnValue(
      throwError(() => ({
        error: {
          error: '此科目有 11 門課程使用中，無法刪除',
        },
      })),
    );

    (component as unknown as { confirmDelete: (subject: Subject) => void }).confirmDelete(
      subjects[0],
    );
    fixture.detectChanges();

    expect(fixture.nativeElement.textContent).toContain('無法刪除');
    expect(fixture.nativeElement.textContent).toContain('此科目有 11 門課程使用中，無法刪除');
  });

  // #3204 手機減法（設定頁，不是對話框）：新增收進 ⋯、列上改名刪除收進每列 ⋯
  describe('手機減法（#3204）', () => {
    function mountPage(): HTMLElement {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        imports: [SubjectManagerComponent],
        providers: [{ provide: SubjectsService, useValue: subjectsServiceMock }],
      });
      fixture = TestBed.createComponent(SubjectManagerComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    }

    it('新增列收起來，⋯ 的「新增科目」打開它', () => {
      const root = mountPage();
      const add = () => root.querySelector('.subject-manager__add')!;
      expect(add().hasAttribute('data-folded')).toBe(true);
      const items = component['mobileMenuItems'];
      expect(items.map((i) => i.label)).toEqual(['新增科目']);
      items[0]!.command!({});
      fixture.detectChanges();
      expect(add().hasAttribute('data-folded')).toBe(false);
    });

    it('列上是一顆 ⋯（改名、刪除），原本兩顆只在桌機', () => {
      const root = mountPage();
      const more = root.querySelector<HTMLButtonElement>('[data-part="subject-row-menu"]')!;
      expect(more.getAttribute('aria-label')).toBe(`${subjects[0]!.name} 的更多動作`);
      expect(
        root.querySelector(`[aria-label="改名 ${subjects[0]!.name}"]`)!.parentElement!.classList,
      ).toContain('max-[640.02px]:hidden');
      more.click();
      expect(component['rowMenuItems']().map((i) => i.label)).toEqual(['改名', '刪除']);
    });

    it('對話框模式照舊：沒有 ⋯、新增列不收', () => {
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('app-mobile-more')).toBeNull();
      expect(root.querySelector('.subject-manager__add')!.hasAttribute('data-folded')).toBe(false);
    });

    it('對話框模式：列上的改名、刪除手機也不藏（那裡沒有 ⋯ 可以代替）', () => {
      const root = fixture.nativeElement as HTMLElement;
      expect(root.querySelector('[data-part="subject-row-menu"]')).toBeNull();
      for (const label of ['改名 數學', '刪除 數學']) {
        const actions = root.querySelector(`[aria-label="${label}"]`)!.parentElement!;
        expect(actions.classList).not.toContain('max-[640.02px]:hidden');
      }
    });

    it('⋯ 的「新增科目」展開後，焦點落在名稱輸入框', async () => {
      const root = mountPage();
      const input = root.querySelector('input[placeholder="新增科目名稱"]');
      expect(document.activeElement).not.toBe(input);
      component['mobileMenuItems'][0]!.command!({});
      fixture.detectChanges();
      await fixture.whenStable();
      expect(document.activeElement).toBe(input);
    });

    it('一個科目都沒有：新增列不收合，直接看得到', () => {
      subjectsServiceMock.list.mockReturnValue(of({ data: [] }));
      const root = mountPage();
      expect(root.querySelector('.subject-manager__add')!.hasAttribute('data-folded')).toBe(false);
    });
  });
});
