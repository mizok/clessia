import { ComponentFixture, TestBed } from '@angular/core/testing';
import { computed, signal } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { Subject, of, throwError, type Observable } from 'rxjs';
import { vi } from 'vitest';
import { MessageService } from 'primeng/api';

import { ChildScopeService } from '@core/child-scope.service';
import { FamilyDueService, type ChildDue } from '@core/family-due.service';
import {
  ParentBillingService,
  type ParentInvoice,
  type ParentInvoiceListResponse,
} from '@core/parent-billing.service';
import { SystemClockService } from '@core/system-clock.service';
import { PaymentsPage } from './payments.page';

/**
 * 規格 kb/wiki/specs/parent/payments.md ③：一個狀態一條，斷言畫面上的字與動作（不數 class）。
 * 今天 2026-11-10（二）；替身照 tmp 驗收表的 P1：張宇軒 9、10 月已繳清＋11 月部分繳（已收 2,000、期限 11/13）。
 */
type Meta = ParentInvoiceListResponse['meta'];
type Inv = ParentInvoice;
const TODAY = '2026-11-10';

const ACCOUNT = '台灣銀行（004）\n帳號 1234-5678-9012\n戶名 晨曦文理補習班';
const WENSHAN = {
  campusName: '文山旗艦校',
  phone: '02-2930-5678',
  businessHours: '週一至週五 13:00–21:00',
};
const JINGMEI = { campusName: '景美分校', phone: '02-2931-1111', businessHours: null };

const item = (over: Partial<Inv['items'][number]> = {}): Inv['items'][number] => ({
  id: 'it',
  type: 'tuition',
  amount: 4800,
  periodMonth: '2026-11',
  className: '國二數學 A 班',
  billingPeriodName: null,
  ...over,
});
const pay = (over: Partial<Inv['payments'][number]> = {}): Inv['payments'][number] => ({
  id: 'pay',
  kind: 'payment',
  amount: 2000,
  method: 'cash',
  paidAt: '2026-11-03',
  receiptNo: 88,
  ...over,
});
const inv = (over: Partial<Inv> = {}): Inv => ({
  id: 'inv-417',
  report: null,
  withdrawal: null,
  invoiceNo: 'INV-2611-417',
  issuedAt: '2026-11-01',
  dueDate: '2026-11-13',
  status: 'partial',
  total: 4800,
  netPaid: 2000,
  voidedAt: null,
  campusName: '文山旗艦校',
  items: [item()],
  payments: [pay()],
  createdAt: '2026-11-01T00:00:00.000Z',
  ...over,
});
const paidMonth = (m: number): Inv =>
  inv({
    id: `paid-${m}`,
    invoiceNo: `INV-26${m}-00${m}`,
    status: 'paid',
    netPaid: 4800,
    dueDate: `2026-${String(m).padStart(2, '0')}-10`,
    items: [item({ id: `it${m}`, periodMonth: `2026-${String(m).padStart(2, '0')}` })],
    payments: [pay({ id: `p${m}`, amount: 4800, paidAt: `2026-${String(m).padStart(2, '0')}-05` })],
  });

/** P1 */
const P1_DATA = [inv(), paidMonth(10), paidMonth(9)];
const meta = (over: Partial<Meta> = {}): Meta => ({
  total: 3,
  page: 1,
  pageSize: 100,
  totalDue: 2800,
  overpaid: 0,
  settlingClasses: [],
  counts: { pending: 1, paid: 2, voided: 0, free: 0 },
  overdueSince: null,
  nextDue: '2026-11-13',
  paymentInfo: [{ campusName: '文山旗艦校', text: ACCOUNT }],
  contacts: [WENSHAN],
  lines: [
    {
      enrollmentId: 'e-eng',
      className: '國二英文班',
      mode: 'monthly',
      suspended: false,
      month: '2026-11',
      period: null,
      paid: 2000,
      free: false,
      purchased: null,
      remaining: null,
      released: null,
      refunded: false,
      ended: null,
      kept: false,
      reenrolled: false,
      makeups: [],
      contacts: [],
    },
    {
      enrollmentId: 'e-math',
      className: '國二數學班',
      mode: 'session_pack',
      suspended: false,
      month: null,
      period: null,
      paid: 6000,
      free: false,
      purchased: 12,
      remaining: 9,
      released: 0,
      refunded: false,
      ended: null,
      kept: false,
      reenrolled: false,
      makeups: [],
      contacts: [],
    },
  ],
  ...over,
});
const res = (data: Inv[], over: Partial<Meta> = {}): ParentInvoiceListResponse => ({
  data,
  meta: meta(over),
});
const P1 = res(P1_DATA);
const EMPTY = res([], {
  total: 0,
  totalDue: 0,
  counts: { pending: 0, paid: 0, voided: 0, free: 0 },
  nextDue: null,
  lines: [],
});

const KIDS = {
  one: [{ id: 'k1', name: '張宇軒' }],
  three: [
    { id: 'k1', name: '張宇軒' },
    { id: 'k2', name: '張語晨' },
    { id: 'k3', name: '張允澤' },
  ],
};
const due = (id: string, name: string, over: Partial<ChildDue> = {}): ChildDue => ({
  id,
  name,
  totalDue: 0,
  pending: 0,
  overdueSince: null,
  nextDue: null,
  paymentInfo: [],
  contacts: [],
  ...over,
});

const PAGE = {
  label: '繳費紀錄',
  relativePath: '',
  absolutePath: '',
  role: undefined,
  icon: '',
  showInMenu: true,
};

let fixture: ComponentFixture<PaymentsPage>;
let list: ReturnType<typeof vi.fn>;
let today: ReturnType<typeof signal<string>>;
let activeId: ReturnType<typeof signal<string | null>>;
let kids: ReturnType<typeof signal<{ id: string; name: string }[]>>;
let status: ReturnType<typeof signal<'unloaded' | 'ready' | 'failed'>>;
let dues: ReturnType<typeof signal<ChildDue[]>>;
let failedIds: ReturnType<typeof signal<ReadonlySet<string>>>;
let refresh: ReturnType<typeof vi.fn>;
let toast: ReturnType<typeof vi.fn>;
let report: ReturnType<typeof vi.fn>;
let mealRecords: ReturnType<typeof vi.fn>;

interface Setup {
  /** 網址帶的參數（`?invoice=`，#3375） */
  query?: Record<string, string>;
  response?:
    | ParentInvoiceListResponse
    | 'error'
    | ((q: { childId: string; page: number }) => Observable<ParentInvoiceListResponse>);
  kids?: { id: string; name: string }[];
  /** 其他孩子的摘要；不給＝已讀完、都沒待繳 */
  dues?: ChildDue[];
  failed?: string[];
  active?: string | null;
  /** 「我已轉帳」送出的回應；不給＝成功 */
  report?: () => Observable<unknown>;
  /** 訂餐表的回應；不給＝空 */
  mealRecords?: () => Observable<unknown>;
}

