import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { MessageService, type MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { Subject, of, throwError, type Observable } from 'rxjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PublicApplicationsService,
  type PublicApplication,
} from '@core/public-applications.service';
import { ParentRequestsService, type ParentRequest } from '@core/parent-requests.service';
import { AuthService } from '@core/auth.service';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';
import { CampusContextService } from '@core/campus-context.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { BillingCalendarsService } from '@core/billing-calendars.service';
import { EnrollmentsService } from '@core/enrollments.service';
import { FeeTemplatesService } from '@core/fee-templates.service';
import { ClassesService } from '@core/classes.service';
import { SessionsService } from '@core/sessions.service';
import { ApplicationsPage } from './applications.page';

/**
 * #1245：管理端看公開申請。預設只列待處理（new＋contacted）；改狀態、寫備註；
 * 「建立家長」＝一鍵轉入（#2899）：預填家長與新學生，報名類同時報名、試聽類建試聽申請；建好才標已轉入。
 */

const app = (extra: Partial<PublicApplication> = {}): PublicApplication => ({
  id: 'a1',
  kind: 'enrollment',
  status: 'new',
  createdAt: '2026-10-04T01:00:00Z',
  parent: { name: '王媽媽', email: null, phone: '0912345678', relation: 'mother' },
  student: { name: '王小明', grade: 'J2', school: '信義國中' },
  preferredStartDate: null,
  preferredTimes: null,
  note: '想週三上課',
  staffNote: null,
  targets: [
    {
      type: 'class',
      name: '國二數學 A',
      campusName: '信義校',
      isWaitlist: true,
      deleted: false,
      classId: 'class-a',
      courseId: 'course-a',
    },
    {
      type: 'class',
      name: null,
      campusName: null,
      isWaitlist: false,
      deleted: true,
      classId: null,
      courseId: null,
    },
  ],
  ...extra,
});

/** #1707：家長在 app 送的申請 */
const req = (extra: Partial<ParentRequest> = {}): ParentRequest => ({
  id: 'r1',
  kind: 'enrollment',
  status: 'pending',
  createdAt: '2026-10-05T01:00:00Z',
  student: { id: 'stu-1', name: '林小華' },
  parent: { name: '林媽媽', phone: '0912000111' },
  target: { name: '國二數學 B', campusName: '大安校' },
  preferredStartDate: '2026-11-01',
  preferredTimes: null,
  note: '想上週六班',
  rejectReason: null,
  classId: 'cls-1',
  billingMode: 'monthly',
  classEndDate: null,
  defaultFeeTemplateId: null,
  courseId: null,
  trial: null,
  renewalKind: null,
  detail: null,
  resolutionNote: null,
  ...extra,
});

/** 授權過的分校；預設沒有分校 → 色面沒有分校那行，既有測試不受影響 */
const campusList = signal<Array<{ id: string; name: string }>>([]);
afterEach(() => campusList.set([]));

async function setup(
  parentData: ParentRequest[] = [req()],
  permissions = ['manage_finance'],
  /** 進頁時網址上的 query（通知連過來帶 `?kind=`，#1821） */
  query: Record<string, string> | null = null,
) {
  const parents = {
    list: vi.fn().mockReturnValue(of({ data: parentData })),
    reject: vi.fn((id: string, reason: string) =>
      of({ data: req({ id, status: 'rejected', rejectReason: reason }) }),
    ),
    previewTrialStatus: vi.fn((id: string, status: string): Observable<object> =>
      of({ data: req({ id, kind: 'trial', status }), enrolled: false }),
    ),
    setTrialStatus: vi.fn((id: string, status: string) =>
      of({ data: req({ id, kind: 'trial', status }), enrolled: false }),
    ),
    resolveRenewal: vi.fn((id: string, note?: string) =>
      of({ data: req({ id, kind: 'renewal', status: 'resolved', resolutionNote: note ?? null }) }),
    ),
  };
  const service = {
    list: vi.fn().mockReturnValue(of({ data: [app()] })),
    update: vi.fn((_id: string, patch: object) =>
      of({ data: app(patch as Partial<PublicApplication>) }),
    ),
  };
  const dialog = { open: vi.fn().mockReturnValue({ onClose: of(undefined) }) };
  await TestBed.configureTestingModule({
    imports: [ApplicationsPage],
    providers: [
      provideRouter([]),
      { provide: PublicApplicationsService, useValue: service },
      { provide: ParentRequestsService, useValue: parents },
      { provide: MessageService, useValue: { add: vi.fn() } },
      { provide: ReferenceDataService, useValue: { campuses: campusList, loadCampuses: vi.fn() } },
      // 核准對話框裡的「依設定」（#2991）看 activeRole
      {
        provide: AuthService,
        useValue: {
          activeRole: signal('admin'),
          hasPermission: (p: string) => permissions.includes(p),
        },
      },
      // 核准對話框（#1726）開起來會讀這三支；這裡只驗頁面怎麼開、關、toast
      { provide: FeeTemplatesService, useValue: { list: () => of({ data: [] }) } },
      {
        provide: EnrollmentsService,
        useValue: { prorationPreview: () => of(null), list: () => of({ data: [] }) },
      },
      { provide: BillingCalendarsService, useValue: { list: () => of({ data: [] }) } },
      // 安排試聽對話框：這頁只驗開關，選班勾堂在對話框自己的 spec
      { provide: ClassesService, useValue: { list: () => of({ data: [] }) } },
      { provide: SessionsService, useValue: { list: () => of({ data: [] }) } },
      ...(query
        ? [
            {
              provide: ActivatedRoute,
              useValue: { snapshot: { queryParamMap: convertToParamMap(query) } },
            },
          ]
        : []),
    ],
  })
    .overrideComponent(ApplicationsPage, {
      set: { providers: [{ provide: DialogService, useValue: dialog }] },
    })
    .compileComponents();
  const fixture = TestBed.createComponent(ApplicationsPage);
  fixture.detectChanges();
  await fixture.whenStable();
  fixture.detectChanges();
  return { fixture, service, parents, dialog, el: fixture.nativeElement as HTMLElement };
}

