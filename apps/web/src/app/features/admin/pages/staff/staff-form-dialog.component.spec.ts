import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef, DialogService } from 'primeng/dynamicdialog';
import { NEVER, of } from 'rxjs';
import { vi } from 'vitest';
import { provideRouter, Router } from '@angular/router';

import { OverlayContainerService } from '@core/overlay-container.service';
import { LEVEL_PERMISSIONS, StaffService } from '@core/staff.service';
import { AuthService } from '@core/auth.service';
import { SubjectManagerComponent } from '@shared/components/subject-manager/subject-manager.component';
import { StaffFormDialogComponent } from './staff-form-dialog.component';

describe('StaffFormDialogComponent', () => {
  let fixture: ComponentFixture<StaffFormDialogComponent>;
  let component: StaffFormDialogComponent;
  const dialogOpenMock = vi.fn(() => ({ onClose: of(undefined) }));
  const closeMock = vi.fn();
  const staffServiceMock = {
    create: vi.fn(() => of({ data: { id: 'staff-1' }, loginUrl: 'https://x/verify?token=t' })),
    update: vi.fn(() => of({ data: { id: 'staff-1' } })),
  };

  beforeEach(async () => {
    dialogOpenMock.mockClear();
    closeMock.mockClear();
    staffServiceMock.create.mockClear();

    await TestBed.configureTestingModule({
      imports: [StaffFormDialogComponent],
      providers: [
        { provide: StaffService, useValue: staffServiceMock },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        {
          provide: AuthService,
          useValue: { user: () => ({ id: 'me' }), hasPermission: () => true },
        },
        { provide: DialogService, useValue: { open: dialogOpenMock } },
        {
          provide: OverlayContainerService,
          useValue: {
            getContainer: () => 'body',
          },
        },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              staff: null,
              campuses: [{ id: 'campus-1', name: '示範分校', isActive: true }],
              subjects: [{ id: 'subject-1', name: '國文', sortOrder: 0 }],
            },
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(StaffFormDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('opens subject manager with the overlay container', () => {
    (component as unknown as { openSubjectManager: () => void }).openSubjectManager();

    expect(dialogOpenMock).toHaveBeenCalledWith(
      SubjectManagerComponent,
      expect.objectContaining({
        appendTo: 'body',
      }),
    );
  });

  // 這個系統沒有密碼 —— loginUrl 是新員工唯一的進門方式。
  // PR #24 的後端回傳了它，但這裡 `ref.close(res.data)` 直接丟掉，
  // 頁面因此永遠開不出 QR。這條測試守住那個接縫。
  it('建立成功後把 loginUrl 一起交出去', () => {
    const c = component as unknown as {
      formData: { set: (v: unknown) => void };
      save: () => void;
    };
    c.formData.set({
      displayName: '王老師',
      nickname: ' 小王老師 ',
      email: 'teacher@example.com',
      phone: '0912345678',
      birthday: null,
      notes: '',
      campusIds: ['campus-1'],
      roles: ['admin'],
      level: 'basic',
      subjectIds: [],
      status: 'active',
    });

    c.save();

    expect(staffServiceMock.create).toHaveBeenCalled();
    // #1665 Q6：對外暱稱去頭尾空白後送出
    expect((staffServiceMock.create as any).mock.calls[0][0].nickname).toBe('小王老師');
    // 選「普通」就是只有日常行政（#3705）
    expect((staffServiceMock.create as any).mock.calls[0][0].permissions).toEqual([
      'basic_operations',
    ]);
    expect(closeMock).toHaveBeenCalledWith({
      data: { id: 'staff-1' },
      loginUrl: 'https://x/verify?token=t',
    });
  });

  // 新增管理員的預設權限（#1314 ST2，計畫席 11-05 裁 (a)；審核席 #2324 二讀要求專門一條）
  describe('新增管理員：普通／高級、看哪幾間分校（#3705）', () => {
    const create = (roles: string[], subjectIds: string[] = [], more: object = {}) => {
      const c = component as unknown as {
        formData: { set: (v: unknown) => void };
        save: () => void;
      };
      c.formData.set({
        displayName: '新同事',
        nickname: '',
        email: 'new@example.com',
        phone: '0912345678',
        birthday: null,
        notes: '',
        campusIds: ['campus-1'],
        roles,
        subjectIds,
        level: null,
        allCampuses: false,
        ...more,
      });
      c.save();
      return (staffServiceMock.create as any).mock.calls.at(-1)?.[0] as { permissions: string[] };
    };

    it.each([
      ['basic', ['basic_operations']],
      ['advanced', LEVEL_PERMISSIONS.advanced],
    ] as const)('新增管理員選 %s：送那一組權限', (level, expected) => {
      expect(create(['admin'], [], { level }).permissions).toEqual(expected);
    });

    it('高級不含角色管理與跨分校（只有擁有者有）', () => {
      expect(LEVEL_PERMISSIONS.advanced).not.toContain('manage_roles');
      expect(LEVEL_PERMISSIONS.advanced).not.toContain('all_campuses');
    });

    it('選「全部分校」：多給跨分校，分校可以不選；兼老師還是要選', () => {
      const all = { level: 'basic', allCampuses: true, campusIds: [] };
      expect(create(['admin'], [], all)).toEqual(
        expect.objectContaining({
          permissions: ['basic_operations', 'all_campuses'],
          campusIds: [],
        }),
      );
      staffServiceMock.create.mockClear();
      create(['admin', 'teacher'], ['subject-1'], all);
      expect(staffServiceMock.create).not.toHaveBeenCalled();
    });

    it('兩格都沒預選；沒選普通或高級不能存，寫請他選', () => {
      create(['admin']);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelectorAll('input[name="staff-level"]').length).toBe(2);
      expect(el.querySelectorAll('input[name="staff-level"]:checked').length).toBe(0);
      expect(staffServiceMock.create).not.toHaveBeenCalled();
      expect(el.querySelector('[data-part="level"]')!.textContent).toContain('請選普通或高級');
    });

    it('新增純老師不給任何權限（權限只掛在管理員角色上）', () => {
      expect(create(['teacher'], ['subject-1'])).not.toHaveProperty('permissions');
    });
  });

  /**
   * **#663：驗收條件不是「toast 有沒有出現」，是「不做任何額外操作能不能看出是哪一欄」。**
   *
   * 原本兩個回饋管道同時失效：toast 在畫面**對角**且壽命短於視線移動時間
   * （量測：等 1 秒看得到、等 4 秒什麼都沒有），欄位**沒有任何標記**。
   * 結果不是「提示不夠明顯」，是**驗證失敗這件事在畫面上不存在**。
   *
   * 所以這裡測的是**持久狀態**（`errors()`），不是 toast —— toast 只是輔助。
   */
  describe('驗證失敗要在欄位上留下持久標記（#663）', () => {
    const comp = () =>
      fixture.componentInstance as unknown as {
        errors: () => Record<string, string>;
        save: () => void;
        updateForm: (f: string, v: unknown) => void;
        toggleRole: (r: string, checked: boolean) => void;
        formData: () => { roles: string[] };
      };

    it('空表單送出後，錯誤留在欄位上（不是只有一閃而過的 toast）', () => {
      comp().save();

      const errs = comp().errors();
      expect(errs['displayName']).toBeDefined();
      expect(errs['email']).toBeDefined();
      expect(errs['campusIds']).toBeDefined();
      // A6 staff.html：電話必填；動作列左邊也寫出來
      expect(errs['phone']).toBeDefined();
      expect((comp() as unknown as { missingHint: () => string | null }).missingHint()).toContain(
        '電話',
      );
    });

    /**
     * **一次收集全部**，不是遇到第一個就停 —— 否則使用者要「修一個、再按一次、
     * 再發現下一個」，而每一輪都要重新經歷一次「看不到錯誤」。
     */
    it('一次收集全部錯誤，不是只回報第一個', () => {
      comp().save();

      expect(Object.keys(comp().errors()).length).toBeGreaterThan(1);
    });

    it('改動欄位就清掉它的錯誤 —— 錯誤是上次送出的狀態，不是永久標籤', () => {
      comp().save();
      expect(comp().errors()['displayName']).toBeDefined();

      comp().updateForm('displayName', '王小明');

      expect(comp().errors()['displayName']).toBeUndefined();
      // 其他欄位的錯誤還在
      expect(comp().errors()['campusIds']).toBeDefined();
    });

    /**
     * 取消老師角色之後，「請選擇教學科目」指向的欄位**已經從畫面上消失**了
     * （整區在 `@if (isTeacherRole())` 裡）—— 留著那個錯誤就是一個指向不存在
     * 欄位的訊息。
     */
    it('取消老師角色時，教學科目的錯誤跟著消失', () => {
      comp().toggleRole('teacher', true);
      comp().save();
      expect(comp().errors()['subjectIds']).toBeDefined();

      comp().toggleRole('teacher', false);

      expect(comp().errors()['subjectIds']).toBeUndefined();
    });

    /**
     * **#666：表單不預選任何角色。**
     *
     * 原本預設 `['teacher']`，於是每一個純行政都被靜默地記成老師 ——
     * 可用性測試席建的兩個純行政都變成 `老師 + 管理員`，而頁首統計把他們
     * 算進「90 老師」。**建立者不會發現**，他只是沒去取消一個預先勾好的框。
     *
     * 所以「沒選角色」必須是一個**會被擋下來、而且看得到是哪一欄**的狀態，
     * 不是一個悄悄替使用者決定的預設值。
     */
    it('新建表單不預選任何角色，未選角色送出會在角色欄留下錯誤', () => {
      expect(comp().formData().roles).toEqual([]);

      comp().save();

      expect(comp().errors()['roles']).toBe('請選擇角色');
      // 沒勾老師就不該要求教學科目 —— 那個欄位根本沒顯示
      expect(comp().errors()['subjectIds']).toBeUndefined();
      expect(staffServiceMock.create).not.toHaveBeenCalled();
    });
  });
});

/** 編輯：角色勾選框依 API 規則提早停用（ST3／ST8）；級別只有擁有者看得到（#3705） */
describe('StaffFormDialogComponent —— 編輯', () => {
  const update = vi.fn((_id: string, _input: unknown) => of({ data: { id: 'staff-1' } }));

  /** 預設被改的人是一般管理員；`owner: true`＝機構擁有者（`*`、isOwner） */
  function setup(
    me: { id?: string; perms?: string[] } = {},
    target: {
      owner?: boolean;
      parentId?: string | null;
      parentInScope?: boolean;
      campusIds?: string[];
      subjectIds?: string[];
      roles?: string[];
      permissions?: string[];
    } = {},
  ) {
    update.mockClear();
    const close = vi.fn();
    const perms = me.perms ?? ['*'];
    TestBed.configureTestingModule({
      imports: [StaffFormDialogComponent],
      providers: [
        { provide: StaffService, useValue: { update } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close } },
        provideRouter([]),
        {
          provide: AuthService,
          useValue: {
            user: () => ({ id: me.id ?? 'me' }),
            hasPermission: (p: string) => perms.includes(p) || perms.includes('*'),
          },
        },
        { provide: DialogService, useValue: { open: vi.fn() } },
        { provide: OverlayContainerService, useValue: { getContainer: () => 'body' } },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              staff: {
                id: 'staff-1',
                userId: 'user-boss',
                displayName: '老闆',
                email: 'boss@example.com',
                campusIds: target.campusIds ?? ['wenshan'],
                campusUnassigned: false,
                subjectIds: target.subjectIds ?? [],
                roles: target.roles ?? ['admin'],
                permissions: target.owner ? ['*'] : (target.permissions ?? ['basic_operations']),
                isOwner: !!target.owner,
                parentId: target.parentId ?? null,
                parentInScope: target.parentInScope ?? false,
              },
              campuses: [
                { id: 'wenshan', name: '文山', isActive: true },
                { id: 'jingmei', name: '景美', isActive: true },
                { id: 'xindian', name: '新店', isActive: true },
                { id: 'closed', name: '舊校', isActive: false },
              ],
              subjects: [],
            },
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(StaffFormDialogComponent);
    fixture.detectChanges();
    return {
      fixture,
      close,
      c: fixture.componentInstance as unknown as {
        save: () => void;
        toggleRole: (r: string, checked: boolean) => void;
      },
    };
  }

  // #2920（審核 W5–W7）：標題旁「也是家長」。看得到那位家長才連、點了關掉表單；看不到只標字；不是家長不標
  describe('也是家長', () => {
    const chip = (el: HTMLElement) =>
      el.querySelector<HTMLElement>('[data-testid="identity-chip"]');

    it('看得到：連到家長頁並打開他，點了關掉表單', () => {
      const { fixture, close } = setup({}, { parentId: 'p-1', parentInScope: true });
      const a = chip(fixture.nativeElement)!;
      expect(a.textContent?.trim()).toBe('也是家長');
      expect(a.getAttribute('href')).toBe('/admin/parents?open=p-1');
      // 不真的換頁：測試沒有那條路由
      const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
      a.click();
      expect(close).toHaveBeenCalled();
      expect(String(nav.mock.calls[0]![0])).toBe('/admin/parents?open=p-1');
    });

    it('看不到那位家長（受限管理員）：只標字、不連', () => {
      const { fixture } = setup({}, { parentId: 'p-1', parentInScope: false });
      const span = chip(fixture.nativeElement)!;
      expect(span.textContent?.trim()).toBe('也是家長');
      expect(span.tagName).toBe('SPAN');
      expect(span.getAttribute('href')).toBeNull();
    });

    it('不是家長：沒有 chip', () => {
      const { fixture } = setup({}, { parentId: null });
      expect(chip(fixture.nativeElement)).toBeNull();
    });
  });

  it('編輯沒有電話的人員：照樣存得了，電話欄下面提示補上', () => {
    const { fixture } = setup();
    const c = fixture.componentInstance as unknown as {
      updateForm: (field: string, value: unknown) => void;
      save: () => void;
    };
    c.updateForm('phone', '');
    c.save();
    fixture.detectChanges();

    expect(update).toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('還沒有電話，建議補上');
  });

  // #3772：分校合成一塊勾選清單。「全部分校」是看得到哪些資料，下面對老師是在哪裡上課
  describe('分校勾選清單', () => {
    const ALL = ['basic_operations', 'all_campuses'];
    const TEACHING = ['admin', 'teacher'];
    const el = (f: ComponentFixture<unknown>) => f.nativeElement as HTMLElement;
    const allBox = (f: ComponentFixture<unknown>) =>
      el(f).querySelector<HTMLInputElement>('[data-testid="campus-all"]');
    const box = (f: ComponentFixture<unknown>, id: string) =>
      el(f).querySelector<HTMLInputElement>(`[data-campus="${id}"]`);
    const picked = (f: ComponentFixture<unknown>) =>
      [...el(f).querySelectorAll<HTMLInputElement>('[data-campus]')]
        .filter((b) => b.checked)
        .map((b) => b.dataset['campus']);
    const pickAll = (f: ComponentFixture<unknown>) =>
      el(f).querySelector<HTMLButtonElement>('[data-testid="campus-pick-all"]');
    const click = (f: ComponentFixture<unknown>, target: HTMLElement | null) => {
      target!.click();
      f.detectChanges();
    };
    const block = (f: ComponentFixture<unknown>) =>
      el(f).querySelector('[data-part="campuses"]')!.textContent!.replace(/\s+/g, ' ').trim();
    const sent = () => update.mock.calls.at(-1)?.[1] as Record<string, unknown> | undefined;
    const save = (r: ReturnType<typeof setup>) => {
      r.c.save();
      r.fixture.detectChanges();
    };
    const setField = (r: ReturnType<typeof setup>, field: string, value: unknown) =>
      (r.c as unknown as { updateForm: (f: string, v: unknown) => void }).updateForm(field, value);

    it('兼老師、看全部、只在一間上課：只改電話，分校與權限都不送；取消那一間以外的不影響看全部', () => {
      const r = setup(
        {},
        { roles: TEACHING, permissions: ALL, campusIds: ['wenshan', 'jingmei'], subjectIds: ['s'] },
      );
      expect(allBox(r.fixture)!.checked).toBe(true);
      expect(picked(r.fixture)).toEqual(['wenshan', 'jingmei']);
      setField(r, 'phone', '0912000111');
      save(r);
      expect(sent()).toMatchObject({ phone: '0912000111' });
      expect(sent()).not.toHaveProperty('campusIds');
      expect(sent()).not.toHaveProperty('permissions');

      const again =
        (TestBed.resetTestingModule(),
        setup(
          {},
          {
            roles: TEACHING,
            permissions: ALL,
            campusIds: ['wenshan', 'jingmei'],
            subjectIds: ['s'],
          },
        ));
      click(again.fixture, box(again.fixture, 'jingmei'));
      expect(allBox(again.fixture)!.checked).toBe(true);
      save(again);
      expect(sent()!['campusIds']).toEqual(['wenshan']);
      expect(sent()).not.toHaveProperty('permissions');
    });

    it('純管理員勾「全部分校」：下面每間都打勾，送出去的分校是空的', () => {
      const r = setup({}, { campusIds: ['wenshan'] });
      expect(picked(r.fixture)).toEqual(['wenshan']);
      click(r.fixture, allBox(r.fixture));
      expect(picked(r.fixture)).toEqual(['wenshan', 'jingmei', 'xindian']);
      save(r);
      expect(sent()).toMatchObject({ campusIds: [], permissions: ALL });
    });

    it('純管理員看全部：取消一間，「全部分校」跟著取消，送剩下那幾間', () => {
      const r = setup({}, { permissions: ALL, campusIds: [] });
      click(r.fixture, box(r.fixture, 'jingmei'));
      expect(allBox(r.fixture)!.checked).toBe(false);
      expect(picked(r.fixture)).toEqual(['wenshan', 'xindian']);
      save(r);
      expect(sent()).toMatchObject({
        campusIds: ['wenshan', 'xindian'],
        permissions: ['basic_operations'],
      });
    });

    it('一間一間勾滿：不會變成「全部分校」，不送 all_campuses，寫以後新開的不會自動加', () => {
      const r = setup({}, { campusIds: ['wenshan'] });
      const note = '現在的 3 間都看得到。以後新開的分校不會自動加進來。';
      click(r.fixture, box(r.fixture, 'jingmei'));
      expect(block(r.fixture)).not.toContain(note);
      click(r.fixture, box(r.fixture, 'xindian'));
      expect(allBox(r.fixture)!.checked).toBe(false);
      expect(block(r.fixture)).toContain(note);
      save(r);
      expect(sent()!['campusIds']).toEqual(['wenshan', 'jingmei', 'xindian']);
      expect(sent()).not.toHaveProperty('permissions');
    });

    it('純管理員看全部，加上老師：下面回到原本存的；一間都沒有就要選才能存', () => {
      const r = setup({}, { permissions: ALL, campusIds: [], subjectIds: ['s'] });
      r.c.toggleRole('teacher', true);
      r.fixture.detectChanges();
      expect(allBox(r.fixture)!.checked).toBe(true);
      expect(picked(r.fixture)).toEqual([]);
      expect(el(r.fixture).querySelector('.form-dialog__why')?.textContent).toContain('分校');
      save(r);
      expect(update).not.toHaveBeenCalled();
      expect(block(r.fixture)).toContain('請至少選一間分校');

      click(r.fixture, box(r.fixture, 'wenshan'));
      expect(block(r.fixture)).not.toContain('請至少選一間分校');
      save(r);
      expect(sent()).toMatchObject({ campusIds: ['wenshan'], roles: TEACHING });
      expect(sent()).not.toHaveProperty('permissions');
    });

    it('看全部的管理員改成只當老師：回到原本存的那幾間，不送分校', () => {
      const r = setup({}, { permissions: ALL, campusIds: ['jingmei'], subjectIds: ['s'] });
      r.c.toggleRole('admin', false);
      r.c.toggleRole('teacher', true);
      r.fixture.detectChanges();
      expect(allBox(r.fixture)).toBeNull();
      expect(picked(r.fixture)).toEqual(['jingmei']);
      save(r);
      expect(sent()).toMatchObject({ roles: ['teacher'] });
      expect(sent()).not.toHaveProperty('campusIds');
      expect(sent()).not.toHaveProperty('permissions');
    });

    it.each([
      ['本來就兼老師、看全部', { roles: TEACHING, permissions: ALL }, [] as const],
      ['先勾全部、加老師又拿掉', { roles: ['admin'] }, ['all', 'teacher'] as const],
    ])('拿掉老師、看全部的管理員（%s）：每間都打勾，送出去的分校是空的', (_, target, first) => {
      const r = setup({}, { ...target, campusIds: ['wenshan'], subjectIds: ['s'] });
      if (first.length) {
        click(r.fixture, allBox(r.fixture));
        r.c.toggleRole('teacher', true);
        r.fixture.detectChanges();
        expect(picked(r.fixture)).toEqual(['wenshan']);
      }
      r.c.toggleRole('teacher', false);
      r.fixture.detectChanges();
      expect(picked(r.fixture)).toEqual(['wenshan', 'jingmei', 'xindian']);
      save(r);
      expect(sent()!['campusIds']).toEqual([]);
    });

    it('勾過別間、再勾全部、再加老師：回到原本存的那間，不送分校', () => {
      const r = setup({}, { roles: ['admin'], campusIds: ['wenshan'], subjectIds: ['s'] });
      click(r.fixture, box(r.fixture, 'jingmei'));
      click(r.fixture, allBox(r.fixture));
      r.c.toggleRole('teacher', true);
      r.fixture.detectChanges();
      expect(picked(r.fixture)).toEqual(['wenshan']);
      save(r);
      expect(sent()).not.toHaveProperty('campusIds');
    });

    it('擁有者拿掉老師：照舊不送分校', () => {
      const r = setup(
        { id: 'user-boss' },
        { owner: true, roles: TEACHING, campusIds: ['wenshan'], subjectIds: ['s'] },
      );
      r.c.toggleRole('teacher', false);
      save(r);
      expect(update).toHaveBeenCalledTimes(1);
      expect(sent()).not.toHaveProperty('campusIds');
    });

    it('管理員兼老師沒看全部：寫看得到的也是這幾間；「全部勾選」只勾下面', () => {
      const r = setup({}, { roles: TEACHING, campusIds: ['wenshan'], subjectIds: ['s'] });
      expect(block(r.fixture)).toContain('看得到的資料，也是這幾間。');
      click(r.fixture, pickAll(r.fixture));
      expect(picked(r.fixture)).toEqual(['wenshan', 'jingmei', 'xindian']);
      expect(allBox(r.fixture)!.checked).toBe(false);
      save(r);
      expect(sent()!['campusIds']).toEqual(['wenshan', 'jingmei', 'xindian']);
      expect(sent()).not.toHaveProperty('permissions');
    });

    it('只有老師：沒有「全部分校」；全部勾選、全部不勾都不動停用的那間', () => {
      const r = setup(
        { perms: ['manage_staff'] },
        {
          roles: ['teacher'],
          permissions: [],
          campusIds: ['wenshan', 'closed'],
          subjectIds: ['s'],
        },
      );
      expect(allBox(r.fixture)).toBeNull();
      expect(block(r.fixture)).toContain('在哪幾間分校上課');
      // 原本就掛著的停用分校照列並標出來
      expect(box(r.fixture, 'closed')!.closest('label')!.textContent).toContain('已停用');
      expect(pickAll(r.fixture)!.textContent!.trim()).toBe('全部勾選');
      click(r.fixture, pickAll(r.fixture));
      expect(picked(r.fixture)).toEqual(['wenshan', 'jingmei', 'xindian', 'closed']);
      expect(pickAll(r.fixture)!.textContent!.trim()).toBe('全部不勾');
      click(r.fixture, pickAll(r.fixture));
      expect(picked(r.fixture)).toEqual(['closed']);
      save(r);
      expect(sent()!['campusIds']).toEqual(['closed']);
      expect(sent()).not.toHaveProperty('permissions');
    });

    it('停用的分校：原本沒掛的不列，「全部勾選」也不會送出去', () => {
      const r = setup({}, { roles: ['teacher'], campusIds: ['wenshan'], subjectIds: ['s'] });
      expect(box(r.fixture, 'closed')).toBeNull();
      click(r.fixture, pickAll(r.fixture));
      save(r);
      expect(sent()!['campusIds']).toEqual(['wenshan', 'jingmei', 'xindian']);
    });

    it('擁有者：「全部分校」固定打勾、不能取消；改電話不送分校與權限', () => {
      const r = setup({ id: 'user-boss' }, { owner: true, campusIds: [] });
      expect(allBox(r.fixture)!.checked).toBe(true);
      expect(allBox(r.fixture)!.disabled).toBe(true);
      expect(el(r.fixture).querySelector('[data-campus]')).toBeNull();
      // 看起來也要能存
      expect(el(r.fixture).querySelector('.form-dialog__why')?.textContent ?? '').not.toContain(
        '分校',
      );
      setField(r, 'phone', '0912000111');
      save(r);
      expect(update).toHaveBeenCalledTimes(1);
      expect(sent()).not.toHaveProperty('campusIds');
      expect(sent()).not.toHaveProperty('permissions');
    });

    it('擁有者本來就兼老師、沒分校：存得了；這次才加老師的要選', () => {
      const r = setup(
        { id: 'user-boss' },
        { owner: true, roles: TEACHING, campusIds: [], subjectIds: ['s'] },
      );
      expect(box(r.fixture, 'wenshan')).not.toBeNull();
      save(r);
      expect(update).toHaveBeenCalledTimes(1);
      expect(sent()).not.toHaveProperty('campusIds');

      TestBed.resetTestingModule();
      const added = setup({ id: 'user-boss' }, { owner: true, campusIds: [], subjectIds: ['s'] });
      added.c.toggleRole('teacher', true);
      save(added);
      expect(update).not.toHaveBeenCalled();
    });

    it('該指派分校的人沒分校：照舊要選', () => {
      const r = setup({}, { campusIds: [] });
      save(r);
      expect(update).not.toHaveBeenCalled();
      expect(block(r.fixture)).toContain('請至少選一間分校');
    });
  });

  it('共用殼（#2290）：送出鈕在 form 外但指回表單；Enter（隱式送出）只送一次，送出中再按不重送', () => {
    const { fixture } = setup();
    const el = fixture.nativeElement as HTMLElement;
    const form = el.querySelector('form')!;
    const submit = el.querySelector<HTMLButtonElement>('button[form="staff-form"]')!;

    expect(form.contains(submit)).toBe(false);
    expect(submit.form).toBe(form);
    update.mockReturnValueOnce(NEVER as never); // 讓請求停在送出中
    form.requestSubmit();
    form.requestSubmit();
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('存檔不帶 permissions（API 不動）；角色沒變也不帶 roles', () => {
    const { c } = setup();
    c.save();

    const sent = update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sent).not.toHaveProperty('permissions');
    expect(sent).not.toHaveProperty('roles');
  });

  it('角色有變才帶 roles', () => {
    const { c } = setup();
    c.toggleRole('teacher', true);
    // 老師要選科目，不然驗證擋下
    (c as unknown as { updateForm: (f: string, v: unknown) => void }).updateForm('subjectIds', [
      'subject-1',
    ]);
    c.save();

    expect(update.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ roles: ['admin', 'teacher'] }),
    );
  });

  const roleBox = (el: HTMLElement, role: string) =>
    el.querySelector<HTMLInputElement>(`#role_${role}`)!;
  const note = (el: HTMLElement) => el.querySelector('[data-testid="role-note"]')?.textContent;

  it('機構擁有者改自己：管理員角色停用並寫原因，老師角色可以加（計畫席 12-05）', async () => {
    const { fixture } = setup({ id: 'user-boss', perms: ['*'] }, { owner: true });
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    expect(roleBox(el, 'admin').disabled).toBe(true);
    expect(roleBox(el, 'teacher').disabled).toBe(false);
    expect(note(el)).toBe('機構擁有者一定是管理員，不能拿掉');
  });

  it('擁有者改自己：沒有普通／高級可選，存檔不帶 permissions', () => {
    const { fixture, c } = setup({ id: 'user-boss' }, { owner: true });
    expect((fixture.nativeElement as HTMLElement).querySelector('[data-part="level"]')).toBeNull();
    c.save();
    expect(update.mock.calls[0]?.[1]).not.toHaveProperty('permissions');
  });

  it('不是擁有者改老師：角色、權限、全部分校都不出現，存檔不帶', () => {
    const { fixture, c } = setup(
      { perms: ['manage_staff'] },
      { roles: ['teacher'], permissions: [] },
    );
    const el = fixture.nativeElement as HTMLElement;
    expect(roleBox(el, 'admin')).toBeNull();
    expect(el.querySelector('[data-part="level"]')).toBeNull();
    expect(el.querySelector('[data-testid="campus-all"]')).toBeNull();
    (c as unknown as { updateForm: (f: string, v: unknown) => void }).updateForm('subjectIds', [
      'subject-1',
    ]);
    c.save();
    const sent = update.mock.calls[0]?.[1];
    expect(sent).not.toHaveProperty('roles');
    expect(sent).not.toHaveProperty('permissions');
  });

  it('編輯照現在的級別勾；改成高級只多送權限，原本看全部分校的照留', () => {
    const { fixture, c } = setup({}, { permissions: ['basic_operations', 'all_campuses'] });
    const el = fixture.nativeElement as HTMLElement;
    const radios = [...el.querySelectorAll<HTMLInputElement>('input[name="staff-level"]')];
    expect(radios.map((r) => r.checked)).toEqual([true, false]);
    radios[1].click();
    c.save();
    const sent = update.mock.calls[0]?.[1] as { permissions: string[] };
    expect(sent.permissions).toEqual([...LEVEL_PERMISSIONS.advanced, 'all_campuses']);
    expect(sent).not.toHaveProperty('roles');
  });

  it('對不上普通或高級的（舊的混搭）：兩格都沒勾，要選了才能存', () => {
    const { fixture, c } = setup({}, { permissions: ['manage_courses'] });
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('input[name="staff-level"]:checked').length).toBe(0);
    c.save();
    expect(update).not.toHaveBeenCalled();
  });

  it('Email 是表單裡的唯讀欄位、欄下寫為什麼不能改；編輯沒有副標（R5：使用者 11-05）', () => {
    const { fixture } = setup();
    const el = fixture.nativeElement as HTMLElement;
    const email = el.querySelector<HTMLInputElement>('#staff-email')!;

    expect(email.readOnly).toBe(true);
    expect(email.value).toBe('boss@example.com');
    expect(el.querySelector('#' + email.getAttribute('aria-describedby'))?.textContent).toContain(
      '產生登入連結的查人鍵，不能改',
    );
    expect(el.querySelector('.dialog-header-inline__sub')).toBeNull();
  });
});
