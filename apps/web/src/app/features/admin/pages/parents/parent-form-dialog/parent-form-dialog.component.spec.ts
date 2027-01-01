import { signal } from '@angular/core';
import { SystemClockService } from '@core/system-clock.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { NgModel } from '@angular/forms';
import { By } from '@angular/platform-browser';
import { AutoComplete } from 'primeng/autocomplete';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { afterEach, vi } from 'vitest';

import { typeSearch } from '../../../../../../testing/type-search';

import { ParentsService } from '@core/parents.service';
import { StudentsService, type Student } from '@core/students.service';
import { AuthService } from '@core/auth.service';
import { SchoolsService } from '@core/schools.service';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { BillingCalendarsService } from '@core/billing-calendars.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { ParentFormDialogComponent } from './parent-form-dialog.component';
import { MessageService } from 'primeng/api';

describe('ParentFormDialogComponent', () => {
  let fixture: ComponentFixture<ParentFormDialogComponent>;
  let component: ParentFormDialogComponent;
  const closeMock = vi.fn();
  const parentsServiceMock = {
    create: vi.fn(() => of({ data: { id: 'parent-1' }, loginUrl: null })),
    update: vi.fn(() => of({ data: { id: 'parent-1' } })),
  };

  const studentsServiceMock = { list: vi.fn(() => of({ data: [] })) };
  const messagesMock = { add: vi.fn() };
  // 預設不受分校限制（有 all_campuses）；#2801 的受限情境自己換
  let permissions: string[] = ['all_campuses'];
  const authMock = { hasPermission: (p: string) => permissions.includes(p) };
  // 編輯模式的測試會換 data（元件建構時讀），afterEach 換回新增
  const configMock: { data: { parent: unknown; prefill?: unknown } } = { data: { parent: null } };
  const schools = [
    { id: 'sch-1', name: '信義國中', shortName: '信義' },
    { id: 'sch-2', name: '大安國中', shortName: null },
  ];

  beforeEach(async () => {
    closeMock.mockClear();
    parentsServiceMock.create.mockClear();

    await TestBed.configureTestingModule({
      imports: [ParentFormDialogComponent],
      providers: [
        { provide: ParentsService, useValue: parentsServiceMock },
        { provide: MessageService, useValue: messagesMock },
        { provide: StudentsService, useValue: studentsServiceMock },
        { provide: AuthService, useValue: authMock },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        { provide: DynamicDialogConfig, useValue: configMock },
        { provide: SchoolsService, useValue: { list: () => of({ data: schools }) } },
        // 報名類轉入的方案欄（#2899）；方案欄自己的行為在它的 spec
        { provide: FeeTemplatesService, useValue: { list: () => of({ data: [] }) } },
        { provide: BillingCalendarsService, useValue: { list: () => of({ data: [] }) } },
        { provide: EnrollmentsService, useValue: { prorationPreview: () => of(null) } },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ParentFormDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  });

  it('選好的孩子寫出是誰（表單的儲存就是確認，#3762）；別的分校有同名全名才寫那句', async () => {
    const c = component as unknown as { selectedStudents: { set: (s: unknown[]) => void } };
    c.selectedStudents.set([
      {
        id: 'st-1',
        name: '周子芸',
        grade: 'J2',
        school: { id: 's1', name: '景美國中', shortName: null },
        parentNames: ['吳志偉'],
      },
    ]);
    fixture.detectChanges();
    await fixture.whenStable(); // ngModel 下一輪才寫進元件
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-part="kid-chip"]')?.textContent?.trim()).toBe(
      '周子芸（國二 · 景美國中 · 家長 吳志偉）',
    );

    vi.useFakeTimers();
    studentsServiceMock.list.mockReturnValueOnce(
      of({ data: [], meta: { elsewhere: true } }) as never,
    );
    await typeSearch(fixture, '#parent-kids', '張別校');
    expect(el.querySelector('[data-part="student-elsewhere"]')?.textContent?.trim()).toBe(
      '別的分校也有同名的學生，請先請總管理者確認是不是同一位。',
    );
    vi.useRealTimers();
    fixture.destroy();
    vi.unstubAllGlobals();
  });

  it('報名生效日是台灣的今天，不看裝置日期（R34，#3371）', () => {
    Object.defineProperty(TestBed.inject(SystemClockService), 'todayTaipei', {
      value: signal('2031-08-01'),
    });
    const c = TestBed.createComponent(ParentFormDialogComponent).componentInstance as any;
    expect(c.today).toBe('2031-08-01');
  });

  // 按鈕刻意不 disable——原本的 [disabled]="!isFormValid()" 會把「為什麼不行」
  // 藏起來：使用者填完唯一標星號的姓名，按鈕仍是灰的，卻不知道還缺 Email/手機。
  it('姓名留空時按下建立會說出來，不是靜默沒反應', () => {
    (component as unknown as { save: () => void }).save();
    fixture.detectChanges();

    expect(parentsServiceMock.create).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('還沒填：姓名');
  });

  it('姓名填了但 Email/手機都空時，說出還缺哪個', () => {
    const c = component as unknown as {
      updateForm: (field: string, value: string) => void;
      save: () => void;
    };
    c.updateForm('name', '王小明');
    c.save();
    fixture.detectChanges();

    expect(parentsServiceMock.create).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain('Email 和手機至少填一個');
  });

  it('姓名 + 其中一項聯絡方式都有時，正常送出', () => {
    const c = component as unknown as {
      updateForm: (field: string, value: string) => void;
      save: () => void;
    };
    c.updateForm('name', '王小明');
    c.updateForm('phone', '0912345678');
    c.save();

    expect(parentsServiceMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: '王小明', phone: '0912345678' }),
    );
    expect(closeMock).toHaveBeenCalled();
  });

  /** 沒搜成寫成「找不到」，使用者會再建一位重複的學生（#3726） */
  describe('搜尋學生：找不到跟沒搜成要分開寫', () => {
    const INPUT = '#parent-kids';
    const alert = () =>
      (fixture.nativeElement as HTMLElement)
        .querySelector('[data-part="student-search-error"]')
        ?.textContent?.trim();
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
      vi.useRealTimers();
      fixture.destroy();
      vi.unstubAllGlobals(); // 清單收起時也會問 matchMedia，要在拆掉畫面之後
    });

    it.each([
      ['沒有權限', 403, '你沒有搜尋學生的權限，請找有權限的管理員。'],
      ['連不上', 0, '連不上伺服器，搜尋學生沒有完成。檢查網路後再試一次。'],
      ['伺服器出錯', 500, '系統出了點問題，還不知道有沒有這位學生。請稍後再搜尋一次。'],
    ])('%s（%i）：寫原因，不寫找不到', async (_name, status, text) => {
      studentsServiceMock.list.mockReturnValueOnce(throwError(() => ({ status })) as never);
      await typeSearch(fixture, INPUT, '王');
      expect(alert()).toBe(text);
      expect(document.body.textContent).not.toContain('找不到這位學生');
    });

    it('搜尋成功、0 筆：才寫找不到，沒有錯誤', async () => {
      await typeSearch(fixture, INPUT, '王');
      expect(document.body.textContent).toContain('找不到這位學生');
      expect(alert()).toBeUndefined();
    });

    it('搜到的都已經選了：寫已經在名單上，不寫找不到', async () => {
      (component as any).selectedStudents.set([{ id: 's1', name: '王小明' }]);
      studentsServiceMock.list.mockReturnValueOnce(
        of({ data: [{ id: 's1', name: '王小明' }] }) as never,
      );
      await typeSearch(fixture, INPUT, '王');
      expect(document.body.textContent).toContain(
        '搜到的學生都已經在名單上了。要找別人，請多打幾個字。',
      );
      expect(document.body.textContent).not.toContain('找不到這位學生');
    });
  });

  // #1008：驗證其實是「姓名必填、Email／手機二擇一」—— 星號只能標姓名。
  // dialog-frame.md form 規則（#2375 二讀）：送出鈕在殼的底部列、指回 form，只走 form 的 submit 一條路
  describe('送出只走 form submit', () => {
    const fill = () => {
      const c = component as unknown as { formData: { set: (v: unknown) => void; (): object } };
      c.formData.set({ ...c.formData(), name: '王媽媽', phone: '0912345678' });
      fixture.detectChanges();
    };
    const form = () => (fixture.nativeElement as HTMLElement).querySelector('form#parent-form')!;

    it('點送出鈕：送一次（鈕是 type=submit、指回 form）', () => {
      fill();
      const btn = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
        'button[type="submit"][form="parent-form"]',
      )!;
      expect(btn).not.toBeNull();
      btn.click();
      expect(parentsServiceMock.create).toHaveBeenCalledTimes(1);
    });

    it('欄位按 Enter（form submit）：送一次', () => {
      fill();
      form().dispatchEvent(new Event('submit', { cancelable: true }));
      expect(parentsServiceMock.create).toHaveBeenCalledTimes(1);
    });
  });

  it('必填星號只標姓名；Email／手機旁寫「至少填一個」', () => {
    const el = fixture.nativeElement as HTMLElement;
    const stars = el.querySelectorAll('label .text-error-700');
    expect(stars).toHaveLength(1);
    expect(stars[0].closest('label')?.textContent).toContain('姓名');
    expect(el.textContent).toContain('至少填一個');
  });

  it('新增時有「關聯學生」欄，選了學生就把 studentIds 一起送出', () => {
    expect(fixture.nativeElement.textContent).toContain('關聯學生');
    const c = component as unknown as {
      updateForm: (field: string, value: string) => void;
      selectedStudents: { set: (v: Student[]) => void };
      save: () => void;
    };
    c.updateForm('name', '王媽媽');
    c.updateForm('phone', '0912345678');
    c.selectedStudents.set([
      { id: 's1', name: '小明' },
      { id: 's2', name: '小華' },
    ] as Student[]);
    c.save();

    expect(parentsServiceMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ studentIds: ['s1', 's2'] }),
    );
  });

  // #2899：新增家長時順便新建學生；公開申請轉入時預填
  describe('新建學生、關係、轉入（#2899）', () => {
    type C = {
      updateForm: (field: string, value: string) => void;
      updateNewStudent: (p: object) => void;
      newStudentOpen: { set: (v: boolean) => void };
      newStudent: () => { name: string; grade: string | null; schoolId: string | null };
      relation: { set: (v: string) => void };
      plan: { set: (v: unknown) => void };
      selectedStudents: { set: (v: Student[]) => void };
      save: () => void;
    };
    const make = (prefill?: object) => {
      configMock.data = { parent: null, ...(prefill ? { prefill } : {}) };
      fixture = TestBed.createComponent(ParentFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      parentsServiceMock.create.mockClear();
      return component as unknown as C;
    };
    const text = () => (fixture.nativeElement as HTMLElement).textContent!;
    afterEach(() => {
      permissions = ['all_campuses'];
      configMock.data = { parent: null };
    });

    it('一般新增：預設不建學生，只帶關係；按〔＋ 新建學生〕才出現新學生欄', () => {
      const c = make();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-part="new-student"]')).toBeNull();
      c.updateForm('name', '王媽媽');
      c.updateForm('phone', '0912345678');
      c.relation.set('母');
      c.save();
      expect(parentsServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({ relation: '母' }),
      );
      expect(parentsServiceMock.create.mock.calls[0]).not.toContainEqual(
        expect.objectContaining({ newStudent: expect.anything() }),
      );

      el.querySelector<HTMLButtonElement>('[data-part="open-new-student"]')!.click();
      fixture.detectChanges();
      expect(el.querySelector('[data-part="new-student"]')).not.toBeNull();
    });

    it('打開新學生：姓名、年級沒填說出來；填了就跟家長一起送', () => {
      const c = make();
      c.updateForm('name', '王媽媽');
      c.updateForm('phone', '0912345678');
      c.newStudentOpen.set(true);
      c.save();
      fixture.detectChanges();
      expect(text()).toContain('還沒填：學生姓名');

      c.updateNewStudent({ name: '王小明' });
      c.save();
      fixture.detectChanges();
      expect(text()).toContain('還沒選：學生年級');

      c.updateNewStudent({ grade: 'J2', schoolId: 'sch-2' });
      c.save();
      expect(parentsServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          newStudent: { name: '王小明', grade: 'J2', schoolId: 'sch-2' },
        }),
      );
    });

    it('申請預填：學校用名字（或簡稱）比對；比不到留空', () => {
      expect(
        make({ newStudent: { name: '王小明', grade: 'J2', schoolName: '信義' } }).newStudent(),
      ).toEqual({ name: '王小明', grade: 'J2', schoolId: 'sch-1' });
      expect(
        make({ newStudent: { name: '王小明', grade: 'J2', schoolName: '不存在國中' } }).newStudent()
          .schoolId,
      ).toBeNull();
    });

    const ENROLL = { classId: 'class-a', label: '國二數學 A（信義校）', isWaitlist: true };
    const PLAN = { billingMode: 'monthly', feeTemplateId: 'fee-1' };

    it('報名類轉入：寫出報到哪班、候補提醒；方案沒填好擋下；填好帶 enroll 送', () => {
      const c = make({
        name: '王媽媽',
        phone: '0912345678',
        relation: '母',
        newStudent: { name: '王小明', grade: 'J2', schoolName: null },
        enroll: ENROLL,
      });
      expect(text()).toContain('報名到 國二數學 A（信義校），同時開第一張帳單');
      expect(text()).toContain('候補');
      c.save();
      fixture.detectChanges();
      expect(parentsServiceMock.create).not.toHaveBeenCalled();
      expect(text()).toContain('還沒填好報名方案');

      c.plan.set(PLAN);
      c.save();
      expect(parentsServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          relation: '母',
          newStudent: { name: '王小明', grade: 'J2', schoolId: null },
          enroll: { classId: 'class-a', ...PLAN },
        }),
      );
    });

    it('受限管理員、報名類轉入：不用另掛孩子（新學生報到他分校的班）', () => {
      permissions = [];
      const c = make({
        name: '王媽媽',
        phone: '0912345678',
        newStudent: { name: '王小明', grade: 'J2' },
        enroll: ENROLL,
      });
      c.plan.set(PLAN);
      c.save();
      expect(parentsServiceMock.create).toHaveBeenCalledTimes(1);
    });

    it('受限管理員、試聽類轉入：要另掛一位在他分校有報名的孩子，說清楚為什麼', () => {
      permissions = [];
      const c = make({
        name: '王媽媽',
        phone: '0912345678',
        newStudent: { name: '王小明', grade: 'J2' },
        trial: {
          courseId: 'course-a',
          classId: 'class-a',
          label: '國二數學 A',
          preferredTimes: '週三晚上',
          note: null,
        },
      });
      expect(text()).toContain('建好後接著安排試聽：國二數學 A');
      c.save();
      fixture.detectChanges();
      expect(parentsServiceMock.create).not.toHaveBeenCalled();
      expect(text()).toContain('新學生報名後才算你的分校：還要選一位在你分校有報名的孩子');

      c.selectedStudents.set([{ id: 's1', name: '小明' }] as Student[]);
      c.save();
      expect(parentsServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({
          studentIds: ['s1'],
          trial: {
            courseId: 'course-a',
            classId: 'class-a',
            preferredTimes: '週三晚上',
            note: null,
          },
        }),
      );
    });

    it('建好：關閉帶回新學生、帳單、試聽申請（申請頁接著標已轉入、開安排試聽）', () => {
      const c = make({ name: '王媽媽', phone: '0912345678' });
      parentsServiceMock.create.mockReturnValueOnce(
        of({
          data: { id: 'parent-1' },
          loginUrl: null,
          newStudentId: 'stu-new',
          invoice: null,
          trialRequestId: 'tr-1',
        }) as never,
      );
      closeMock.mockClear();
      c.save();
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'created',
          newStudentId: 'stu-new',
          trialRequestId: 'tr-1',
        }),
      );
    });
  });

  describe('受分校限制的管理員一定要掛孩子（#2801）', () => {
    beforeEach(() => {
      permissions = [];
      fixture = TestBed.createComponent(ParentFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
    });
    afterEach(() => {
      permissions = ['all_campuses'];
      configMock.data = { parent: null };
    });

    it('編輯模式不要求孩子：沒選孩子也送得出去，不出現「還沒選：關聯學生」（孩子由詳情對話框管）', () => {
      configMock.data = {
        parent: { id: 'parent-1', name: '王媽媽', email: null, phone: '0912345678', notes: null },
      };
      fixture = TestBed.createComponent(ParentFormDialogComponent);
      component = fixture.componentInstance;
      fixture.detectChanges();
      parentsServiceMock.update.mockClear();

      (component as unknown as { save: () => void }).save();
      fixture.detectChanges();

      expect(fixture.nativeElement.textContent).not.toContain('還沒選：關聯學生');
      expect(parentsServiceMock.update).toHaveBeenCalledWith(
        'parent-1',
        expect.objectContaining({ name: '王媽媽' }),
      );
    });

    it('送出失敗後選了孩子：錯誤訊息清掉', () => {
      parentsServiceMock.create.mockReturnValueOnce(
        throwError(() => ({ error: { error: '有孩子不在你的分校範圍內' } })) as never,
      );
      const c = fill();
      c.selectedStudents.set([{ id: 's1', name: '小明' }] as Student[]);
      c.save();
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain('有孩子不在你的分校範圍內');

      // 走 template 的 ngModelChange（跟使用者在下拉選孩子同一條路）
      fixture.debugElement
        .query(By.directive(AutoComplete))
        .injector.get(NgModel)
        .viewToModelUpdate([{ id: 's2', name: '小華' }]);
      fixture.detectChanges();

      expect(fixture.nativeElement.textContent).not.toContain('有孩子不在你的分校範圍內');
    });

    const fill = () => {
      const c = component as unknown as {
        updateForm: (field: string, value: string) => void;
        selectedStudents: { set: (v: Student[]) => void };
        save: () => void;
      };
      c.updateForm('name', '王媽媽');
      c.updateForm('phone', '0912345678');
      return c;
    };

    it('關聯學生標必填，欄位下寫為什麼', () => {
      const el = fixture.nativeElement as HTMLElement;
      const kidsLabel = el.querySelector('label[for="parent-kids"]');
      expect(kidsLabel?.querySelector('.text-error-700')).not.toBeNull();
      expect(el.querySelector('[data-part="kids-required-hint"]')?.textContent?.trim()).toBe(
        '你只看得到孩子在你分校有報名的家長，先掛上孩子才找得回來',
      );
    });

    it('沒選孩子按建立：不送出，動作列寫「還沒選：關聯學生」', () => {
      fill().save();
      fixture.detectChanges();

      expect(parentsServiceMock.create).not.toHaveBeenCalled();
      expect(fixture.nativeElement.textContent).toContain('還沒選：關聯學生');
    });

    it('選了孩子就送出，帶 studentIds', () => {
      const c = fill();
      c.selectedStudents.set([{ id: 's1', name: '小明' }] as Student[]);
      c.save();

      expect(parentsServiceMock.create).toHaveBeenCalledWith(
        expect.objectContaining({ studentIds: ['s1'] }),
      );
    });
  });

  it('不受限：關聯學生不是必填、沒有那行說明', () => {
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('label[for="parent-kids"] .text-error-700')).toBeNull();
    expect(el.querySelector('[data-part="kids-required-hint"]')).toBeNull();
  });

  it('沒選學生時不送 studentIds', () => {
    const c = component as unknown as {
      updateForm: (field: string, value: string) => void;
      save: () => void;
    };
    c.updateForm('name', '王媽媽');
    c.updateForm('phone', '0912345678');
    c.save();

    const input = (parentsServiceMock.create.mock.calls.at(-1) as unknown as [object])[0];
    expect(input).not.toHaveProperty('studentIds', expect.anything());
  });

  /**
   * #1245：從公開申請「建立家長」—— 新增模式，但欄位先帶好申請人填的。
   * `prefill` 不是 `parent`：有 `parent` 會變成編輯模式（打 update 而不是 create）。
   */
  /**
   * #1844：Email／手機是本機構教職員的帳號 → 後端 409 STAFF_ACCOUNT_EXISTS。
   * 表單改成確認「把 ○○ 設為家長」，按下去同一份表單帶 linkExistingUserId 再送一次。
   */
  describe('Email／手機是本機構教職員的帳號（#1844）', () => {
    const staffExists = () =>
      throwError(() => ({
        error: {
          error: '這是 王老師（教職員）的帳號，要把他設為家長嗎？',
          code: 'STAFF_ACCOUNT_EXISTS',
          details: { userId: 'u-teacher', staffName: '王老師' },
        },
      }));
    const fill = () => {
      const c = component as unknown as {
        updateForm: (field: string, value: string) => void;
        save: () => void;
        confirmLink: () => void;
      };
      c.updateForm('name', '王老師家長');
      c.updateForm('email', 'wang@example.com');
      return c;
    };

    it('第一次送出 → 顯示確認（寫出會用的名字），不關閉、不顯示錯誤', () => {
      parentsServiceMock.create.mockReturnValueOnce(staffExists() as never);
      fill().save();
      fixture.detectChanges();

      const text = fixture.nativeElement.textContent as string;
      expect(text).toContain('這是 王老師（教職員）的帳號，要把他設為家長嗎？');
      expect(text).toContain('家長資料會用「王老師」這個名字');
      expect(text).not.toContain('請稍後再試');
      expect(closeMock).not.toHaveBeenCalled();
    });

    it('按「設為家長」→ 同一份表單帶 linkExistingUserId 再送，關閉時標記 linkedStaff', () => {
      parentsServiceMock.create.mockReturnValueOnce(staffExists() as never);
      const c = fill();
      c.save();
      c.confirmLink();

      expect(parentsServiceMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ email: 'wang@example.com', linkExistingUserId: 'u-teacher' }),
      );
      expect(closeMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'created', linkedStaff: true }),
      );
    });

    it('改了 Email → 確認作廢（那是另一個人了），再送出不帶 linkExistingUserId', () => {
      parentsServiceMock.create.mockReturnValueOnce(staffExists() as never);
      const c = fill();
      c.save();
      c.updateForm('email', 'other@example.com');
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).not.toContain('要把他設為家長嗎');

      c.save();
      expect(parentsServiceMock.create).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ linkExistingUserId: expect.anything() }),
      );
    });

    // #1844 二讀：確認區塊的「不要」—— 收起來、不送出
    it('按「不要」→ 確認收起，不會再送一次', () => {
      parentsServiceMock.create.mockReturnValueOnce(staffExists() as never);
      fill().save();
      fixture.detectChanges();
      const calls = parentsServiceMock.create.mock.calls.length;

      const no = Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '不要',
      )!;
      no.click();
      fixture.detectChanges();

      expect(fixture.nativeElement.textContent).not.toContain('要把他設為家長嗎');
      expect(parentsServiceMock.create.mock.calls.length).toBe(calls);
    });

    it('出錯後送出鈕不會一直轉（loading 復原）', () => {
      parentsServiceMock.create.mockReturnValueOnce(
        throwError(() => ({ error: { error: 'x', code: 'STAFF_NOT_ACTIVE' } })) as never,
      );
      fill().save();
      expect((component as unknown as { loading: () => boolean }).loading()).toBe(false);
    });

    it('先出現確認、再遇到別的錯誤 → 舊的確認框收掉，只顯示新的錯誤', () => {
      parentsServiceMock.create.mockReturnValueOnce(staffExists() as never);
      const c = fill();
      c.save();
      parentsServiceMock.create.mockReturnValueOnce(
        throwError(() => ({
          error: { error: '王老師 的教職員帳號已停用，不能設為家長', code: 'STAFF_NOT_ACTIVE' },
        })) as never,
      );
      c.confirmLink();
      fixture.detectChanges();

      const text = fixture.nativeElement.textContent as string;
      expect(text).not.toContain('要把他設為家長嗎');
      expect(text).toContain('的教職員帳號已停用');
    });

    // handleError 依 code 對應訊息（原本拿訊息比對碼，這兩行永遠進不去）
    it.each([
      ['DUPLICATE_EMAIL', '此 Email 已被使用'],
      ['DUPLICATE_PHONE', '此手機號碼已被使用'],
    ])('後端回 %s → 顯示「%s」（不是後端的原始訊息）', (code, shown) => {
      parentsServiceMock.create.mockReturnValueOnce(
        throwError(() => ({ error: { error: 'raw server text', code } })) as never,
      );
      fill().save();
      fixture.detectChanges();
      const text = fixture.nativeElement.textContent as string;
      expect(text).toContain(shown);
      expect(text).not.toContain('raw server text');
    });

    it('其他擋下的情況（已經是家長、教職員停用…）→ 顯示後端的訊息', () => {
      parentsServiceMock.create.mockReturnValueOnce(
        throwError(() => ({
          error: {
            error: '已經是家長「王老師」，請到列表編輯那一筆',
            code: 'PARENT_ALREADY_EXISTS',
          },
        })) as never,
      );
      fill().save();
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain(
        '已經是家長「王老師」，請到列表編輯那一筆',
      );
    });
  });

  it('prefill：新增模式、欄位預填，送出走 create', () => {
    TestBed.inject(DynamicDialogConfig).data = {
      parent: null,
      prefill: { name: '王媽媽', email: null, phone: '0912345678', notes: '公開申請：母親' },
    };
    const other = TestBed.createComponent(ParentFormDialogComponent);
    other.detectChanges();
    const c = other.componentInstance as unknown as {
      formData: () => { name: string; email: string; phone: string; notes: string };
      isEditMode: () => boolean;
      save: () => void;
    };

    expect(c.isEditMode()).toBe(false);
    expect(c.formData()).toMatchObject({
      name: '王媽媽',
      email: '',
      phone: '0912345678',
      notes: '公開申請：母親',
    });
    c.save();
    expect(parentsServiceMock.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: '王媽媽', phone: '0912345678', notes: '公開申請：母親' }),
    );
    TestBed.inject(DynamicDialogConfig).data = { parent: null };
  });

  describe('新學生同名要先問（#3762）', () => {
    const same = () =>
      throwError(() => ({
        status: 409,
        error: {
          code: 'SAME_NAME_STUDENTS',
          students: [
            {
              studentId: 'old-1',
              name: '王小明',
              grade: 'J2',
              schoolName: '信義',
              parentNames: ['陳美玲'],
              birthday: '2012-03-04',
              isActive: false,
            },
          ],
          hiddenElsewhere: false,
        },
      }));
    const fill = () => {
      const c = component as any;
      c.updateForm('name', '王媽媽');
      c.updateForm('phone', '0912345678');
      c.newStudentOpen.set(true);
      c.updateNewStudent({ name: '王小明', grade: 'J2' });
      return c;
    };
    const text = () => (fixture.nativeElement as HTMLElement).textContent as string;
    const press = (label: string) => {
      (
        [
          ...(fixture.nativeElement as HTMLElement).querySelectorAll(
            'app-same-name-confirm button',
          ),
        ] as HTMLButtonElement[]
      )
        .find((b) => b.textContent?.trim() === label)!
        .click();
      fixture.detectChanges();
    };

    beforeEach(() => messagesMock.add.mockClear());

    it('有同名：不關窗、不寫錯誤，列出來並講家長看得到什麼', () => {
      parentsServiceMock.create.mockReturnValueOnce(same() as never);
      fill().save();
      fixture.detectChanges();
      expect(closeMock).not.toHaveBeenCalled();
      expect(text()).toContain('系統裡已經有叫「王小明」的學生');
      expect(text()).toContain('已停用');
      expect(text()).toContain('加入以後，這位家長會看得到他的出缺席、成績和帳單。');
      expect(text()).not.toContain('請稍後再試');
      // 選擇都在清單裡：底部不再有「建立家長」
      expect(
        (fixture.nativeElement as HTMLElement).querySelector('button[type="submit"]'),
      ).toBeNull();
    });

    it('問的時候表單先收起來、只留問題；「回去改資料」打開原本填好的表單，焦點回學生姓名', () => {
      const root = fixture.nativeElement as HTMLElement;
      document.body.appendChild(root);
      parentsServiceMock.create.mockReturnValueOnce(same() as never);
      const c = fill();
      c.updateForm('notes', '只接晚上');
      c.save();
      fixture.detectChanges();
      const fields = () => root.querySelector<HTMLElement>('[data-part="parent-form-fields"]')!;
      expect(fields().className).toBe('hidden');
      expect(document.activeElement).toBe(root.querySelector('app-same-name-confirm h3'));

      [...root.querySelectorAll('button')]
        .find((b) => b.textContent?.trim() === '回去改資料')!
        .click();
      fixture.detectChanges();
      expect(fields().className).toBe('contents');
      expect(root.querySelector('app-same-name-confirm')).toBeNull();
      expect(c.formData()).toMatchObject({ name: '王媽媽', notes: '只接晚上' });
      expect(c.newStudent()).toMatchObject({ name: '王小明', grade: 'J2' });
      expect(document.activeElement).toBe(root.querySelector('#new-student-name'));
      expect(root.querySelector('button[type="submit"]')).not.toBeNull();
      root.remove();
    });

    it('「就是這位」：帶 studentId 再送；之後設為家長那次也還帶著', () => {
      parentsServiceMock.create.mockReturnValueOnce(same() as never);
      const c = fill();
      c.save();
      fixture.detectChanges();
      parentsServiceMock.create.mockReturnValueOnce(
        throwError(() => ({
          error: { code: 'STAFF_ACCOUNT_EXISTS', details: { userId: 'u-t', staffName: '王老師' } },
        })) as never,
      );
      press('就是這位');
      expect(parentsServiceMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ sameName: { studentId: 'old-1' } }),
      );
      c.confirmLink();
      expect(parentsServiceMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ sameName: { studentId: 'old-1' }, linkExistingUserId: 'u-t' }),
      );
    });

    it('「是另一位」帶 new；改了學生姓名就忘掉上次的選擇', () => {
      parentsServiceMock.create.mockReturnValueOnce(same() as never);
      const c = fill();
      c.save();
      fixture.detectChanges();
      press('是另一位，照樣新增');
      expect(parentsServiceMock.create).toHaveBeenLastCalledWith(
        expect.objectContaining({ sameName: 'new' }),
      );
      c.updateNewStudent({ name: '王小華' });
      c.save();
      expect((parentsServiceMock.create.mock.lastCall as unknown[])[0]).not.toHaveProperty(
        'sameName',
      );
    });

    it('他已經在那班：告訴人這次沒有重複報名、沒有開帳單', () => {
      parentsServiceMock.create.mockReturnValueOnce(
        of({ data: { id: 'p' }, loginUrl: null, alreadyEnrolled: true }) as never,
      );
      fill().save();
      expect(messagesMock.add).toHaveBeenCalledWith(
        expect.objectContaining({
          summary: '他已經在這個班了',
          detail: '這次沒有重複報名，也沒有開帳單。',
        }),
      );
      expect(closeMock).toHaveBeenCalled();
    });
  });

  describe('編輯存檔時 Email 或電話改不了（#3705）', () => {
    afterEach(() => {
      configMock.data = { parent: null };
    });

    it.each([
      ['OUT_OF_SCOPE', '這位家長也有別的分校的資料', '看得到所有相關分校的管理員'],
      ['FORBIDDEN', '這位家長也是管理員', '請機構擁有者來改'],
      ['EXCEEDS_OWN', '權限比你多', '請機構擁有者來改'],
      ['OWNER_SELF_ONLY', '這位家長就是機構擁有者', '只有他本人能改'],
    ])('%s：講原因與找誰，視窗不關、填的都還在，改回去能再存', (code, why, who) => {
      configMock.data = {
        parent: { id: 'p1', name: '王媽媽', email: 'old@example.com', phone: null, notes: null },
      };
      fixture = TestBed.createComponent(ParentFormDialogComponent);
      const c = fixture.componentInstance as unknown as {
        updateForm: (field: string, value: string) => void;
        formData: () => { name: string; email: string; notes: string };
        save: () => void;
      };
      parentsServiceMock.update.mockClear();
      parentsServiceMock.update.mockReturnValueOnce(
        throwError(() => ({ status: 403, error: { error: '伺服器那句', code } })) as never,
      );
      c.updateForm('name', '王美麗');
      c.updateForm('email', 'new@example.com');
      c.updateForm('notes', '週三才有空');
      c.save();
      fixture.detectChanges();

      const text = (fixture.nativeElement as HTMLElement).textContent!;
      expect(text).toContain(why);
      expect(text).toContain(who);
      expect(text).toContain('你改的其他資料還在');
      expect(text).not.toContain('伺服器那句');
      expect(closeMock).not.toHaveBeenCalled();
      expect(c.formData()).toMatchObject({
        name: '王美麗',
        email: 'new@example.com',
        notes: '週三才有空',
      });

      c.updateForm('email', 'old@example.com');
      c.save();
      expect(parentsServiceMock.update).toHaveBeenLastCalledWith(
        'p1',
        expect.objectContaining({ name: '王美麗', email: 'old@example.com', notes: '週三才有空' }),
      );
      expect(closeMock).toHaveBeenCalledTimes(1);
    });
  });
});