describe('ApplicationsPage（#1245）', () => {
  it('送出時間固定寫台灣時間（R34，#3371）', async () => {
    const { el } = await setup([req({ createdAt: '2026-12-31T16:30:00Z' })]);
    expect(
      el.querySelector('[data-testid="parent-request-card"]')!.textContent!.replace(/\s+/g, ' '),
    ).toContain('1/1 00:30 送出');
  });

  describe('續課異動（#1122）', () => {
    const page = (f: { componentInstance: unknown }) => f.componentInstance as any;
    const renewal = req({
      id: 'rr-1',
      kind: 'renewal',
      status: 'pending',
      renewalKind: 'transfer',
      detail: '想改到週日的班',
      preferredStartDate: null,
    });

    it('在「續課異動」章；列上寫處理中、類型與內容、暫停說明；主動作「標為已處理」', async () => {
      const { el } = await setup([renewal]);
      const card = el.querySelector('[data-testid="parent-request-card"]')!;
      expect(card.closest('section')!.getAttribute('data-chapter')).toBe('renewal');
      expect(card.textContent).toContain('處理中');
      expect(card.querySelector('[data-testid="renewal-detail"]')!.textContent).toContain(
        '轉班：想改到週日的班',
      );
      expect(card.textContent).toContain('下期期繳暫停開單');
      expect(card.querySelector('[data-testid="renewal-resolve"]')).not.toBeNull();
    });

    it('標為已處理：帶備註送出、那一列換成已處理；空白備註不帶', async () => {
      const { fixture, parents, el } = await setup([renewal]);
      const p = page(fixture);
      p.submitResolve(renewal, '  已電話確認  ');
      fixture.detectChanges();
      expect(parents.resolveRenewal).toHaveBeenLastCalledWith('rr-1', '已電話確認');
      expect(el.textContent).toContain('已處理');
      expect(el.querySelector('[data-testid="renewal-resolve"]')).toBeNull();
      p.submitResolve(renewal, '   ');
      expect(parents.resolveRenewal).toHaveBeenLastCalledWith('rr-1', undefined);
    });

    it('409（家長同時撤回）：說清楚、收起備註欄、重抓', async () => {
      const { fixture, parents } = await setup([renewal]);
      const p = page(fixture);
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      parents.resolveRenewal.mockReturnValueOnce(throwError(() => ({ status: 409 })));
      p.resolvingId.set('rr-1');
      parents.list.mockClear();
      p.submitResolve(renewal, '');
      expect(toast).toHaveBeenLastCalledWith(
        expect.objectContaining({ summary: '這筆已經結案或被撤回' }),
      );
      expect(p.resolvingId()).toBeNull();
      expect(parents.list).toHaveBeenCalledTimes(1);
    });

    it('?kind=renewal：只打家長申請（公開表單沒有這一類）', async () => {
      const { service, parents } = await setup([renewal], ['manage_finance'], { kind: 'renewal' });
      expect(parents.list).toHaveBeenCalledWith({ group: 'pending', kind: 'renewal' });
      expect(service.list).not.toHaveBeenCalled();
    });
  });

  // #1821：申請提醒的連結帶 ?kind=，點進來要落在那個分頁
  it.each([
    ['trial', 'trial'],
    ['enrollment', 'enrollment'],
    ['bogus', null],
  ] as const)('網址 ?kind=%s → 以 %s 讀取', async (kind, expected) => {
    const { service, parents } = await setup([req()], ['manage_finance'], { kind });

    expect(service.list).toHaveBeenCalledWith({ statuses: ['new', 'contacted'], kind: expected });
    expect(parents.list).toHaveBeenCalledWith(expect.objectContaining({ kind: expected }));
  });

  it('色面沒有說明副行（#3078）', async () => {
    const { el } = await setup();
    expect(el.querySelector('app-page-open h1 + p')!.textContent!.trim()).toBe('');
    expect(el.textContent).not.toContain('公開表單送進來的新家長');
  });

  it('預設讀待處理；卡片有學生、家長、目標班（候補、已刪除）與家長備註', async () => {
    const { service, el } = await setup();

    expect(service.list).toHaveBeenCalledWith({ statuses: ['new', 'contacted'], kind: null });
    const card = el.querySelector('[data-testid="application-card"]')!;
    expect(card.textContent).toContain('王小明');
    expect(card.textContent).toContain('國二');
    expect(card.textContent).toContain('王媽媽（母親）');
    expect(card.textContent).toContain('國二數學 A');
    expect(card.textContent).toContain('候補');
    expect(card.textContent).toContain('已刪除的班');
    expect(card.textContent).toContain('想週三上課');
    expect(card.querySelector('a[href="tel:0912345678"]')).not.toBeNull();
  });

  it('改狀態送 PATCH', async () => {
    const { fixture, service } = await setup();

    (fixture.componentInstance as any).setStatus(app(), 'contacted');

    expect(service.update).toHaveBeenCalledWith('a1', { status: 'contacted' });
  });

  it('備註沒改不送；改了才送', async () => {
    const { fixture, service } = await setup();
    const page = fixture.componentInstance as any;

    page.saveNote(app(), '');
    expect(service.update).not.toHaveBeenCalled();
    page.saveNote(app(), ' 10/4 打過電話 ');
    expect(service.update).toHaveBeenCalledWith('a1', { staffNote: '10/4 打過電話' });
  });

  // #2899 一鍵轉入：家長、關係、新學生預填；報名類帶申請的班（候補也帶），學校名字給表單去比對
  it('「建立家長」報名類：預填家長、關係（mother→母）、新學生、申請的班；沒按送出不改狀態', async () => {
    const { fixture, service, dialog } = await setup();

    (fixture.componentInstance as any).createParent(app());

    expect(dialog.open.mock.calls[0][1].data).toEqual({
      parent: null,
      prefill: {
        name: '王媽媽',
        email: null,
        phone: '0912345678',
        relation: '母',
        newStudent: { name: '王小明', grade: 'J2', schoolName: '信義國中' },
        enroll: { classId: 'class-a', label: '國二數學 A（信義校）', isWaitlist: true },
      },
    });
    expect(service.update).not.toHaveBeenCalled();
  });

  it('「建立家長」試聽類：帶課程與班、方便時段、留言，不帶報名', async () => {
    const { fixture, dialog } = await setup();

    (fixture.componentInstance as any).createParent(
      app({
        kind: 'trial',
        preferredTimes: '週三晚上',
        parent: { name: '王爸爸', email: null, phone: '0912345678', relation: 'father' },
      }),
    );

    const prefill = dialog.open.mock.calls[0][1].data.prefill;
    expect(prefill.relation).toBe('父');
    expect(prefill.enroll).toBeUndefined();
    expect(prefill.trial).toEqual({
      courseId: 'course-a',
      classId: 'class-a',
      label: '國二數學 A（信義校）',
      preferredTimes: '週三晚上',
      note: '想週三上課',
    });
  });

  it.each([
    ['father', '父'],
    ['mother', '母'],
    ['other', '其他'],
  ])('關係照申請預填：%s → %s', async (from, to) => {
    const { fixture, dialog } = await setup();
    (fixture.componentInstance as any).createParent(
      app({
        parent: { name: '王家長', email: null, phone: '0912345678', relation: from as never },
      }),
    );
    expect(dialog.open.mock.calls[0][1].data.prefill.relation).toBe(to);
  });

  it('轉入成功：申請改「已轉入」帶建好的學生，備註保留原文再補一行「已轉入」', async () => {
    const { fixture, service, dialog } = await setup();
    dialog.open.mockReturnValueOnce({
      onClose: of({ type: 'created', trialRequestId: null, newStudentId: 'stu-new' }),
    });

    (fixture.componentInstance as any).createParent(app({ staffNote: '10/4 打過電話' }));

    expect(service.update).toHaveBeenCalledWith('a1', {
      status: 'converted',
      staffNote: '10/4 打過電話\n已轉入',
      studentId: 'stu-new',
    });
  });

  // #3314：沒開新學生、改掛既有的孩子 → 帶掛上的那位
  it('轉入成功但沒開新學生：帶家長掛上的第一個孩子', async () => {
    const { fixture, service, dialog } = await setup();
    dialog.open.mockReturnValueOnce({
      onClose: of({
        type: 'created',
        newStudentId: null,
        data: { name: '王家長', students: [{ id: 'stu-old' }] },
      }),
    });

    (fixture.componentInstance as any).createParent(app());

    expect(service.update).toHaveBeenCalledWith(
      'a1',
      expect.objectContaining({ status: 'converted', studentId: 'stu-old' }),
    );
  });

  it('試聽類轉入成功：找到剛建的試聽申請，直接開「安排試聽」', async () => {
    const { fixture, service, parents, dialog } = await setup();
    const trial = req({ id: 'tr-new', kind: 'trial', status: 'pending' });
    parents.list.mockReturnValue(of({ data: [trial], campusCounts: null }));
    dialog.open.mockReturnValueOnce({ onClose: of({ type: 'created', trialRequestId: 'tr-new' }) });
    const page = fixture.componentInstance as any;
    const openSchedule = vi.spyOn(page, 'openSchedule').mockImplementation(() => undefined);

    page.createParent(app({ kind: 'trial' }));

    expect(service.update).toHaveBeenCalledWith('a1', { status: 'converted', staffNote: '已轉入' });
    expect(parents.list).toHaveBeenCalledWith({ group: 'pending', kind: 'trial' });
    expect(openSchedule).toHaveBeenCalledWith(trial);
  });

  // #2924 A20：轉入完同一般新增家長，給登入連結／QR；試聽類關掉連結畫面才接「安排試聽」
  it('轉入成功有登入連結：開登入連結畫面（帶家長名）；試聽類關掉它才開「安排試聽」', async () => {
    const { fixture, parents, dialog } = await setup();
    const trial = req({ id: 'tr-new', kind: 'trial', status: 'pending' });
    parents.list.mockReturnValue(of({ data: [trial], campusCounts: null }));
    const linkClosed = new Subject<void>();
    dialog.open
      .mockReturnValueOnce({
        onClose: of({
          type: 'created',
          trialRequestId: 'tr-new',
          data: { name: '江小姐' },
          loginUrl: 'https://x/join?t=1',
        }),
      })
      .mockReturnValueOnce({ onClose: linkClosed });
    const page = fixture.componentInstance as any;
    const openSchedule = vi.spyOn(page, 'openSchedule').mockImplementation(() => undefined);

    page.createParent(app({ kind: 'trial' }));

    expect(dialog.open).toHaveBeenCalledTimes(2);
    expect(dialog.open.mock.calls[1][0]).toBe(LoginLinkDialogComponent);
    expect(dialog.open.mock.calls[1][1].data).toEqual({
      loginUrl: 'https://x/join?t=1',
      personName: '江小姐',
    });
    expect(openSchedule).not.toHaveBeenCalled();
    linkClosed.next();
    expect(openSchedule).toHaveBeenCalledWith(trial);
  });

  it('設為家長的人員（沒有新連結）：不開登入連結畫面', async () => {
    const { fixture, dialog } = await setup();
    dialog.open.mockReturnValueOnce({
      onClose: of({
        type: 'created',
        trialRequestId: null,
        data: { name: '王媽媽' },
        loginUrl: null,
      }),
    });
    (fixture.componentInstance as any).createParent(app());
    expect(dialog.open).toHaveBeenCalledTimes(1);
  });

  it('取消（沒建）：不改申請', async () => {
    const { fixture, service } = await setup();
    (fixture.componentInstance as any).createParent(app());
    expect(service.update).not.toHaveBeenCalled();
  });
});

