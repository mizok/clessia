import { provideRouter } from '@angular/router';
import { OrgSettingsService } from '@core/org-settings.service';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { MessageService } from 'primeng/api';

import { AuthService } from '@core/auth.service';
import { BillingCalendarsService } from '@core/billing-calendars.service';
import { ClassesService } from '@core/classes.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { StudentsService } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { DirectEnrollDialogComponent } from './direct-enroll-dialog.component';
import {
  STUDENT_SEARCH_FAILED,
  failStudentSearch,
} from '../../../../../testing/fail-student-search';

const SRC_TEXT = '依設定：按堂數折算（算不出堂數時按天數）';
const SRC_LINK = `${SRC_TEXT} · 改設定`;

const STUDENT = { id: 'stu-1', name: '陳大同' };
const CLASS_GRADES: Record<string, string[]> = {
  'class-1': ['J2'],
  'class-old': ['J2'],
  'class-j1': ['J1'],
};
// 期繳方案指一個期制（billing-rules 規則 1「期制」）
const TEMPLATES = [
  { id: 'ft-m', name: '國中月繳', billingMode: 'monthly', calendarId: null, amount: 3000 },
  { id: 'ft-p', name: '國中期繳', billingMode: 'period', calendarId: 'cal-term', amount: 15000 },
  { id: 'ft-x', name: '會考衝刺', billingMode: 'period', calendarId: 'cal-exam', amount: 9000 },
  {
    id: 'ft-s',
    name: '堂數包',
    billingMode: 'session_pack',
    calendarId: null,
    sessionCount: 12,
    amount: 6000,
  },
];
const CALENDARS = [
  { id: 'cal-term', name: '國中部學期制', isActive: true },
  { id: 'cal-exam', name: '會考衝刺制', isActive: true },
];
/** 後端的樣子：學期制只建到 6/30、衝刺制 7/1 才開始；沒有包含那天的期 → 409 帶句子 */
const NO_PERIOD = '「國中部學期制」還沒有包含 8/1 的收費期間。請先建立，再報名';
const serverPreview = (input: { feeTemplateId: string; effectiveFrom: string }) => {
  const summer = input.effectiveFrom >= '2027-07-01';
  if (input.feeTemplateId === (summer ? 'ft-p' : 'ft-x')) {
    return throwError(() => ({ error: { code: 'NO_BILLING_PERIOD', error: NO_PERIOD } }));
  }
  return of({
    fullAmount: 3100,
    amount: 1700,
    note: '依剩餘天數折算：31 天中讀 17 天，3,100 × 17 ÷ 31 ＝ 1,700' as string | null,
    periodLabel: '3 月',
    opensOn: null as string | null,
  });
};

