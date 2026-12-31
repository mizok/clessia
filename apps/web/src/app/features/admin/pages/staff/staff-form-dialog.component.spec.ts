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
              campuses: [{ id: 'campus-1', name: '示範分校' }],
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
    // 新增管理員預設只給「日常行政」，其餘建完到權限設定改（#1314 ST2，計畫席 11-05 裁 (a)）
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

/** 編輯表單不再帶權限（#1314 ST2 搬到權限設定）；角色勾選框依 API 規則提早停用（ST3／ST8） */
describe('StaffFormDialogComponent —— 編輯', () => {
  const update = vi.fn((_id: string, _input: unknown) => of({ data: { id: 'staff-1' } }));

  /** 預設被改的人是一般管理員；`owner: true`＝機構擁有者（`*`、isOwner） */
  function setup(
    me: { id?: string; perms?: string[] } = {},
    target: {
      owner?: boolean;
      parentId?: string | null;
      parentInScope?: boolean;
      /** #3651：沒有分校列；campusUnassigned 照 API 給 */
      noCampus?: boolean;
      campusUnassigned?: boolean;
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
                campusIds: target.noCampus ? [] : ['campus-1'],
                campusUnassigned: target.campusUnassigned ?? false,
                subjectIds: [],
                roles: target.roles ?? ['admin'],
                permissions: target.owner ? ['*'] : (target.permissions ?? ['basic_operations']),
                isOwner: !!target.owner,
                parentId: target.parentId ?? null,
                parentInScope: target.parentInScope ?? false,
              },
              campuses: [{ id: 'campus-1', name: '示範分校' }],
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

  // #3651（反方席 12-30）：列上灰字「全部分校」的人改電話不能被「請選擇服務分校」擋住，隨便選一間又清不掉
  describe('服務分校：看得到全部分校、本來沒分校的人可以不選', () => {
    const errorText = (el: HTMLElement) => el.textContent ?? '';

    it('擁有者沒分校：欄位不標必填、寫「看得到全部分校，不用選」；空著存得了，不送 campusIds', () => {
      const { fixture, c } = setup({ id: 'user-boss' }, { owner: true, noCampus: true });
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="staff-campus-optional"]')?.textContent?.trim()).toBe(
        '看得到全部分校，不用選',
      );
      // 動作列：左下不寫「還沒填：服務分校」、存檔鈕不是灰的（看起來能存）
      expect(el.querySelector('.form-dialog__why')?.textContent ?? '').not.toContain('服務分校');
      expect(el.querySelector('button[form="staff-form"]')?.getAttribute('aria-disabled')).not.toBe(
        'true',
      );
      c.save();
      fixture.detectChanges();
      expect(update).toHaveBeenCalledTimes(1);
      expect(update.mock.calls[0]?.[1] as Record<string, unknown>).not.toHaveProperty('campusIds');
      expect(errorText(el)).not.toContain('請選擇服務分校');
    });

    it('在視窗裡勾了老師：恢復必填，沒選分校存不了', () => {
      const { fixture, c } = setup({ id: 'user-boss' }, { owner: true, noCampus: true });
      c.toggleRole('teacher', true);
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="staff-campus-optional"]')).toBeNull();
      expect(el.querySelector('.form-dialog__why')?.textContent).toContain('服務分校');
      c.save();
      fixture.detectChanges();
      expect(update).not.toHaveBeenCalled();
      expect(errorText(el)).toContain('請選擇服務分校');
    });

    it('該指派分校的人（campusUnassigned）沒分校：照舊必填', () => {
      const { fixture, c } = setup({}, { noCampus: true, campusUnassigned: true });
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-testid="staff-campus-optional"]')).toBeNull();
      c.save();
      fixture.detectChanges();
      expect(update).not.toHaveBeenCalled();
      expect(errorText(el)).toContain('請選擇服務分校');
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

  it('不是擁有者改老師：角色、權限、分校範圍三格都不出現，存檔不帶', () => {
    const { fixture, c } = setup(
      { perms: ['manage_staff'] },
      { roles: ['teacher'], permissions: [] },
    );
    const el = fixture.nativeElement as HTMLElement;
    expect(roleBox(el, 'admin')).toBeNull();
    expect(el.querySelector('[data-part="level"]')).toBeNull();
    expect(el.querySelector('[data-part="scope"]')).toBeNull();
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

  it('從指定分校改成看全部、把分校清掉：空的照送', () => {
    const { c } = setup();
    const form = c as unknown as { updateForm: (f: string, v: unknown) => void };
    form.updateForm('allCampuses', true);
    form.updateForm('campusIds', []);
    c.save();
    expect(update.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ campusIds: [], permissions: ['basic_operations', 'all_campuses'] }),
    );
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
