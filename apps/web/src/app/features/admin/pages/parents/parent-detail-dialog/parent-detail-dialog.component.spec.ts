import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, of, throwError } from 'rxjs';
import { afterEach, vi } from 'vitest';

import { typeSearch } from '../../../../../../testing/type-search';
import { AuthService } from '@core/auth.service';
import { provideHttpClient } from '@angular/common/http';
import { provideRouter, Router } from '@angular/router';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { MessageService } from 'primeng/api';
import { ParentsService, type ParentDetail } from '@core/parents.service';
import { StudentsService } from '@core/students.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { OverlayContainerService } from '@core/overlay-container.service';

import { ParentDetailDialogComponent } from './parent-detail-dialog.component';

/** 報名入口依 manage_students 畫不畫（#2924 A3） */
let permissions = ['manage_students'];
const authStub = { hasPermission: (p: string) => permissions.includes(p) };

describe('ParentDetailDialogComponent', () => {
  afterEach(() => {
    permissions = ['manage_students'];
  });

  let fixture: ComponentFixture<ParentDetailDialogComponent>;

  const parentDetail: ParentDetail = {
    id: 'parent-1',
    userId: 'user-1',
    orgId: 'org-1',
    name: '王媽媽',
    phone: '0912345678',
    email: 'mom@example.com',
    loginAccount: 'mom@example.com',
    status: 'active',
    studentCount: 1,
    studentNames: ['王小明'],
    notes: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    students: [
      {
        id: 'student-1',
        name: '王小明',
        grade: 'P5',
        relation: 'mother',
        isPrimary: true,
      },
    ],
  };

  const enrollmentsServiceMock = {
    create: vi.fn(() => of({ data: { id: 'enrollment-1' } })),
  };

  const parentsServiceMock = {
    get: vi.fn(() => of({ data: parentDetail })),
    // 帶上參數型別 —— 不然 `mock.calls` 是空 tuple，下面那條斷言取不到 `[1]`
    update: vi.fn((_id: string, _input: { studentIds?: string[] }) => of({ data: {} })),
  };

  const studentsServiceMock = {
    list: vi.fn(() => of({ data: [] })),
  };

  /** #714：抽成具名的，測試才能斷言「關閉鈕真的關掉了對話框」 */
  const dialogRefMock = {
    close: vi.fn(),
  };

  beforeEach(async () => {
    enrollmentsServiceMock.create.mockClear();
    parentsServiceMock.update.mockClear();
    parentsServiceMock.get.mockClear();
    parentsServiceMock.get.mockReturnValue(of({ data: parentDetail }));
    dialogRefMock.close.mockClear();

    await TestBed.configureTestingModule({
      imports: [ParentDetailDialogComponent],
      providers: [
        { provide: AuthService, useValue: authStub },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              parentId: 'parent-1',
            },
          },
        },
        {
          provide: DynamicDialogRef,
          useValue: dialogRefMock,
        },
        {
          provide: ParentsService,
          useValue: parentsServiceMock,
        },
        {
          provide: StudentsService,
          useValue: studentsServiceMock,
        },
        {
          provide: EnrollmentsService,
          useValue: enrollmentsServiceMock,
        },
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        MessageService,
        {
          provide: OverlayContainerService,
          useValue: {
            getContainer: vi.fn(() => null),
          },
        },
      ],
    }).compileComponents();

    fixture = TestBed.createComponent(ParentDetailDialogComponent);
    fixture.detectChanges();
  });

  it('renders linked students and enrollment action', () => {
    const text = fixture.nativeElement.textContent as string;

    expect(text).toContain('王小明');
    expect(text).toContain('小五');
    expect(text).toContain('報名班級');
  });

  // #2924 A3：報名 API 要 manage_students，只有 basic_operations 的不畫「報名班級」
  it('沒有 manage_students：孩子列上沒有「報名班級」', () => {
    permissions = ['basic_operations'];
    const other = TestBed.createComponent(ParentDetailDialogComponent);
    other.detectChanges();
    const text = other.nativeElement.textContent as string;
    expect(text).toContain('王小明');
    expect(text).not.toContain('報名班級');
  });

  // 報名一律開單（12-07）：選好班不再直接建報名，改開直接報名對話框（預填學生＋班）開單；
  // 撞課、額滿由那支對話框處理
  it('選好班 → 開直接報名對話框，預填學生與班，不自己打 create', () => {
    const cmp = fixture.componentInstance as unknown as {
      enroll: (
        student: ParentDetail['students'][number],
        cls: { id: string; name: string; endDate?: string },
      ) => void;
      directEnroll: () => { open: (prefill: unknown) => void };
      enrollClassOptions: () => unknown;
    };
    const open = vi.spyOn(cmp.directEnroll(), 'open').mockImplementation(() => undefined);
    cmp.enroll(parentDetail.students[0], { id: 'class-1', name: '數學 B', endDate: '2027-02-10' });
    expect(open).toHaveBeenCalledWith({
      student: parentDetail.students[0],
      classId: 'class-1',
      employeeChild: false,
    });
    expect(cmp.enrollClassOptions()).toEqual([
      { label: '數學 B', value: 'class-1', endDate: '2027-02-10' },
    ]);
    expect(enrollmentsServiceMock.create).not.toHaveBeenCalled();
  });

  describe('也是人員（#2920）', () => {
    const reload = (staffId: string | null, staffInScope: boolean) => {
      parentsServiceMock.get.mockReturnValue(
        of({ data: { ...parentDetail, staffId, staffInScope } }),
      );
      fixture = TestBed.createComponent(ParentDetailDialogComponent);
      fixture.detectChanges();
      return fixture.nativeElement as HTMLElement;
    };

    it('不是人員：標題旁沒有 chip', () => {
      expect(reload(null, false).querySelector('[data-testid="identity-chip"]')).toBeNull();
    });

    it('看得到那位人員：標題旁「也是人員」連到人員頁並打開他；點了關掉詳情', () => {
      const chip = reload('staff-1', true).querySelector<HTMLAnchorElement>(
        '[data-testid="identity-chip"]',
      )!;
      expect(chip.textContent?.trim()).toBe('也是人員');
      expect(chip.getAttribute('href')).toBe('/admin/staff?open=staff-1');
      // 不真的換頁：測試沒有 /admin/staff 這條路由，導航失敗會在拆掉 TestBed 後才拋出來
      const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
      chip.click();
      expect(dialogRefMock.close).toHaveBeenCalled();
      expect(String(nav.mock.calls[0]![0])).toBe('/admin/staff?open=staff-1');
    });

    it('看不到那位人員（受限管理員）：只標字、不連', () => {
      const chip = reload('staff-1', false).querySelector('[data-testid="identity-chip"]')!;
      expect(chip.textContent?.trim()).toBe('也是人員');
      expect(chip.tagName).toBe('SPAN');
      expect(chip.getAttribute('href')).toBeNull();
    });

    it('開單時帶「員工子女」給報名對話框（議價看得到）', () => {
      reload('staff-1', false);
      const cmp = fixture.componentInstance as unknown as {
        enroll: (s: ParentDetail['students'][number], c: { id: string; name: string }) => void;
        directEnroll: () => { open: (prefill: unknown) => void };
      };
      const open = vi.spyOn(cmp.directEnroll(), 'open').mockImplementation(() => undefined);
      cmp.enroll(parentDetail.students[0], { id: 'class-1', name: '數學 B' });
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ employeeChild: true }));
    });
  });

  /**
   * #714：**這支對話框開了關不掉。**
   *
   * 這個 app 的 DynamicDialog 開啟設定沒有帶 `closable`，
   * 而 `DynamicDialogComponent` 一律把 `[closable]="ddconfig.closable"` 綁給內層
   * `p-dialog` —— **沒帶就是 `undefined`，把 `p-dialog` 自己的預設 `true` 蓋掉**，
   * 所以 header 的 × 不渲染。其餘每一支都靠自己內容區的關閉／取消鈕，
   * **而這一支的 `DynamicDialogRef` 根本沒被注入**（`ref.close()` 呼叫數 0）。
   *
   * 使用者只能重新整理整頁。
   */
  describe('#714 關閉入口', () => {
    const closeButton = (): HTMLButtonElement | undefined =>
      [...fixture.nativeElement.querySelectorAll('button')].find(
        (b) => (b as HTMLElement).textContent?.trim() === '關閉',
      ) as HTMLButtonElement | undefined;

    it('有一顆「關閉」，按下去會關掉對話框', () => {
      const btn = closeButton();
      expect(btn).toBeTruthy();

      btn!.click();

      expect(dialogRefMock.close).toHaveBeenCalled();
    });

    /**
     * **載入失敗時關閉鈕不能消失**（#714；#2621 起畫面上是「沒有讀到家長資料」＋重試）。
     * 關閉鈕如果被放進 `@else if (parent())` 分支裡，
     * **它會剛好在那句話出現的時候消失**。
     */
    it('載入失敗時關閉鈕仍然在，另有重試（C-29）', () => {
      parentsServiceMock.get.mockReturnValueOnce(throwError(() => new Error('boom')));
      const failed = TestBed.createComponent(ParentDetailDialogComponent);
      failed.detectChanges();

      const btn = [...failed.nativeElement.querySelectorAll('button')].find(
        (b) => (b as HTMLElement).textContent?.trim() === '關閉',
      );

      expect(failed.nativeElement.textContent).toContain('沒有讀到家長資料，可能是連線問題');
      expect(btn).toBeTruthy();
    });

    it('按重試重打一次，成功後換成家長資料', () => {
      parentsServiceMock.get.mockReturnValueOnce(throwError(() => new Error('boom')));
      const failed = TestBed.createComponent(ParentDetailDialogComponent);
      failed.detectChanges();
      const before = parentsServiceMock.get.mock.calls.length;
      const retry = [...failed.nativeElement.querySelectorAll('app-load-failed button')].find((b) =>
        (b as HTMLElement).textContent?.includes('重試'),
      ) as HTMLButtonElement;
      retry.click();
      failed.detectChanges();
      expect(parentsServiceMock.get.mock.calls.length).toBe(before + 1);
      expect(failed.nativeElement.textContent).not.toContain('沒有讀到家長資料');
    });
  });

  /** 沒搜成寫成「找不到」，使用者會再建一位重複的學生（#3726） */
  describe('搜尋學生：找不到跟沒搜成要分開寫', () => {
    const INPUT = '#parent-bind-student';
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

    it('搜到的都已經綁了：寫已經在名單上，不寫找不到', async () => {
      studentsServiceMock.list.mockReturnValueOnce(
        of({ data: [{ id: 'student-1', name: '王小明' }] }) as never,
      );
      await typeSearch(fixture, INPUT, '王');
      expect(document.body.textContent).toContain(
        '搜到的學生都已經在名單上了。要找別人，請多打幾個字。',
      );
      expect(document.body.textContent).not.toContain('找不到這位學生');
    });
  });

  /** #3762：搜尋結果寫出是誰；選了先問，按〔加入〕才存；別的分校有同名只說有 */
  describe('綁定既有學生：先確認再存（#3762）', () => {
    const PICKED = {
      id: 'student-2',
      name: '周子芸',
      grade: 'J2',
      school: { id: 's1', name: '景美國中', shortName: null },
      parentNames: ['王國峰'],
    };
    const component = () =>
      fixture.componentInstance as unknown as {
        pickStudent: (s: unknown) => void;
        studentMeta: (s: unknown) => string;
      };
    const el = () => fixture.nativeElement as HTMLElement;
    const buttons = () =>
      Array.from(el().querySelectorAll<HTMLButtonElement>('[data-part="bind-confirm"] button'));

    it('選了不馬上存：寫出是誰、給王媽媽看什麼，按〔加入〕才送', () => {
      component().pickStudent(PICKED);
      fixture.detectChanges();

      expect(parentsServiceMock.update).not.toHaveBeenCalled();
      const text = el().querySelector('[data-part="bind-confirm"]')?.textContent ?? '';
      expect(text).toContain('要把周子芸（國二 · 景美國中 · 家長 王國峰）加到王媽媽的孩子裡嗎？');
      expect(text).toContain('加入以後，王媽媽會看得到他的出缺席、成績和帳單。');

      buttons()
        .find((b) => b.textContent?.includes('加入'))!
        .click();
      expect(parentsServiceMock.update).toHaveBeenCalledWith('parent-1', {
        studentIds: ['student-1', 'student-2'],
      });
    });

    it('按〔取消〕不送，問句收起來；沒有的欄位不寫', () => {
      component().pickStudent({ ...PICKED, school: null, parentNames: [] });
      fixture.detectChanges();
      expect(el().textContent).toContain('要把周子芸（國二）加到王媽媽的孩子裡嗎？');

      buttons()
        .find((b) => b.textContent?.includes('取消'))!
        .click();
      fixture.detectChanges();
      expect(parentsServiceMock.update).not.toHaveBeenCalled();
      expect(el().querySelector('[data-part="bind-confirm"]')).toBeNull();
    });

    it('同校同年級、都沒有家長沒有生日的兩位：搜尋結果與確認句不一樣（加編號，reviewer3）', async () => {
      vi.useFakeTimers();
      const twin = (id: string) => ({
        id: `61000000-0000-0000-0000-00000000${id}`,
        name: '周子芸',
        grade: 'J2',
        school: { id: 's1', name: '景美國中', shortName: null },
        parentNames: [],
        birthday: null,
      });
      studentsServiceMock.list.mockReturnValueOnce(
        of({ data: [twin('00a1'), twin('00b2')] }) as never,
      );
      await typeSearch(fixture, '#parent-bind-student', '周子芸');
      const [a, b] = [component().studentMeta(twin('00a1')), component().studentMeta(twin('00b2'))];
      expect(a).toBe('國二 · 景美國中 · 編號 00A1');
      expect(b).toBe('國二 · 景美國中 · 編號 00B2');

      component().pickStudent(twin('00b2'));
      fixture.detectChanges();
      expect(el().querySelector('[data-part="bind-confirm"]')?.textContent).toContain(
        '要把周子芸（國二 · 景美國中 · 編號 00B2）加到王媽媽的孩子裡嗎？',
      );
      vi.useRealTimers();
      fixture.destroy();
      vi.unstubAllGlobals();
    });

    it('確認框出現時焦點移進去；按〔取消〕回到搜尋框', async () => {
      component().pickStudent(PICKED);
      fixture.detectChanges();
      await fixture.whenStable();
      expect(document.activeElement).toBe(el().querySelector('[data-part="bind-confirm"]'));

      buttons()
        .find((b) => b.textContent?.includes('取消'))!
        .click();
      fixture.detectChanges();
      await fixture.whenStable();
      expect(document.activeElement).toBe(el().querySelector('#parent-bind-student'));
    });

    it('搜尋失敗時，上一次的「別的分校也有同名」不留著（reviewer3）', async () => {
      vi.useFakeTimers();
      studentsServiceMock.list.mockReturnValueOnce(
        of({ data: [], meta: { elsewhere: true } }) as never,
      );
      await typeSearch(fixture, '#parent-bind-student', '張別校');
      expect(el().querySelector('[data-part="student-elsewhere"]')).not.toBeNull();
      studentsServiceMock.list.mockReturnValueOnce(throwError(() => new Error('x')) as never);
      await typeSearch(fixture, '#parent-bind-student', '張別校二');
      expect(el().querySelector('[data-part="student-elsewhere"]')).toBeNull();
      vi.useRealTimers();
      fixture.destroy();
      vi.unstubAllGlobals();
    });

    it('API 說別的分校有同名全名：寫那句、不說是誰；沒說就不寫', async () => {
      vi.useFakeTimers();
      studentsServiceMock.list.mockReturnValueOnce(
        of({ data: [], meta: { elsewhere: true } }) as never,
      );
      await typeSearch(fixture, '#parent-bind-student', '張別校');
      expect(el().querySelector('[data-part="student-elsewhere"]')?.textContent?.trim()).toBe(
        '別的分校也有同名的學生，請先請總管理者確認是不是同一位。',
      );
      await typeSearch(fixture, '#parent-bind-student', '張');
      expect(el().querySelector('[data-part="student-elsewhere"]')).toBeNull();
      vi.useRealTimers();
      fixture.destroy();
      vi.unstubAllGlobals();
    });
  });

  /**
   * **#641 這支唯一真正危險的地方。**
   *
   * `studentIds` 是**全量替換** —— 後端 `parents.ts:632` 先
   * `delete().eq('parent_id', id)` 再 insert。所以送出一份不完整的清單，
   * 就是**靜靜解除既有關聯**，而那個失效跟「本來就沒綁」在畫面上一模一樣：
   * 不會有錯誤、不會有紅燈，只有家長少了一個小孩。
   *
   * 這一條釘住「送出的是現有的全部 ＋ 新的那一個」，**不是只送新的那一個**。
   */
  describe('綁定既有學生時的全量替換語意', () => {
    const bind = (student: { id: string; name: string }) =>
      (
        fixture.componentInstance as unknown as {
          bindExistingStudent: (s: unknown) => void;
        }
      ).bindExistingStudent(student);

    it('送出「現有的全部 + 新的那一個」，不是只送新的', () => {
      bind({ id: 'student-2', name: '王小華' });

      expect(parentsServiceMock.update).toHaveBeenCalledWith('parent-1', {
        studentIds: ['student-1', 'student-2'],
      });
    });

    it('陷阱：既有的那一個一定要在清單裡 —— 少了它就是解除關聯', () => {
      bind({ id: 'student-2', name: '王小華' });

      const sent = parentsServiceMock.update.mock.calls[0][1];
      expect(sent.studentIds).toContain('student-1');
      expect(sent.studentIds).not.toEqual(['student-2']);
    });

    it('綁定成功後的重查不閃骨架：重查期間畫面仍是家長資料（#1641 項 5）', () => {
      // 重查還沒回來：畫面必須維持原樣
      parentsServiceMock.get.mockReturnValueOnce(NEVER as never);
      bind({ id: 'student-2', name: '王小華' });
      fixture.detectChanges();

      expect((fixture.componentInstance as unknown as { loading: () => boolean }).loading()).toBe(
        false,
      );
      expect(fixture.nativeElement.querySelector('p-skeleton')).toBeNull();
      expect(fixture.nativeElement.textContent).toContain('王小明');
    });

    it('已經綁過的不重送，避免無謂的全量替換', () => {
      bind({ id: 'student-1', name: '王小明' });

      expect(parentsServiceMock.update).not.toHaveBeenCalled();
    });
  });
});