/** 預設沒有財務權限（櫃台：照方案價開單）；議價／免費的測試帶 manage_finance */
function setup(
  permissions: readonly string[] = [],
  history: { feeTemplateId: string | null; classId?: string }[] = [],
) {
  const create = vi.fn((_input: unknown) =>
    of({
      data: { id: 'enr-new' },
      invoice: { id: 'inv-1', invoiceNo: 'INV-1', amount: 1700, dueDate: '2027-03-29' },
    }),
  );
  const prorationPreview = vi.fn(serverPreview);
  const add = vi.fn();
  const proto = HTMLDialogElement.prototype as any;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto.close = function (this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  TestBed.configureTestingModule({
    imports: [DirectEnrollDialogComponent],
    providers: [
      {
        provide: EnrollmentsService,
        // list：學生既有的報名（新到舊），預選上次的方案
        useValue: {
          create,
          prorationPreview,
          list: () => of({ data: history.map((h) => ({ classId: 'class-old', ...h })) }),
        },
      },
      // 預選上次方案要比年級（#2924 A14）：這次的班與上次的班都是國二，class-j1 是國一
      {
        provide: ClassesService,
        useValue: {
          get: (id: string) => of({ data: { id, gradeLevels: CLASS_GRADES[id] ?? [] } }),
        },
      },
      { provide: BillingCalendarsService, useValue: { list: () => of({ data: CALENDARS }) } },
      {
        provide: AuthService,
        useValue: {
          activeRole: signal('admin'),
          hasPermission: (p: string) => permissions.includes(p),
        },
      },
      provideRouter([]),
      // 折算旁的「依設定」（#2991 第 12 列）
      {
        provide: OrgSettingsService,
        useValue: {
          settings: signal({ prorationBasis: 'sessions' }),
          status: signal('ready'),
          load: () => undefined,
        },
      },
      { provide: StudentsService, useValue: { list: vi.fn(() => of({ data: [STUDENT] })) } },
      { provide: FeeTemplatesService, useValue: { list: () => of({ data: TEMPLATES }) } },
      { provide: SystemClockService, useValue: { todayTaipei: signal('2027-03-15') } },
      { provide: MessageService, useValue: { add } },
    ],
  });
  const fixture = TestBed.createComponent(DirectEnrollDialogComponent);
  fixture.componentRef.setInput('classes', [
    { label: '國二數學 A', value: 'class-1', endDate: null },
    { label: '短期班', value: 'class-2', endDate: '2027-04-10' },
  ]);
  const closed = vi.fn();
  fixture.componentInstance.closed.subscribe(closed);
  fixture.componentInstance.open();
  fixture.detectChanges();
  const cmp = fixture.componentInstance as any;
  const el = fixture.nativeElement as HTMLElement;
  /** 學生、班、方案（一律開單：方案必填） */
  const fill = () => {
    cmp.onStudent(STUDENT);
    cmp.classId.set('class-1');
    cmp.feeTemplateId.set('ft-m');
    fixture.detectChanges();
  };
  const hint = () => el.querySelector('[data-testid="direct-enroll-hint"]')?.textContent?.trim();
  return { fixture, cmp, el, create, prorationPreview, add, closed, fill, hint };
}

describe('DirectEnrollDialogComponent（#1314 EN2）', () => {
  it('#2468：「學生」label 指到自動完成真正的 input（可及名稱不靠 placeholder）', () => {
    const { el } = setup();
    const label = el.querySelector('label[for="direct-enroll-student"]');
    const input = el.querySelector('input#direct-enroll-student');
    expect(label?.textContent).toContain('學生');
    expect(input?.tagName).toBe('INPUT');
  });

  it('搜尋學生沒搜成：欄位下方寫出原因（#3734）', async () => {
    const { fixture, cmp } = setup();
    expect(await failStudentSearch(fixture)).toBe(STUDENT_SEARCH_FAILED);
    // 關掉重開：上次的原因不留著
    cmp.open();
    expect(cmp.studentSearch.error()).toBeNull();
  });

  it('必填沒填：寫還差什麼、不送', () => {
    const { cmp, create, hint } = setup();
    expect(hint()).toBe('還沒填：學生、開課班、費用方案');
    cmp.save();
    expect(create).not.toHaveBeenCalled();
  });

  it('只打字沒選到人不算選了學生', () => {
    const { cmp, fixture, hint } = setup();
    cmp.onStudent('陳');
    cmp.classId.set('class-1');
    cmp.feeTemplateId.set('ft-m');
    fixture.detectChanges();
    expect(hint()).toBe('還沒填：學生');
  });

  // 報名一律開單（擁有者 12-07）：沒有「繳費單：建立／不建立」可選，一律帶 firstInvoice
  it('一律開單：沒有繳費單選項，送 firstInvoice＋方案；模式預設月繳、生效起台北今天、迄留白＝null', () => {
    const { cmp, create, add, closed, fill, el } = setup();
    expect(el.querySelector('input[name="direct-enroll-invoice"]')).toBeNull();
    expect(el.textContent).not.toContain('不建立');
    fill();
    cmp.save();
    expect(create).toHaveBeenCalledWith({
      classId: 'class-1',
      studentId: 'stu-1',
      firstInvoice: {},
      billingMode: 'monthly',
      feeTemplateId: 'ft-m',
      effectiveFrom: '2027-03-15',
      effectiveTo: null,
      skipConflictCheck: false,
    });
    expect(add).toHaveBeenCalledWith({
      severity: 'success',
      summary: '已幫 陳大同 報名 國二數學 A',
      detail: '開了第一期帳單 NT$1,700，收到錢才正式',
    });
    expect(closed).toHaveBeenCalledWith({ id: 'enr-new' });
  });

  it('生效起晚於選的班結束日：欄位旁說、不送；結束當天可以；沒有結束日的班不限（#3392）', () => {
    const { cmp, fixture, el, create, fill, hint } = setup();
    fill();
    const from = () => el.querySelector<HTMLInputElement>('#direct-enroll-from')!;
    const error = () =>
      el.querySelector('[data-testid="direct-enroll-from-error"]')?.textContent?.trim();
    cmp.from.set('2027-04-11');
    fixture.detectChanges();
    expect(from().getAttribute('max')).toBeNull();
    expect(error()).toBeUndefined();

    cmp.classId.set('class-2');
    fixture.detectChanges();
    expect(from().getAttribute('max')).toBe('2027-04-10');
    expect(error()).toBe('這班 4/10 結束，開始日不能晚於 4/10');
    expect(hint()).toBe('生效起不能晚於班級結束日');
    cmp.save();
    expect(create).not.toHaveBeenCalled();

    cmp.from.set('2027-04-10');
    fixture.detectChanges();
    expect(error()).toBeUndefined();
    cmp.save();
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('從學生頁／家長詳情開：預填學生與班，只差方案', () => {
    const { fixture, cmp, hint } = setup();
    fixture.componentInstance.open({ student: STUDENT, classId: 'class-1' });
    fixture.detectChanges();
    expect(cmp.pickedStudent()).toEqual(STUDENT);
    expect(cmp.classId()).toBe('class-1');
    expect(hint()).toBe('還沒填：費用方案');
  });

  // #2920：家長也是人員＝員工子女，開單議價時要看得到；下一次從別處開要消失
  it('員工子女：家長詳情帶 employeeChild 開才寫「這位家長也是人員（員工子女）」', () => {
    const { fixture, el } = setup();
    const line = () => el.querySelector('[data-testid="employee-child"]')?.textContent?.trim();
    expect(line()).toBeUndefined();
    fixture.componentInstance.open({ student: STUDENT, classId: 'class-1', employeeChild: true });
    fixture.detectChanges();
    expect(line()).toBe('這位家長也是人員（員工子女）');
    fixture.componentInstance.open({ student: STUDENT, classId: 'class-1' });
    fixture.detectChanges();
    expect(line()).toBeUndefined();
  });

  // #2865：從學生頁「報名新班」開（預填學生）也要預選上次的方案 —— 原本只有自己選學生才會
  it('從學生頁開、學生有既有報名：預選上次的方案與模式，什麼都不缺', () => {
    const { fixture, cmp, hint } = setup([], [{ feeTemplateId: null }, { feeTemplateId: 'ft-p' }]);
    fixture.componentInstance.open({ student: STUDENT, classId: 'class-1' });
    fixture.detectChanges();
    expect([cmp.mode(), cmp.feeTemplateId()]).toEqual(['period', 'ft-p']);
    expect(hint() ?? '').not.toContain('費用方案');
  });

  it('計費模式與方案一起送；方案只列選定模式的，換模式清掉方案', () => {
    const { cmp, create, fill } = setup();
    fill();
    cmp.onMode('monthly');
    // 一律開單：沒有「未指定」
    expect(cmp.templateOptions().map((o: { value: string | null }) => o.value)).toEqual(['ft-m']);
    cmp.feeTemplateId.set('ft-m');
    cmp.save();
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ billingMode: 'monthly', feeTemplateId: 'ft-m' }),
    );
    cmp.onMode('period');
    expect(cmp.feeTemplateId()).toBeNull();
  });

  // 一律開單：方案必填，沒有「未指定」
  it('期繳方案依期制排、標籤帶期制名', () => {
    const { cmp, fill } = setup();
    fill();
    cmp.onMode('period');
    expect(cmp.templateOptions().map((o: { label: string }) => o.label)).toEqual([
      '國中部學期制｜國中期繳（$15,000）',
      '會考衝刺制｜會考衝刺（$9,000）',
    ]);
  });

  it('選了有既有報名的學生：選了班才預選上次的方案與它的模式；已經選了方案就不蓋掉', () => {
    const { cmp } = setup([], [{ feeTemplateId: null }, { feeTemplateId: 'ft-p' }]);
    cmp.onStudent(STUDENT);
    expect(cmp.feeTemplateId()).toBeNull(); // 還不知道報哪一班，判不出合不合
    cmp.onClass('class-1');
    expect([cmp.mode(), cmp.feeTemplateId()]).toEqual(['period', 'ft-p']);

    TestBed.resetTestingModule();
    const picked = setup([], [{ feeTemplateId: 'ft-p' }]);
    picked.cmp.feeTemplateId.set('ft-m');
    picked.cmp.onStudent(STUDENT);
    picked.cmp.onClass('class-1');
    expect([picked.cmp.mode(), picked.cmp.feeTemplateId()]).toEqual(['monthly', 'ft-m']);
  });

  // #2924 A14：上次方案只在合得上時預選 —— 年級有交集、期繳的那一期已經建好
  describe('預選上次方案只拿合得上的（#2924 A14）', () => {
    it('上次那班是國一、這次報國二：跳過那筆，往前找國二的', () => {
      const { cmp } = setup(
        [],
        [
          { feeTemplateId: 'ft-m', classId: 'class-j1' },
          { feeTemplateId: 'ft-p', classId: 'class-old' },
        ],
      );
      cmp.onStudent(STUDENT);
      cmp.onClass('class-1');
      expect([cmp.mode(), cmp.feeTemplateId()]).toEqual(['period', 'ft-p']);
    });

    it('都是別的年級：不預選，方案留空', () => {
      const { cmp, fixture, hint } = setup([], [{ feeTemplateId: 'ft-m', classId: 'class-j1' }]);
      cmp.onStudent(STUDENT);
      cmp.onClass('class-1');
      fixture.detectChanges();
      expect(cmp.feeTemplateId()).toBeNull();
      expect(hint()).toContain('費用方案');
    });

    it('期繳要的那期沒建（寒假過了）：跳過，往前找；問的是這次的班與生效起', () => {
      const { cmp, prorationPreview } = setup([], [{ feeTemplateId: 'ft-x' }]);
      cmp.onStudent(STUDENT);
      cmp.onClass('class-1');
      expect(cmp.feeTemplateId()).toBeNull();
      expect(prorationPreview).toHaveBeenCalledWith({
        billingMode: 'period',
        feeTemplateId: 'ft-x',
        effectiveFrom: '2027-03-15',
        classId: 'class-1',
      });
      TestBed.resetTestingModule();
      const both = setup([], [{ feeTemplateId: 'ft-x' }, { feeTemplateId: 'ft-m' }]);
      both.cmp.onStudent(STUDENT);
      both.cmp.onClass('class-1');
      expect(both.cmp.feeTemplateId()).toBe('ft-m');
    });

    it('預選後換到年級合不上的班：清掉預選；自己挑的方案換班不動', () => {
      const { cmp } = setup([], [{ feeTemplateId: 'ft-p' }]);
      cmp.onStudent(STUDENT);
      cmp.onClass('class-1');
      expect(cmp.feeTemplateId()).toBe('ft-p');
      cmp.onClass('class-j1');
      expect(cmp.feeTemplateId()).toBeNull();
      cmp.onTemplate('ft-m');
      cmp.onClass('class-1');
      expect(cmp.feeTemplateId()).toBe('ft-m');
    });

    // #2947 二讀 E8：預選帶進來之後行政自己改了方案，就不再是預選 —— 換班不清
    it('預選後手動改方案 → 換到合不上的班：方案仍是手動挑的', () => {
      const { cmp } = setup([], [{ feeTemplateId: 'ft-p' }]);
      cmp.onStudent(STUDENT);
      cmp.onClass('class-1');
      expect(cmp.feeTemplateId()).toBe('ft-p');
      cmp.onTemplate('ft-x'); // 同模式改挑另一個期繳方案（換模式本身就會清掉預選，測不到這條）
      cmp.onClass('class-j1');
      expect(cmp.feeTemplateId()).toBe('ft-x');
    });

    // #2947 二讀 E9：先選班 X、預選請求還在路上就換成班 Y —— X 的回應晚到不能拿 X 的年級套到 Y
    it('預選回應晚到、班已換：不套上', () => {
      const { cmp } = setup();
      const replies: Subject<unknown>[] = [];
      (TestBed.inject(EnrollmentsService) as unknown as { list: unknown }).list = () => {
        const r = new Subject<unknown>();
        replies.push(r);
        return r;
      };
      const history = { data: [{ feeTemplateId: 'ft-p', classId: 'class-old' }] };
      cmp.onStudent(STUDENT);
      cmp.onClass('class-1'); // 國二：上次的國中期繳合得上
      cmp.onClass('class-j1'); // 還沒回來就換成國一班
      expect(replies).toHaveLength(2);
      replies[1]!.next(history); // 國一班的回應：合不上
      replies[0]!.next(history); // 國二班的回應晚到
      expect(cmp.feeTemplateId()).toBeNull();
    });
  });

  it('生效迄早於生效起：不送', () => {
    const { cmp, create, fill, fixture, hint } = setup();
    fill();
    cmp.to.set('2027-03-01');
    fixture.detectChanges();
    expect(hint()).toBe('生效迄不能早於生效起');
    cmp.save();
    expect(create).not.toHaveBeenCalled();
  });

  it('409 撞課：列出衝突、按鈕變「仍要報名」，再按帶 skipConflictCheck', () => {
    const { cmp, create, fill, fixture, el, closed } = setup();
    fill();
    create.mockReturnValueOnce(
      throwError(() => ({
        error: {
          code: 'SCHEDULE_CONFLICT',
          warnings: [
            {
              conflictingClassId: 'c9',
              conflictingClassName: '國二英文',
              weekday: 2,
              startTime: '18:00:00',
              endTime: '19:30:00',
            },
          ],
        },
      })) as never,
    );
    cmp.save();
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="direct-enroll-conflict"]')?.textContent).toContain(
      '國二英文 · 週二 18:00–19:30',
    );
    expect(el.querySelector('[data-testid="direct-enroll-submit"]')?.textContent?.trim()).toBe(
      '仍要報名',
    );
    expect(closed).not.toHaveBeenCalled();
    cmp.save();
    expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ skipConflictCheck: true }));
  });

  it('額滿：對話框內寫原因、不關', () => {
    const { cmp, create, fill, fixture, hint, closed } = setup();
    fill();
    create.mockReturnValueOnce(throwError(() => ({ error: { code: 'OVER_QUOTA' } })) as never);
    cmp.save();
    fixture.detectChanges();
    expect(hint()).toBe('這個班已經額滿');
    expect(closed).not.toHaveBeenCalled();
  });

  // #2924 A3／S3：沒對到代碼的錯誤不再一律「沒有報名成功，請再試一次」—— 有伺服器那句就說那句，403 講權限
  it.each([
    [
      { status: 400, error: { error: '這個班已經結束，不能再報名', code: 'X' } },
      '這個班已經結束，不能再報名',
    ],
    [{ status: 403, error: { error: 'Forbidden' } }, '你沒有報名的權限，請找有權限的管理員。'],
    [{ status: 0, error: null }, '連不上伺服器，報名沒有完成。檢查網路後再試一次。'],
  ])('沒對到代碼的錯誤照實說（%o）', (err, text) => {
    const { cmp, create, fill, fixture, hint } = setup();
    fill();
    create.mockReturnValueOnce(throwError(() => err) as never);
    cmp.save();
    fixture.detectChanges();
    expect(hint()).toBe(text);
  });

  describe('首期帳單（#2296 SD9 → 報名一律開單 12-07）', () => {
    it('底部唯讀首期試算（伺服器算，帶生效迄）', async () => {
      const { cmp, fill, fixture, el, prorationPreview } = setup();
      fill();
      cmp.to.set('2027-06-30');
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(prorationPreview).toHaveBeenLastCalledWith({
        billingMode: 'monthly',
        effectiveFrom: '2027-03-15',
        effectiveTo: '2027-06-30',
        // 按堂折算（#2961）照這班的課表試算
        classId: 'class-1',
        // 他在這班試聽的那堂不收（#3489）
        studentId: 'stu-1',
        feeTemplateId: 'ft-m',
      });
      expect(el.querySelector('[data-testid="direct-enroll-first"]')?.textContent?.trim()).toBe(
        '第一張帳單 NT$1,700（3 月，依剩餘天數折算：31 天中讀 17 天，3,100 × 17 ÷ 31 ＝ 1,700）',
      );
    });

    it.each([
      ['EFFECTIVE_TO_TOO_EARLY', '生效迄 3/20 早於開課日 4/10，這段期間沒有課，請改生效迄'],
      ['NO_LESSONS_LEFT', '生效迄 3/20 以前沒有課，請改生效迄'],
    ])(
      '日期裡沒有課（#3531）%s：照伺服器那句寫在底部、不送、不給開期連結；改了日期就好',
      async (code, error) => {
        const { cmp, create, fill, fixture, el, hint, prorationPreview } = setup([
          'manage_finance',
        ]);
        prorationPreview.mockReturnValue(
          throwError(() => ({
            status: 400,
            error: { code, error },
          })) as never,
        );
        fill();
        cmp.to.set('2027-03-20');
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(hint()).toBe(error);
        expect(el.querySelector('[data-testid="periods-tab-link"]')).toBeNull();
        cmp.save();
        expect(create).not.toHaveBeenCalled();

        prorationPreview.mockReturnValue(
          of({
            fullAmount: 3100,
            amount: 3100,
            note: null,
            periodLabel: '4 月',
            opensOn: null,
          }) as never,
        );
        cmp.to.set('2027-04-30');
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
        expect(hint()).toBe('');
      },
    );

    it('有沒有財務權限都印同一條算式（易用性第 2 線：算式是實況，不分權限改寫）', async () => {
      const { fill, fixture, el } = setup(['manage_finance']);
      fill();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(el.querySelector('[data-testid="direct-enroll-first"]')?.textContent?.trim()).toBe(
        '第一張帳單 NT$1,700（3 月，依剩餘天數折算：31 天中讀 17 天，3,100 × 17 ÷ 31 ＝ 1,700）',
      );
    });

    // #2991 第 12 列：算式旁寫折算依據從哪來；有改設定權限才有連結
    it.each([
      [['manage_finance', 'manage_org_settings'], SRC_LINK],
      [['manage_finance'], SRC_TEXT],
    ])('折算的依據：%j → %s', async (permissions, expected) => {
      const { fill, fixture, el } = setup(permissions);
      fill();
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      const source = el.querySelector('[data-testid="proration-source"]');
      expect(source?.textContent?.replace(/\s+/g, ' ').trim()).toBe(expected);
      expect(source?.querySelector('a')?.getAttribute('href') ?? null).toBe(
        expected === SRC_LINK ? '/admin/settings/general#finance' : null,
      );
    });

    // F12：議定 0 元開的是 0 元單，沒有折算
    it('議定 0 元：不寫折算依據', async () => {
      const { cmp, fill, fixture, el } = setup(['manage_finance', 'manage_org_settings']);
      const settle = async () => {
        fixture.detectChanges();
        await fixture.whenStable();
        fixture.detectChanges();
      };
      fill();
      await settle();
      expect(el.querySelector('[data-testid="proration-source"]')).not.toBeNull();
      cmp.onAgreed(0);
      await settle();
      expect(el.querySelector('[data-testid="proration-source"]')).toBeNull();
    });

    it('堂數制（不按比例）：不寫折算依據', () => {
      const { cmp, fill, fixture, el } = setup();
      fill();
      cmp.onMode('session_pack');
      cmp.feeTemplateId.set('ft-s');
      fixture.detectChanges();
      expect(el.querySelector('[data-testid="proration-source"]')).toBeNull();
    });

    it('堂數制：堂數帶入方案的 12 堂（#2945）、可改、清空就要填；送 sessionCount；首期＝方案金額不按比例', () => {
      const { cmp, fill, fixture, el, hint, create } = setup();
      fill();
      cmp.onMode('session_pack');
      cmp.onTemplate('ft-s');
      fixture.detectChanges();
      expect(cmp.sessionCount()).toBe(12);
      expect(el.querySelector('[data-testid="direct-enroll-first"]')?.textContent?.trim()).toBe(
        '第一張帳單 NT$6,000（堂數制不按比例）',
      );
      cmp.sessionCount.set(null);
      fixture.detectChanges();
      expect(hint()).toBe('還沒填：堂數');
      cmp.sessionCount.set(8);
      cmp.save();
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ feeTemplateId: 'ft-s', firstInvoice: { sessionCount: 8 } }),
      );
    });

    // 開課前先收新生（#3529）：哪一期由後端挑，畫面寫出來
    it('報名比開課早：寫出算在哪一期、哪天開課；整期不折算', async () => {
      const { cmp, fill, fixture, el, prorationPreview } = setup();
      prorationPreview.mockReturnValue(
        of({
          fullAmount: 6000,
          amount: 6000,
          note: null,
          periodLabel: '10–12 月',
          opensOn: '2027-10-05',
        }),
      );
      fill();
      cmp.onMode('period');
      cmp.feeTemplateId.set('ft-p');
      fixture.detectChanges();
      await fixture.whenStable();
      fixture.detectChanges();
      expect(prorationPreview).toHaveBeenLastCalledWith({
        billingMode: 'period',
        effectiveFrom: '2027-03-15',
        effectiveTo: null,
        classId: 'class-1',
        studentId: 'stu-1',
        feeTemplateId: 'ft-p',
      });
      expect(el.querySelector('[data-testid="direct-enroll-first"]')?.textContent?.trim()).toBe(
        '第一張帳單 NT$6,000（10–12 月，10/5 開課）',
      );
    });

    it('期繳：要的那期還沒建 → 不送，照後端寫要建哪一期', () => {
      const { cmp, fill, fixture, hint, create } = setup();
      fill();
      cmp.onMode('period');
      cmp.feeTemplateId.set('ft-p');
      cmp.from.set('2027-08-01');
      fixture.detectChanges();
      fixture.detectChanges();
      expect(hint()).toBe(NO_PERIOD);
      cmp.save();
      expect(create).not.toHaveBeenCalled();
    });

    // 易用性第 2 線②：有財務權限才給直連收費期間分頁的連結，開新分頁（不丟掉填到一半的對話框）
    it('期繳沒有涵蓋的期：有財務權限多一個「開收費期間（新分頁）」連到 ?tab=periods', () => {
      const link = (s: { el: HTMLElement }) =>
        s.el.querySelector<HTMLAnchorElement>('[data-testid="periods-tab-link"]');
      const go = (perms?: string[]) => {
        const s = setup(perms);
        s.fill();
        s.cmp.onMode('period');
        s.cmp.feeTemplateId.set('ft-p');
        s.cmp.from.set('2027-08-01');
        s.fixture.detectChanges();
        s.fixture.detectChanges();
        return s;
      };
      expect(link(go())).toBeNull();
      TestBed.resetTestingModule();
      const a = link(go(['manage_finance']));
      expect(a?.getAttribute('href')).toBe('/admin/fee-templates?tab=periods');
      expect(a?.target).toBe('_blank');
      expect(a?.textContent?.trim()).toBe('開收費期間（新分頁）');
      // 有錯誤訊息（例：送出失敗）時那行換成錯誤，不給連結
      TestBed.resetTestingModule();
      const s = go(['manage_finance']);
      s.cmp.error.set('送出失敗，請稍後再試');
      s.fixture.detectChanges();
      expect(link(s)).toBeNull();
    });
  });

  // 議價、免費是錢的決定（計畫席 12-07）：談定金額跟方案不同（含 0）要 manage_finance
  describe('談定金額（議價／免費）', () => {
    it('沒有財務權限：看不到談定金額欄，寫「照方案價開單」，送出不帶 agreedAmount', () => {
      const { cmp, fill, el, create } = setup();
      fill();
      expect(el.querySelector('#direct-enroll-agreed')).toBeNull();
      expect(
        el.querySelector('[data-testid="direct-enroll-price-locked"]')?.textContent?.trim(),
      ).toBe('照方案價開單；議價、免費要財務權限');
      cmp.save();
      expect(create.mock.calls[0]![0]).not.toHaveProperty('agreedAmount');
    });

    it('免費（0）：原因必填；首期寫 0 元單；送 agreedAmount 0＋原因；成功寫「已繳清」', () => {
      const { cmp, fill, fixture, el, hint, create, add } = setup(['manage_finance']);
      create.mockReturnValueOnce(
        of({
          data: { id: 'enr-new' },
          invoice: { id: 'inv-1', invoiceNo: 'INV-1', amount: 0, dueDate: '2027-03-29' },
        }) as never,
      );
      fill();
      cmp.onAgreed(0);
      fixture.detectChanges();
      expect(hint()).toBe('還沒填：金額跟方案不同的原因');
      expect(el.querySelector('[data-testid="direct-enroll-first"]')?.textContent?.trim()).toBe(
        '第一張帳單 NT$0：開一張 0 元的帳單，直接繳清，原因寫在明細上',
      );
      cmp.save();
      expect(create).not.toHaveBeenCalled();
      cmp.note.set('老闆親戚，免學費');
      fixture.detectChanges();
      cmp.save();
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({ agreedAmount: 0, adjustmentNote: '老闆親戚，免學費' }),
      );
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '開了一張 0 元的帳單，已繳清' }),
      );
    });

    it('談定＝方案價不用寫原因；清空談定欄回到照方案', () => {
      const { cmp, fill, fixture, hint } = setup(['manage_finance']);
      fill();
      cmp.onAgreed(3000);
      fixture.detectChanges();
      expect(cmp.agreedDiffers()).toBe(false);
      expect(hint()).toBe('');
      cmp.onAgreed(2800);
      expect(cmp.agreedDiffers()).toBe(true);
      cmp.onAgreed('');
      expect(cmp.agreed()).toBeNull();
      expect(cmp.agreedDiffers()).toBe(false);
    });

    // 方案本身就是 0 元時「跟方案不同」不成立，但 0 元仍是免收、API 要原因 —— 不能只比方案金額
    it('方案本身 0 元、談定 0：照樣要寫原因', () => {
      const { cmp, fill, fixture, hint } = setup(['manage_finance']);
      fill();
      cmp.templates.set([
        ...TEMPLATES,
        { id: 'ft-0', name: '公益班', billingMode: 'monthly', amount: 0 },
      ]);
      cmp.feeTemplateId.set('ft-0');
      cmp.onAgreed(0);
      fixture.detectChanges();
      expect(hint()).toBe('還沒填：金額跟方案不同的原因');
    });

    it.each([
      ['ZERO_AMOUNT_NOTE_REQUIRED', '0 元要寫原因（為什麼不收）'],
      ['FINANCE_REQUIRED', '議價、免費需要財務權限'],
    ])('伺服器回 %s：對話框內寫「%s」、不關', (code, text) => {
      const { cmp, create, fill, fixture, hint, closed } = setup(['manage_finance']);
      fill();
      create.mockReturnValueOnce(throwError(() => ({ error: { code } })) as never);
      cmp.save();
      fixture.detectChanges();
      expect(hint()).toBe(text);
      expect(closed).not.toHaveBeenCalled();
    });
  });

  describe('送出只有 form submit 一條路（type=submit form=id，不綁 click）', () => {
    it('點底部送出鈕：save 一次', () => {
      const { cmp, fill, el } = setup();
      fill();
      const save = vi.spyOn(cmp, 'save');
      const btn = el.querySelector<HTMLButtonElement>('[data-testid="direct-enroll-submit"]')!;
      expect(btn.getAttribute('type')).toBe('submit');
      expect(btn.getAttribute('form')).toBe('direct-enroll-form');
      btn.click();
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('表單 submit（欄位按 Enter）：save 一次', () => {
      const { cmp, fill, el } = setup();
      fill();
      const save = vi.spyOn(cmp, 'save');
      el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
      expect(save).toHaveBeenCalledTimes(1);
    });
  });
});
