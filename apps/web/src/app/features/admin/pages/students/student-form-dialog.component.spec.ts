import { ToastComponent } from '@shared/components/toast/toast.component';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, Subject, throwError } from 'rxjs';
import { afterEach, vi } from 'vitest';

import { typeSearch } from '../../../../../testing/type-search';

import { SchoolsService } from '@core/schools.service';
import { StudentsService } from '@core/students.service';
import { ParentsService, type Parent } from '@core/parents.service';
import { StudentFormDialogComponent } from './student-form-dialog.component';
import { Router } from '@angular/router';

describe('StudentFormDialogComponent', () => {
  let fixture: ComponentFixture<StudentFormDialogComponent>;
  let component: StudentFormDialogComponent;
  const closeMock = vi.fn();
  const studentsServiceMock = {
    create: vi.fn(() => of({ data: { id: 'student-1' } })),
    update: vi.fn(() => of({ data: { id: 'student-1' } })),
  };
  const schoolsServiceMock = { list: vi.fn(() => of({ data: [] })) };
  const parentsServiceMock = { list: vi.fn(() => of({ data: [] })) };

  function setup(configData: Record<string, unknown>) {
    return TestBed.configureTestingModule({
      imports: [StudentFormDialogComponent],
      providers: [
        MessageService,
        { provide: StudentsService, useValue: studentsServiceMock },
        { provide: SchoolsService, useValue: schoolsServiceMock },
        { provide: ParentsService, useValue: parentsServiceMock },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        { provide: DynamicDialogConfig, useValue: { data: configData } },
      ],
    }).compileComponents();
  }

  beforeEach(() => {
    closeMock.mockClear();
    studentsServiceMock.create.mockClear();
  });

  /**
   * #809 → #1615：toast 的出口是全站唯一的 `<app-toast>`（掛在 App）。元件要是自己
   * `providers: [MessageService]`，`add()` 就只進那一層，全站出口收不到 —— 畫面上零訊號。
   * 查的是**出口渲染出來的訊息**，不是「add 有沒有被呼叫」—— 後者是意圖，前者是結果。
   */
  it('發出的 toast 到得了全站出口 —— 出口裡真的長出訊息（#1615）', async () => {
    await setup({ student: null });
    fixture = TestBed.createComponent(StudentFormDialogComponent);
    fixture.detectChanges();

    const outlet = TestBed.createComponent(ToastComponent);
    fixture.debugElement.injector
      .get(MessageService)
      .add({ severity: 'error', summary: '載入失敗', detail: '無法載入學校清單' });
    fixture.detectChanges();

    outlet.detectChanges();
    expect((outlet.nativeElement as HTMLElement).querySelector('.toast')).not.toBeNull();
  });

  // 用 UTC 讀的話，美洲時區打開再存生日會少一天；要 TZ=America/Los_Angeles 才抓得到
  it('編輯：生日照填當地零點那一天（R34，#3371）', async () => {
    await setup({ student: { id: 'student-1', name: '王小明', birthday: '2012-05-01' } });
    const c = TestBed.createComponent(StudentFormDialogComponent).componentInstance as any;
    expect(c.formData().birthday).toEqual(new Date('2012-05-01T00:00:00'));
  });

  // #364 後續：學生頁「新增學生」沒有預填家長，這條路徑要能挑家長，
  // 才不會跟家長頁的同名選項能力不同。
  it('未預填 parentId 時顯示家長選擇器，並把選到的家長帶進建立請求', async () => {
    await setup({ student: null });
    fixture = TestBed.createComponent(StudentFormDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();

    expect((component as unknown as { showParentPicker: () => boolean }).showParentPicker()).toBe(
      true,
    );

    const parent: Parent = {
      id: 'parent-1',
      userId: 'u1',
      orgId: 'org1',
      name: '王大明',
      phone: '0912345678',
      email: null,
      loginAccount: '0912345678',
      status: 'active',
      studentCount: 1,
      studentNames: [],
      notes: null,
      createdAt: '',
      updatedAt: '',
    };
    const c = component as unknown as {
      onParentChange: (v: Parent | string | null) => void;
      formData: { set: (v: unknown) => void };
      save: () => void;
    };
    c.onParentChange(parent);
    c.formData.set({
      name: '小明',
      grade: 'P1',
      schoolId: 'school-1',
      birthday: null,
      gender: null,
      phone: '',
      email: '',
      address: '',
      emergencyContactName: '',
      emergencyContactPhone: '',
      notes: '',
    });

    c.save();

    expect(studentsServiceMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ parentId: 'parent-1' }),
    );
  });

  /** 沒搜成寫成「找不到」，使用者會再建一位重複的家長；只有搜成功且 0 筆才算找不到 */
  describe('搜尋家長：找不到跟沒搜成要分開寫', () => {
    const NOT_FOUND = '找不到這位家長';

    beforeEach(async () => {
      vi.useFakeTimers();
      await setup({ student: null });
      fixture = TestBed.createComponent(StudentFormDialogComponent);
      fixture.detectChanges();
    });
    afterEach(() => {
      vi.useRealTimers();
      fixture.destroy();
      vi.unstubAllGlobals(); // 清單收起時也會問 matchMedia，要在拆掉畫面之後
    });

    const type = (text: string) => typeSearch(fixture, '#student-form-dialog-2', text);
    const alert = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-part="parent-search-error"]')
        ?.textContent?.trim();
    const fail = (status: number, error: unknown = null) =>
      parentsServiceMock.list.mockReturnValueOnce(throwError(() => ({ status, error })) as never);

    it('搜尋成功、0 筆：才寫找不到，沒有錯誤', async () => {
      await type('林');
      expect(document.body.textContent).toContain(NOT_FOUND);
      expect(document.body.textContent).not.toContain('No results found');
      expect(alert()).toBeUndefined();
    });

    it.each([
      ['沒有權限', 403, '你沒有搜尋家長的權限，請找有權限的管理員。'],
      ['連不上', 0, '連不上伺服器，搜尋家長沒有完成。檢查網路後再試一次。'],
      ['伺服器出錯', 500, '系統出了點問題，還不知道有沒有這位家長。請稍後再搜尋一次。'],
    ])('%s（%i）：寫原因，不寫找不到', async (_name, status, text) => {
      fail(status, { error: 'Internal Server Error' });
      await type('林');
      expect(alert()).toBe(text);
      expect(document.body.textContent).not.toContain(NOT_FOUND);
    });

    it('改字再搜、這次搜成功：錯誤收掉', async () => {
      fail(500);
      await type('林');
      expect(alert()).toBeDefined();
      await type('林淑');
      expect(alert()).toBeUndefined();
      expect(document.body.textContent).toContain(NOT_FOUND);
    });

    it('上一次搜尋比較晚才失敗：不蓋掉新的結果', async () => {
      const slow = new Subject<never>();
      parentsServiceMock.list.mockReturnValueOnce(slow as never);
      await type('林');
      await type('林淑');
      slow.error({ status: 500 });
      fixture.detectChanges();
      expect(alert()).toBeUndefined();
    });
  });

  it('已預填 parentId（從家長頁開啟）時不顯示家長選擇器，直接用預填值', async () => {
    await setup({ student: null, parentId: 'parent-2' });
    fixture = TestBed.createComponent(StudentFormDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();

    expect((component as unknown as { showParentPicker: () => boolean }).showParentPicker()).toBe(
      false,
    );

    const c = component as unknown as {
      formData: { set: (v: unknown) => void };
      save: () => void;
    };
    c.formData.set({
      name: '小明',
      grade: 'P1',
      schoolId: 'school-1',
      birthday: null,
      gender: null,
      phone: '',
      email: '',
      address: '',
      emergencyContactName: '',
      emergencyContactPhone: '',
      notes: '',
    });

    c.save();

    expect(studentsServiceMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ parentId: 'parent-2' }),
    );
  });

  /**
   * #716：送出鍵原本是 `[disabled]="!isFormValid()"`。
   *
   * **方向由 #664 定了**（人員表單）：`disabled` 是把「為什麼不行」藏起來，
   * 而那正是使用者最需要知道的 —— **按不下去的按鈕不會解釋原因，按得下去的才會**。
   * 家長表單已經是新方向，學生表單是舊的那一版。
   */
  describe('#716 送出鍵改成欄位級錯誤', () => {
    async function renderEmptyForm() {
      await setup({ student: null });
      fixture = TestBed.createComponent(StudentFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      return fixture;
    }

    const submitButton = (): HTMLButtonElement =>
      [...fixture.nativeElement.querySelectorAll('button')].find((b) =>
        (b as HTMLElement).textContent?.includes('建立學生'),
      ) as HTMLButtonElement;

    it('必填全空時送出鍵仍然可以按', async () => {
      await renderEmptyForm();

      expect(submitButton()).toBeTruthy();
      expect(submitButton().disabled).toBe(false);
    });

    it('按下去逐欄顯示錯誤，而且不送出請求', async () => {
      await renderEmptyForm();

      submitButton().click();
      fixture.detectChanges();

      const text = fixture.nativeElement.textContent as string;
      expect(text).toContain('請填寫姓名');
      expect(text).toContain('請選擇年級');
      expect(text).toContain('請選擇就讀學校');

      // **沒有送出** —— 驗證沒過就不會打 API，誤觸的代價只是看到錯誤訊息
      expect(studentsServiceMock.create).not.toHaveBeenCalled();
    });

    /**
     * **一次收集全部**，不是遇到第一個就停 —— 照 #664 的形狀：
     * 使用者一次看到所有要補的東西，不用「修一個、再按一次、再發現下一個」。
     */
    it('三個必填一次全部標出來，不是一次一個', async () => {
      await renderEmptyForm();

      submitButton().click();
      fixture.detectChanges();

      const errors = (component as unknown as { errors: () => Record<string, string> }).errors();
      expect(Object.keys(errors).sort()).toEqual(['grade', 'name', 'schoolId']);
    });

    it('改動一個欄位就清掉它的錯誤 —— 錯誤是「上次送出時的狀態」，不是永久標籤', async () => {
      await renderEmptyForm();
      submitButton().click();
      fixture.detectChanges();

      (
        component as unknown as {
          updateForm: (f: string, v: unknown) => void;
        }
      ).updateForm('name', '王小明');
      fixture.detectChanges();

      const errors = (component as unknown as { errors: () => Record<string, string> }).errors();
      expect(errors['name']).toBeUndefined();
      // 沒碰的那兩個要還在 —— 否則就變成「改一個欄位把全部錯誤洗掉」
      expect(errors['grade']).toBeTruthy();
      expect(errors['schoolId']).toBeTruthy();
    });

    /**
     * **反向對照**：擋住「把 `disabled` 整個拿掉」那種過頭的修法。
     *
     * `loading()` 期間必須還是 disabled —— 那顆按鈕**按下去會產生後果**
     * （重複建立學生），而 #664 的判準本來就把這種情況列為例外。
     */
    it('送出中仍然 disabled —— 這一顆按下去會產生後果', async () => {
      await renderEmptyForm();

      // **必填先填滿** —— 不填的話這條會因為「表單無效」而通過，
      // 那跟 `loading()` 沒有關係，測試就證明不了它要證明的事。
      const c = component as unknown as {
        updateForm: (f: string, v: unknown) => void;
        loading: { set: (v: boolean) => void };
      };
      c.updateForm('name', '王小明');
      c.updateForm('grade', 'P5');
      c.updateForm('schoolId', 'school-1');
      fixture.detectChanges();
      expect(submitButton().disabled).toBe(false);

      c.loading.set(true);
      fixture.detectChanges();

      expect(submitButton().disabled).toBe(true);
    });
  });

  describe('送出被擋：捲到第一個錯的欄位並放進游標（#3566）', () => {
    const frame = () => new Promise((r) => requestAnimationFrame(r));
    async function press(filled: Record<string, unknown>) {
      await setup({ student: null });
      fixture = TestBed.createComponent(StudentFormDialogComponent);
      fixture.detectChanges();
      const c = fixture.componentInstance as any;
      for (const [k, v] of Object.entries(filled)) c.updateForm(k, v);
      c.save();
      fixture.detectChanges();
      await fixture.whenStable();
      await frame();
      return fixture.nativeElement as HTMLElement;
    }
    const ok = { name: '小明', grade: 'P1', schoolId: 'school-1' };

    it.each([
      ['都沒填 → 最上面的姓名', {}, 'student-form-dialog-1', '姓名'],
      ['只缺年級', { ...ok, grade: null }, 'student-form-dialog-3', '年級'],
      ['只缺學校', { ...ok, schoolId: '' }, 'student-form-dialog-4', '學校'],
    ])('%s：游標在那一欄，念得到錯誤訊息', async (_, filled, id, word) => {
      const el = await press(filled);
      const field = document.activeElement!;
      expect(field.id).toBe(id);
      expect(field.getAttribute('aria-invalid')).toBe('true');
      const msg = el.querySelector(`#${field.getAttribute('aria-describedby')}`);
      expect(msg?.textContent).toContain(word);
    });

    it('改好那一欄：不再標錯', async () => {
      const el = await press({ ...ok, grade: null });
      (fixture.componentInstance as any).updateForm('grade', 'P2');
      fixture.detectChanges();
      await fixture.whenStable();
      expect(el.querySelector('[aria-invalid="true"]')).toBeNull();
    });

    it('都填對：送出，不動游標', async () => {
      await press(ok);
      expect(studentsServiceMock.create).toHaveBeenCalled();
      expect(document.activeElement).toBe(document.body);
    });
  });

  describe('新增前先問同名（#3762）', () => {
    const same = {
      status: 409,
      error: {
        code: 'SAME_NAME_STUDENTS',
        students: [
          {
            studentId: 'old-1',
            name: '王小明',
            grade: 'J2',
            schoolName: '景美國中',
            parentNames: [],
            birthday: null,
            isActive: true,
          },
        ],
        hiddenElsewhere: false,
      },
    };
    const open = async (data: Record<string, unknown>) => {
      await setup({ student: null, ...data });
      fixture = TestBed.createComponent(StudentFormDialogComponent);
      const c = fixture.componentInstance as any;
      fixture.detectChanges();
      c.updateForm('name', '王小明');
      c.updateForm('grade', 'J2');
      c.updateForm('schoolId', 'school-1');
      return c;
    };
    const buttons = () =>
      [
        ...(fixture.nativeElement as HTMLElement).querySelectorAll('app-same-name-confirm button'),
      ] as HTMLButtonElement[];
    const press = (text: string) => {
      buttons()
        .find((b) => b.textContent?.trim() === text)!
        .click();
      fixture.detectChanges();
    };

    it('有同名：不關窗、不跳錯誤 toast，列出同名的學生', async () => {
      const c = await open({});
      studentsServiceMock.create.mockReturnValueOnce(throwError(() => same) as never);
      c.save();
      fixture.detectChanges();
      expect(closeMock).not.toHaveBeenCalled();
      expect(buttons().map((b) => b.textContent?.trim())).toEqual([
        '就是這位',
        '是另一位，照樣新增',
      ]);
      expect(c.loading()).toBe(false);
      // 選擇都在清單裡：底部不再有第二顆主要按鈕
      expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('建立學生');
    });

    it('「是另一位」：同一份資料帶 sameName: new 再送', async () => {
      const c = await open({});
      studentsServiceMock.create.mockReturnValueOnce(throwError(() => same) as never);
      c.save();
      fixture.detectChanges();
      press('是另一位，照樣新增');
      expect(studentsServiceMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ name: '王小明', sameName: 'new' }),
      );
      expect(closeMock).toHaveBeenCalled();
    });

    it('沒有家長要掛、「就是這位」：不建，關窗打開那位學生的頁面（討論席 a）', async () => {
      const c = await open({});
      const nav = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      studentsServiceMock.create.mockReturnValueOnce(throwError(() => same) as never);
      c.save();
      fixture.detectChanges();
      press('就是這位');
      expect(studentsServiceMock.create).toHaveBeenCalledTimes(1);
      expect(closeMock).toHaveBeenCalledWith();
      expect(nav).toHaveBeenCalledWith(['/admin/students', 'old-1'], { replaceUrl: false });
    });

    it('從家長頁來（有家長）、「就是這位」：帶 studentId 再送，後端掛上那位；會講家長看得到什麼', async () => {
      const c = await open({ parentId: 'parent-1' });
      studentsServiceMock.create.mockReturnValueOnce(throwError(() => same) as never);
      c.save();
      fixture.detectChanges();
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('這位家長會看得到');
      press('就是這位');
      expect(studentsServiceMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ parentId: 'parent-1', sameName: { studentId: 'old-1' } }),
      );
    });

    it('問的時候表單先收起來、只留問題，焦點在問題；「回去改資料」打開原本填好的表單', async () => {
      const c = await open({});
      document.body.appendChild(fixture.nativeElement);
      c.updateForm('notes', '對花生過敏');
      studentsServiceMock.create.mockReturnValueOnce(throwError(() => same) as never);
      c.save();
      fixture.detectChanges();
      const root = fixture.nativeElement as HTMLElement;
      const fields = () => root.querySelector<HTMLElement>('[data-part="student-form-fields"]')!;
      expect(fields().className).toBe('hidden');
      expect(document.activeElement).toBe(root.querySelector('app-same-name-confirm h3'));

      [...root.querySelectorAll('button')]
        .find((b) => b.textContent?.trim() === '回去改資料')!
        .click();
      fixture.detectChanges();
      expect(fields().className).toBe('contents');
      expect(buttons()).toHaveLength(0);
      expect(c.formData()).toMatchObject({ name: '王小明', notes: '對花生過敏' });
      expect(document.activeElement).toBe(root.querySelector('#student-form-dialog-1'));
      expect(root.textContent).toContain('建立學生');
      root.remove();
    });

    it('改了名字：舊的同名名單收掉', async () => {
      const c = await open({});
      studentsServiceMock.create.mockReturnValueOnce(throwError(() => same) as never);
      c.save();
      c.updateForm('name', '王小華');
      fixture.detectChanges();
      expect(buttons()).toHaveLength(0);
    });
  });
});