/**
 * #1707：家長登入後在 app 送的申請，跟公開申請同一頁（使用者裁定 (a)）。兩套狀態不合併，分頁共用；
 * 報名可核准（#1726）或拒絕（原因家長看得到）；試聽改狀態。
 */
describe('ApplicationsPage：家長 App 的申請（#1707）', () => {
  const page = (f: { componentInstance: unknown }) => f.componentInstance as any;
  const cards = (el: HTMLElement) =>
    [
      ...el.querySelectorAll(
        '[data-testid="application-card"], [data-testid="parent-request-card"]',
      ),
    ].map((c) => c.getAttribute('data-testid'));

  // #1874：依要做的事分章 —— 家長 App 的報名在「報名」章、公開表單在「新家長」章；列上標狀態（不再標來源）
  it('待處理：兩支都打；家長 App 報名在「報名」章、公開表單在「新家長」章，列上標狀態', async () => {
    const { parents, service, el } = await setup();

    expect(service.list).toHaveBeenCalledWith({ statuses: ['new', 'contacted'], kind: null });
    expect(parents.list).toHaveBeenCalledWith({ group: 'pending', kind: null });
    expect(cards(el)).toEqual(['parent-request-card', 'application-card']);
    expect(
      [...el.querySelectorAll('section[data-chapter]')].map((c) => c.getAttribute('data-chapter')),
    ).toEqual(['enroll', 'lead']);

    const card = el.querySelector('[data-testid="parent-request-card"]')!;
    expect(card.closest('section')!.getAttribute('data-chapter')).toBe('enroll');
    expect(card.textContent).toContain('待審核');
    expect(card.textContent).toContain('林媽媽');
    expect(card.querySelector('a[href="tel:0912000111"]')).not.toBeNull();
    expect(card.querySelector('a[href="/admin/students/stu-1"]')?.textContent).toContain('林小華');
    expect(card.textContent).toContain('國二數學 B');
    expect(card.textContent).toContain('大安校');
    expect(card.textContent).toContain('2026-11-01');
    expect(card.textContent).toContain('想上週六班');
    expect(card.textContent).not.toContain('目前請到學生檔案手動報名');
  });

  // 外層清單原本沒有 list-none：li 在 flex 容器裡仍是 list-item，每張卡片左邊多一個圓點（#1245 起就有）
  it('卡片清單不顯示項目符號', async () => {
    const { el } = await setup();
    const list = el.querySelector('[data-testid="parent-request-card"]')!.parentElement!;
    expect(list.classList).toContain('list-none');
  });

  // 每個分頁對兩種來源各打什麼（#1707 範圍說明 §2）；null＝那一邊不打
  it.each<[string, string[] | null, string | null]>([
    ['待處理', ['new', 'contacted'], 'pending'],
    ['進行中', null, 'active'],
    ['已轉入', ['converted'], 'done'],
    ['不受理', ['rejected'], 'rejected'],
    ['已取消', null, 'cancelled'],
    ['垃圾送件', ['spam'], null],
  ])('分頁「%s」：公開表單 statuses=%j、家長 App group=%s', async (label, statuses, group) => {
    const { fixture, parents, service } = await setup();
    const p = page(fixture);
    service.list.mockClear();
    parents.list.mockClear();
    p.setFilter(p.filters.find((f: { label: string }) => f.label === label));

    if (statuses) expect(service.list).toHaveBeenCalledWith({ statuses, kind: null });
    else expect(service.list).not.toHaveBeenCalled();
    if (group) expect(parents.list).toHaveBeenCalledWith({ group, kind: null });
    else expect(parents.list).not.toHaveBeenCalled();
  });

  it('只有一邊有的分頁：另一邊不打（已取消只有家長 App、垃圾送件只有公開表單）', async () => {
    const { fixture, parents, service } = await setup();
    const p = page(fixture);
    const tab = (label: string) => p.filters.find((f: { label: string }) => f.label === label);

    service.list.mockClear();
    parents.list.mockClear();
    p.setFilter(tab('已取消'));
    expect(service.list).not.toHaveBeenCalled();
    expect(parents.list).toHaveBeenCalledWith({ group: 'cancelled', kind: null });

    service.list.mockClear();
    parents.list.mockClear();
    p.setFilter(tab('垃圾送件'));
    expect(parents.list).not.toHaveBeenCalled();
    expect(service.list).toHaveBeenCalledWith({ statuses: ['spam'], kind: null });
  });

  it('拒絕報名：原因必填；送出後卡片換成已拒絕＋原因', async () => {
    const { fixture, parents, el } = await setup();
    const p = page(fixture);

    p.startReject(req());
    fixture.detectChanges();
    p.submitReject(req(), '   ');
    expect(parents.reject).not.toHaveBeenCalled();

    p.submitReject(req(), ' 這班已經額滿 ');
    fixture.detectChanges();
    expect(parents.reject).toHaveBeenCalledWith('r1', '這班已經額滿');
    const card = el.querySelector('[data-testid="parent-request-card"]')!;
    expect(card.textContent).toContain('已拒絕');
    expect(card.textContent).toContain('這班已經額滿');
  });

  // #1874：拒絕收進列的「⋯」（全頁一份選單，打開時依那一列重算）
  const menuLabels = (p: any, item: unknown) => {
    p.menuFor.set(item);
    return (p.rowMenuItems() as Array<{ label?: string }>).map((i) => i.label);
  };

  // #3314：「已轉入」只由一鍵轉入成功後標（要帶學生），選單不給手動改
  it('公開申請的「⋯」：有改成已聯絡等，沒有「改成已轉入」', async () => {
    const { fixture } = await setup();
    const p = fixture.componentInstance as any;
    const labels = menuLabels(
      p,
      p.items().find((i: any) => i.source === 'public'),
    );
    expect(labels).toContain('改成「已聯絡」');
    expect(labels).not.toContain('改成「已轉入」');
  });

  it('待審核、候補的報名：「⋯」裡有拒絕（跟 API 可拒絕的狀態同一條）', async () => {
    for (const status of ['pending', 'waitlist']) {
      TestBed.resetTestingModule();
      const { fixture } = await setup([req({ status })]);
      const p = page(fixture);
      expect(menuLabels(p, p.items()[0])).toContain('拒絕…');
    }
  });

  it('拒絕回 409（被搶先核准）：說清楚、收起原因欄、重抓；其他錯誤寫稍後再試', async () => {
    const { fixture, parents, el } = await setup();
    const p = page(fixture);
    const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
    parents.reject.mockReturnValueOnce(throwError(() => ({ status: 409 })));
    p.startReject(req());
    parents.list.mockClear();
    p.submitReject(req(), '額滿');
    fixture.detectChanges();
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ summary: '這筆已經不是待審核' }),
    );
    expect(p.rejectingId()).toBeNull();
    expect(parents.list).toHaveBeenCalledTimes(1);
    expect(el.querySelector('textarea[aria-label^="拒絕原因"]')).toBeNull();

    parents.reject.mockReturnValueOnce(throwError(() => ({ status: 500 })));
    p.startReject(req());
    parents.list.mockClear();
    p.submitReject(req(), '額滿');
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ summary: '拒絕失敗' }));
    expect(parents.list).not.toHaveBeenCalled();
  });

  it('試聽改狀態失敗：那一列換成新物件（讓下拉重畫回原狀態）', async () => {
    const trial = req({ id: 't1', kind: 'trial', status: 'pending' });
    const { fixture, parents } = await setup([trial]);
    const p = page(fixture);
    parents.setTrialStatus.mockReturnValueOnce(throwError(() => ({ status: 500 })));
    const before = p.requests()[0];
    p.setTrialStatus(before, 'completed');
    const after = p.requests()[0];
    expect(after).not.toBe(before);
    expect(after.status).toBe('pending');
  });

  it('已拒絕、待繳費的報名：「⋯」裡沒有拒絕、列上也沒有核准', async () => {
    for (const status of ['rejected', 'awaiting_payment']) {
      TestBed.resetTestingModule();
      const { fixture, el } = await setup([req({ status })]);
      const p = page(fixture);
      expect(
        menuLabels(
          p,
          p.items().find((i: any) => i.source === 'parent'),
        ),
      ).not.toContain('拒絕…');
      const buttons = [...el.querySelectorAll('[data-testid="parent-request-card"] button')];
      expect(buttons.some((b) => b.textContent?.trim() === '核准')).toBe(false);
    }
  });

  it('試聽：改狀態送出', async () => {
    const trial = req({
      id: 't1',
      kind: 'trial',
      preferredStartDate: null,
      preferredTimes: '平日晚上',
    });
    const { fixture, parents, el } = await setup([trial]);
    expect(el.textContent).toContain('平日晚上');

    page(fixture).setTrialStatus(trial, 'pending'); // 沒變不送
    expect(parents.setTrialStatus).not.toHaveBeenCalled();
    page(fixture).setTrialStatus(trial, 'completed');
    expect(parents.setTrialStatus).toHaveBeenCalledWith('t1', 'completed');
    expect(parents.previewTrialStatus).not.toHaveBeenCalled();
  });

  // #3765：試聽拿掉的那天有便當要說才多一個視窗
  describe('試聽拿掉那天的便當', () => {
    const trial = req({ id: 't1', kind: 'trial', status: 'scheduled' });
    const none = { cancellable: [], billed: [], restorable: [] };
    const lunch = { mealId: 'm1' };

    it.each(['cancelled', 'pending'])('沒有便當要問：改成 %s 照現在直接做', async (status) => {
      const { fixture, parents, dialog } = await setup([trial]);
      parents.previewTrialStatus.mockReturnValueOnce(of({ meals: none }));
      page(fixture).setTrialStatus(trial, status);
      expect(dialog.open).not.toHaveBeenCalled();
      expect(parents.setTrialStatus).toHaveBeenCalledWith('t1', status);
    });

    it.each(['cancellable', 'billed', 'restorable'])(
      '有便當要說（%s）：先開視窗、還沒取消；做完照結果更新這一列',
      async (kind) => {
        const { fixture, parents, dialog } = await setup([trial]);
        const meals = { ...none, [kind]: [lunch] };
        parents.previewTrialStatus.mockReturnValueOnce(of({ meals }));
        const done = new Subject<object | undefined>();
        dialog.open.mockReturnValueOnce({ onClose: done });
        const p = page(fixture);
        p.setTrialStatus(trial, 'cancelled');
        expect(dialog.open.mock.calls[0]![1].data).toEqual({
          request: trial,
          status: 'cancelled',
          meals,
        });
        expect(parents.setTrialStatus).not.toHaveBeenCalled();
        expect(p.requests()[0].status).toBe('scheduled');
        done.next({ data: { ...trial, status: 'cancelled' }, enrolled: false });
        expect(p.requests()[0].status).toBe('cancelled');
      },
    );

    it('視窗按了不要：什麼都沒動', async () => {
      const { fixture, parents, dialog } = await setup([trial]);
      parents.previewTrialStatus.mockReturnValueOnce(
        of({ meals: { ...none, cancellable: [lunch] } }),
      );
      dialog.open.mockReturnValueOnce({ onClose: of(undefined) });
      page(fixture).setTrialStatus(trial, 'cancelled');
      expect(parents.setTrialStatus).not.toHaveBeenCalled();
      expect(page(fixture).requests()[0].status).toBe('scheduled');
    });

    it('查完到送出之間有人訂了便當：重查，這次開視窗問', async () => {
      const { fixture, parents, dialog } = await setup([trial]);
      parents.previewTrialStatus
        .mockReturnValueOnce(of({ meals: none }))
        .mockReturnValueOnce(of({ meals: { ...none, cancellable: [lunch] } }));
      parents.setTrialStatus.mockReturnValueOnce(
        throwError(() => ({ status: 409, error: { code: 'MEALS_CHANGED' } })),
      );
      page(fixture).setTrialStatus(trial, 'cancelled');
      expect(parents.setTrialStatus).toHaveBeenCalledTimes(1);
      expect(dialog.open).toHaveBeenCalledTimes(1);
    });

    it('看便當就被擋（試聽單收過錢）：照伺服器的話說，不送', async () => {
      const { fixture, parents } = await setup([trial]);
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      parents.previewTrialStatus.mockReturnValueOnce(
        throwError(() => ({ status: 409, error: { error: '這張試聽單收過錢' } })),
      );
      page(fixture).setTrialStatus(trial, 'cancelled');
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ detail: '這張試聽單收過錢' }));
      expect(parents.setTrialStatus).not.toHaveBeenCalled();
    });
  });

  // ── 安排試聽（12-07 提案第二段）：選班勾堂開試聽單走對話框，行內面板拿掉 ──────────
  describe('安排試聽', () => {
    const dialogProto = HTMLDialogElement.prototype;
    const originalDialog = { showModal: dialogProto.showModal, close: dialogProto.close };
    beforeEach(() => {
      dialogProto.showModal = function (this: HTMLDialogElement) {
        this.open = true;
      };
      dialogProto.close = function (this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event('close'));
      };
    });
    afterEach(() => Object.assign(dialogProto, originalDialog));

    const button = (el: HTMLElement, text: string) =>
      [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
    const plan = {
      classId: 'cls-a',
      className: '國二數學 A',
      invoiceId: 'inv-1',
      sessions: [
        { id: 's1', date: '2026-11-04', startTime: '19:00', endTime: '20:30', cancelled: false },
        { id: 's2', date: '2026-11-06', startTime: '19:00', endTime: '20:30', cancelled: true },
        { id: 's3', date: '2026-11-11', startTime: '19:00', endTime: '20:30', cancelled: false },
      ],
    };

    it('待處理：「安排試聽」開對話框；選單沒有「改成已排定」', async () => {
      const trial = req({ id: 't1', kind: 'trial', courseId: 'co-1' });
      const { fixture, el } = await setup([trial]);
      const p = page(fixture);
      expect(
        menuLabels(
          p,
          p.items().find((i: any) => i.source === 'parent'),
        ),
      ).not.toContain('改成「已排定」');
      button(el, '安排試聽')!.click();
      await Promise.resolve();
      fixture.detectChanges();
      const dialog = el.querySelector<HTMLDialogElement>('dialog:has(app-trial-schedule-dialog)')!;
      expect(dialog.open).toBe(true);
      expect(p.scheduling()).toBe(trial);
    });

    it('已排定：列上寫班名與沒取消的堂，鈕寫「改安排」', async () => {
      const trial = req({ id: 't1', kind: 'trial', status: 'scheduled', trial: plan });
      const { el } = await setup([trial]);
      expect(
        el.querySelector('[data-testid="trial-schedule"]')!.textContent!.replace(/\s+/g, ''),
      ).toBe('試聽國二數學A：11/4（三）19:00、11/11（三）19:00');
      expect(button(el, '改安排')).toBeTruthy();
      expect(button(el, '安排試聽')).toBeUndefined();
    });

    it('堂都取消了：列上照實寫', async () => {
      const allCancelled = { ...plan, sessions: [{ ...plan.sessions[1]! }] };
      const { el } = await setup([
        req({ id: 't1', kind: 'trial', status: 'scheduled', trial: allCancelled }),
      ]);
      expect(el.querySelector('[data-testid="trial-schedule"]')!.textContent).toContain(
        '安排的堂都取消了',
      );
    });

    it('安排成功：關對話框、toast 堂數與試聽單號、重抓；取消只關', async () => {
      const trial = req({ id: 't1', kind: 'trial', courseId: 'co-1' });
      const { fixture, parents } = await setup([trial]);
      const p = page(fixture);
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      p.openSchedule(trial);
      await Promise.resolve();
      parents.list.mockClear();
      p.onScheduleClosed(null);
      expect(toast).not.toHaveBeenCalled();
      expect(parents.list).not.toHaveBeenCalled();

      p.openSchedule(trial);
      await Promise.resolve();
      p.onScheduleClosed({
        className: '國二數學 A',
        sessions: plan.sessions.slice(0, 2),
        invoiceId: 'inv-1',
        invoiceNo: 'INV-0001',
        amount: 0,
        dueDate: '2026-11-18',
        enrolled: false,
      });
      expect(p.scheduling()).toBeNull();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '已安排試聽 2 堂，試聽單 INV-0001 已開' }),
      );
      expect(parents.list).toHaveBeenCalledTimes(1);
    });

    // #3489：帳單沒收試聽那堂，拿掉試聽系統不自動改帳
    it.each([true, false])(
      '試聽取消、退回、改安排：已報名那班＝%s，才提示去看帳單',
      async (enrolled) => {
        const trial = req({ id: 't1', kind: 'trial', status: 'scheduled', trial: plan });
        const { fixture, parents } = await setup([trial]);
        const p = page(fixture);
        const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
        const told = () =>
          toast.mock.calls.filter(([m]) => m.summary === '他已報名這班，學費要不要改請到帳單處理')
            .length;
        parents.setTrialStatus.mockReturnValueOnce(of({ data: trial, enrolled }));
        p.setTrialStatus(trial, 'cancelled');
        expect(told()).toBe(enrolled ? 1 : 0);
        p.onScheduleClosed({
          className: '國二數學 A',
          sessions: [],
          invoiceId: 'inv-1',
          invoiceNo: null,
          amount: 0,
          dueDate: '2026-11-18',
          enrolled,
        });
        expect(told()).toBe(enrolled ? 2 : 0);
      },
    );

    it('取消試聽撞 409（試聽單收過錢）：照伺服器的話說，狀態彈回', async () => {
      const trial = req({ id: 't1', kind: 'trial', status: 'scheduled', trial: plan });
      const { fixture, parents } = await setup([trial]);
      const p = page(fixture);
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
      parents.setTrialStatus.mockReturnValueOnce(
        throwError(() => ({
          status: 409,
          error: { error: '這張試聽單收過錢，先到帳單處理退款再取消' },
        })),
      );
      p.setTrialStatus(trial, 'cancelled');
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ detail: '這張試聽單收過錢，先到帳單處理退款再取消' }),
      );
      expect(p.requests()[0]!.status).toBe('scheduled');
    });
  });

  it('家長 App 那支讀不到：整頁顯示讀取失敗（可重試）', async () => {
    TestBed.resetTestingModule();
    const { fixture, parents } = await setup();
    parents.list.mockReturnValue(throwError(() => new Error('boom')));
    page(fixture).load();
    fixture.detectChanges();
    expect(page(fixture).failed()).toBe(true);
  });

  describe('核准（#1726）', () => {
    // jsdom 沒有 <dialog> 的 modal 行為：只補開關狀態與 close 事件（照家長端請假）
    const dialogProto = HTMLDialogElement.prototype;
    const originalDialog = { showModal: dialogProto.showModal, close: dialogProto.close };
    beforeEach(() => {
      dialogProto.showModal = function (this: HTMLDialogElement) {
        this.open = true;
      };
      dialogProto.close = function (this: HTMLDialogElement) {
        if (!this.open) return;
        this.open = false;
        this.dispatchEvent(new Event('close'));
      };
    });
    afterEach(() => Object.assign(dialogProto, originalDialog));

    const approveButton = (el: HTMLElement) =>
      [
        ...el.querySelectorAll<HTMLButtonElement>('[data-testid="parent-request-card"] button'),
      ].find((b) => b.textContent?.trim() === '核准');

    it('待審核：拒絕旁有核准鈕；點了開對話框', async () => {
      TestBed.resetTestingModule();
      const { fixture, el } = await setup();
      const button = approveButton(el)!;
      expect(button.disabled).toBe(false);
      button.click();
      await Promise.resolve();
      fixture.detectChanges();
      const dialog = el.querySelector<HTMLDialogElement>('dialog')!;
      expect(dialog.open).toBe(true);
      expect(dialog.querySelector('app-approve-request-dialog')).not.toBeNull();
      expect(dialog.textContent).toContain('林小華');
    });

    // 12-07 取代 Q6：照方案價核准只要 manage_students；議價才要財務（在核准對話框裡鎖）
    it('沒有 manage_finance：核准鈕照樣能按、不寫「需要財務權限」', async () => {
      TestBed.resetTestingModule();
      const { el } = await setup([req()], []);
      expect(approveButton(el)!.disabled).toBe(false);
      expect(el.querySelector('[data-testid="parent-request-card"]')!.textContent).not.toContain(
        '財務權限',
      );
    });

    it('待繳費：沒有核准鈕', async () => {
      TestBed.resetTestingModule();
      const { el } = await setup([req({ status: 'awaiting_payment' })]);
      expect(approveButton(el)).toBeUndefined();
    });

    it('核准成功：關對話框、toast 帳單編號、重抓；取消只關', async () => {
      TestBed.resetTestingModule();
      const { fixture, parents, el } = await setup();
      const p = page(fixture);
      const toast = vi.spyOn(TestBed.inject(MessageService), 'add');

      p.openApprove(req());
      await Promise.resolve();
      fixture.detectChanges();
      parents.list.mockClear();
      p.onApproveClosed(null);
      fixture.detectChanges();
      expect(el.querySelector<HTMLDialogElement>('dialog')!.open).toBe(false);
      expect(p.approving()).toBeNull();
      expect(toast).not.toHaveBeenCalled();
      expect(parents.list).not.toHaveBeenCalled();

      p.openApprove(req());
      await Promise.resolve();
      p.onApproveClosed({ invoiceNo: 'INV-202610-0001' });
      expect(el.querySelector<HTMLDialogElement>('dialog')!.open).toBe(false);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ summary: '已核准，帳單 INV-202610-0001 已開' }),
      );
      expect(parents.list).toHaveBeenCalledTimes(1);
    });
  });
});

