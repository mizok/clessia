import { MessageService } from 'primeng/api';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { OrgSettingsService, type OrgSettings } from '@core/org-settings.service';
import { SystemClockService } from '@core/system-clock.service';
import { Router, provideRouter } from '@angular/router';
import { AuthService } from '@core/auth.service';
import { GradePromotionsService } from '@core/grade-promotions.service';
import { DialogService, DynamicDialogRef } from 'primeng/dynamicdialog';

import { SettingsPage } from './settings.page';

const DAILY_CHECKIN: OrgSettings = {
  id: 'org-1',
  name: 'Clessia Demo',
  attendanceResponsible: 'admin',
  attendanceRetroactiveDays: 0,
  gradePromotionMonthDay: '09-01',
  gradePromotionReminderDays: 7,
  applicationReviewDays: 3,
  trialFollowupDays: 1,
};

describe('SettingsPage', () => {
  let component: SettingsPage;
  let fixture: ComponentFixture<SettingsPage>;

  const orgSettingsServiceMock = {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
  };
  let permissions: string[] = [];
  // 同 AuthService.hasPermission：`*` 什麼都有
  const authMock = {
    hasPermission: (p: string) => permissions.includes(p) || permissions.includes('*'),
  };
  const gradePromotionsMock = { history: vi.fn(), revert: vi.fn() };

  /** ngOnInit 在第一次 `detectChanges()` 跑，所以取數的結果要在建立元件之前就決定 */
  /** 進頁時網址的錨點（「依設定 · 改設定」連結帶的，#2991） */
  let fragment: string | null = null;

  async function setup() {
    await TestBed.configureTestingModule({
      imports: [SettingsPage],
      providers: [
        MessageService,
        provideRouter([]),
        { provide: OrgSettingsService, useValue: orgSettingsServiceMock },
        { provide: AuthService, useValue: authMock },
        { provide: GradePromotionsService, useValue: gradePromotionsMock },
        { provide: SystemClockService, useValue: { todayTaipei: () => '2026-10-23' } },
      ],
    }).compileComponents();
    if (fragment) await TestBed.inject(Router).navigateByUrl(`/#${fragment}`);

    fixture = TestBed.createComponent(SettingsPage);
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
    fixture.detectChanges();
  }

  const bodyText = () => (fixture.nativeElement as HTMLElement).textContent ?? '';

  beforeEach(() => {
    vi.clearAllMocks();
    fragment = null;
    orgSettingsServiceMock.getSettings.mockReturnValue(of(DAILY_CHECKIN));
    orgSettingsServiceMock.updateSettings.mockReturnValue(of(DAILY_CHECKIN));
    permissions = [];
    gradePromotionsMock.history.mockReturnValue(of({ data: [] }));
  });

  describe('學年升級段（#1820）', () => {
    const buttonLabels = () =>
      [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')].map(
        (b) => b.textContent?.trim() ?? '',
      );
    const LAST = {
      id: 'gp-1',
      academicYear: 115,
      // 台北 9/1 凌晨 1 點 —— UTC 還是 8/31，日期要照台北寫
      executedAt: '2026-08-31T17:00:00Z',
      revertedAt: null,
      revertible: true,
      studentCount: 42,
    };

    it('摘要寫生效值：升級日與提醒天數', async () => {
      await setup();

      expect(bodyText()).toContain('每年 9/1 · 前 7 天提醒');
    });

    it('提醒 0 天時摘要寫「不提醒」', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(
        of({ ...DAILY_CHECKIN, gradePromotionMonthDay: '08-15', gradePromotionReminderDays: 0 }),
      );
      await setup();

      expect(bodyText()).toContain('每年 8/15 · 不提醒');
    });

    /** 裁定 E：只管部分分校的管理員不能代表全機構按，也不該讀紀錄（API 會 403） */
    it('沒有 all_campuses 時不畫「預覽並執行」、也不讀紀錄', async () => {
      permissions = ['manage_students'];
      await setup();

      expect(buttonLabels()).not.toContain('預覽並執行');
      expect(gradePromotionsMock.history).not.toHaveBeenCalled();
    });

    it('manage_students＋all_campuses：畫「預覽並執行」與上次執行、可復原時有復原鈕', async () => {
      permissions = ['manage_students', 'all_campuses'];
      gradePromotionsMock.history.mockReturnValue(of({ data: [LAST] }));
      await setup();

      expect(buttonLabels()).toContain('預覽並執行');
      expect(bodyText()).toContain('上次執行：115 學年，2026/09/01');
      expect(buttonLabels()).toContain('復原上次升級');
    });

    it('超過 30 天的不給復原鈕，並寫出原因', async () => {
      permissions = ['*'];
      gradePromotionsMock.history.mockReturnValue(of({ data: [{ ...LAST, revertible: false }] }));
      await setup();

      expect(buttonLabels()).not.toContain('復原上次升級');
      expect(bodyText()).toContain('超過 30 天，不能復原');
    });

    it('升級日「9/1」存成 09-01，連同提醒天數一起送', async () => {
      await setup();
      component['gradePromotionDayValue'] = '9/1';
      component['gradePromotionReminderDaysValue'] = 10;

      component['saveGradePromotion']();

      expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
        gradePromotionMonthDay: '09-01',
        gradePromotionReminderDays: 10,
      });
    });

    it.each(['2/30', '13/1', '0/5', '九月一日', ''])('升級日「%s」不是日期：不送出', async (v) => {
      await setup();
      component['gradePromotionDayValue'] = v;

      component['saveGradePromotion']();

      expect(component['pendingGradePromotionDay']()).toBeNull();
      expect(orgSettingsServiceMock.updateSettings).not.toHaveBeenCalled();
    });

    it('2/29 算合法（閏年才有那天）', async () => {
      await setup();
      component['gradePromotionDayValue'] = '2/29';

      expect(component['pendingGradePromotionDay']()).toBe('02-29');
    });

    /** 二讀：確認框回 false（取消）不能 revert；回 true 才 revert */
    it.each([
      [false, 0],
      [true, 1],
    ])('復原確認框回 %s → revert 呼叫 %i 次', async (answer, times) => {
      permissions = ['manage_students', 'all_campuses'];
      gradePromotionsMock.history.mockReturnValue(of({ data: [LAST] }));
      gradePromotionsMock.revert.mockReturnValue(of({ revertedCount: 1, skipped: [] }));
      await setup();
      const dialog = (component as unknown as { dialogService: DialogService }).dialogService;
      vi.spyOn(dialog, 'open').mockReturnValue({
        onClose: of(answer),
      } as unknown as DynamicDialogRef);

      component['confirmRevert'](LAST);

      expect(gradePromotionsMock.revert).toHaveBeenCalledTimes(times);
    });

    /** 二讀：對話框回 true（有執行）才重讀紀錄，回 false 不讀 */
    it.each([
      [true, 2],
      [false, 1],
    ])('升級對話框關閉回 %s → 紀錄讀 %i 次', async (executed, times) => {
      permissions = ['manage_students', 'all_campuses'];
      await setup();
      const dialog = (component as unknown as { dialogService: DialogService }).dialogService;
      vi.spyOn(dialog, 'open').mockReturnValue({
        onClose: of(executed),
      } as unknown as DynamicDialogRef);

      component['openGradePromotion']();

      expect(gradePromotionsMock.history).toHaveBeenCalledTimes(times);
    });

    /** 設計稿 §3：跳過的名單是行政接下來的工作，要留在段內，不跟著 toast 消失 */
    it('復原完列出被跳過的學生，並重讀紀錄', async () => {
      permissions = ['manage_students', 'all_campuses'];
      gradePromotionsMock.history.mockReturnValue(of({ data: [LAST] }));
      gradePromotionsMock.revert.mockReturnValue(
        of({ revertedCount: 40, skipped: [{ studentId: 's-1', name: '王小明' }] }),
      );
      await setup();

      component['revert']('gp-1');
      fixture.detectChanges();

      expect(gradePromotionsMock.revert).toHaveBeenCalledWith('gp-1');
      expect(bodyText()).toContain('已復原 40 位學生');
      expect(bodyText()).toContain('王小明');
      expect(gradePromotionsMock.history).toHaveBeenCalledTimes(2);
    });
  });

  it('should create', async () => {
    await setup();

    expect(component).toBeTruthy();
  });

  it('取數成功時渲染表單', async () => {
    await setup();

    expect(bodyText()).toContain('誰負責點名');
  });

  // 點名方式只有分校一層（擁有者 12-05 裁定）：一般設定不再有機構的那一項
  it('沒有「出勤紀錄模式」這一項（點名方式在分校設定）', async () => {
    await setup();

    expect(bodyText()).not.toContain('出勤紀錄模式');
    expect(bodyText()).not.toContain('點名方式');
    expect(bodyText()).not.toContain('隨堂點名');
  });

  /**
   * **#805：取數失敗時不能渲染一個沒讀到的值。**
   * 原本失敗只關掉 `loading`，模板走 `@else` 把表單畫出來，各欄停在硬編碼的初始值。
   * 斷言**畫面主體**而不是某個 signal，因為使用者看到的是畫面。
   */
  it('取數失敗時渲染「載入失敗」，不渲染表單', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(throwError(() => new Error('boom')));

    await setup();

    expect(bodyText()).toContain('載入失敗');
    expect(bodyText()).not.toContain('誰負責點名');
  });

  /**
   * 這一條是 #805 真正的危害：**存回去會靜靜改掉設定**。
   * 沒有渲染出來的按鈕按不到 —— 所以斷言的是「按鈕不存在」。
   */
  it('取數失敗時沒有可按的儲存鈕', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(throwError(() => new Error('boom')));

    await setup();

    const buttons = [...(fixture.nativeElement as HTMLElement).querySelectorAll('button')];
    expect(buttons.some((b) => b.textContent?.includes('儲存'))).toBe(false);
  });

  it('重試會重新取數，成功後表單就回來了', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValueOnce(throwError(() => new Error('boom')));

    await setup();
    expect(bodyText()).toContain('載入失敗');

    component['loadSettings']();
    fixture.detectChanges();

    expect(orgSettingsServiceMock.getSettings).toHaveBeenCalledTimes(2);
    expect(bodyText()).toContain('誰負責點名');
    expect(bodyText()).not.toContain('載入失敗');
  });

  // #920：API 早就收 attendanceResponsible，之前只缺 UI —— 老師端整層點名／日誌／聯絡簿只能靠改 DB 打開
  describe('誰負責點名', () => {
    it('選中的是讀回來的值', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(
        of({ ...DAILY_CHECKIN, attendanceResponsible: 'teacher' }),
      );
      await setup();

      expect(bodyText()).toContain('誰負責點名');
      expect(component['attendanceResponsibleValue']).toBe('teacher');
    });

    it('儲存送誰負責點名＋老師補點名期限（同一段、同一顆鈕，#2991）', async () => {
      await setup();
      component['attendanceResponsibleValue'] = 'teacher';
      component['attendanceRetroactiveDaysValue'] = 5;

      component['saveAttendanceResponsible']();

      expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
        attendanceResponsible: 'teacher',
        attendanceRetroactiveDays: 5,
      });
    });

    it('有「老師補點名期限」欄，值來自讀到的設定，說明寫 0 是不限', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(
        of({ ...DAILY_CHECKIN, attendanceRetroactiveDays: 7 }),
      );
      await setup();
      const field = (fixture.nativeElement as HTMLElement).querySelector(
        '[data-testid="retro-days"]',
      )!;
      expect(field.textContent).toContain('老師補點名期限（天）');
      expect(field.textContent).toContain('0 = 不限');
      expect(component['attendanceRetroactiveDaysValue']).toBe(7);
    });

    it('帶 #attendance-responsible 錨點進來：那一段展開，其他段不展開', async () => {
      fragment = 'attendance-responsible';
      await setup();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector<HTMLDetailsElement>('#attendance-responsible')!.open).toBe(true);
      expect(
        Array.from(
          el.querySelectorAll<HTMLDetailsElement>('details:not(#attendance-responsible)'),
        ).some((d) => d.open),
      ).toBe(false);
    });

    it('取數失敗時這一段也不渲染（不能把沒讀到的預設值存回去，#805）', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(throwError(() => new Error('boom')));
      await setup();

      expect(bodyText()).not.toContain('誰負責點名');
    });
  });

  /** #1882：出勤設定改成可收合的列，跟下面各段一致 */
  describe('出勤設定收成可收合的列（#1882）', () => {
    const colls = () => [
      ...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLDetailsElement>(
        'details.settings-page__coll',
      ),
    ];
    const summaryOf = (title: string) =>
      colls()
        .find((d) => d.querySelector('summary')?.textContent?.includes(title))
        ?.querySelector('summary');
    const summaryText = (title: string) => {
      const el = summaryOf(title);
      return el
        ? [...el.children]
            .map((c) => c.textContent?.replace(/\s+/g, ' ').trim())
            .filter(Boolean) // 箭頭是 summary 的子項（A6 `.coll__sum::after`），沒有字
            .join(' ')
        : undefined;
    };

    it('誰負責點名排最前面，全部預設收起；摘要寫存著的值', async () => {
      await setup();

      const titles = colls().map((d) => d.querySelector('summary span')?.textContent?.trim());
      expect(titles[0]).toBe('誰負責點名');
      expect(colls().every((d) => !d.open)).toBe(true);
      expect(summaryText('誰負責點名')).toBe('誰負責點名 行政負責');
    });

    // 收起來之後分段鈕旁邊沒有可見標題，讀屏靠 aria-labelledby 指回列標題
    it('分段鈕的 aria-labelledby 指到列標題', async () => {
      await setup();
      const root = fixture.nativeElement as HTMLElement;
      const labelOf = (title: string) => {
        const row = colls().find((d) => d.querySelector('summary')?.textContent?.includes(title))!;
        const ids = row
          .querySelector('[aria-labelledby]')!
          .getAttribute('aria-labelledby')!
          .split(/\s+/);
        return ids.map((id) => root.querySelector(`#${id}`)?.textContent?.trim());
      };
      expect(labelOf('誰負責點名')).toContain('誰負責點名');
    });

    it('還沒按儲存的選擇不改摘要；儲存成功後摘要跟著改', async () => {
      await setup();
      orgSettingsServiceMock.updateSettings.mockReturnValue(
        of({ ...DAILY_CHECKIN, attendanceResponsible: 'teacher' }),
      );

      component['attendanceResponsibleValue'] = 'teacher';
      fixture.detectChanges();
      expect(summaryText('誰負責點名')).toBe('誰負責點名 行政負責');

      component['saveAttendanceResponsible']();
      fixture.detectChanges();
      expect(summaryText('誰負責點名')).toBe('誰負責點名 老師負責');
    });

    it('儲存失敗：分段鈕退回存著的值、按鈕不再轉圈、出錯誤提示；摘要不變', async () => {
      await setup();
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      orgSettingsServiceMock.updateSettings.mockReturnValue(throwError(() => new Error('boom')));

      component['attendanceResponsibleValue'] = 'teacher';
      component['attendanceRetroactiveDaysValue'] = 5;
      component['saveAttendanceResponsible']();
      fixture.detectChanges();

      expect(component['attendanceResponsibleValue']).toBe('admin');
      // 同一顆儲存的補點名期限也回到上次讀到的（DAILY_CHECKIN 是 0）
      expect(component['attendanceRetroactiveDaysValue']).toBe(0);
      expect(component['savingResponsible']()).toBe(false);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
      expect(summaryText('誰負責點名')).toBe('誰負責點名 行政負責');
    });
  });

  /**
   * #1073：補習班帳戶資訊（家長待付款頁要看）。它是財務設定 —— API 只回給有
   * `manage_finance` 的人（key 不存在 ≠ null），所以沒有那個 key 就整段不畫：
   * 畫一個讀不到值的空欄位、按下儲存就會把機構的帳戶清掉。
   */
  it('有帳戶資訊這個 key（財務權限）→ 顯示多行欄位，儲存送 paymentInfo', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(
      of({ ...DAILY_CHECKIN, paymentInfo: '台銀 004\n帳號 111' }),
    );
    await setup();

    const textarea = (fixture.nativeElement as HTMLElement).querySelector(
      'textarea.settings-page__textarea',
    ) as HTMLTextAreaElement | null;
    expect(bodyText()).toContain('家長付款帳戶資訊');
    expect(textarea?.value).toBe('台銀 004\n帳號 111');

    component['paymentInfoValue'] = '郵局 700';
    component['savePaymentInfo']();

    expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({ paymentInfo: '郵局 700' });
  });

  it('回應裡沒有 paymentInfo（沒有財務權限）→ 不畫帳戶資訊區塊', async () => {
    await setup();

    expect(bodyText()).not.toContain('家長付款帳戶資訊');
  });

  describe('退費規定（#3506）', () => {
    const STANDARD = '1. 標準文字';
    const terms = (refundTerms: string | null) =>
      of({ ...DAILY_CHECKIN, refundTerms, refundTermsDefault: STANDARD });
    const part = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-part="refund-terms"]')!;
    const box = () => part().querySelector('textarea')!;
    const button = (label: string) =>
      [...part().querySelectorAll('button')].find((b) => b.textContent?.includes(label));
    const settle = async () => {
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
    };
    const write = async (value: string) => {
      box().value = value;
      box().dispatchEvent(new Event('input'));
      await settle();
    };
    const open = async (saved: string | null) => {
      orgSettingsServiceMock.getSettings.mockReturnValue(terms(saved));
      await setup();
      await settle();
      orgSettingsServiceMock.updateSettings.mockClear();
    };

    it('沒填過：格子裡就是標準文字，沒有「改回標準文字」；沒改就存，仍是沒填，也不叫人換公告', async () => {
      await open(null);
      expect(box().value).toBe(STANDARD);
      expect(button('改回標準文字')).toBeUndefined();
      orgSettingsServiceMock.updateSettings.mockReturnValue(terms(null));
      const toast = vi.spyOn(component['messageService'], 'add');
      button('儲存')!.click();
      await settle();
      expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({ refundTerms: STANDARD });
      expect(box().value).toBe(STANDARD);
      expect(toast.mock.calls.at(-1)![0].detail).toBeUndefined();
    });

    it('整格清空再存：放回標準文字，不留空白', async () => {
      await open('自己的規定');
      await write('');
      orgSettingsServiceMock.updateSettings.mockReturnValue(terms(null));
      button('儲存')!.click();
      await settle();
      expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({ refundTerms: '' });
      expect(box().value).toBe(STANDARD);
    });

    it('改過才有「改回標準文字」，按了只換格子裡的字；存了新規定才提醒換公告', async () => {
      await open(null);
      await write('自己的規定');
      button('改回標準文字')!.click();
      await settle();
      expect(box().value).toBe(STANDARD);
      expect(button('改回標準文字')).toBeUndefined();
      expect(orgSettingsServiceMock.updateSettings).not.toHaveBeenCalled();

      await write('自己的規定');
      orgSettingsServiceMock.updateSettings.mockReturnValue(terms('自己的規定'));
      const toast = vi.spyOn(component['messageService'], 'add');
      button('儲存')!.click();
      await settle();
      expect(box().value).toBe('自己的規定');
      expect(toast.mock.calls.at(-1)![0].detail).toContain('公告也要一起換');
    });
  });

  it('回應裡沒有 refundTerms（沒有財務權限）→ 不畫退費規定', async () => {
    await setup();
    expect(bodyText()).not.toContain('退費規定');
  });

  /** #1305：待開單提醒天數 —— 財務設定，同帳戶資訊：沒有這個 key 就整段不畫 */
  it('有 billingReminderDays 這個 key → 顯示，儲存只送 billingReminderDays（沒讀到的欄不寫回）', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(
      of({ ...DAILY_CHECKIN, billingReminderDays: 14 }),
    );
    await setup();

    expect(bodyText()).toContain('待開單提醒');
    component['billingReminderDaysValue'] = 7;
    component['saveFinanceBasics']();

    expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({ billingReminderDays: 7 });
  });

  it('回應裡沒有 billingReminderDays（沒有財務權限）→ 不畫', async () => {
    await setup();

    expect(bodyText()).not.toContain('待開單提醒');
  });

  /** #1732：連續請假可不收費的門檻 —— 財務設定，同上 */
  it('有 leaveWaiverDays 這個 key → 顯示，儲存送 leaveWaiverDays', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(
      of({ ...DAILY_CHECKIN, leaveWaiverDays: 3 }),
    );
    await setup();

    expect(bodyText()).toContain('連續請假提醒');
    component['leaveWaiverDaysValue'] = 5;
    component['saveFinanceBasics']();

    expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({ leaveWaiverDays: 5 });
  });

  it('leaveWaiverDays 儲存失敗：跳錯誤、按鈕不再 loading', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(
      of({ ...DAILY_CHECKIN, leaveWaiverDays: 3 }),
    );
    orgSettingsServiceMock.updateSettings.mockReturnValue(throwError(() => new Error('boom')));
    await setup();
    const add = vi.spyOn(TestBed.inject(MessageService), 'add');
    component['saveFinanceBasics']();
    expect(component['savingFinanceBasics']()).toBe(false);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
  });

  it('回應裡沒有 leaveWaiverDays（沒有財務權限）→ 不畫', async () => {
    await setup();

    expect(bodyText()).not.toContain('連續請假提醒');
  });

  // #2961（擁有者 12-10）：插班退班的折算依據，預設按堂數
  it('有 prorationBasis → 畫「插班退班怎麼折算」與說明；改按天數儲存送 days', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(
      of({ ...DAILY_CHECKIN, leaveWaiverDays: 3, prorationBasis: 'sessions' }),
    );
    await setup();
    const box = fixture.nativeElement.querySelector(
      '[data-testid="proration-basis"]',
    ) as HTMLElement;
    expect(box.textContent).toContain('插班退班怎麼折算');
    expect(box.textContent).toContain('按堂數（預設）');
    expect(box.textContent).toContain('按天數');
    expect(box.textContent).toContain('停課的堂也算在當月裡、補課跟停掉的那堂算一堂');
    // 兩個選項各自的後果都寫（#2991）
    expect(box.textContent).toContain('按堂數：');
    expect(box.textContent).toContain('按天數：照當月剩下的天數比例收');
    component['prorationBasisValue'] = 'days';
    component['saveFinanceBasics']();
    expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
      leaveWaiverDays: 3,
      prorationBasis: 'days',
    });
  });

  it('沒有財務權限（回應沒有 prorationBasis）→ 不畫', async () => {
    await setup();
    expect(fixture.nativeElement.querySelector('[data-testid="proration-basis"]')).toBeNull();
  });

  // 易用性第 2 線④（擁有者 12-10）：不同期制的期重疊預設不允許，開關在繳費那組
  it('有 allowCrossCalendarOverlap → 畫開關（關著、寫清楚關掉會怎樣）；打開後儲存送 true', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(
      of({ ...DAILY_CHECKIN, allowCrossCalendarOverlap: false }),
    );
    await setup();
    const box = fixture.nativeElement.querySelector('[data-testid="cross-overlap"]') as HTMLElement;
    expect(box.textContent).toContain('允許不同期制的期重疊');
    expect(box.textContent).toContain('跟別的期制的期重疊會被擋下來');
    expect((box.querySelector('input') as HTMLInputElement).checked).toBe(false);
    component['allowCrossCalendarOverlapValue'] = true;
    component['saveFinanceBasics']();
    expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
      allowCrossCalendarOverlap: true,
    });
  });

  // 載入要帶現值：不然機構開著、頁面顯示關著，改別的財務設定一存就把開關悄悄關回去
  it('GET 回 allowCrossCalendarOverlap: true → 開關是開的；只改別欄存檔仍送 true', async () => {
    orgSettingsServiceMock.getSettings.mockReturnValue(
      of({ ...DAILY_CHECKIN, leaveWaiverDays: 3, allowCrossCalendarOverlap: true }),
    );
    await setup();
    const box = fixture.nativeElement.querySelector('[data-testid="cross-overlap"]') as HTMLElement;
    expect((box.querySelector('input') as HTMLInputElement).checked).toBe(true);
    component['leaveWaiverDaysValue'] = 5;
    component['saveFinanceBasics']();
    expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
      leaveWaiverDays: 5,
      allowCrossCalendarOverlap: true,
    });
  });

  it('回應裡沒有 allowCrossCalendarOverlap（沒有財務權限）→ 不畫、不送', async () => {
    await setup();
    expect(fixture.nativeElement.querySelector('[data-testid="cross-overlap"]')).toBeNull();
    component['saveFinanceBasics']();
    expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({});
  });

  // #1660（#1626 Q2）：家長繳費提醒時間點
  describe('家長繳費提醒（#1660）', () => {
    const WITH_FINANCE: OrgSettings = { ...DAILY_CHECKIN, invoiceReminderOffsets: [-3, 0, 1, 7] };
    type Page = {
      newReminderDirection: 'before' | 'after';
      newReminderDays: number;
      addReminderOffset: () => void;
      removeReminderOffset: (o: number) => void;
      saveReminderOffsets: () => void;
      pendingReminderOffset: () => number | null;
      reminderOffsets: () => number[];
      savingReminderOffsets: () => boolean;
    };
    const page = () => component as unknown as Page;

    it('加入比現有值小的天數：清單照時間排序，畫面上「到期前 10 天」在「到期前 3 天」前面', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(WITH_FINANCE));
      await setup();
      page().newReminderDirection = 'before';
      page().newReminderDays = 10;
      page().addReminderOffset();
      expect(page().reminderOffsets()).toEqual([-10, -3, 0, 1, 7]);
      fixture.detectChanges();
      // 只看提醒清單本身 —— 收合段的摘要（#1314 SE2a）寫的是已存的值，排在清單前面
      const text = (fixture.nativeElement as HTMLElement).querySelector(
        'ul[aria-labelledby="settings-invoice-reminder-title"]',
      )!.textContent!;
      expect(text.indexOf('到期前 10 天')).toBeGreaterThan(-1);
      expect(text.indexOf('到期前 10 天')).toBeLessThan(text.indexOf('到期前 3 天'));
    });

    it('儲存失敗：跳錯誤、按鈕不再 loading（可以再按一次）', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(WITH_FINANCE));
      orgSettingsServiceMock.updateSettings.mockReturnValue(throwError(() => new Error('boom')));
      await setup();
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      page().saveReminderOffsets();
      expect(page().savingReminderOffsets()).toBe(false);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });

    it('沒有財務權限（回應沒有這個 key）→ 整張卡不畫', async () => {
      await setup();
      expect(bodyText()).not.toContain('家長繳費提醒');
    });

    it('有財務權限：用人話列出時間點', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(WITH_FINANCE));
      await setup();
      expect(bodyText()).toContain('到期前 3 天');
      expect(bodyText()).toContain('到期當天');
      expect(bodyText()).toContain('逾期第 1 天');
      expect(bodyText()).toContain('逾期第 7 天');
      // 新模型：沒開推播的家長也有通知（計畫席 10-16 定的文案）
      expect(bodyText()).toContain('沒開的家長，也會在通知中心看到這則提醒');
      expect(bodyText()).not.toContain('才收得到');
    });

    it('加入「逾期 14 天」、移除「到期當天」，儲存送出排序後的值', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(WITH_FINANCE));
      await setup();
      page().newReminderDirection = 'after';
      page().newReminderDays = 14;
      page().addReminderOffset();
      page().removeReminderOffset(0);
      page().saveReminderOffsets();
      expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
        invoiceReminderOffsets: [-3, 1, 7, 14],
      });
    });

    it('重複、範圍外、已滿 6 個都加不進去', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(WITH_FINANCE));
      await setup();
      page().newReminderDirection = 'before';
      page().newReminderDays = 3; // 已有 -3
      expect(page().pendingReminderOffset()).toBeNull();
      page().newReminderDays = 31;
      expect(page().pendingReminderOffset()).toBeNull();
      page().newReminderDirection = 'after';
      page().newReminderDays = 0; // 逾期第 0 天不存在（那是「到期當天」）
      expect(page().pendingReminderOffset()).toBeNull();
      page().newReminderDays = 61;
      expect(page().pendingReminderOffset()).toBeNull();

      for (const d of [20, 30]) {
        page().newReminderDays = d;
        page().addReminderOffset();
      }
      expect(page().reminderOffsets()).toHaveLength(6);
      page().newReminderDays = 40;
      expect(page().pendingReminderOffset()).toBeNull();
    });
  });

  // #1314 SE2a：財務設定收成「繳費」段（A6 general 的 .colls）；學期與繳費週期 11-02 搬到費用方案頁
  describe('一般分頁的可收合段（#1314 SE2a）', () => {
    const FINANCE: OrgSettings = {
      ...DAILY_CHECKIN,
      invoiceDueDays: 7,
      invoiceReminderOffsets: [-3, 0],
      billingReminderDays: 14,
      leaveWaiverDays: 3,
      paymentInfo: null,
    };
    /** 逐個子元素取字再以空白接起來 —— textContent 直接串會把相鄰兩個 span 黏在一起 */
    const byChild = (el: Element) =>
      Array.from(el.children)
        .map((c) => c.textContent?.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' ');
    const summaries = () =>
      Array.from((fixture.nativeElement as HTMLElement).querySelectorAll('summary')).map(byChild);

    it('沒有財務權限（回應沒有財務 key）→ 繳費段不畫；學年升級不是財務，照畫', async () => {
      await setup();
      // 報名流程（#1821）、學年升級（#1820）不是財務設定，照畫
      expect(summaries().slice(1)).toEqual([
        '報名流程 審核 3 天 · 試聽跟進 1 天',
        '學年升級 每年 9/1 · 前 7 天提醒',
      ]);
    });

    it('有財務權限 → 「繳費」摘要寫生效值；學期與繳費週期搬到費用方案頁了，這裡不再有（使用者 11-02）', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(FINANCE));
      await setup();
      expect(summaries().slice(1)).toEqual([
        '報名流程 審核 3 天 · 試聽跟進 1 天',
        '繳費 期限 7 天 · 到期前 3 天、到期當天提醒',
        '學年升級 每年 9/1 · 前 7 天提醒',
      ]);
    });

    it('預設繳費期限：顯示讀到的值，儲存送 invoiceDueDays', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(FINANCE));
      orgSettingsServiceMock.updateSettings.mockReturnValue(of({ ...FINANCE, invoiceDueDays: 10 }));
      await setup();
      expect(bodyText()).toContain('預設繳費期限');
      const page = component as unknown as {
        invoiceDueDaysValue: number;
        saveFinanceBasics: () => void;
      };
      expect(page.invoiceDueDaysValue).toBe(7);
      page.invoiceDueDaysValue = 10;
      page.saveFinanceBasics();
      // kv 一顆儲存：三欄一起送（都有讀到才送 —— 只有一欄的情況見上面兩支）
      expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
        invoiceDueDays: 10,
        billingReminderDays: 14,
        leaveWaiverDays: 3,
      });
    });

    // 二讀突變 F5：後端可能夾值或改寫，畫面要跟著存回來的值，不是留著使用者打的數
    it('儲存成功後欄位改成回應裡的值', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(of(FINANCE));
      orgSettingsServiceMock.updateSettings.mockReturnValue(of({ ...FINANCE, invoiceDueDays: 21 }));
      await setup();
      const page = component as unknown as {
        invoiceDueDaysValue: number;
        saveFinanceBasics: () => void;
      };
      page.invoiceDueDaysValue = 10;
      page.saveFinanceBasics();
      expect(page.invoiceDueDaysValue).toBe(21);
    });

    // 二讀突變 F10：收起來時摘要不能只剩期限 —— 沒設提醒要明講
    it('沒有任何提醒時間點 → 摘要寫「不推播提醒」', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(
        of({ ...FINANCE, invoiceReminderOffsets: [] }),
      );
      await setup();
      expect(summaries()[2]).toBe('繳費 期限 7 天 · 不推播提醒');
    });
  });

  describe('報名流程段（#1821）', () => {
    const summary = () =>
      // 前兩段是出勤（#1882），報名流程是第三段
      [...(fixture.nativeElement as HTMLElement).querySelectorAll('summary')]
        .find((el) => el.textContent?.includes('報名流程'))!
        .textContent!.replace(/\s+/g, ' ')
        .trim();

    it('天數 0 的寫「不提醒」', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(
        of({ ...DAILY_CHECKIN, applicationReviewDays: 0, trialFollowupDays: 5 }),
      );
      await setup();
      expect(summary()).toContain('審核不提醒 · 試聽跟進 5 天');
    });

    it('讀入設定值，儲存一起送兩欄，欄位跟著回應', async () => {
      orgSettingsServiceMock.getSettings.mockReturnValue(
        of({ ...DAILY_CHECKIN, applicationReviewDays: 4, trialFollowupDays: 2 }),
      );
      orgSettingsServiceMock.updateSettings.mockReturnValue(
        of({ ...DAILY_CHECKIN, applicationReviewDays: 7, trialFollowupDays: 0 }),
      );
      await setup();
      const page = component as unknown as {
        applicationReviewDaysValue: number;
        trialFollowupDaysValue: number;
        saveApplicationFlow: () => void;
      };
      expect([page.applicationReviewDaysValue, page.trialFollowupDaysValue]).toEqual([4, 2]);
      page.applicationReviewDaysValue = 6;
      page.trialFollowupDaysValue = 0;
      page.saveApplicationFlow();
      expect(orgSettingsServiceMock.updateSettings).toHaveBeenCalledWith({
        applicationReviewDays: 6,
        trialFollowupDays: 0,
      });
      expect([page.applicationReviewDaysValue, page.trialFollowupDaysValue]).toEqual([7, 0]);
    });

    // 二讀：失敗不復原的話，按鈕會一直轉、按不了第二次
    it('儲存失敗：跳錯誤、按鈕不再 loading', async () => {
      orgSettingsServiceMock.updateSettings.mockReturnValue(throwError(() => new Error('boom')));
      await setup();
      const add = vi.spyOn(TestBed.inject(MessageService), 'add');
      component['saveApplicationFlow']();
      expect(component['savingApplicationFlow']()).toBe(false);
      expect(add).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }));
    });
  });
});