function setup(o: Setup = {}) {
  const response = o.response ?? P1;
  list = vi.fn((q) =>
    typeof response === 'function'
      ? response(q)
      : response === 'error'
        ? throwError(() => new Error('boom'))
        : of(response),
  );
  today = signal(TODAY);
  kids = signal(o.kids ?? KIDS.one);
  activeId = signal(o.active === undefined ? 'k1' : o.active);
  status = signal('ready');
  const all = kids();
  dues = signal(
    o.dues ??
      (all.length > 1
        ? all.filter((k) => !(o.failed ?? []).includes(k.id)).map((k) => due(k.id, k.name))
        : []),
  );
  failedIds = signal(new Set(o.failed ?? []));
  refresh = vi.fn();
  toast = vi.fn();
  report = vi.fn(
    (_id: string, body: { amount?: number; last5?: string }) =>
      o.report?.() ??
      of({
        data: {
          status: 'pending',
          reportedAt: '2026-11-10T02:00:00Z',
          last5: body.last5 ?? null,
          amount: body.amount ?? null,
        },
      }),
  );
  mealRecords = vi.fn(() => o.mealRecords?.() ?? of({ data: [] }));
  TestBed.configureTestingModule({
    imports: [PaymentsPage],
    providers: [
      provideRouter([]),
      {
        provide: ActivatedRoute,
        useValue: { snapshot: { queryParamMap: convertToParamMap(o.query ?? {}) } },
      },
      {
        provide: MessageService,
        useValue: { add: toast, messageObserver: of(), clearObserver: of() },
      },
      {
        provide: ChildScopeService,
        useValue: {
          activeChildId: activeId,
          children: kids,
          activeChild: computed(() => kids().find((k) => k.id === activeId()) ?? null),
          status,
          canSwitch: () => kids().length > 1,
          isSelf: () => false,
          bandName() {
            return this.activeChild()?.name ?? '';
          },
          setActiveChild: vi.fn(),
          load: vi.fn(),
        },
      },
      { provide: ParentBillingService, useValue: { list, report, mealRecords } },
      { provide: FamilyDueService, useValue: { dues, failedIds, refresh } },
      {
        provide: SystemClockService,
        useValue: { todayTaipei: today, nowEpochMs: () => Date.now() },
      },
    ],
  });
  fixture = TestBed.createComponent(PaymentsPage);
  fixture.componentRef.setInput('page', PAGE);
  fixture.detectChanges();
  return el();
}