/** #1874：A6 語言重排（版面稿使用者 10-22 確認）—— 只改畫面，寫入路徑不變 */
describe('ApplicationsPage：版面（#1874）', () => {
  const page = (f: { componentInstance: unknown }) => f.componentInstance as any;
  const title = (el: HTMLElement) =>
    el.querySelector('app-page-open h1')!.textContent!.replace(/\s+/g, '');
  const labels = (p: any, item: unknown) => {
    p.menuFor.set(item);
    return (p.rowMenuItems() as Array<{ label?: string }>).map((i) => i.label);
  };
  const trial = (extra: Partial<ParentRequest> = {}) =>
    req({
      id: 't1',
      kind: 'trial',
      status: 'pending',
      createdAt: '2026-10-06T01:00:00Z',
      ...extra,
    });

  it('三章依序：報名、試聽、新家長；家長 App 的試聽在「試聽」章', async () => {
    const { el } = await setup([req(), trial()]);
    const chapters = [...el.querySelectorAll('section[data-chapter]')];
    expect(chapters.map((c) => c.getAttribute('data-chapter'))).toEqual([
      'enroll',
      'trial',
      'lead',
    ]);
    expect(chapters[1]!.querySelectorAll('[data-testid="parent-request-card"]')).toHaveLength(1);
  });

  it('色面句：待處理寫「N 筆申請等你處理」，有沒排的試聽再加一句；別的分頁寫「分頁名 N 筆」', async () => {
    // 二讀：已排定的試聽不算「還沒排」—— 只數 status === 'pending'
    const scheduled = trial({ id: 't2', status: 'scheduled' });
    const { fixture, el } = await setup([req(), trial(), scheduled]);
    expect(title(el)).toBe('4筆申請等你處理，1堂試聽還沒排時間。');
    // 模板換行不能變成標點前的空白（實機截圖抓到「處理 ，」）
    expect(el.querySelector('app-page-open h1')!.textContent).not.toMatch(/\s[，。]/);

    const p = page(fixture);
    p.setFilter(p.filters.find((f: { label: string }) => f.label === '已轉入'));
    fixture.detectChanges();
    expect(title(el)).toBe('已轉入4筆。');
  });

  it('完成的報名寫「已轉正式」（不寫已繳清：手動轉正式也會完成）；待繳費、完成的試聽不寫', async () => {
    const { el } = await setup([
      req({ id: 'r1', status: 'completed' }),
      req({ id: 'r2', status: 'awaiting_payment' }),
      trial({ status: 'completed' }),
    ]);
    const marks = el.querySelectorAll('[data-testid="request-completed"]');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent!.trim()).toBe('已轉正式');
    expect(marks[0]!.closest('[data-testid="parent-request-card"]')!.textContent).toContain(
      '已完成',
    );
    expect(el.textContent).not.toContain('已繳清');
  });

  // #2962 第 9 列（計畫席 12-10 定 (a)）：搜尋時色面跟清單走，兩個數都寫
  it('有搜尋字：色面寫「符合「X」的 K 筆，／共 N 筆等你處理。」；別的分頁「分頁名共 N 筆」；清掉回原句', async () => {
    const { fixture, el } = await setup([req(), trial()]);
    const p = page(fixture);
    const cards = () =>
      el.querySelectorAll('[data-testid="parent-request-card"], [data-testid="application-card"]')
        .length;
    p.query.set('沒這個人');
    fixture.detectChanges();
    expect(title(el)).toBe('符合「沒這個人」的0筆，共3筆等你處理。');

    p.query.set(p.items()[0].value.student.name);
    fixture.detectChanges();
    const k = p.shown().length;
    expect(k).toBeGreaterThan(0);
    expect(k).toBeLessThan(3);
    expect(title(el)).toBe(`符合「${p.items()[0].value.student.name}」的${k}筆，共3筆等你處理。`);
    expect(cards()).toBe(k);

    p.setFilter(p.filters.find((f: { label: string }) => f.label === '已轉入'));
    fixture.detectChanges();
    expect(title(el)).toMatch(/^符合「.+」的\d+筆，已轉入共\d+筆。$/);

    p.query.set('');
    fixture.detectChanges();
    expect(title(el)).toMatch(/^已轉入\d+筆。$/);
  });

  it('沒有沒排的試聽：色面只有第一句', async () => {
    const { el } = await setup([req()]);
    expect(title(el)).toBe('2筆申請等你處理。');
  });

  it('待處理沒有申請：色面寫「沒有待處理的申請。」', async () => {
    const { fixture, el, service } = await setup([]);
    service.list.mockReturnValue(of({ data: [] }));
    page(fixture).load();
    fixture.detectChanges();
    expect(title(el)).toBe('沒有待處理的申請。');
  });

  it('「查看學生檔案」導到那個學生的檔案頁（帶學生 id）', async () => {
    const { fixture } = await setup([trial()]);
    const p = page(fixture);
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    p.menuFor.set(p.items().find((i: any) => i.source === 'parent'));
    const profile = (p.rowMenuItems() as MenuItem[]).find((i) => i.label === '查看學生檔案')!;
    profile.command!({});
    expect(navigate).toHaveBeenCalledWith(['/admin/students', 'stu-1']);
  });

  it('搜尋：學生、家長姓名或電話數字（不打 API）；沒有符合的寫一句提示', async () => {
    const { fixture, el, service, parents } = await setup([req()]);
    const p = page(fixture);
    service.list.mockClear();
    parents.list.mockClear();
    const shown = () =>
      el.querySelectorAll('[data-testid="parent-request-card"], [data-testid="application-card"]')
        .length;

    p.query.set('林小');
    fixture.detectChanges();
    expect(shown()).toBe(1);
    p.query.set('王媽');
    fixture.detectChanges();
    expect(shown()).toBe(1);
    p.query.set('0912-345');
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="application-card"]')).not.toBeNull();
    expect(shown()).toBe(1);
    p.query.set('沒這個人');
    fixture.detectChanges();
    expect(shown()).toBe(0);
    expect(el.textContent).toContain('找不到符合「沒這個人」的申請');
    expect(service.list).not.toHaveBeenCalled();
    expect(parents.list).not.toHaveBeenCalled();
  });

  // #3157 手機減法（盤點表：核准牽涉到錢、不急，折；狀態分頁只留待處理、類型與搜尋收進篩選）
  it('桌機：列上有核准鈕、⋯ 裡沒有核准（那項只在手機）；狀態分頁與類型下拉照舊在灰帶', async () => {
    const { fixture, el } = await setup([req()]);
    const approve = el.querySelector('[data-testid="approve"]')!;
    expect(approve.textContent?.trim()).toBe('核准');
    expect(approve.classList).toContain('wide:inline-flex');
    const p = page(fixture);
    p.menuFor.set(p.items()[0]);
    const item = (p.rowMenuItems() as MenuItem[]).find((i) => i.label === '核准')!;
    expect(item.styleClass).toBe('wide:hidden');
    const desk = el.querySelector('[data-testid="desktop-filter"]')!;
    expect(desk.classList).toContain('wide:block');
    expect(
      [...desk.querySelectorAll('[aria-label="狀態"] button')].map((b) => b.textContent?.trim()),
    ).toEqual(['待處理', '進行中', '已轉入', '不受理', '已取消', '垃圾送件']);
    expect(desk.querySelector('app-select-field')).not.toBeNull();
  });

  it('手機：列上不出核准，列尾 ⋯ 第一項是核准、按了開核准對話框', async () => {
    const { fixture, el } = await setup([req()]);
    expect(el.querySelector('[data-testid="approve"]')!.classList).toContain('hidden');
    const p = page(fixture);
    const open = vi.spyOn(p, 'openApprove').mockImplementation(() => undefined);
    p.menuFor.set(p.items()[0]);
    const items = p.rowMenuItems() as MenuItem[];
    expect(items.map((i) => i.label)).toEqual(['核准', '拒絕…', '查看學生檔案']);
    items[0]!.command!({} as never);
    expect(open).toHaveBeenCalledWith(p.items()[0].value);
  });

  it('手機：安排試聽、建立家長、標為已處理也收進列尾 ⋯ 第一項（桌機列上照有、⋯ 裡那項 wide:hidden）', async () => {
    const trialReq = req({ id: 't9', kind: 'trial', status: 'pending' });
    const renewalReq = req({
      id: 'rr-9',
      kind: 'renewal',
      status: 'pending',
      renewalKind: 'transfer',
    });
    const { fixture, el } = await setup([trialReq, renewalReq]);
    const p = page(fixture);
    for (const id of ['trial-schedule-btn', 'renewal-resolve']) {
      const btn = el.querySelector(`[data-testid="${id}"]`)!;
      expect(btn.classList).toContain('hidden');
      expect(btn.classList).toContain('wide:inline-flex');
    }
    const first = (source: string, id: string) => {
      p.menuFor.set(p.items().find((i: any) => i.source === source && i.value.id === id));
      return (p.rowMenuItems() as MenuItem[])[0]!;
    };
    expect(first('parent', 't9')).toMatchObject({ label: '安排試聽', styleClass: 'wide:hidden' });
    const resolve = first('parent', 'rr-9');
    expect(resolve).toMatchObject({ label: '標為已處理', styleClass: 'wide:hidden' });
    resolve.command!({} as never);
    expect(p.resolvingId()).toBe('rr-9');

    // 公開表單那一列（setup 預設就有一筆 app()）：建立家長
    expect(el.querySelector('[data-testid="create-parent"]')!.classList).toContain(
      'wide:inline-flex',
    );
    expect(first('public', 'a1')).toMatchObject({ label: '建立家長', styleClass: 'wide:hidden' });
  });

  it('手機：篩選列只有搜尋＋「篩選」，狀態 chip 常駐寫待處理；從 sheet 換狀態、類型照樣重抓', async () => {
    const { fixture, el, service, parents } = await setup([req()]);
    const mobile = el.querySelector('[data-testid="mobile-filter"]')!;
    expect(mobile.classList).toContain('wide:hidden');
    expect(mobile.querySelector('input[aria-label="搜尋申請"]')).not.toBeNull();
    // 手機沒有那排六個狀態分頁
    expect(mobile.querySelector('[role="group"][aria-label="狀態"]')).toBeNull();
    expect(
      mobile.querySelector('[data-testid="filter-chip-status"]')!.textContent!.replace(/\s+/g, ''),
    ).toContain('狀態：待處理');
    const p = page(fixture);
    service.list.mockClear();
    p.onMobileFilter({ key: 'status', value: '垃圾送件' });
    expect(p.filter().label).toBe('垃圾送件');
    expect(service.list).toHaveBeenCalledWith({ statuses: ['spam'], kind: null });
    parents.list.mockClear();
    p.onMobileFilter({ key: 'status', value: '待處理' });
    p.onMobileFilter({ key: 'kind', value: 'trial' });
    expect(parents.list).toHaveBeenLastCalledWith({ group: 'pending', kind: 'trial' });
  });

  it('核准是深色主鈕（這頁最重的一步）', async () => {
    const { el } = await setup([req()]);
    const approve = [...el.querySelectorAll('[data-testid="parent-request-card"] button')].find(
      (b) => b.textContent?.trim() === '核准',
    )!;
    expect(approve.classList).toContain('bg-zinc-900');
    expect(approve.classList).toContain('text-white');
  });

  it('試聽的「⋯」：改成其他狀態（不含已排定：要填日期，走「排時間」），加查看學生檔案', async () => {
    const { fixture } = await setup([trial()]);
    const p = page(fixture);
    const item = p.items().find((i: any) => i.source === 'parent');
    // 第一項「安排試聽」只在手機（#3157，wide:hidden；桌機它在列上）
    expect(labels(p, item)).toEqual([
      '安排試聽',
      '改成「已完成」',
      '改成「已取消」',
      undefined,
      '查看學生檔案',
    ]);
  });

  it('公開表單的「⋯」：改聯絡狀態（不含目前的）送 PATCH；櫃檯備註展開、儲存才送並收起', async () => {
    const { fixture, el, service } = await setup([]);
    const p = page(fixture);
    const item = p.items()[0];
    const ls = labels(p, item);
    expect(ls).not.toContain('改成「新申請」');
    expect(ls).toContain('改成「垃圾送件」');
    expect(ls).toContain('櫃檯備註');

    (p.rowMenuItems() as Array<{ label?: string; command?: () => void }>).find(
      (i) => i.label === '改成「已聯絡」',
    )!.command!();
    expect(service.update).toHaveBeenCalledWith('a1', { status: 'contacted' });

    service.update.mockClear();
    (p.rowMenuItems() as Array<{ label?: string; command?: () => void }>).find(
      (i) => i.label === '櫃檯備註',
    )!.command!();
    fixture.detectChanges();
    const ta = el.querySelector<HTMLTextAreaElement>('textarea[aria-label^="櫃檯備註"]')!;
    expect(ta).not.toBeNull();
    expect(service.update).not.toHaveBeenCalled();
    p.submitNote(app(), '週六來試聽');
    fixture.detectChanges();
    expect(service.update).toHaveBeenCalledWith('a1', { staffNote: '週六來試聽' });
    expect(el.querySelector('textarea[aria-label^="櫃檯備註"]')).toBeNull();
  });

  // 二讀：存檔失敗時編輯列不能收起，打的字要留著，並跳錯誤
  it('櫃檯備註存檔失敗：編輯列留著、打的字還在、跳錯誤；重按成功才收起', async () => {
    const { fixture, el, service } = await setup([]);
    const p = page(fixture);
    const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
    p.notingId.set('a1');
    fixture.detectChanges();
    const ta = () => el.querySelector<HTMLTextAreaElement>('textarea[aria-label^="櫃檯備註"]');
    ta()!.value = '週六來試聽';

    service.update.mockReturnValueOnce(throwError(() => ({ status: 500 })));
    p.submitNote(app(), ta()!.value);
    fixture.detectChanges();
    expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ severity: 'error' }));
    expect(p.notingId()).toBe('a1');
    expect(ta()!.value).toBe('週六來試聽');

    p.submitNote(app(), ta()!.value);
    fixture.detectChanges();
    expect(service.update).toHaveBeenLastCalledWith('a1', { staffNote: '週六來試聽' });
    expect(ta()).toBeNull();
  });

  it('櫃檯備註沒改就按儲存：直接收起、不送', async () => {
    const { fixture, service } = await setup([]);
    const p = page(fixture);
    p.notingId.set('a1');
    p.submitNote(app(), '  ');
    expect(service.update).not.toHaveBeenCalled();
    expect(p.notingId()).toBeNull();
  });
});

