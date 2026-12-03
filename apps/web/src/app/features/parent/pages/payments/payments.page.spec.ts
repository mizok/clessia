import { ComponentFixture, TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { Subject, of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { MessageService } from 'primeng/api';

import { ChildScopeService } from '@core/child-scope.service';
import {
  ParentBillingService,
  type ParentInvoice,
  type ParentInvoiceListResponse,
} from '@core/parent-billing.service';
import { FamilyDueService } from '@core/family-due.service';
import { SystemClockService } from '@core/system-clock.service';
import { PaymentsPage } from './payments.page';
import { groupInvoices } from './payments.util';

type Meta = ParentInvoiceListResponse['meta'];
/** fixture 可以不寫 counts／期限／分校電話：counts 從 data 推（單頁時等於全量），期限與電話預設沒有 */
type Fixture = {
  data: ParentInvoice[];
  meta: Omit<Meta, 'counts' | 'overdueSince' | 'nextDue' | 'contacts'> &
    Partial<Pick<Meta, 'counts' | 'overdueSince' | 'nextDue' | 'contacts'>>;
};
function full(res: Fixture): ParentInvoiceListResponse {
  const g = groupInvoices(res.data);
  return {
    data: res.data,
    meta: {
      counts: { pending: g.pending.length, paid: g.paid.length, voided: g.voided.length },
      overdueSince: null,
      nextDue: null,
      contacts: [],
      ...res.meta,
    },
  };
}

const PAGE = {
  label: '繳費紀錄', // 路由表的真值；色面不能直接印它（C-39）
  relativePath: '',
  absolutePath: '',
  role: undefined,
  icon: '',
  showInMenu: true,
};

function invoice(overrides: Partial<ParentInvoice> = {}): ParentInvoice {
  return {
    id: 'invoice-uuid-1',
    invoiceNo: 'INV-2608-001',
    issuedAt: '2026-08-01',
    dueDate: '2026-08-15',
    status: 'unpaid',
    total: 5000,
    netPaid: 0,
    voidedAt: null,
    items: [
      {
        id: 'item-1',
        type: 'tuition',
        amount: 5000,
        periodMonth: '2026-08',
        className: '國三數學',
      },
    ],
    payments: [],
    createdAt: '2026-08-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('PaymentsPage', () => {
  let fixture: ComponentFixture<PaymentsPage>;
  let listMock: ReturnType<typeof vi.fn>;
  let activeChildId: ReturnType<typeof signal<string | null>>;
  let childScopeLoad: ReturnType<typeof vi.fn>;

  afterEach(() => {
    document.body.querySelectorAll('.p-drawer').forEach((n) => n.remove());
    // navigator.clipboard 是借來的：測試裡 defineProperty 蓋上去，這裡拿掉，同一個 worker 後面的 spec 才寫得進去
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  function createComponent(
    response: Fixture | 'error' = {
      data: [],
      meta: { total: 0, page: 1, pageSize: 20, totalDue: 0, paymentInfo: [] },
    },
  ) {
    activeChildId = signal<string | null>(null);
    childScopeLoad = vi.fn();
    listMock = vi.fn(() =>
      response === 'error' ? throwError(() => new Error('boom')) : of(full(response)),
    );

    TestBed.configureTestingModule({
      imports: [PaymentsPage],
      providers: [
        provideRouter([]),
        MessageService,
        {
          provide: ChildScopeService,
          useValue: {
            activeChildId: activeChildId.asReadonly(),
            // **不能留 `[]`**：`activeChildId` 只會從 `children[0]` 來，
            // 所以「0 個孩子卻有 activeChildId」是現實中不存在的狀態，
            // 而 `app-child-scope-gate`（#749）會把它擋掉。
            children: () => [{ id: 'child-1', name: '測試孩子' }],
            activeChild: () => null,
            status: () => 'ready' as const,
            canSwitch: () => false,
            setActiveChild: vi.fn(),
            load: childScopeLoad,
          },
        },
        { provide: ParentBillingService, useValue: { list: listMock } },
        {
          provide: SystemClockService,
          useValue: { todayTaipei: () => '2026-08-10', nowEpochMs: () => Date.UTC(2026, 7, 10, 4) },
        },
      ],
    });

    fixture = TestBed.createComponent(PaymentsPage);
    fixture.componentRef.setInput('page', PAGE);
    fixture.detectChanges();
  }

  /**
   * #1978：快速 A→B→A，B 的回應比第二次 A 晚回來 —— 畫面停在 A，不能顯示 B 的帳單。
   * 每次呼叫各給一個 Subject，自己決定誰先回。
   */
  it('#1978 換孩子 A→B→A，B 晚到的回應不蓋掉現在的 A', () => {
    createComponent();
    const pending: Subject<ParentInvoiceListResponse>[] = [];
    listMock.mockImplementation(() => {
      const s = new Subject<ParentInvoiceListResponse>();
      pending.push(s);
      return s.asObservable();
    });
    for (const id of ['child-a', 'child-b', 'child-a']) {
      activeChildId.set(id);
      fixture.detectChanges();
    }
    expect(pending.length).toBe(3);

    const forA = {
      data: [invoice({ id: 'a' })],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 0, paymentInfo: [] },
    };
    pending[2].next(full(forA));
    pending[2].complete();
    pending[1].next(
      full({
        data: [invoice({ id: 'b' })],
        meta: { total: 1, page: 1, pageSize: 20, totalDue: 0, paymentInfo: [] },
      }),
    ); // B 晚到
    pending[1].complete();
    fixture.detectChanges();

    const comp = fixture.componentInstance as unknown as { invoices: () => unknown };
    expect(comp.invoices()).toEqual(forA.data);
  });

  it('進頁呼叫 childScope.load()', () => {
    createComponent();
    expect(childScopeLoad).toHaveBeenCalledTimes(1);
  });

  it('沒有 activeChildId 時不打 API', () => {
    createComponent();
    expect(listMock).not.toHaveBeenCalled();
  });

  it('activeChildId 出現後打 API', () => {
    createComponent();
    activeChildId.set('child-1');
    fixture.detectChanges();

    expect(listMock).toHaveBeenCalledWith({ childId: 'child-1', page: 1, pageSize: 100 });
  });

  it('band anchor 直接用 meta.totalDue，不用前端加總（分頁截斷同型坑）', () => {
    createComponent({
      data: [invoice()],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 12345, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    // 千分位（#1444）：12345 讀成「一萬二千三百四十五」要停一下，12,345 不用
    expect(
      fixture.nativeElement.querySelector('.payments__stats dd')?.textContent?.replace(/\s+/g, ''),
    ).toBe('12,345元');
  });

  it('列：金額不折行、副行整段換行（#1444，360px 的「3,600／元」）', () => {
    createComponent({
      data: [invoice()],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 3600, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.payments__row-amount')?.classList.contains('whitespace-nowrap')).toBe(
      true,
    );
    expect(el.querySelector('.payments__row-meta')?.classList.contains('flex-wrap')).toBe(true);
  });

  // PP1
  it('開場兩個數字：待繳讀 meta.totalDue、本期已繳讀 meta.term.paid 並寫出期間名（#2735 C）；沒有期就只畫待繳', () => {
    const meta = { total: 1, page: 1, pageSize: 20, totalDue: 2400, paymentInfo: [] };
    createComponent({
      data: [invoice()],
      meta: {
        ...meta,
        term: { name: '秋季', startDate: '2026-08-01', endDate: '2026-12-31', paid: 44160 },
      },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();
    // A6 .open__stats：dl／dt（標籤）／dd（數字＋「元」）
    const stats = fixture.nativeElement.querySelector('dl.payments__stats') as HTMLElement;
    const values = Array.from(stats.querySelectorAll('dd')).map((e) =>
      e.textContent?.replace(/\s+/g, ''),
    );
    expect(values).toEqual(['2,400元', '44,160元']);
    expect(Array.from(stats.querySelectorAll('dt')).map((e) => e.textContent?.trim())).toEqual([
      '待繳 · 1 張',
      '秋季已繳',
    ]);
    fixture.destroy();
    TestBed.resetTestingModule();

    createComponent({ data: [invoice()], meta: { ...meta, term: null } });
    activeChildId.set('child-1');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('.payments__stats dd')).toHaveLength(1);
    expect(fixture.nativeElement.textContent).not.toContain('已繳 ');
    expect(fixture.nativeElement.querySelector('[data-testid="term-label"]')).toBeNull();
  });

  // PP2
  it('列以班名為主行；部分繳寫「已收／應繳」，期限標籤與帳單編號在副行', () => {
    createComponent({
      data: [
        invoice({
          status: 'partial',
          netPaid: 2000,
          dueDate: '2026-08-15',
          items: [
            { id: 'a', type: 'tuition', amount: 4000, periodMonth: null, className: '國三數學' },
            { id: 'b', type: 'meal', amount: 1000, periodMonth: null, className: null },
          ],
        }),
      ],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 3000, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    const row = fixture.nativeElement.querySelector('.payments__row') as HTMLElement;
    expect(row.querySelector('.payments__row-title')?.textContent?.trim()).toBe('國三數學、餐費');
    expect(row.textContent).toContain('部分繳 · 5 天後到期');
    expect(row.textContent).toContain('#INV-2608-001');
    expect(row.querySelector('.payments__row-amount')?.textContent).toContain('3,000 元');
    expect(row.querySelector('.payments__row-amount')?.textContent).toContain(
      '已收 2,000／應繳 5,000',
    );
  });

  it('章頭「待繳／已繳清」；標題句說還要繳多少、最久的逾期與下一張到期（API 全量）', () => {
    createComponent({
      data: [invoice({ id: 'a' }), invoice({ id: 'c', status: 'paid', netPaid: 5000 })],
      meta: {
        total: 2,
        page: 1,
        pageSize: 20,
        totalDue: 5000,
        paymentInfo: [],
        // 已載入的只有 8/15 那張；API 說全量裡最久的逾期是 6/10 —— 要信 API
        overdueSince: '2026-06-10',
        nextDue: '2026-08-13',
      },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    const names = Array.from(fixture.nativeElement.querySelectorAll('.payments__section h2')).map(
      (e: unknown) => (e as HTMLElement).textContent?.trim(),
    );
    expect(names).toEqual(['待繳', '已繳清']);
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('還要繳');
    expect(text).toContain('5,000 元。');
    expect(text).toContain('最久的逾期 6/10（61 天）。下一張 8/13 到期');
    expect(text).not.toContain('最近的期限');
  });

  it('unpaid/partial 分進待付款組，paid 分進已付款組，沒有已取消組', () => {
    createComponent({
      data: [
        invoice({ id: 'a', status: 'unpaid' }),
        invoice({ id: 'b', status: 'partial' }),
        invoice({ id: 'c', status: 'paid', netPaid: 5000 }),
      ],
      meta: { total: 3, page: 1, pageSize: 20, totalDue: 5000, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    const sections = fixture.nativeElement.querySelectorAll('.payments__section h2');
    expect(
      Array.from(sections).map((el: unknown) => (el as HTMLElement).textContent?.trim()),
    ).toEqual(['待繳', '已繳清']);
    expect(fixture.nativeElement.textContent).not.toContain('已取消');
  });

  // #898 裁決 E：看得到、預設收合、不在待付款裡、點開不叫家長付款
  it('作廢單進收合的「已作廢」組，不在待付款裡，詳情不顯示付款方式', () => {
    createComponent({
      data: [
        invoice({ id: 'a', status: 'unpaid' }),
        invoice({ id: 'v0000000-void', status: 'void', voidedAt: '2026-08-20T00:00:00Z' }),
      ],
      meta: { total: 2, page: 1, pageSize: 20, totalDue: 5000, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    const voided = fixture.nativeElement.querySelector('.payments__voided') as HTMLDetailsElement;
    expect(voided).not.toBeNull();
    expect(voided.open).toBe(false);
    expect(voided.textContent).toContain('已作廢');

    const pending = fixture.nativeElement.querySelector('.payments__section') as HTMLElement;
    expect(pending.textContent).toContain('待繳');
    expect(pending.textContent).not.toContain('已作廢');

    (voided.querySelector('.payments__row') as HTMLButtonElement).click();
    fixture.detectChanges();

    const detail = document.body.querySelector('.payments__detail');
    expect(detail?.textContent).toContain('已作廢');
    expect(detail?.textContent).toContain('不需要付款');
    expect(detail?.textContent).not.toContain('付款方式');
  });

  it('點一筆帳單開詳情抽屜，顯示明細但不顯示內部備註或經手人', () => {
    createComponent({
      data: [invoice()],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 5000, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('.payments__row') as HTMLButtonElement).click();
    fixture.detectChanges();

    // p-drawer 用 appendTo="body"，內容 portal 到 document.body，不在 fixture 底下
    const detail = document.body.querySelector('.payments__detail');
    expect(detail?.textContent).toContain('國三數學');
    expect(detail?.textContent).toContain('5,000');
    // API allowlist 本來就不回 note/recordedBy，這裡確認畫面沒有意外自己補一個
    expect(detail?.textContent).not.toContain('recordedBy');
  });

  // C-21：「怎麼繳」常駐在頁面上（有待繳時），不必開抽屜
  function openHow(paymentInfo: Meta['paymentInfo'], contacts: Meta['contacts'] = []) {
    createComponent({
      data: [invoice()],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 5000, paymentInfo, contacts },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();
    return fixture.nativeElement.querySelector('.payments__how') as HTMLElement | null;
  }

  it('有待繳時頁面常駐「怎麼繳」：帳戶資訊、跨分校標分校名、通知櫃檯', () => {
    const how = openHow([
      { campusName: '中正', text: '台銀 004\n帳號 111' },
      { campusName: '信義', text: '郵局 700' },
    ]);
    expect(how?.querySelector('h2')?.textContent).toContain('怎麼繳');
    expect(how?.textContent).toContain('台銀 004');
    expect(how?.textContent).toContain('中正');
    expect(how?.textContent).toContain('郵局 700');
    expect(how?.textContent).toContain('繳完請告訴補習班櫃檯，確認後這裡會更新');
    expect(how?.querySelectorAll('.payments__copy')).toHaveLength(2);
  });

  // #2735 C：同班三張已繳清分不出哪個月 —— 已繳清列也帶期別
  it('已繳清列寫期別（「10 月學費」），跟待繳列同一種寫法', () => {
    createComponent({
      data: [
        invoice({
          id: 'p10',
          status: 'paid',
          netPaid: 4800,
          items: [
            {
              id: 'x',
              type: 'tuition',
              amount: 4800,
              periodMonth: '2026-10-01',
              className: '國二數學',
            },
          ],
        }),
      ],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 0, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.payments__row-meta')?.textContent).toContain(
      '10 月學費',
    );
  });

  it('沒有待繳（只有已繳清）時不畫「怎麼繳」', () => {
    createComponent({
      data: [invoice({ status: 'paid', netPaid: 5000 })],
      meta: {
        total: 1,
        page: 1,
        pageSize: 20,
        totalDue: 0,
        paymentInfo: [{ campusName: null, text: '台銀 004' }],
      },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.payments__how')).toBeNull();
  });

  it('帳戶資訊有複製鈕，整段原樣進剪貼簿，並以 status 區域通知', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const how = openHow([{ campusName: null, text: '台銀 004\n帳號 111' }]);

    const btn = how?.querySelector('.payments__copy') as HTMLButtonElement;
    expect(how?.querySelector('[role="status"]')?.textContent?.trim()).toBe('');
    btn.click();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(writeText).toHaveBeenCalledWith('台銀 004\n帳號 111');
    expect(btn.textContent).toContain('已複製');
    expect(how?.querySelector('[role="status"]')?.textContent).toContain('已複製帳戶資訊');
  });

  it('複製失敗（權限被拒）時給提示，不是靜默（C-29）', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    createComponent({
      data: [invoice()],
      meta: {
        total: 1,
        page: 1,
        pageSize: 20,
        totalDue: 5000,
        paymentInfo: [{ campusName: null, text: '台銀 004\n帳號 111' }],
      },
    });
    const add = vi.spyOn(TestBed.inject(MessageService), 'add');
    activeChildId.set('child-1');
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('.payments__copy') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '無法自動複製，請長按文字複製' }),
    );
  });

  it('沒有任何帳戶資訊、也沒有分校電話時只寫「請洽補習班櫃檯。」，沒有複製鈕', () => {
    const how = openHow([]);
    expect(how?.querySelector('.payments__how-fallback')?.textContent?.trim()).toBe(
      '請洽補習班櫃檯。',
    );
    expect(how?.querySelector('.payments__copy')).toBeNull();
    expect(how?.querySelector('a[href^="tel:"]')).toBeNull();
    expect(how?.textContent).not.toContain('行政人員');
  });

  // #2672 P1：沒帳戶資訊時至少給得出撥號
  it('沒有帳戶資訊但有分校電話：請洽櫃檯後列分校名與 tel: 撥號', () => {
    const how = openHow(
      [],
      [
        { campusName: '文山旗艦校', phone: '02-2930-1234', businessHours: null },
        { campusName: '中正', phone: '02-2311-0000', businessHours: null },
      ],
    );
    expect(how?.querySelector('.payments__how-fallback')?.textContent?.trim()).toBe(
      '請洽補習班櫃檯：',
    );
    const rows = [...how!.querySelectorAll('[data-testid="how-contact"]')];
    expect(rows.map((r) => r.textContent!.replace(/\s+/g, ' ').trim())).toEqual([
      '文山旗艦校 02-2930-1234',
      '中正 02-2311-0000',
    ]);
    expect(rows[0].querySelector('a')?.getAttribute('href')).toBe('tel:02-2930-1234');
  });

  it('#2677 分校有營業時間：寫在電話後面；沒填的那間不寫、也不寫「未提供」', () => {
    const how = openHow(
      [],
      [
        {
          campusName: '文山旗艦校',
          phone: '02-2930-1234',
          businessHours: '週一至週五 14:00–21:00',
        },
        { campusName: '中正', phone: '02-2311-0000', businessHours: null },
      ],
    );
    const rows = [...how!.querySelectorAll('[data-testid="how-contact"]')];
    expect(rows[0].querySelector('[data-testid="how-hours"]')?.textContent?.trim()).toBe(
      '· 週一至週五 14:00–21:00',
    );
    expect(rows[1].querySelector('[data-testid="how-hours"]')).toBeNull();
    expect(rows[1].textContent).not.toContain('未提供');
  });

  // #2735 E：叫家長「繳完告訴櫃檯」，有帳戶資訊時也要給櫃檯電話
  it('有帳戶資訊時不寫「請洽」，但「繳完請告訴櫃檯」後面仍列分校電話與營業時間', () => {
    const how = openHow(
      [{ campusName: null, text: '台銀 004' }],
      [
        {
          campusName: '文山旗艦校',
          phone: '02-2930-1234',
          businessHours: '週一至週五 14:00–21:00',
        },
      ],
    );
    expect(how?.querySelector('.payments__how-fallback')).toBeNull();
    expect(how?.textContent).toContain('繳完請告訴補習班櫃檯，確認後這裡會更新：');
    const row = how?.querySelector('[data-testid="how-contact"]');
    expect(row?.querySelector('a')?.getAttribute('href')).toBe('tel:02-2930-1234');
    expect(row?.querySelector('[data-testid="how-hours"]')?.textContent).toContain('14:00–21:00');
  });

  // #2735 E：網銀帳號欄只收數字；金額也要能複製
  it('複製帳號貼純數字、複製金額貼待繳數字、複製全部貼整段，status 說複製了什麼', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const text = '台灣銀行 景美分行（004）帳號 0123-4567-8901，戶名 晨曦文理補習班';
    const how = openHow([{ campusName: null, text }]);
    const click = async (id: string) => {
      (how!.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement).click();
      await fixture.whenStable();
      fixture.detectChanges();
    };

    expect(how?.querySelector('[data-testid="copy-amount"]')?.textContent).toContain(
      '複製金額 5,000',
    );
    await click('copy-account-no');
    expect(writeText).toHaveBeenLastCalledWith('012345678901');
    expect(how?.querySelector('[role="status"]')?.textContent).toContain('已複製帳號');
    await click('copy-amount');
    expect(writeText).toHaveBeenLastCalledWith('5000');
    expect(how?.querySelector('[role="status"]')?.textContent).toContain('已複製金額');
    await click('copy-account-all');
    expect(writeText).toHaveBeenLastCalledWith(text);
  });

  it('文字裡抓不到帳號就不畫「複製帳號」；兩種帳戶時不畫「複製金額」（不知道轉哪個）', () => {
    const how = openHow([
      { campusName: '中正', text: '請到櫃檯繳現金' },
      { campusName: '信義', text: '郵局 700 帳號 0001234-5678901' },
    ]);
    expect(how?.querySelectorAll('[data-testid="copy-account-no"]')).toHaveLength(1);
    expect(how?.querySelectorAll('[data-testid="copy-account-all"]')).toHaveLength(2);
    expect(how?.querySelector('[data-testid="copy-amount"]')).toBeNull();
  });

  // #2672 P0：推播指的那張排在第 21 張之後，要按「載入更多」才看得到
  describe('待繳一次載完（#2672）', () => {
    const pendingInv = (i: number) =>
      invoice({
        id: `p${i}`,
        invoiceNo: `P-${i}`,
        dueDate: `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
      });
    const paidInv = (i: number) =>
      invoice({ id: `d${i}`, invoiceNo: `D-${i}`, status: 'paid', netPaid: 5000 });
    const res = (data: ParentInvoice[], page: number, counts: Meta['counts'], total: number) =>
      full({
        data,
        meta: { total, page, pageSize: 100, totalDue: 0, paymentInfo: [], counts },
      });

    it('28 張待繳：一次就全在畫面上（第 28 張也在），已繳清章尾沒有載入更多', () => {
      const data = Array.from({ length: 28 }, (_, i) => pendingInv(i));
      createComponent({
        data,
        meta: { total: 28, page: 1, pageSize: 100, totalDue: 0, paymentInfo: [] },
      });
      activeChildId.set('child-1');
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(listMock).toHaveBeenCalledTimes(1);
      expect(el.textContent).toContain('P-27');
      expect(el.querySelector('[data-testid="load-more"]')).toBeNull();
      expect(el.textContent).not.toContain('載入更多');
    });

    it('待繳超過 100 張：沒抓齊就接著抓第 2 頁，抓齊就停', () => {
      const counts = { pending: 130, paid: 0, voided: 0 };
      createComponent();
      listMock.mockImplementation((p: { page: number }) =>
        of(
          p.page === 1
            ? res(
                Array.from({ length: 100 }, (_, i) => pendingInv(i)),
                1,
                counts,
                130,
              )
            : res(
                Array.from({ length: 30 }, (_, i) => pendingInv(100 + i)),
                2,
                counts,
                130,
              ),
        ),
      );
      activeChildId.set('child-1');
      fixture.detectChanges();
      expect(listMock.mock.calls.map((c) => (c[0] as { page: number }).page)).toEqual([1, 2]);
      expect((fixture.nativeElement as HTMLElement).textContent).toContain('P-129');
    });

    it('待繳齊了、已繳清還有更早的：「看更早的已繳清」在已繳清章尾，點了抓下一頁', () => {
      const counts = { pending: 2, paid: 150, voided: 0 };
      createComponent();
      listMock.mockImplementation((p: { page: number }) =>
        of(
          res(
            p.page === 1
              ? [pendingInv(0), pendingInv(1), ...Array.from({ length: 98 }, (_, i) => paidInv(i))]
              : Array.from({ length: 52 }, (_, i) => paidInv(98 + i)),
            p.page,
            counts,
            152,
          ),
        ),
      );
      activeChildId.set('child-1');
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      expect(listMock).toHaveBeenCalledTimes(1);
      const more = el.querySelector('[data-testid="load-more"]') as HTMLButtonElement;
      expect(more.textContent!.trim()).toBe('看更早的已繳清');
      const sections = [...el.querySelectorAll('.payments__section')];
      expect(sections.at(-1)!.querySelector('h2')!.textContent!.trim()).toBe('已繳清');
      expect(sections.at(-1)!.contains(more)).toBe(true);
      more.click();
      fixture.detectChanges();
      expect(listMock).toHaveBeenLastCalledWith({ childId: 'child-1', page: 2, pageSize: 100 });
      expect(el.querySelector('[data-testid="load-more"]')).toBeNull();
    });

    // 審核席 #2676：沒有已繳清時作廢單有沒有入口 —— 已繳清章 0 張也照畫（「還沒有已繳清的帳單。」），入口掛在它章尾
    it('沒有已繳清、只剩作廢單沒載：已繳清章照畫，章尾寫「看其餘作廢的帳單」，點了抓下一頁', () => {
      const counts = { pending: 2, paid: 0, voided: 150 };
      const voidInv = (i: number) => invoice({ id: `v${i}`, invoiceNo: `V-${i}`, status: 'void' });
      createComponent();
      listMock.mockImplementation((p: { page: number }) =>
        of(
          res(
            p.page === 1
              ? [pendingInv(0), pendingInv(1), ...Array.from({ length: 98 }, (_, i) => voidInv(i))]
              : Array.from({ length: 52 }, (_, i) => voidInv(98 + i)),
            p.page,
            counts,
            152,
          ),
        ),
      );
      activeChildId.set('child-1');
      fixture.detectChanges();
      const el = fixture.nativeElement as HTMLElement;
      const paid = [...el.querySelectorAll('.payments__section')].at(-1)!;
      expect(paid.querySelector('h2')!.textContent!.trim()).toBe('已繳清');
      expect(paid.textContent).toContain('還沒有已繳清的帳單。');
      const more = paid.querySelector('[data-testid="load-more"]') as HTMLButtonElement;
      expect(more.textContent!.trim()).toBe('看其餘作廢的帳單');
      more.click();
      fixture.detectChanges();
      expect(listMock).toHaveBeenLastCalledWith({ childId: 'child-1', page: 2, pageSize: 100 });
      expect(el.querySelector('[data-testid="load-more"]')).toBeNull();
    });
  });

  it('抽屜只留明細：標題是班名、單號降成副行，不露 UUID；狀態字與列表一致', () => {
    createComponent({
      data: [invoice({ invoiceNo: null })],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 5000, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();
    (fixture.nativeElement.querySelector('.payments__row') as HTMLButtonElement).click();
    fixture.detectChanges();
    const detail = document.body.querySelector('.payments__detail') as HTMLElement;
    expect(detail.querySelector('.payments__detail-title')?.textContent?.trim()).toBe('國三數學');
    expect(detail.textContent).not.toContain('invoice-');
    expect(detail.querySelector('.payments__detail-status')?.textContent?.trim()).toBe('待繳');
    expect(detail.querySelector('.payments__copy')).toBeNull();
  });

  const sibling = (over: object = {}) => ({
    id: 'child-2',
    name: '張宇軒',
    totalDue: 12000,
    pending: 2,
    overdueSince: '2026-08-01',
    paymentInfo: [{ campusName: null, text: '郵局 700' }],
    ...over,
  });
  const family = (dues: object[], complete = true) =>
    TestBed.overrideProvider(FamilyDueService, {
      useValue: { refresh: vi.fn(), dues: () => dues, complete: () => complete },
    });

  it('#2651 N-15 沒帳單的孩子、手足有待繳：色面講全家合計，手足列有標題、點了去他的帳單', () => {
    family([sibling(), sibling({ id: 'child-1', name: '測試孩子', totalDue: 0, pending: 0 })]);
    createComponent();
    activeChildId.set('child-1');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const band = el.querySelector('app-page-open')!.textContent!;
    // 全家合計＝各孩子 meta.totalDue 相加（計畫席裁 1）
    expect(band).toContain('全家還要繳');
    expect(band).toContain('12,000 元。');
    expect(band).toContain('孩子目前沒有要繳的帳單。');
    expect(el.querySelector('#sibling-dues-title')?.textContent).toContain('其他孩子還要繳');
    const row = el.querySelector('.sibling-dues__row') as HTMLAnchorElement;
    expect(row.getAttribute('href')).toBe('/parent/payments?child=child-2');
    expect(row.textContent).toContain('12,000');
    expect(row.textContent).toContain('逾期 9 天');
    expect(row.textContent).toContain('看帳單');
    expect(row.textContent).not.toContain('張待繳');
    // N-17：目前孩子沒帳單也有「怎麼繳」，帳戶是手足的
    expect(el.querySelector('.payments__how')?.textContent).toContain('郵局 700');
    expect(el.querySelector('.payments__section')).toBeNull();
  });

  it('#2651 任一孩子摘要讀不到：色面不寫數字，改寫「其他孩子還要繳」', () => {
    family([sibling()], false);
    createComponent();
    activeChildId.set('child-1');
    fixture.detectChanges();
    const band = (fixture.nativeElement as HTMLElement).querySelector(
      'app-page-open',
    )!.textContent!;
    expect(band).toContain('其他孩子');
    expect(band).toContain('還要繳。');
    expect(band).not.toContain('全家');
  });

  it('#2651 這個孩子有帳單、手足也有待繳：手足列在「怎麼繳」之前，數字列多「全家待繳」', () => {
    family([
      sibling({ overdueSince: null }),
      sibling({ id: 'child-3', name: '張小妹', totalDue: 0, pending: 0 }),
      sibling({ id: 'child-1', name: '測試孩子', totalDue: 5000 }),
    ]);
    const how = openHow([{ campusName: null, text: '台銀 004' }]);
    const el = fixture.nativeElement as HTMLElement;
    const rows = el.querySelectorAll('.sibling-dues__row');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('張宇軒');
    expect(rows[0].textContent).toContain('還沒到期');
    expect(rows[0].textContent).not.toContain('逾期');
    expect(
      rows[0].compareDocumentPosition(how as Node) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const stats = el.querySelector('.payments__stats')!.textContent!;
    expect(stats).toContain('全家待繳');
    expect(stats).toContain('17,000');
    // 兩種帳戶 → 每段標是誰的
    // 替身的 activeChild 是 null，名字退回「孩子」
    const labels = [...how!.querySelectorAll('.payments__account-campus')].map((n) =>
      n.textContent?.trim(),
    );
    expect(labels).toEqual(['孩子', '張宇軒']);
    expect(how?.textContent).toContain('台銀 004');
    expect(how?.textContent).toContain('郵局 700');
  });

  it('#2651 這個孩子有帳單、手足有待繳、但有孩子摘要讀不到：沒有「全家待繳」格（不畫空白數字），手足列照常', () => {
    family([sibling(), sibling({ id: 'child-1', name: '測試孩子', totalDue: 5000 })], false);
    openHow([{ campusName: null, text: '台銀 004' }]);
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelectorAll('.sibling-dues__row')).toHaveLength(1);
    const stats = el.querySelector('.payments__stats')!.textContent!;
    expect(stats).not.toContain('全家待繳');
    // 對照：這個孩子自己的待繳格還在（守的是那一格，不是整列不見）
    expect(stats).toContain('待繳');
  });

  it('多退的帳單（退得比收的多，淨額 < 0，#1034）：列表寫「多退 N 元」、抽屜狀態寫「多退」，沒有「多收」', () => {
    createComponent({
      data: [invoice({ status: 'overrefunded', netPaid: -300 })],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 0, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();
    const row = fixture.nativeElement.querySelector('.payments__row') as HTMLButtonElement;
    expect(row.textContent).toContain('多退 300 元');
    row.click();
    fixture.detectChanges();
    const detail = document.body.querySelector('.payments__detail') as HTMLElement;
    expect(detail.querySelector('.payments__detail-status')?.textContent).toContain('多退');
    expect(`${row.textContent}${detail.textContent}`).not.toContain('多收');
  });

  it('已付款的帳單顯示付款記錄而不是確認人', () => {
    createComponent({
      data: [
        invoice({
          status: 'paid',
          netPaid: 5000,
          payments: [
            {
              id: 'p1',
              kind: 'payment',
              amount: 5000,
              method: 'transfer',
              paidAt: '2026-08-10',
              receiptNo: 1001,
            },
          ],
        }),
      ],
      meta: { total: 1, page: 1, pageSize: 20, totalDue: 0, paymentInfo: [] },
    });
    activeChildId.set('child-1');
    fixture.detectChanges();

    (fixture.nativeElement.querySelector('.payments__row') as HTMLButtonElement).click();
    fixture.detectChanges();

    const detail = document.body.querySelector('.payments__detail');
    expect(detail?.textContent).toContain('轉帳');
    // #2446：詳情日期跟列表同為 M/D；期別寫「（8 月）」
    expect(detail?.textContent).toContain('8/10');
    expect(detail?.textContent).toContain('（8 月）');
    expect(detail?.textContent).not.toContain('2026-08');
    expect(detail?.textContent).not.toContain('確認人');
  });

  // #1859：色面第一次載入先畫成有資料的形狀，資料回來只換字、不長高（帳單列出現後不再被往下推）
  it('第一次載入時色面是骨架＋數字列；回來有帳單換成字，沒有帳單收掉數字列', () => {
    const meta = { total: 1, page: 1, pageSize: 20, totalDue: 2400, paymentInfo: [] };
    createComponent();
    const pending = new Subject<ParentInvoiceListResponse>();
    listMock.mockReturnValue(pending);
    activeChildId.set('child-1');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('[data-testid="band-skeleton"]')).not.toBeNull();
    expect(el.querySelectorAll('.payments__stats dd .skeleton')).toHaveLength(2);

    pending.next(full({ data: [invoice()], meta }));
    fixture.detectChanges();
    expect(el.querySelector('[data-testid="band-skeleton"]')).toBeNull();
    expect(el.querySelector('.payments__stats dd')?.textContent?.replace(/\s+/g, '')).toBe(
      '2,400元',
    );
    fixture.destroy();
    TestBed.resetTestingModule();

    createComponent();
    activeChildId.set('child-1');
    fixture.detectChanges();
    const empty = fixture.nativeElement as HTMLElement;
    expect(empty.querySelector('[data-testid="band-skeleton"]')).toBeNull();
    expect(empty.querySelector('.payments__stats')).toBeNull();
    // 空狀態標題接在 h1 後面是 h2，不跳到 h3（C-40）
    expect(empty.querySelector('h3')).toBeNull();
    // #2651 N-15：沒有手足待繳時色面講這個孩子，下面不再放置中空狀態
    expect(empty.querySelector('app-page-open')?.textContent).toContain('沒有要繳的帳單。');
    expect(empty.textContent).toContain('補習班開單後會出現在這裡');
    expect(empty.querySelector('app-empty-state')).toBeNull();
    expect(empty.querySelector('.payments__how')).toBeNull();
    expect(empty.textContent).not.toContain('帳單紀錄');
    expect(empty.textContent).not.toContain('繳費紀錄');
  });

  it('載入失敗：說原因、給「重試」，按了重打這個孩子的第一頁（#2651 H9）', () => {
    createComponent('error');
    activeChildId.set('child-1');
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('沒有讀到繳費紀錄');
    // 色面頁名與頂欄同一個詞「繳費」，不是路由表的「繳費紀錄」（C-39）
    expect(el.querySelector('app-page-open')?.textContent).toContain('繳費');
    expect(listMock).toHaveBeenCalledTimes(1);
    const retry = [...el.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('重試'),
    ) as HTMLButtonElement;
    retry.click();
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(listMock).toHaveBeenLastCalledWith({ childId: 'child-1', page: 1, pageSize: 100 });
  });

  /**
   * #749：**接線測試。** `app-child-scope-gate` 的規則與措辭有自己的測試，
   * 但那不代表這一頁真的包了它 —— **元件寫好了不等於接上了**。
   *
   * 斷言的是「頁面內容在 gate **裡面**」而不只是「gate 存在」：
   * 放一個空的 gate 在旁邊也會讓後者通過，而那什麼都擋不住。
   */
  it('頁面內容包在 app-child-scope-gate 裡（#749）', () => {
    createComponent();
    fixture.detectChanges();

    const gate = fixture.nativeElement.querySelector('app-child-scope-gate');

    expect(gate).toBeTruthy();
    expect(gate.querySelector('.payments__content')).toBeTruthy();
  });
});

describe('PaymentsPage #2446 張數用全量、列上有期別', () => {
  it('待繳 · N 張與章頭張數用 meta.counts（只載入 1 張、全量 28 張）；列上寫期別；空的已繳清文案', () => {
    TestBed.configureTestingModule({
      imports: [PaymentsPage],
      providers: [
        provideRouter([]),
        MessageService,
        {
          provide: ChildScopeService,
          useValue: {
            activeChildId: signal('child-1').asReadonly(),
            children: () => [{ id: 'child-1', name: '測試孩子' }],
            activeChild: () => null,
            status: () => 'ready' as const,
            canSwitch: () => false,
            setActiveChild: vi.fn(),
            load: vi.fn(),
          },
        },
        {
          provide: ParentBillingService,
          useValue: {
            list: () =>
              of(
                full({
                  data: [invoice()],
                  meta: {
                    total: 28,
                    page: 1,
                    pageSize: 20,
                    totalDue: 95630,
                    paymentInfo: [],
                    counts: { pending: 28, paid: 0, voided: 0 },
                  },
                }),
              ),
          },
        },
        {
          provide: SystemClockService,
          useValue: { todayTaipei: () => '2026-08-10', nowEpochMs: () => Date.UTC(2026, 7, 10, 4) },
        },
      ],
    });
    const f = TestBed.createComponent(PaymentsPage);
    f.componentRef.setInput('page', PAGE);
    f.detectChanges();
    const el: HTMLElement = f.nativeElement;

    expect(el.querySelector('.payments__stats dt')?.textContent?.trim()).toBe('待繳 · 28 張');
    const heads = Array.from(el.querySelectorAll('.payments__section')).map((s) =>
      s.querySelector('div')?.textContent?.replace(/\s+/g, ' ').trim(),
    );
    expect(heads).toEqual(['待繳 28 張', '已繳清 0 張']);
    expect(el.querySelector('.payments__row-meta')?.textContent).toContain('8 月學費');
    expect(el.textContent).toContain('還沒有已繳清的帳單。');
  });
});