const el = () => fixture.nativeElement as HTMLElement;
/** 各段字（文字節點）用一個空白接起來：斷言讀起來像畫面，不受元素邊界有沒有空白影響 */
function txt(n: Element | null | undefined): string {
  if (!n) return '';
  const out: string[] = [];
  const walk = document.createTreeWalker(n, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) out.push(walk.currentNode.textContent ?? '');
  return out
    .map((t) => t.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ');
}
/** 行內不留空白（h1 的換行在 <br> 兩邊） */
const tight = (n: Element | null | undefined) => (n?.textContent ?? '').replace(/\s+/g, '');
const h1 = () => tight(el().querySelector('h1'));
const part = (name: string) => el().querySelector(`[data-part="${name}"]`);
const rows = (name: string) => [...(part(name)?.querySelectorAll('button.payments__row') ?? [])];
const stats = () => [...el().querySelectorAll('.payments__stats dd')].map((d) => tight(d));
const statLabels = () => [...el().querySelectorAll('.payments__stats dt')].map((d) => txt(d));
const paidLines = () =>
  [...el().querySelectorAll('[data-testid="paid-line"]')].map((d) => d.textContent!.trim());
const sections = () =>
  [...el().querySelectorAll('[data-part]')].map((s) => s.getAttribute('data-part'));
const rerender = () => fixture.detectChanges();

/** 色面副行：page-open 的副行投影在 [openSub]；用文字定位比較穩 */
function bandSub(): string {
  const open = el().querySelector('app-page-open')!;
  const t = txt(open);
  return t;
}

function openDialog(row: Element): HTMLDialogElement {
  const dialog = el().querySelector('dialog') as HTMLDialogElement;
  dialog.showModal = vi.fn();
  (row as HTMLElement).click();
  rerender();
  return dialog;
}

/** 開著、有一段可以手動跑完的退場過渡；close() 照瀏覽器拿掉 open 並發 close 事件 */
function leavingDialog(d: HTMLDialogElement) {
  let finish!: () => void;
  d.setAttribute('open', '');
  Object.assign(d, {
    getAnimations: () => [{ finished: new Promise<void>((r) => (finish = r)) }],
    close: () => {
      d.removeAttribute('open');
      d.dispatchEvent(new Event('close'));
    },
  });
  return () => finish();
}

afterEach(() => {
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
});

describe('從課表「待繳費」進來（?invoice=，#3375）', () => {
  const context = () => txt(el().querySelector('[data-part="dialog-context"]'));

  it('讀到那張就開它的明細；關掉後重讀不再開', async () => {
    HTMLDialogElement.prototype.showModal = vi.fn();
    setup({ query: { invoice: 'paid-10' } });
    rerender();
    expect(context()).toContain('#INV-2610-0010');
    const page = fixture.componentInstance as unknown as { closeDetail(): void; retry(): void };
    page.closeDetail();
    page.retry();
    await fixture.whenStable();
    rerender();
    expect(el().querySelector('app-dialog-frame')).toBeNull();
  });

  it('不是這個孩子的帳單、或沒帶：不開', () => {
    setup({ query: { invoice: 'someone-else' } });
    rerender();
    expect(el().querySelector('app-dialog-frame')).toBeNull();
  });
});

describe('③A 色面', () => {
  // #3298：帳單各屬一間分校、帳戶不同 —— 分屬兩間才寫分校名
  it('帳單分屬兩間分校：每列寫分校名；同一間不寫', () => {
    const campuses = (data: Inv[]) => {
      TestBed.resetTestingModule();
      setup({ response: res(data) });
      return [...el().querySelectorAll('[data-testid="row-campus"]')].map((e) =>
        e.textContent!.trim(),
      );
    };
    expect(campuses([inv(), inv({ id: 'b' })])).toEqual([]);
    expect(campuses([inv(), inv({ id: 'b', campusName: '景美分校' })])).toEqual([
      expect.stringContaining('文山旗艦校'),
      expect.stringContaining('景美分校'),
    ]);
  });

  it('A2（P1）：h1 還要繳多少、副行「3 天後到期 · 11/13（五）」、數字列只有待繳；已繳照報名分行不加總（R40）', () => {
    setup();
    expect(h1()).toBe('張宇軒還要繳2,800元。');
    expect(bandSub()).toContain('3 天後到期 · 11/13（五）');
    expect(stats()).toEqual(['2,800元']);
    expect(statLabels()).toEqual(['待繳 · 1 張']);
    expect(paidLines()).toEqual([
      '國二英文班（月繳）：11 月已繳 2,000 元',
      '國二數學班（堂數）：還剩 9 堂，買了 12 堂，已繳 6,000 元',
    ]);
    expect(el().textContent).not.toMatch(/本期已繳|8,000/);
    expect(el().textContent).not.toMatch(/最早一張|下一張|最近一張|全家|逾期 0 天/);
  });

  it('A5 只有 1 張而且逾期：「逾期 40 天」，不寫「最早一張」', () => {
    setup({
      response: res([inv({ dueDate: '2026-10-01', status: 'unpaid', netPaid: 0, payments: [] })], {
        overdueSince: '2026-10-01',
        nextDue: null,
        totalDue: 4800,
        total: 1,
        counts: { pending: 1, paid: 0, voided: 0, free: 0 },
      }),
    });
    expect(bandSub()).toContain('逾期 40 天');
    expect(el().textContent).not.toContain('最早一張');
  });

  it('A4 兩張、一張逾期：「最早一張逾期 40 天。下一張 11/20（五）到期」', () => {
    setup({
      response: res([inv({ dueDate: '2026-10-01' }), inv({ id: 'b', dueDate: '2026-11-20' })], {
        overdueSince: '2026-10-01',
        nextDue: '2026-11-20',
        counts: { pending: 2, paid: 0, voided: 0, free: 0 },
        total: 2,
      }),
    });
    expect(bandSub()).toContain('最早一張逾期 40 天。下一張 11/20（五）到期');
  });

  it('A7 都繳清了：數字列 0 元 · 0 張，待繳章不畫；已繳清照畫', () => {
    setup({
      response: res([paidMonth(10), paidMonth(9)], {
        totalDue: 0,
        total: 2,
        nextDue: null,
        counts: { pending: 0, paid: 2, voided: 0, free: 0 },
      }),
    });
    expect(h1()).toBe('張宇軒的帳單都繳清了。');
    // 沒有副行（sub ''）：不輸出節點，不留 12px 空白（#3469 順手修）
    expect(el().querySelector('h1')!.nextElementSibling!.matches(':empty')).toBe(true);
    expect(stats()[0]).toBe('0元');
    expect(statLabels()[0]).toBe('待繳 · 0 張');
    expect(part('pending')).toBeNull();
    expect(part('how')).toBeNull();
    expect(rows('paid')).toHaveLength(2);
  });

  it('A8 單一孩子從沒有帳單：「沒有要繳的帳單。」＋開單後會出現；數字列、章、餐費連結都不畫', () => {
    setup({ response: EMPTY });
    expect(h1()).toBe('張宇軒沒有要繳的帳單。');
    expect(bandSub()).toContain('補習班開單後會出現在這裡。');
    expect(el().querySelector('.payments__stats')).toBeNull();
    expect(sections()).toEqual([]);
    expect(el().textContent).not.toContain('看餐費紀錄');
  });

  it('A9 其他孩子有待繳：副行指到下面；其他孩子塊與怎麼繳出現，沒有「全家」與複製金額', () => {
    setup({
      response: EMPTY,
      kids: KIDS.three,
      active: 'k2',
      dues: [
        due('k1', '張宇軒', {
          totalDue: 2800,
          nextDue: '2026-11-13',
          paymentInfo: [{ campusName: '文山旗艦校', text: ACCOUNT }],
          contacts: [WENSHAN],
        }),
        due('k2', '張語晨'),
        due('k3', '張允澤'),
      ],
    });
    expect(h1()).toBe('張語晨沒有要繳的帳單。');
    expect(bandSub()).toContain('其他孩子還要繳，在下面。');
    expect(sections()).toEqual(['how', 'siblings']);
    expect(el().textContent).not.toContain('全家');
    expect(el().querySelector('[data-testid="copy-amount"]')).toBeNull();
  });

  it('A9b 其他孩子沒待繳但有人讀不到：「其他孩子的帳單有的沒讀到，在下面。」', () => {
    setup({ response: EMPTY, kids: KIDS.three, active: 'k3', failed: ['k2'] });
    expect(bandSub()).toContain('其他孩子的帳單有的沒讀到，在下面。');
    expect(txt(part('siblings'))).toContain('張語晨 看帳單 帳單沒讀到');
  });

  it('A9c 全家摘要還在讀：副行是骨架，不先寫「開單後會出現」；讀完才換字', () => {
    setup({ response: EMPTY, kids: KIDS.three, dues: [] });
    expect(el().querySelector('[data-testid="sub-skeleton"]')).not.toBeNull();
    expect(el().textContent).not.toContain('補習班開單後');
    dues.set(KIDS.three.map((k) => due(k.id, k.name)));
    rerender();
    expect(el().querySelector('[data-testid="sub-skeleton"]')).toBeNull();
    expect(bandSub()).toContain('補習班開單後會出現在這裡。');
  });

  it('A10 第一次讀取中：兩行骨架、數字列一格骨架（只剩待繳，R40）、主內容骨架', () => {
    const pending = new Subject<ParentInvoiceListResponse>();
    setup({ response: () => pending, active: null });
    status.set('unloaded');
    rerender();
    expect(el().querySelector('[data-testid="band-skeleton"]')).not.toBeNull();
    expect(stats()).toEqual(['']);
  });

  it('A11／H8 換孩子：列表立刻清空、h1 是新孩子名＋骨架，不留上一個孩子的數字；開著的明細關掉', () => {
    const later = new Subject<ParentInvoiceListResponse>();
    setup({
      kids: KIDS.three,
      response: (q) => (q.childId === 'k1' ? of(P1) : later),
    });
    openDialog(rows('pending')[0]);
    expect(el().querySelector('app-dialog-frame')).not.toBeNull();
    activeId.set('k3');
    rerender();
    expect(el().querySelector('app-dialog-frame')).toBeNull();
    expect(rows('pending')).toHaveLength(0);
    expect(h1()).toBe('張允澤');
    expect(el().textContent).not.toContain('2,800');
    expect(stats()).toEqual(['']);
  });

  it('#3175 關明細先退場：退場中內容還在，退完（close 事件）才清', async () => {
    setup({});
    const dialog = openDialog(rows('pending')[0]);
    const finish = leavingDialog(dialog);
    dialog.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    rerender();
    expect(dialog.classList.contains('overlay-motion--leaving')).toBe(true);
    expect(el().querySelector('app-dialog-frame')).not.toBeNull();
    finish();
    await vi.waitFor(() => expect(dialog.hasAttribute('open')).toBe(false));
    rerender();
    expect(el().querySelector('app-dialog-frame')).toBeNull();
  });

  it('A12／H4 讀不到：h1「帳單沒讀到。」、沒有數字列、不寫「沒有要繳／都繳清了／0 元」；重試只重打這個孩子第一頁；C 與 D 照常', () => {
    setup({
      response: 'error',
      kids: KIDS.three,
      dues: [
        due('k1', '張宇軒'),
        due('k2', '張語晨'),
        due('k3', '張允澤', {
          totalDue: 3200,
          nextDue: '2026-11-20',
          paymentInfo: [{ campusName: null, text: ACCOUNT }],
          contacts: [JINGMEI],
        }),
      ],
    });
    expect(h1()).toBe('張宇軒帳單沒讀到。');
    expect(el().querySelector('.payments__stats')).toBeNull();
    expect(el().textContent).not.toMatch(/沒有要繳|都繳清了|(^|[^\d,])0 元/);
    expect(el().textContent).toContain('沒有讀到帳單，可能是連線問題');
    expect(sections()).toEqual(['how', 'siblings']);
    list.mockReturnValue(of(P1));
    (el().querySelector('app-load-failed button') as HTMLButtonElement).click();
    rerender();
    expect(list).toHaveBeenLastCalledWith({ childId: 'k1', page: 1, pageSize: 100 });
    expect(h1()).toBe('張宇軒還要繳2,800元。');
  });

  it('A13 沒有綁孩子：色面只寫「繳費」，不打帳單', () => {
    setup({ kids: [], active: null });
    expect(h1()).toBe('繳費');
    expect(list).not.toHaveBeenCalled();
  });

  it('#3404 結束後還有剩堂、還沒決定：用孩子的名字，下面的電話可以直接按；保留的不放電話', () => {
    const packs = {
      ...P1.meta.lines[1],
      ended: 'class' as const,
      remaining: 1,
      // 結束的班在別間分校：用那間的電話，不是 meta.contacts
      contacts: [JINGMEI],
    };
    setup({ response: res(P1_DATA, { lines: [packs] }) });
    expect(paidLines()[0]).toContain('張宇軒在這個班的課已經結束。');
    const phone = () => el().querySelector('[data-testid="paid-line-contacts"] a');
    expect(phone()!.getAttribute('href')).toBe('tel:' + JINGMEI.phone);
    TestBed.resetTestingModule();
    setup({ response: res(P1_DATA, { lines: [{ ...packs, kept: true }] }) });
    expect(paidLines()[0]).toContain('會幫您留著');
    expect(phone()).toBeNull();
  });

  it('R40 現在沒有報名（lines 空）：不畫分行，也不寫「已繳 0 元」', () => {
    setup({ response: res(P1_DATA, { lines: [] }) });
    expect(stats()).toEqual(['2,800元']);
    expect(el().querySelector('[data-testid="paid-lines"]')).toBeNull();
    expect(el().textContent).not.toMatch(/已繳 0 元/);
  });
});

describe('③B 待繳列', () => {
  it('P1 部分繳：班名、標籤「部分繳 · 3 天後到期」、期別、期限、單號、已收／應繳；右側還要繳', () => {
    setup();
    const [row] = rows('pending');
    expect(txt(row)).toBe(
      '國二數學 A 班 部分繳 · 3 天後到期 11 月學費 繳費期限 11/13 #INV-2611-417 已收 2,000／應繳 4,800 2,800 元',
    );
  });

  it('可及名稱短：班名 期別，還要繳 N 元，標籤；單號放在 describedby', () => {
    setup();
    const [row] = rows('pending');
    expect(row.getAttribute('aria-label')).toBe(
      '國二數學 A 班 11 月學費，還要繳 2,800 元，部分繳 · 3 天後到期',
    );
    const desc = el().querySelector('#' + row.getAttribute('aria-describedby'));
    expect(txt(desc)).toContain('#INV-2611-417');
  });

  it('B1 逾期列寫「逾期 N 天」（每列自己的期限，不寫最早一張）；B4 > 3 天不畫標籤', () => {
    setup({
      response: res(
        [
          inv({ id: 'a', dueDate: '2026-10-01', status: 'unpaid', netPaid: 0, payments: [] }),
          inv({ id: 'b', dueDate: '2026-11-20', status: 'unpaid', netPaid: 0, payments: [] }),
        ],
        {
          overdueSince: '2026-10-01',
          nextDue: '2026-11-20',
          counts: { pending: 2, paid: 0, voided: 0, free: 0 },
          total: 2,
        },
      ),
    });
    const [a, b] = rows('pending');
    expect(txt(a)).toContain('逾期 40 天');
    expect(txt(a)).not.toContain('最早一張');
    expect(txt(b)).not.toMatch(/到期|逾期/);
    expect(txt(b)).toContain('繳費期限 11/20');
  });

  it('期繳帳單的期別寫「{期間名}學費」（Q3）', () => {
    setup({
      response: res([
        inv({ items: [item({ periodMonth: null, billingPeriodName: '2026 年 9–1 月期' })] }),
      ]),
    });
    expect(txt(rows('pending')[0])).toContain('2026 年 9–1 月期學費');
  });

  it('班延期改過期的學費（#3529）：寫原本哪期、班改到哪天開課', () => {
    const moved = { label: '10–12 月', opensOn: '2027-01-05' };
    setup({
      response: res([
        inv({
          items: [item({ periodMonth: null, billingPeriodName: '1–3 月', movedFrom: moved })],
        }),
      ]),
    });
    openDialog(rows('pending')[0]);
    expect(txt(el().querySelector('[data-part="detail-items"]'))).toContain(
      '原 10–12 月，班改到 1/5 開課',
    );
  });

  it('區塊順序：待繳 → 怎麼繳 → 其他孩子 → 已繳清（②）', () => {
    setup({
      kids: KIDS.three,
      dues: [
        due('k1', '張宇軒'),
        due('k2', '張語晨'),
        due('k3', '張允澤', { totalDue: 3200, nextDue: '2026-11-20' }),
      ],
    });
    expect(sections()).toEqual(['pending', 'how', 'siblings', 'paid']);
  });
});

describe('③C 其他孩子', () => {
  const owe = (over: Partial<ChildDue>) => [
    due('k1', '張宇軒'),
    due('k2', '張語晨', { totalDue: 1500, nextDue: '2026-11-20', ...over }),
    due('k3', '張允澤'),
  ];

  it('C1 沒逾期：「N 元待繳」＋小字期限；連到他的帳單；可及名稱帶到期', () => {
    setup({ kids: KIDS.three, dues: owe({}) });
    const a = part('siblings')!.querySelector('a')!;
    expect(txt(a)).toBe('張語晨 看帳單 1,500 元待繳 11/20（五）到期');
    expect(a.getAttribute('href')).toBe('/parent/payments?child=k2');
    expect(a.getAttribute('aria-label')).toBe('看張語晨的帳單，1,500 元待繳，11/20（五）到期');
  });

  it('C1b 沒期限：不寫日期', () => {
    setup({ kids: KIDS.three, dues: owe({ nextDue: null }) });
    expect(txt(part('siblings'))).toBe('其他孩子還要繳 張語晨 看帳單 1,500 元待繳');
  });

  it('C2 逾期：「N 元，逾期 d 天」', () => {
    setup({ kids: KIDS.three, dues: owe({ overdueSince: '2026-11-03', nextDue: null }) });
    expect(txt(part('siblings'))).toContain('1,500 元，逾期 7 天');
  });

  it('C3 讀不到：列出「帳單沒讀到」，不略過；怎麼繳照樣出現', () => {
    setup({
      response: res([paidMonth(10)], {
        totalDue: 0,
        total: 1,
        nextDue: null,
        counts: { pending: 0, paid: 1, voided: 0, free: 0 },
      }),
      kids: KIDS.three,
      failed: ['k2'],
    });
    expect(txt(part('siblings'))).toContain('張語晨 看帳單 帳單沒讀到');
    expect(part('how')).not.toBeNull();
  });

  it('C4 都沒待繳：整塊不畫；單一孩子（H1）也不畫', () => {
    setup({ kids: KIDS.three });
    expect(part('siblings')).toBeNull();
    TestBed.resetTestingModule();
    setup();
    expect(part('siblings')).toBeNull();
  });

  it('孩子清單一變就重讀全家摘要（原本 sibling-dues 的 effect，Q2 搬過來）', () => {
    setup({ kids: KIDS.three });
    expect(refresh).toHaveBeenCalledTimes(1);
    kids.set(KIDS.three.slice(0, 2));
    rerender();
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('③D 怎麼繳', () => {
  it('D1＋D6＋D7＋D8（P1）：帳戶全文、複製帳號／全部／金額、繳完要告訴什麼、分校電話與營業時間', () => {
    setup();
    const how = part('how')!;
    expect(how.querySelector('.payments__account-text')!.textContent).toBe(ACCOUNT);
    expect(txt(how.querySelector('[data-testid="copy-amount"]'))).toBe('複製金額 2,800');
    expect(txt(how.querySelector('[data-testid="how-after"]'))).toBe(
      '轉帳之後，在帳單裡按「我已轉帳」告訴櫃檯；有問題打給：',
    );
    const contact = how.querySelector('[data-testid="how-contact"]')!;
    expect(txt(contact)).toBe('文山旗艦校 02-2930-5678 · 週一至週五 13:00–21:00');
    expect(contact.querySelector('a')!.getAttribute('href')).toBe('tel:02-2930-5678');
  });

  it('Q6 帳戶與電話同一組孩子：看張語晨（景美、沒待繳），畫張宇軒的文山帳戶就配文山電話，不出景美電話', () => {
    setup({
      response: res([], {
        total: 0,
        totalDue: 0,
        counts: { pending: 0, paid: 0, voided: 0, free: 0 },
        nextDue: null,
        contacts: [JINGMEI],
        paymentInfo: [{ campusName: '景美分校', text: '景美帳戶 99998888' }],
      }),
      kids: KIDS.three,
      active: 'k2',
      dues: [
        due('k1', '張宇軒', {
          totalDue: 2800,
          nextDue: '2026-11-13',
          paymentInfo: [{ campusName: '文山旗艦校', text: ACCOUNT }],
          contacts: [WENSHAN],
        }),
        due('k2', '張語晨'),
        due('k3', '張允澤'),
      ],
    });
    const how = txt(part('how'));
    expect(how).toContain('02-2930-5678');
    expect(how).not.toContain(JINGMEI.phone);
    expect(how).not.toContain('景美帳戶');
  });

  it('D3 跨孩子兩種帳戶：段頭「孩子（分校）」；不畫複製金額', () => {
    setup({
      kids: KIDS.three,
      dues: [
        due('k1', '張宇軒'),
        due('k2', '張語晨', {
          totalDue: 1500,
          nextDue: '2026-11-20',
          paymentInfo: [{ campusName: '景美分校', text: '景美帳戶 99998888' }],
          contacts: [JINGMEI],
        }),
        due('k3', '張允澤'),
      ],
    });
    const labels = [...part('how')!.querySelectorAll('.payments__account-campus')].map((n) =>
      txt(n),
    );
    expect(labels).toEqual(['張宇軒（文山旗艦校）', '張語晨（景美分校）']);
    expect(el().querySelector('[data-testid="copy-amount"]')).toBeNull();
    expect(part('how')!.querySelectorAll('[data-testid="how-contact"]')).toHaveLength(2);
  });

  it('全家摘要還沒讀完：怎麼繳只有目前孩子的帳戶，不先帶進一半的手足（#2767 二讀）', () => {
    setup({
      kids: KIDS.three,
      // 張語晨還沒回來（不在 dues、也不在 failed）＝沒讀完
      dues: [
        due('k1', '張宇軒'),
        due('k3', '張允澤', {
          totalDue: 3200,
          nextDue: '2026-11-20',
          paymentInfo: [{ campusName: '景美分校', text: '景美帳戶 99998888' }],
          contacts: [JINGMEI],
        }),
      ],
    });
    const how = txt(part('how'));
    expect(how).not.toContain('景美帳戶');
    expect(how).not.toContain(JINGMEI.phone);
    expect(part('how')!.querySelectorAll('.payments__account')).toHaveLength(1);
    expect(part('siblings')).toBeNull();
  });

  it('D4 沒帳戶資訊、有電話：「請洽補習班櫃檯：」＋電話就結束，不接「繳完請…」', () => {
    setup({ response: res(P1_DATA, { paymentInfo: [] }) });
    const how = txt(part('how'));
    expect(how).toBe('怎麼繳 請洽補習班櫃檯： 文山旗艦校 02-2930-5678 · 週一至週五 13:00–21:00');
  });

  it('D5 什麼都沒有：只有「請洽補習班櫃檯。」', () => {
    setup({ response: res(P1_DATA, { paymentInfo: [], contacts: [] }) });
    expect(txt(part('how'))).toBe('怎麼繳 請洽補習班櫃檯。');
  });

  it('D9 複製：帳號貼純數字、金額不帶逗號；鈕換「已複製」、讀屏唸複製了什麼', async () => {
    setup();
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    (el().querySelector('[data-testid="copy-account-no"]') as HTMLButtonElement).click();
    await Promise.resolve();
    rerender();
    expect(writeText).toHaveBeenLastCalledWith('123456789012');
    expect(txt(el().querySelector('[data-testid="copy-account-no"]'))).toBe('已複製');
    expect(txt(el().querySelector('[role="status"]'))).toBe('已複製帳號');
    (el().querySelector('[data-testid="copy-amount"]') as HTMLButtonElement).click();
    await Promise.resolve();
    rerender();
    expect(writeText).toHaveBeenLastCalledWith('2800');
    expect(txt(el().querySelector('[data-testid="copy-account-no"]'))).toBe('複製帳號');
    expect(txt(el().querySelector('[role="status"]'))).toBe('已複製金額');
  });

  it.each([
    [true, '無法自動複製，請長按文字複製'],
    [false, '無法自動複製，請選取文字後複製'],
  ])('D10 複製被拒（觸控 %s）：toast 依裝置說怎麼辦', async (coarse, summary) => {
    setup();
    vi.stubGlobal('matchMedia', () => ({ matches: coarse }));
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new Error('denied')) },
      configurable: true,
    });
    (el().querySelector('[data-testid="copy-account-all"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r));
    expect(toast).toHaveBeenCalledWith({ severity: 'warn', summary });
  });
});

describe('③E 已繳清', () => {
  it('E1 已繳清列：已繳清、期別、繳清日（只算收款）、單號、應繳', () => {
    setup();
    expect(txt(rows('paid')[0])).toBe(
      '國二數學 A 班 已繳清 10 月學費 10/5 繳清 #INV-2610-0010 4,800 元',
    );
  });

  it('E1 有退款的：繳清日不算退款那天', () => {
    const refunded = inv({
      id: 'r',
      status: 'paid',
      total: 2400,
      netPaid: 2400,
      payments: [
        pay({ amount: 4800, paidAt: '2026-09-02' }),
        pay({ id: 'rf', kind: 'refund', amount: 2400, paidAt: '2026-10-20' }),
      ],
    });
    setup({
      response: res([refunded], {
        totalDue: 0,
        total: 1,
        nextDue: null,
        counts: { pending: 0, paid: 1, voided: 0, free: 0 },
      }),
    });
    expect(txt(rows('paid')[0])).toContain('9/2 繳清');
  });

  it('E1 多繳（#3219）：色面說多繳多少，那一列也寫', () => {
    setup({
      response: res([inv({ status: 'paid', total: 3600, netPaid: 3900 })], {
        totalDue: 0,
        overpaid: 300,
        total: 1,
        nextDue: null,
        counts: { pending: 0, paid: 1, voided: 0, free: 0 },
      }),
    });
    expect(bandSub()).toContain('多繳了 300 元');
    expect(txt(rows('paid')[0])).toContain('已繳清 · 多繳 300 元');
  });

  it.each([
    [false, '國二數學已退班，結算中', false],
    [true, '已繳清', true],
  ])('退班造成的多繳（#3512）：決定不退＝%s → 列上「%s」、不寫多繳', (kept, text, sentence) => {
    setup({
      response: res(
        [
          inv({
            status: 'paid',
            total: 1500,
            netPaid: 3000,
            withdrawal: { classNames: ['國二數學'], kept },
          }),
        ],
        {
          totalDue: 0,
          settlingClasses: kept ? [] : ['國二數學'],
          total: 1,
          nextDue: null,
          counts: { pending: 0, paid: 1, voided: 0, free: 0 },
        },
      ),
    });
    // 色面整塊的字：決定不退就不提退班
    expect(bandSub().includes('國二數學已退班，結算中。')).toBe(!kept);
    expect(txt(rows('paid')[0])).toContain(text);
    // 還沒結完的不畫綠勾
    expect(rows('paid')[0].querySelector('.status-dot--done') !== null).toBe(kept);
    expect(el().textContent).not.toContain('多繳');
    const line = openDialog(rows('paid')[0]).querySelector('[data-part="withdraw-kept"]');
    expect(line ? txt(line) : null).toBe(
      sentence ? '退班已結算，不另外退費。有問題請洽櫃檯。' : null,
    );
  });

  it('E2 多退：「多退 N 元」', () => {
    setup({
      response: res([inv({ status: 'overrefunded', netPaid: -2400, payments: [] })], {
        totalDue: 0,
        total: 1,
        nextDue: null,
        counts: { pending: 0, paid: 1, voided: 0, free: 0 },
      }),
    });
    expect(txt(rows('paid')[0])).toContain('多退 2,400 元');
  });

  it('E3 沒有已繳清：章內一行', () => {
    setup({
      response: res([inv()], { total: 1, counts: { pending: 1, paid: 0, voided: 0, free: 0 } }),
    });
    expect(txt(part('paid'))).toContain('還沒有已繳清的帳單。');
  });

  it('E4／E5／E6 看更多：寫還有幾張；讀取中不可按；失敗時已載入的列照留、可只重打下一頁', () => {
    const next = new Subject<ParentInvoiceListResponse>();
    setup({
      response: (q) =>
        q.page === 1
          ? of(res(P1_DATA, { total: 5, counts: { pending: 1, paid: 4, voided: 0, free: 0 } }))
          : next,
    });
    const more = () => el().querySelector('[data-testid="load-more"]') as HTMLButtonElement;
    expect(txt(more())).toBe('看更早的已繳清（還有 2 張）');
    more().click();
    rerender();
    expect(more().disabled).toBe(true);
    expect(txt(more())).toBe('載入中…');
    next.error(new Error('boom'));
    rerender();
    expect(rows('paid')).toHaveLength(2);
    expect(txt(part('paid'))).toContain('沒有讀到更早的帳單，可能是連線問題');
    list.mockReturnValue(
      of(
        res([paidMonth(8), paidMonth(7)], {
          total: 5,
          page: 2,
          counts: { pending: 1, paid: 4, voided: 0, free: 0 },
        }),
      ),
    );
    (part('paid')!.querySelector('app-load-failed button') as HTMLButtonElement).click();
    rerender();
    expect(list).toHaveBeenLastCalledWith({ childId: 'k1', page: 2, pageSize: 100 });
    expect(rows('paid')).toHaveLength(4);
    expect(more()).toBeNull();
  });
});

describe('③F 已作廢', () => {
  it('收合、張數＋不用繳；列寫「作廢於 M/D」（台北日期）', () => {
    const v = inv({
      id: 'v',
      status: 'void',
      netPaid: 0,
      payments: [],
      voidedAt: '2026-10-31T16:30:00Z',
    });
    setup({
      response: res([...P1_DATA, v], {
        total: 4,
        counts: { pending: 1, paid: 2, voided: 1, free: 0 },
      }),
    });
    const details = el().querySelector('details.payments__voided')!;
    expect(details.hasAttribute('open')).toBe(false);
    expect(txt(details.querySelector('summary'))).toBe('已作廢 1 張 · 不用繳');
    const row = details.querySelector('button.payments__row')!;
    expect(txt(row)).toContain('作廢於 11/1');
    expect(row.getAttribute('aria-label')).toBe('國二數學 A 班 11 月學費，已作廢，不用繳');
  });
});

describe('③G 明細', () => {
  it('部分繳：標題班名、第一行期別＋單號、狀態、明細、欄位、付款紀錄（部分繳也畫）、繳完那句與看怎麼繳', () => {
    setup();
    openDialog(rows('pending')[0]);
    const d = el().querySelector('dialog')!;
    expect(txt(d.querySelector('h2'))).toBe('國二數學 A 班');
    expect(txt(d.querySelector('[data-part="dialog-context"]'))).toBe('11 月學費 · #INV-2611-417');
    expect(txt(d.querySelector('[data-part="dialog-lead"]'))).toBe('部分繳 · 3 天後到期');
    expect(txt(d.querySelector('[data-part="detail-items"]'))).toBe(
      '國二數學 A 班 11 月 4,800 元 應繳 4,800 元',
    );
    expect(txt(d.querySelector('[data-part="detail-fields"]'))).toBe(
      '繳費期限 11/13 已收 2,000 元 還要繳 2,800 元 開立日期 11/1',
    );
    expect(txt(d.querySelector('[data-part="detail-payments"]'))).toBe(
      '11/3 · 現金 收據 88 2,000 元',
    );
    expect(txt(d.querySelector('[data-part="detail-notice"]'))).toBe(
      '轉帳之後按「我已轉帳」，櫃檯對完帳這裡會更新。 我已轉帳 看怎麼繳',
    );
  });

  it('退款寫負號（U+2212）＋「退款」；不出現沒負號的退款金額', () => {
    const r = inv({
      status: 'paid',
      total: 2400,
      netPaid: 2400,
      payments: [
        pay({ amount: 4800, paidAt: '2026-09-02' }),
        pay({ id: 'rf', kind: 'refund', amount: 2400, paidAt: '2026-10-20', receiptNo: null }),
      ],
    });
    setup({
      response: res([r], {
        totalDue: 0,
        total: 1,
        nextDue: null,
        counts: { pending: 0, paid: 1, voided: 0, free: 0 },
      }),
    });
    openDialog(rows('paid')[0]);
    const p = txt(el().querySelector('[data-part="detail-payments"]'));
    expect(p).toBe('9/2 · 現金 收據 88 4,800 元 10/20 · 現金退款 −2,400 元');
  });

  it('退費那筆有號碼：寫「退費證明 N」不寫收據（#3505）', () => {
    const r = inv({
      status: 'paid',
      total: 2400,
      netPaid: 2400,
      payments: [
        pay({ amount: 4800, paidAt: '2026-09-02' }),
        pay({ id: 'rf', kind: 'refund', amount: 2400, paidAt: '2026-10-20', receiptNo: 89 }),
      ],
    });
    setup({
      response: res([r], {
        totalDue: 0,
        total: 1,
        nextDue: null,
        counts: { pending: 0, paid: 1, voided: 0, free: 0 },
      }),
    });
    openDialog(rows('paid')[0]);
    const p = txt(el().querySelector('[data-part="detail-payments"]'));
    expect(p).toBe('9/2 · 現金 收據 88 4,800 元 10/20 · 現金退款 退費證明 89 −2,400 元');
  });

  it('看怎麼繳：關對話框、捲到並把焦點落在怎麼繳的 h2', async () => {
    setup();
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    openDialog(rows('pending')[0]);
    (el().querySelector('[data-testid="go-how"]') as HTMLButtonElement).click();
    await Promise.resolve();
    rerender();
    expect(el().querySelector('app-dialog-frame')).toBeNull();
    expect(document.activeElement?.id).toBe('payments-how');
    expect(scroll).toHaveBeenCalled();
  });

  // 擁有者 12-08：有餐費明細的帳單，詳情附整月訂餐表（同管理端收費單）
  describe('訂餐表', () => {
    const mealInv = () =>
      inv({
        id: 'm',
        items: [item({ id: 'mi', type: 'meal', className: null, amount: 135 })],
        total: 135,
        netPaid: 0,
        status: 'unpaid',
        payments: [],
      });
    const open = (o: Setup) => {
      setup({
        response: res([mealInv()], {
          total: 1,
          counts: { pending: 1, paid: 0, voided: 0, free: 0 },
        }),
        ...o,
      });
      openDialog(rows('pending')[0]);
      rerender();
      return el().querySelector('dialog')!.querySelector('[data-part="detail-meals"]');
    };

    it('日期（週幾）、單價、小計，底下份數與合計；讀的是這張', () => {
      const meals = open({
        mealRecords: () =>
          of({
            data: [
              { date: '2026-11-20', unitPrice: 65 },
              { date: '2026-11-03', unitPrice: 70 },
            ],
          }),
      });
      expect(mealRecords).toHaveBeenCalledWith('m');
      expect(txt(meals)).toBe(
        '訂餐表 日期 單價 小計 11/3（二） 70 70 11/20（五） 65 65 共 2 份 合計 135 元',
      );
    });

    it('讀不到：寫出來', () => {
      const meals = open({ mealRecords: () => throwError(() => new Error('x')) });
      expect(txt(meals)).toBe('訂餐表 訂餐表讀不到，請稍後再打開一次。');
    });

    // #2890 二讀 W10／W12：詳情開著時換一張（openReport 換張走 openDetail、不經 closeDetail）
    describe('換一張', () => {
      const second = () =>
        inv({
          id: 'm2',
          items: [item({ id: 'mi2', type: 'meal', className: null, amount: 65 })],
          total: 65,
          netPaid: 0,
          status: 'unpaid',
          payments: [],
        });
      const switchTo = (target: ReturnType<typeof second>) =>
        (fixture.componentInstance as unknown as { openDetail(i: unknown): void }).openDetail(
          target,
        );
      const meals = () => txt(el().querySelector('[data-part="detail-meals"]'));

      it('前一張的表先收掉，不先畫前一張的（W12）', () => {
        const pending = new Subject<unknown>();
        let call = 0;
        open({
          mealRecords: () =>
            call++ === 0 ? of({ data: [{ date: '2026-11-03', unitPrice: 70 }] }) : pending,
        });
        expect(meals()).toContain('11/3（二）');
        switchTo(second());
        rerender();
        expect(el().querySelector('[data-part="detail-meals"]')).toBeNull();
      });

      it('前一張的回應晚到，不蓋掉這張的（W10）', () => {
        const first = new Subject<unknown>();
        let call = 0;
        open({
          mealRecords: () =>
            call++ === 0 ? first : of({ data: [{ date: '2026-11-20', unitPrice: 65 }] }),
        });
        switchTo(second());
        first.next({ data: [{ date: '2026-11-03', unitPrice: 70 }] });
        rerender();
        expect(meals()).toContain('11/20（五）');
        expect(meals()).not.toContain('11/3');
      });
    });

    it('沒有餐費明細：不讀、不畫', () => {
      setup();
      openDialog(rows('pending')[0]);
      rerender();
      expect(mealRecords).not.toHaveBeenCalled();
      expect(el().querySelector('[data-part="detail-meals"]')).toBeNull();
    });
  });

  it('作廢：作廢日期（不用繳）＋「有疑問請洽補習班櫃檯。」，不給看怎麼繳', () => {
    const v = inv({
      id: 'v',
      status: 'void',
      netPaid: 0,
      payments: [],
      voidedAt: '2026-10-31T16:30:00Z',
    });
    setup({
      response: res([...P1_DATA, v], {
        total: 4,
        counts: { pending: 1, paid: 2, voided: 1, free: 0 },
      }),
    });
    openDialog(el().querySelector('details button.payments__row')!);
    const d = el().querySelector('dialog')!;
    expect(txt(d.querySelector('[data-part="detail-fields"]'))).toBe(
      '作廢日期 11/1（不用繳） 開立日期 11/1',
    );
    expect(txt(d.querySelector('[data-part="detail-notice"]'))).toBe('有疑問請洽補習班櫃檯。');
    expect(d.querySelector('[data-testid="go-how"]')).toBeNull();
  });
});

describe('③H 整頁', () => {
  it('H6 跨午夜不重讀：標籤、副行天數跟著走', () => {
    setup();
    today.set('2026-11-13');
    rerender();
    expect(bandSub()).toContain('今天到期');
    expect(txt(rows('pending')[0])).toContain('部分繳 · 今天到期');
    today.set('2026-11-14');
    rerender();
    expect(bandSub()).toContain('逾期 1 天');
    expect(bandSub()).not.toContain('最早一張');
    expect(txt(rows('pending')[0])).toContain('部分繳 · 逾期 1 天');
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('伺服器先過午夜（overdueSince＝今天）：不出現「逾期 0 天」', () => {
    setup({ response: res(P1_DATA, { overdueSince: TODAY, nextDue: null }) });
    expect(el().textContent).not.toContain('逾期 0 天');
    expect(bandSub()).toContain('今天到期');
  });

  it('H7 藏起來 ≥ 5 分鐘再回來：重讀帳單與全家摘要，不閃骨架；不到 5 分鐘不重讀', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    setup();
    const vis = (s: 'hidden' | 'visible') => {
      Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    const calls = refresh.mock.calls.length;
    vis('hidden');
    vi.setSystemTime(Date.now() + 60_000);
    vis('visible');
    expect(list).toHaveBeenCalledTimes(1);
    const later = new Subject<ParentInvoiceListResponse>();
    list.mockReturnValue(later);
    vis('hidden');
    vi.setSystemTime(Date.now() + 5 * 60_000);
    vis('visible');
    rerender();
    expect(list).toHaveBeenCalledTimes(2);
    expect(refresh.mock.calls.length).toBe(calls + 1);
    expect(rows('pending')).toHaveLength(1);
    expect(el().querySelector('[data-testid="band-skeleton"]')).toBeNull();
    vi.useRealTimers();
  });

  describe('分頁常駐（#3195）', () => {
    const vis = (s: 'hidden' | 'visible') => {
      Object.defineProperty(document, 'visibilityState', { value: s, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    it('pause：藏起來 ≥ 5 分鐘再回來也不重讀；resume：走 H7 重讀帳單＋全家摘要，不閃骨架', () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        setup();
        const page = fixture.componentInstance;
        const calls = refresh.mock.calls.length;
        page.onTabPause();
        vis('hidden');
        vi.setSystemTime(Date.now() + 10 * 60_000);
        vis('visible');
        expect(list).toHaveBeenCalledTimes(1);

        list.mockReturnValue(new Subject<ParentInvoiceListResponse>()); // 重讀還沒回的那段
        page.onTabResume();
        rerender();
        expect(list).toHaveBeenCalledTimes(2);
        expect(refresh.mock.calls.length).toBe(calls + 1);
        expect(rows('pending')).toHaveLength(1);
        expect(el().querySelector('[data-testid="band-skeleton"]')).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it('離開期間換了孩子：回來讀的是新孩子', () => {
      setup({ kids: KIDS.three });
      const page = fixture.componentInstance;
      page.onTabPause();
      activeId.set('k2');
      page.onTabResume();
      rerender();
      expect(list).toHaveBeenLastCalledWith({ childId: 'k2', page: 1, pageSize: 100 });
    });
  });

  it('#1978 換孩子 A→B→A，B 晚到的回應不蓋掉現在的 A', () => {
    const pending: Subject<ParentInvoiceListResponse>[] = [];
    setup({
      kids: KIDS.three,
      active: null,
      response: () => {
        const s = new Subject<ParentInvoiceListResponse>();
        pending.push(s);
        return s;
      },
    });
    for (const id of ['k1', 'k2', 'k1']) {
      activeId.set(id);
      rerender();
    }
    pending[2].next(P1);
    pending[1].next(res([inv({ id: 'b', invoiceNo: 'B-1' })]));
    rerender();
    expect(el().textContent).toContain('INV-2611-417');
    expect(el().textContent).not.toContain('B-1');
  });

  it('頁面內容包在 app-child-scope-gate 裡（#749）', () => {
    setup();
    expect(el().querySelector('app-child-scope-gate [data-part="pending"]')).not.toBeNull();
  });
});

describe('待繳一次載完（#2672）', () => {
  const pendingInv = (i: number) =>
    inv({
      id: `p${i}`,
      invoiceNo: `P-${i}`,
      status: 'unpaid',
      netPaid: 0,
      payments: [],
      dueDate: '2026-12-01',
    });
  it('待繳超過 100 張：沒抓齊就接著抓第 2 頁，抓齊就停', () => {
    const counts = { pending: 130, paid: 0, voided: 0, free: 0 };
    setup({
      response: (q) =>
        of(
          res(
            Array.from({ length: q.page === 1 ? 100 : 30 }, (_, i) =>
              pendingInv((q.page - 1) * 100 + i),
            ),
            { total: 130, page: q.page, counts },
          ),
        ),
    });
    expect(list.mock.calls.map((c) => (c[0] as { page: number }).page)).toEqual([1, 2]);
    expect(el().textContent).toContain('P-129');
    expect(el().querySelector('[data-testid="load-more"]')).toBeNull();
  });

  it('沒有已繳清、只剩作廢沒載：已繳清章照畫，章尾「看其餘作廢的帳單（還有 N 張）」', () => {
    const v = (i: number) => inv({ id: `v${i}`, status: 'void', netPaid: 0, payments: [] });
    setup({
      response: res([pendingInv(0), ...Array.from({ length: 99 }, (_, i) => v(i))], {
        total: 150,
        counts: { pending: 1, paid: 0, voided: 149, free: 0 },
      }),
    });
    expect(txt(part('paid'))).toContain('還沒有已繳清的帳單。');
    expect(txt(el().querySelector('[data-testid="load-more"]'))).toBe(
      '看其餘作廢的帳單（還有 50 張）',
    );
  });
});

describe('我已轉帳（R5-7）', () => {
  const PENDING = {
    status: 'pending' as const,
    reportedAt: '2026-11-09T02:00:00Z',
    last5: '12345',
    amount: 2800,
  };
  const dialog = () => el().querySelector('dialog')!;
  const input = (id: string, value: string) => {
    const i = dialog().querySelector(`#${id}`) as HTMLInputElement;
    i.value = value;
    i.dispatchEvent(new Event('input'));
    rerender();
  };
  const submit = () => {
    (dialog().querySelector('form') as HTMLFormElement).dispatchEvent(
      new Event('submit', { cancelable: true }),
    );
    rerender();
  };
  const openForm = () => {
    openDialog(rows('pending')[0]);
    (dialog().querySelector('[data-testid="open-report"]') as HTMLButtonElement).click();
    rerender();
  };

  it('明細按「我已轉帳」→ 表單標題與金額預填還要繳的 → 送出 → 列上與明細都變等確認', () => {
    setup();
    openForm();
    expect(txt(dialog().querySelector('h2'))).toBe('我已轉帳');
    expect(txt(dialog().querySelector('[data-part="dialog-context"]'))).toBe(
      '國二數學 A 班 11 月學費 · #INV-2611-417',
    );
    expect((dialog().querySelector('#report-amount') as HTMLInputElement).value).toBe('2800');
    input('report-last5', '54321');
    submit();
    expect(report).toHaveBeenCalledWith('inv-417', {
      amount: 2800,
      last5: '54321',
      note: undefined,
    });
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '已告訴櫃檯，對完帳會更新' }),
    );
    expect(txt(dialog().querySelector('[data-testid="report-notice"]'))).toBe(
      '你 11/10 回報已轉帳 2,800 元，末五碼 54321，等櫃檯確認。',
    );
    expect(dialog().querySelector('[data-testid="open-report"]')).toBeNull();
    expect(txt(rows('pending')[0])).toContain('已回報，等確認');
  });

  it('末五碼不是 5 個數字：不送出、表單下方寫原因', () => {
    setup();
    openForm();
    input('report-last5', '123');
    submit();
    expect(report).not.toHaveBeenCalled();
    expect(txt(dialog().querySelector('[data-testid="report-error"]'))).toBe(
      '末五碼請填 5 個數字，或留空',
    );
  });

  it('409 ALREADY_REPORTED（另一支手機先報了）：提示已回報過、重讀帳單', () => {
    setup({ report: () => throwError(() => ({ error: { code: 'ALREADY_REPORTED' } })) });
    openForm();
    list.mockClear();
    submit();
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '這張已經回報過了，等櫃檯確認' }),
    );
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('其他錯誤：留在表單、寫「沒有送出，請再試一次」', () => {
    setup({ report: () => throwError(() => ({ status: 500, error: null })) });
    openForm();
    submit();
    expect(txt(dialog().querySelector('[data-testid="report-error"]'))).toBe(
      '沒有送出，請再試一次',
    );
    expect(dialog().querySelector('form')).not.toBeNull();
  });

  it('返回：回到明細，不送出', () => {
    setup();
    openForm();
    const back = [...dialog().querySelectorAll('button')].find((b) => txt(b) === '返回')!;
    back.click();
    rerender();
    expect(report).not.toHaveBeenCalled();
    expect(dialog().querySelector('[data-part="detail-items"]')).not.toBeNull();
  });

  it('等確認的帳單：列上「已回報，等確認」、明細寫回報內容、不給「我已轉帳」；怎麼繳下也不給', () => {
    setup({ response: res([inv({ report: PENDING }), paidMonth(10), paidMonth(9)]) });
    expect(txt(rows('pending')[0])).toContain('已回報，等確認');
    expect(el().querySelector('[data-testid="how-report"]')).toBeNull();
    openDialog(rows('pending')[0]);
    expect(txt(dialog().querySelector('[data-testid="report-notice"]'))).toBe(
      '你 11/9 回報已轉帳 2,800 元，末五碼 12345，等櫃檯確認。',
    );
    expect(dialog().querySelector('[data-testid="open-report"]')).toBeNull();
  });

  it('櫃檯標沒收到：明細寫「櫃檯沒有對到…」、可以再按「我已轉帳」；列上不寫等確認', () => {
    setup({
      response: res([inv({ report: { ...PENDING, status: 'dismissed' } }), paidMonth(10)]),
    });
    expect(txt(rows('pending')[0])).not.toContain('已回報，等確認');
    openDialog(rows('pending')[0]);
    expect(txt(dialog().querySelector('[data-testid="report-notice"]'))).toBe(
      '櫃檯沒有對到你 11/9 回報的轉帳，請打電話問櫃檯。',
    );
    expect(dialog().querySelector('[data-testid="open-report"]')).not.toBeNull();
  });

  it('D7 只有一張待繳：怎麼繳下直接給「我已轉帳」開那張的表單；兩張待繳不給', () => {
    setup();
    const btn = el().querySelector('[data-testid="how-report"]') as HTMLButtonElement;
    expect(btn.getAttribute('aria-label')).toBe('我已轉帳：國二數學 A 班 11 月學費');
    el().querySelector('dialog')!.showModal = vi.fn();
    btn.click();
    rerender();
    expect(txt(dialog().querySelector('h2'))).toBe('我已轉帳');

    TestBed.resetTestingModule();
    setup({
      response: res([inv(), inv({ id: 'inv-2', invoiceNo: 'X-2' })], {
        total: 2,
        counts: { pending: 2, paid: 0, voided: 0, free: 0 },
      }),
    });
    expect(el().querySelector('[data-testid="how-report"]')).toBeNull();
  });
});

describe('0 元帳單（#3469）', () => {
  const free = inv({
    id: 'free',
    status: 'paid',
    total: 0,
    netPaid: 0,
    payments: [],
    items: [item({ amount: 0 })],
  });

  it('1 沒收過款的 0 元單：列與明細寫「不用繳」、不畫綠勾；明細不列繳費期限與已收、留開立日期；學費列寫不收學費；章名「已繳清、不用繳」', () => {
    setup({
      response: res([free], {
        totalDue: 0,
        total: 1,
        counts: { pending: 0, paid: 1, voided: 0, free: 1 },
      }),
    });
    const row = rows('paid')[0]!;
    expect(txt(row)).toContain('不用繳');
    expect(txt(row)).not.toContain('已繳清');
    // 灰點、不畫綠勾
    expect(
      (fixture.componentInstance as unknown as { paidTone(i: Inv): string }).paidTone(free),
    ).toBe('inactive');
    expect(txt(part('paid')!.querySelector('h2'))).toBe('已繳清、不用繳');
    const d = openDialog(row);
    expect(txt(d.querySelector('[data-part="detail-fields"]'))).toBe('開立日期 11/1');
    expect(txt(d.querySelector('[data-part="detail-items"]'))).toContain('不收學費');
    expect(txt(d.querySelector('[data-part="detail-items"]'))).not.toContain('0 元 應繳');
  });

  it('只有一張 0 元單的孩子（免收生最常見）：頁首「沒有要繳的帳單。」、沒有載入中的灰條；摘要行照畫、看得到「11 月不收學費」', () => {
    setup({
      response: res([free], {
        totalDue: 0,
        total: 1,
        counts: { pending: 0, paid: 1, voided: 0, free: 1 },
        lines: [
          {
            enrollmentId: 'e-eng',
            className: '國二英文班',
            mode: 'monthly',
            suspended: false,
            month: '2026-11',
            period: null,
            paid: 0,
            free: true,
            purchased: null,
            remaining: null,
            released: null,
            refunded: false,
            ended: null,
            kept: false,
            reenrolled: false,
            makeups: [],
            contacts: [],
          },
        ],
      }),
    });
    expect(h1()).toContain('沒有要繳的帳單。');
    expect(el().querySelector('[data-testid="sub-skeleton"]')).toBeNull();
    expect(el().querySelector('[data-testid="band-skeleton"]')).toBeNull();
    // 副行空字串：連空白文字節點都不輸出，page-open 的 empty:hidden 才會把它收掉（不留 12px）
    expect(el().querySelector('h1')!.nextElementSibling!.matches(':empty')).toBe(true);
    expect(paidLines().join(' ')).toContain('11 月不收學費');
    expect(paidLines().join(' ')).not.toContain('已繳 0 元');
  });

  it('4 學費 0＋餐費 800：待繳、期限照列、還要繳 800；學費那列「不收學費」，餐費照寫金額', () => {
    const mixed = inv({
      id: 'mixed',
      status: 'unpaid',
      total: 800,
      netPaid: 0,
      payments: [],
      items: [
        item({ amount: 0 }),
        item({ id: 'meal', type: 'meal', amount: 800, className: null, periodMonth: '2026-11' }),
      ],
    });
    setup({ response: res([mixed], { totalDue: 800, total: 1 }) });
    const d = openDialog(rows('pending')[0]!);
    expect(txt(d.querySelector('[data-part="detail-fields"]'))).toBe(
      '繳費期限 11/13 已收 0 元 還要繳 800 元 開立日期 11/1',
    );
    const items = txt(d.querySelector('[data-part="detail-items"]'));
    expect(items).toContain('不收學費');
    expect(items).toContain('800 元');
    expect(items).not.toContain('不用繳');
  });

  it('5 作廢的 0 元單：已作廢，明細照寫 0 元、不寫不收學費', () => {
    const voided = { ...free, id: 'void', status: 'void' as const, voidedAt: '2026-11-03' };
    setup({
      response: res([voided], {
        totalDue: 0,
        total: 1,
        counts: { pending: 0, paid: 0, voided: 1, free: 0 },
      }),
    });
    const row = el().querySelector('.payments__voided button.payments__row')!;
    const d = openDialog(row);
    expect(txt(d.querySelector('[data-part="detail-items"]'))).toContain('0 元');
    expect(txt(d.querySelector('[data-part="detail-items"]'))).not.toContain('不收學費');
  });
});