// #3108 擁有者 12-18（取代 12-05 的頁內分校 chip）：分校跟頂欄走，頂欄可選「全部分校」＝不篩
describe('ApplicationsPage：分校跟頂欄走', () => {
  const counts = (total: number, unassigned: number | null, byCampus: Record<string, number>) => ({
    total,
    unassigned,
    byCampus,
  });
  const clearStored = () => {
    // 頂欄分校記在 localStorage —— 不清的話上一條選的分校會漏到下一條
    localStorage.removeItem('clessia.campusContext');
    localStorage.removeItem('clessia.campusContext.single');
  };
  const go = async (
    pub: ReturnType<typeof counts>,
    parent: ReturnType<typeof counts>,
    campuses = [
      { id: 'c1', name: '信義校' },
      { id: 'c2', name: '大安校' },
    ],
  ) => {
    clearStored();
    campusList.set(campuses);
    const ctx = await setup();
    ctx.service.list.mockReturnValue(of({ data: [app()], campusCounts: pub }));
    ctx.parents.list.mockReturnValue(of({ data: [req()], campusCounts: parent }));
    (ctx.fixture.componentInstance as any).load();
    ctx.fixture.detectChanges();
    return ctx;
  };
  const pick = (ctx: Awaited<ReturnType<typeof go>>, id: string | null) => {
    TestBed.inject(CampusContextService).select(id);
    TestBed.tick();
    ctx.fixture.detectChanges();
  };
  const line = (el: HTMLElement) =>
    el.querySelector('[data-testid="campus-line"]')?.textContent?.trim();
  afterEach(clearStored);

  it('接上頂欄、可選全部分校；頁內沒有分校 chip 列', async () => {
    const { el } = await go(counts(3, 1, { c1: 2 }), counts(2, 0, { c1: 1, c2: 1 }));
    const campusCtx = TestBed.inject(CampusContextService);
    expect(campusCtx.inUse()).toBe(true);
    expect(campusCtx.allowAll()).toBe(true);
    expect(el.querySelector('[data-testid="campus-chips"]')).toBeNull();
  });

  it('頂欄全部分校：兩支都不帶分校；兩種來源的筆數相加，色面寫各校筆數與班已刪的筆數', async () => {
    const ctx = await go(counts(3, 1, { c1: 2 }), counts(2, 0, { c1: 1, c2: 1 }));
    expect(ctx.service.list.mock.lastCall![0]).not.toHaveProperty('campusIds');
    expect(ctx.parents.list.mock.lastCall![0]).not.toHaveProperty('campusIds');
    expect(line(ctx.el)).toBe('全部分校 · 信義校 3、大安校 1，1 筆的班或課程已經刪了。');
  });

  it('頂欄換成大安：兩支都帶大安重查；色面寫「只顯示 大安校 的申請 · 切換分校」', async () => {
    const ctx = await go(counts(3, 1, { c1: 2 }), counts(2, 0, { c1: 1, c2: 1 }));
    pick(ctx, 'c2');
    expect(ctx.service.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ campusIds: ['c2'] }),
    );
    expect(ctx.parents.list).toHaveBeenLastCalledWith(
      expect.objectContaining({ campusIds: ['c2'] }),
    );
    expect(ctx.service.list.mock.lastCall![0]).not.toHaveProperty('includeUnassigned');
    // 選了一間：同課程頁的「只顯示 X 的… · 切換分校」（#3108 計畫席 12-18），各校人數那行不出
    expect(ctx.el.querySelector('[data-testid="campus-line"]')).toBeNull();
    // 頂欄講的是一間，副行不能還寫各校（模板有擋，computed 本身也要是 null，審核席 P4／S4／A4）
    expect(
      (
        ctx.fixture.componentInstance as unknown as { campusLine: () => string | null }
      ).campusLine(),
    ).toBeNull();
    expect(ctx.el.textContent).not.toContain('全部分校 ·');
    const scope = ctx.el.querySelector('[data-testid="campus-scope-line"]')!;
    expect(scope.textContent!.replace(/\s+/g, ' ').trim()).toBe('只顯示 大安校 的申請 · 切換分校');
    expect(scope.querySelector('button')!.getAttribute('popovertarget')).toBe('shell-campus');
  });

  it('頂欄連換兩間：先發的回應晚到，不蓋掉後發的', async () => {
    const ctx = await go(counts(3, 1, { c1: 2 }), counts(2, 0, { c1: 1, c2: 1 }));
    const first = new Subject<unknown>();
    const second = new Subject<unknown>();
    ctx.service.list.mockReturnValueOnce(first).mockReturnValueOnce(second);
    ctx.parents.list.mockReturnValue(of({ data: [], campusCounts: counts(0, 0, {}) }));
    pick(ctx, 'c1');
    pick(ctx, 'c2');
    second.next({ data: [], campusCounts: counts(7, 0, { c1: 4, c2: 3 }) });
    second.complete();
    first.next({ data: [app()], campusCounts: counts(1, 0, { c1: 1 }) });
    first.complete();
    ctx.fixture.detectChanges();
    expect(ctx.el.textContent).toContain('大安校沒有待處理的申請。');
    expect(
      (ctx.el as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/no-results-256.png');
  });

  it('受限只有一間：色面寫「只顯示 X 的申請」', async () => {
    const { el } = await go(counts(1, null, { c1: 1 }), counts(1, null, { c1: 1 }), [
      { id: 'c1', name: '信義校' },
    ]);
    expect(line(el)).toBe('只顯示 信義校 的申請');
  });

  it('選了分校而沒有申請：寫「大安校沒有…」，「看全部分校」把頂欄換回全部分校', async () => {
    const ctx = await go(counts(3, 1, { c1: 2 }), counts(2, 0, { c1: 1, c2: 1 }));
    ctx.service.list.mockReturnValue(of({ data: [], campusCounts: counts(3, 1, { c1: 2 }) }));
    ctx.parents.list.mockReturnValue(
      of({ data: [], campusCounts: counts(2, 0, { c1: 1, c2: 1 }) }),
    );
    pick(ctx, 'c2');
    expect(ctx.el.textContent).toContain('大安校沒有待處理的申請。');
    (
      Array.from(ctx.el.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('看全部分校'),
      ) as HTMLButtonElement
    ).click();
    ctx.fixture.detectChanges();
    TestBed.tick();
    expect(TestBed.inject(CampusContextService).id()).toBeNull();
    expect(ctx.service.list.mock.lastCall![0]).not.toHaveProperty('campusIds');
    expect(ctx.parents.list.mock.lastCall![0]).not.toHaveProperty('campusIds');
  });
});
