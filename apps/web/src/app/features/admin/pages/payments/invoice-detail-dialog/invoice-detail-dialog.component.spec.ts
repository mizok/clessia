import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { NEVER, Subject, of, throwError } from 'rxjs';
import { WithdrawDialogComponent } from '../../enrollments/withdraw-dialog/withdraw-dialog.component';
import { RefundDialogComponent } from '../refund-dialog/refund-dialog.component';

import { AuthService } from '@core/auth.service';
import { InvoicesService, type Invoice } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  ContactParentDialogComponent,
  type ContactParentDialogData,
} from '../contact-parent-dialog/contact-parent-dialog.component';
import { InvoiceDetailDialogComponent } from './invoice-detail-dialog.component';

const invoice: Invoice = {
  id: 'inv-1',
  orgId: 'org-1',
  studentId: 'stu-1',
  invoiceNo: null,
  studentName: '王小明',
  studentGrade: null,
  issuedAt: '2026-10-01',
  dueDate: '2026-10-15',
  note: null,
  status: 'unpaid',
  total: 4500,
  netPaid: 0,
  voidedAt: null,
  voidedBy: null,
  voidReason: null,
  items: [],
  payments: [],
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
};

const ref = { close: vi.fn() };

// #2396 拆單 4（dialog-frame.md「操作量分級」）：底部列最多 1 主＋1 次，其餘進標題旁「⋯」
describe('InvoiceDetailDialog 動作收法（#2396）', () => {
  const payment = {
    id: 'pay-1',
    kind: 'payment',
    amount: 1000,
    method: 'cash',
    paidAt: '2026-10-05',
    note: null,
    receiptNo: 'R-1',
  };
  function mount(over: Partial<Invoice> = {}, canManage = true) {
    const inv = { ...invoice, ...over } as Invoice;
    const voidInvoice = vi.fn(() => of({ data: { ...inv, status: 'void' } }));
    const onClose = new Subject<unknown>();
    const open = vi.fn((_c?: unknown, _o?: unknown) => ({ onClose }));
    const closeRef = vi.fn();
    TestBed.configureTestingModule({
      imports: [InvoiceDetailDialogComponent],
      providers: [
        MessageService,
        {
          provide: InvoicesService,
          // 詳情回應跟著狀態走（打開後畫面用的是這一份）
          useValue: { get: vi.fn(() => of({ data: { ...invoice, ...over } })), voidInvoice },
        },
        { provide: DialogService, useValue: { open } },
        { provide: DynamicDialogRef, useValue: { close: closeRef } },
        { provide: DynamicDialogConfig, useValue: { data: { invoice: inv } } },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-10') } },
        provideRouter([]),
        {
          provide: AuthService,
          useValue: { activeRole: signal('admin'), hasPermission: () => canManage },
        },
      ],
    });
    const fixture = TestBed.createComponent(InvoiceDetailDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const foot = () =>
      [...el.querySelectorAll('.form-dialog__footer button')].map((b) => b.textContent!.trim());
    const item = (label: string) =>
      [...el.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent!.includes(label) || b.getAttribute('aria-label') === label,
      );
    return { fixture, el, foot, item, voidInvoice, open, onClose, closeRef };
  }

  it('作廢時間寫台灣時間，不是直接切 UTC 字串（少 8 小時）（R34，#3371）', () => {
    mount({ status: 'void', voidedAt: '2026-12-31T16:30:00Z', voidReason: '開錯' });
    const c = TestBed.createComponent(InvoiceDetailDialogComponent).componentInstance as any;
    expect(c.voidedSummary()).toBe('2027-01-01 00:30 作廢 · 理由：開錯');
  });

  it('底部列只有「關閉」＋「記錄收款」', () => {
    const { el, foot, open } = mount();
    expect(foot()).toEqual(['作廢帳單', '關閉', '記錄收款']);
    el.querySelector<HTMLButtonElement>('[data-testid="invoice-record-payment"] button')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][1]).toEqual(expect.objectContaining({ header: '記錄收款' }));
  });

  // D10：底部主鈕依狀態 —— 已繳清的下一步是印收據（原本是記錄收款，會變溢收）；多退是補習班欠家長，不放主鈕
  it('已繳清：底部主鈕是〔列印收據〕，沒有記錄收款', () => {
    const { foot } = mount({ status: 'paid', netPaid: 4500, payments: [payment] as never });
    expect(foot()).toEqual(['作廢帳單', '關閉', '列印收據']);
  });

  it('多退：底部只有〔關閉〕＋作廢（收據在上方那排）', () => {
    const { foot } = mount({ status: 'overrefunded', netPaid: -500, payments: [payment] as never });
    expect(foot()).toEqual(['作廢帳單', '關閉']);
  });

  it('逾期點寫天數（台北今天 10/10、10/1 到期＝逾期 9 天）', () => {
    const { el } = mount({ dueDate: '2026-10-01' });
    const dots = [...el.querySelectorAll('app-status-dot')].map((d) => d.textContent!.trim());
    expect(dots).toContain('逾期 9 天');
  });

  // 12-11 重排（擁有者提案）
  describe('版面重排（12-11）', () => {
    const name = (e: Element) =>
      (e.getAttribute('aria-label') ?? e.textContent ?? '').replace(/\s+/g, ' ').trim();

    it('列印收費單／列印收據／退費是標題旁的圖示鈕，有名稱也有滑過提示；狀態緊接在標題下', () => {
      const { el } = mount();
      const head = el.querySelector('.dialog-header-inline')!;
      const icons = [...head.querySelectorAll('[data-testid="invoice-secondary-actions"] button')];
      // 最後一顆 ⋯ 只在手機（#3156，見下面「手機減法」）
      expect(icons.map(name)).toEqual(['列印收費單', '列印收據', '退費', '更多動作']);
      // #3155：列印收費單手機砍（桌機照有）
      expect(icons[0].closest('p-button')!.classList).toContain('max-[640.02px]:hidden');
      expect(icons.slice(0, 3).map((b) => b.closest('[title]')?.getAttribute('title'))).toEqual([
        '列印收費單',
        '還沒有收款，沒有收據可印',
        '退費、不收幾堂、撤回或補收',
      ]);
      const first = el.querySelector('.dialog-frame__body [data-part="dialog-context"]')!;
      expect(first.textContent!.replace(/\s+/g, '')).toBe('待繳');
    });

    it('繳費期限寫短日期，逾期接著寫天數', () => {
      const due = (over: Partial<Invoice>) =>
        mount(over)
          .el.querySelector('[data-testid="invoice-due"]')!
          .textContent!.replace(/\s+/g, '');
      expect(due({ dueDate: '2026-10-01' })).toBe('10/1（逾期9天）');
      TestBed.resetTestingModule();
      expect(due({})).toBe('10/15');
      TestBed.resetTestingModule();
      expect(due({ dueDate: null })).toBe('未設定');
    });

    it('三段同一種段標：明細、收款、聯絡家長', () => {
      const { el } = mount();
      expect([...el.querySelectorAll('.dialog-frame__body h3')].map(name)).toEqual([
        '明細',
        '收款',
        '聯絡家長',
      ]);
    });

    it('收款空狀態帶「記錄收款」，點了開收款對話框；已繳清或作廢不帶', () => {
      const { el, open } = mount();
      const link = () =>
        [...el.querySelectorAll('[data-testid="payments-empty"] button')].find(
          (b) => name(b) === '記錄收款',
        );
      link()!.dispatchEvent(new MouseEvent('click'));
      expect(open.mock.calls[0][1]).toEqual(expect.objectContaining({ header: '記錄收款' }));
      TestBed.resetTestingModule();
      const voided = mount({ status: 'void' }).el;
      expect(voided.querySelector('[data-testid="payments-empty"]')!.textContent).not.toContain(
        '記錄收款',
      );
    });

    // 二讀 F1：已繳清（含 0 元單沒有收款）不是「記錄收款」的時機 —— 底部與空狀態都不放
    it('已繳清：底部與收款空狀態都沒有「記錄收款」', () => {
      const { el, foot } = mount({ status: 'paid', total: 0 });
      expect(foot()).not.toContain('記錄收款');
      const empty = el.querySelector('[data-testid="payments-empty"]')!;
      expect(empty.textContent).toContain('還沒有任何收款');
      expect(empty.textContent).not.toContain('記錄收款');
    });

    // 二讀 D3：個位數月份不補零
    it('明細說明的月份不補零：2026-03-01 寫「3 月」', () => {
      const { el } = mount({
        items: [
          {
            id: 'm',
            type: 'tuition',
            enrollmentId: 'e-m',
            amount: 4800,
            billingPeriodId: null,
            periodMonth: '2026-03-01',
            note: null,
            className: '國一數學 A 班',
            billingPeriodName: null,
          },
        ] as never,
      });
      expect(el.querySelector('td[appRtColCell="note"]')!.textContent!.trim()).toBe(
        '國一數學 A 班 · 3 月',
      );
    });

    it('Tab 順序：標題旁三顆 → ✕ → 收款列 → 聯絡家長 → 底部列', () => {
      const { el } = mount({ payments: [payment] as never, netPaid: 1000, status: 'partial' });
      const order = [
        ...el.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), textarea'),
      ]
        .filter((e) => e.tabIndex >= 0)
        .map((e) => (e.tagName === 'TEXTAREA' ? 'textarea' : name(e)));
      expect(order).toEqual([
        '列印收費單',
        '列印收據',
        '退費',
        '更多動作', // 手機才看得到（#3156）；桌機藏起來不進 Tab
        '關閉',
        '展開詳細資訊', // 收款那一列（responsive-table）
        '聯絡家長',
        '作廢帳單',
        '關閉',
        '記錄收款',
      ]);
    });
  });

  // 手機減法 D（#3156 盤點表）：≤640 列印收據、退費砍；作廢帳單折進標題旁 ⋯。桌機不變。
  // jsdom 沒有 media query：手機看得到＝沒有 max-[640.02px]:hidden，桌機看得到＝沒有 min-[640.02px]:hidden
  describe('手機減法（#3156）', () => {
    const MOBILE_HIDDEN = 'max-[640.02px]:hidden';
    const DESKTOP_HIDDEN = 'min-[640.02px]:hidden';
    const label = (b: Element) => (b.getAttribute('aria-label') ?? b.textContent ?? '').trim();
    /** 看得到的鈕（藏的 class 掛在 p-button 宿主上） */
    const shown = (root: Element, selector: string, hidden: string) =>
      [...root.querySelectorAll(selector)]
        .filter((b) => !b.closest('p-button')?.classList.contains(hidden))
        .map(label);
    const head = '[data-testid="invoice-secondary-actions"] button';
    const foot = '.form-dialog__footer button';
    const more = (fixture: { componentInstance: unknown }) =>
      (fixture.componentInstance as { moreItems: { label: string; danger?: boolean }[] }).moreItems;

    it('手機・待繳：標題旁只剩 ⋯（作廢帳單，紅字），底部列沒有作廢', () => {
      const { el, fixture } = mount();
      expect(shown(el, head, MOBILE_HIDDEN)).toEqual(['更多動作']);
      expect(more(fixture)).toEqual([expect.objectContaining({ label: '作廢帳單', danger: true })]);
      expect(shown(el, foot, MOBILE_HIDDEN)).toEqual(['關閉', '記錄收款']);
    });

    it('桌機・待繳：列印收費單、列印收據、退費照在，作廢在底部列，沒有 ⋯', () => {
      const { el } = mount();
      expect(shown(el, head, DESKTOP_HIDDEN)).toEqual(['列印收費單', '列印收據', '退費']);
      expect(shown(el, foot, DESKTOP_HIDDEN)).toEqual(['作廢帳單', '關閉', '記錄收款']);
    });

    it('手機・已繳清：底部列印收據砍，只剩關閉', () => {
      const { el } = mount({ status: 'paid', netPaid: 4500, payments: [payment] as never });
      expect(shown(el, foot, MOBILE_HIDDEN)).toEqual(['關閉']);
    });

    it('桌機・已繳清：底部主鈕照舊是列印收據', () => {
      const { el } = mount({ status: 'paid', netPaid: 4500, payments: [payment] as never });
      expect(shown(el, foot, DESKTOP_HIDDEN)).toEqual(['作廢帳單', '關閉', '列印收據']);
    });

    it('⋯ 的作廢帳單開同一個作廢確認', () => {
      const { fixture, open } = mount();
      (
        fixture.componentInstance as unknown as { moreItems: { command: () => void }[] }
      ).moreItems[0].command();
      expect(open.mock.calls[0][1]).toEqual(expect.objectContaining({ header: '作廢這張帳單？' }));
    });

    it('沒有作廢權限、或已作廢：沒有 ⋯（裡面只有作廢）', () => {
      expect(mount({}, false).el.querySelector('[data-testid="invoice-more"]')).toBeNull();
      TestBed.resetTestingModule();
      expect(mount({ status: 'void' }).el.querySelector('[data-testid="invoice-more"]')).toBeNull();
    });
  });

  it('沒有「更多」選單；列印收費單、列印收據直接在畫面上，沒收款時收據停用並說明；退費照樣可按（不收幾堂只減帳單，#3434）', () => {
    const { el, item } = mount();
    expect(el.querySelector('[aria-label="帳單的更多動作"]')).toBeNull();
    expect(el.querySelector('[role="menu"]')).toBeNull();
    expect(item('退費')!.disabled).toBe(false);
    expect(item('列印收費單')!.disabled).toBe(false);
    expect(item('列印收據')!.disabled).toBe(true);
    expect(el.querySelector('[title="還沒有收款，沒有收據可印"]')).toBeTruthy();
  });

  it('有收款：退費與收據可按，退費開退費視窗（先問原因，#3434）', () => {
    const { item, open } = mount({
      payments: [payment] as never,
      netPaid: 1000,
      status: 'partial',
    });
    expect(item('退費')!.disabled).toBe(false);
    expect(item('列印收據')!.disabled).toBe(false);
    item('退費')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    // 開的是退費視窗，不是收款（#2419 二讀 V1）
    expect(open.mock.calls[0][0]).toBe(RefundDialogComponent);
    expect(open.mock.calls[0][1]).toEqual(expect.objectContaining({ header: '退費' }));
  });

  // #2419 二讀 V2／V3／V5：兩種列印各自印對的那一份（收費單、收據不互換）
  it('列印收費單印收費單、列印收據印收據', () => {
    const { item } = mount({
      payments: [payment] as never,
      netPaid: 1000,
      status: 'partial',
    });
    // 列印視窗換成空白文件：看搬過去的是哪一份
    const docs: Document[] = [];
    const open = vi.spyOn(window, 'open').mockImplementation(() => {
      const document = window.document.implementation.createHTMLDocument('');
      docs.push(document);
      return { document, setTimeout: () => 0 } as unknown as Window;
    });
    item('列印收費單')!.click();
    item('列印收據')!.click();
    expect(open).toHaveBeenCalledTimes(2);
    expect(docs.map((d) => d.querySelector('h1')?.textContent)).toEqual(['繳費通知單', '收據']);
    open.mockRestore();
  });

  // #2924 A16：兩班學費「學費 4,800 · 11 月」一模一樣 —— 明細與收費單都帶班名，收費單抬頭有帳單編號
  // 12-11 重排：月繳寫「11 月」（不寫 2026-11-01）、期繳寫期名、堂數包照舊（沒有期別就只有班名）
  it('明細說明欄與收費單寫「班名 · 11 月」／「班名 · 期名」，收費單有帳單編號', () => {
    const item0 = (id: string, className: string, over: Record<string, unknown> = {}) => ({
      id,
      type: 'tuition',
      enrollmentId: `e-${id}`,
      amount: 4800,
      billingPeriodId: null,
      periodMonth: '2026-11-01',
      note: null,
      className,
      billingPeriodName: null,
      ...over,
    });
    const { el, item } = mount({
      invoiceNo: 'INV-2611-0042',
      items: [
        item0('a', '國二數學 A 班'),
        item0('b', '國二英文 B 班', {
          periodMonth: null,
          billingPeriodId: 'bp-1',
          billingPeriodName: '秋季期',
        }),
        item0('c', '國三理化 C 班', { type: 'session_pack', periodMonth: null }),
      ] as never,
    });
    const rows = [...el.querySelectorAll('td[appRtColCell="note"]')].map((td) =>
      td.textContent!.trim(),
    );
    expect(rows).toEqual(['國二數學 A 班 · 11 月', '國二英文 B 班 · 秋季期', '國三理化 C 班']);
    const docs: Document[] = [];
    const open = vi.spyOn(window, 'open').mockImplementation(() => {
      const document = window.document.implementation.createHTMLDocument('');
      docs.push(document);
      return { document, setTimeout: () => 0 } as unknown as Window;
    });
    item('列印收費單')!.click();
    const text = docs[0]!.body.textContent!.replace(/\s+/g, ' ');
    expect(text).toContain('帳單編號INV-2611-0042');
    expect(text).toContain('國二數學 A 班 · 11 月');
    expect(text).toContain('國二英文 B 班 · 秋季期');
    open.mockRestore();
  });

  // #2924 A18：確認框按「取消」後焦點回到〔作廢帳單〕，Esc 才關得掉詳情（Esc 掛在 dialog-frame 上）
  it('作廢確認框取消：焦點回到〔作廢帳單〕，接著按 Esc 關詳情', () => {
    const { el, item, onClose, closeRef } = mount();
    document.body.appendChild(el);
    const voidBtn = item('作廢帳單')!;
    voidBtn.focus();
    voidBtn.click();
    (document.activeElement as HTMLElement | null)?.blur(); // 確認框開著時焦點不在詳情
    onClose.next(undefined);
    expect(document.activeElement).toBe(voidBtn);
    voidBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(closeRef).toHaveBeenCalled();
    el.remove();
  });

  it('他不報了但上過課：接著開退班視窗、原因先填好；退成了重讀帳單，關掉不辦就什麼都不動（#3488）', () => {
    const { el, fixture, item, onClose, open } = mount();
    document.body.appendChild(el);
    const get = TestBed.inject(InvoicesService).get as ReturnType<typeof vi.fn>;
    const add = vi.spyOn(fixture.debugElement.injector.get(MessageService), 'add');
    const withdraw = { id: 'e1', className: '國一數學', studentName: '小明', reason: 'attended' };
    const closed = new Subject<unknown>();
    const voidBtn = item('作廢帳單')!;
    voidBtn.focus();
    voidBtn.click();
    voidBtn.blur();
    open.mockReturnValueOnce({ onClose: closed });
    get.mockClear();
    onClose.next({ withdraw });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1]![0]).toBe(WithdrawDialogComponent);
    expect(open.mock.calls[1]![1]).toMatchObject({
      data: { enrollment: withdraw, reason: '他不報了' },
    });
    expect(document.activeElement).toBe(voidBtn);
    closed.next(undefined);
    expect(get).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    closed.next({ kind: 'withdrawn', due: 1500, refund: 0 });
    expect(get).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已退班' }));
    el.remove();
  });

  it('已作廢：底部列只剩「關閉」，沒有退費與作廢，列印仍在', () => {
    const { foot, item } = mount({ status: 'void' });
    expect(foot()).toEqual(['關閉']);
    expect(item('退費')).toBeUndefined();
    expect(item('作廢帳單')).toBeUndefined();
    expect(item('列印收費單')).toBeTruthy();
  });

  // #2924 A7：作廢的單仍能複製「尚有 NT$0 未繳」簡訊、記已聯絡 —— 整塊不出，改一行字
  it('已作廢：不出聯絡家長區（簡訊框、記已聯絡），只寫「已作廢，不需催繳」', () => {
    const { el } = mount({ status: 'void' });
    expect(el.querySelector('[data-testid="voided-no-contact"]')?.textContent?.trim()).toBe(
      '已作廢，不需催繳',
    );
    expect(el.querySelector('[data-testid="sms-body"]')).toBeNull();
    expect(el.querySelector('#invoice-contact-title')).toBeNull();
  });

  // #3596：電話、簡訊、記下已聯絡都搬到小視窗，詳情只剩一行＋一顆鈕
  describe('聯絡家長收成一行（#3596）', () => {
    const line = (el: HTMLElement) =>
      el.querySelector('[data-testid="invoice-last-contact"]')?.textContent?.trim();

    it('寫上次什麼時候聯絡；讀到「沒聯絡過」才說還沒，沒帶就不寫', () => {
      expect(line(mount({ lastContactAt: '2026-10-04T10:00:00Z' }).el)).toBe('上次聯絡：6 天前');
      TestBed.resetTestingModule();
      expect(line(mount({ lastContactAt: null }).el)).toBe('還沒聯絡過');
      TestBed.resetTestingModule();
      expect(line(mount({}).el)).toBe('');
    });

    it('已繳清、多退不放〔聯絡家長〕（沒有欠款可講）；部分繳照放', () => {
      const has = (over: Partial<Invoice>) => {
        TestBed.resetTestingModule();
        return mount(over).item('聯絡家長') !== undefined;
      };
      expect(has({ status: 'paid', netPaid: 4500 })).toBe(false);
      expect(has({ status: 'overrefunded', netPaid: -500 })).toBe(false);
      expect(has({ status: 'partial', netPaid: 1000 })).toBe(true);
    });

    it('開的是這位學生的小視窗；記下已聯絡後這行跟著換、也通知列表', () => {
      const { fixture, el, item, open } = mount({ lastContactAt: null });
      const outer = vi.fn();
      TestBed.inject(DynamicDialogConfig).data.onContacted = outer;
      item('聯絡家長')!.click();
      const data = (open.mock.calls[0][1] as { data: ContactParentDialogData }).data;
      expect(open.mock.calls[0][0]).toBe(ContactParentDialogComponent);
      expect(data).toEqual(
        expect.objectContaining({ studentId: 'stu-1', studentName: '王小明', fromDetail: true }),
      );
      data.onContacted!('stu-1', '2026-10-10T09:05:00.000Z');
      fixture.detectChanges();
      expect(line(el)).toBe('上次聯絡：今天');
      expect(outer).toHaveBeenCalledWith('stu-1', '2026-10-10T09:05:00.000Z');
    });

    it('小視窗關掉回到詳情；從小視窗去改匯款資訊就連詳情一起關', () => {
      const { item, onClose, closeRef } = mount();
      item('聯絡家長')!.click();
      onClose.next(undefined);
      expect(closeRef).not.toHaveBeenCalled();
      item('聯絡家長')!.click();
      onClose.next('leave');
      expect(closeRef).toHaveBeenCalledWith(undefined);
    });
  });

  it('沒有 manage_finance：沒有作廢帳單鈕', () => {
    const { foot } = mount({}, false);
    expect(foot()).toEqual(['關閉', '記錄收款']);
  });

  it('按「作廢帳單」開確認對話框（不直接作廢）', () => {
    const { el, item, open, voidInvoice } = mount();
    item('作廢帳單')!.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0][1]).toEqual(
      expect.objectContaining({ data: expect.objectContaining({ invoice: expect.anything() }) }),
    );
    expect(voidInvoice).not.toHaveBeenCalled();
    expect(el.querySelector('#invoice-void-reason')).toBeNull();
  });

  it('作廢對話框帶回新帳單：詳情換成已作廢、跳 toast、關詳情時要整頁重讀', () => {
    const { fixture, el, foot, item, onClose, closeRef } = mount();
    const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
    item('作廢帳單')!.click();
    onClose.next({ data: { ...invoice, status: 'void' }, reopened: null, choice: null });
    fixture.detectChanges();
    expect(foot()).toEqual(['關閉']);
    expect(item('作廢帳單')).toBeUndefined();
    expect(el.textContent).toContain('這張帳單已作廢');
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({ severity: 'success', summary: '帳單已作廢' }),
    );
    [...el.querySelectorAll<HTMLButtonElement>('.form-dialog__footer button')][0].click();
    expect(closeRef).toHaveBeenCalledWith(expect.objectContaining({ status: 'void' }));
  });

  it('作廢並重開：詳情換成新的那張，可以直接收款（#3296）', () => {
    const { fixture, foot, item, onClose, closeRef, el } = mount();
    const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
    item('作廢帳單')!.click();
    onClose.next({
      data: { ...invoice, status: 'void' },
      reopened: { ...invoice, id: 'inv-new', status: 'unpaid', total: 2500 },
      choice: 'reopen',
    });
    fixture.detectChanges();
    expect(foot()).toEqual(['作廢帳單', '關閉', '記錄收款']);
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: '已作廢並重開一張',
        detail: '新帳單 2,500 元，請跟家長說一聲',
      }),
    );
    [...el.querySelectorAll<HTMLButtonElement>('.form-dialog__footer button')]
      .find((b) => b.textContent!.includes('關閉'))!
      .click();
    expect(closeRef).toHaveBeenCalledWith(expect.objectContaining({ id: 'inv-new' }));
  });

  it('作廢對話框取消（沒帶回帳單）：詳情不變、沒有 toast、關詳情不重讀', () => {
    const { fixture, foot, item, onClose, closeRef } = mount();
    const toast = vi.spyOn(TestBed.inject(MessageService), 'add');
    item('作廢帳單')!.click();
    onClose.next(undefined);
    fixture.detectChanges();
    expect(foot()).toEqual(['作廢帳單', '關閉', '記錄收款']);
    expect(toast).not.toHaveBeenCalled();
    item('關閉')!.click();
    expect(closeRef).toHaveBeenCalledWith(undefined);
  });
});

describe('R5-7 家長回報已轉帳', () => {
  const REPORT = {
    id: 'rep-1',
    last5: '12345',
    amount: 4500,
    note: null,
    reportedAt: '2026-10-09T02:00:00Z',
  };

  function mount() {
    ref.close.mockReset();
    const dismissReport = vi.fn(() => of(undefined));
    const open = vi.fn(() => ({ onClose: of(undefined) }));
    TestBed.configureTestingModule({
      imports: [InvoiceDetailDialogComponent],
      providers: [
        MessageService,
        {
          provide: InvoicesService,
          useValue: {
            get: () => of({ data: { ...invoice, parentReport: REPORT } }),
            dismissReport,
          },
        },
        { provide: DialogService, useValue: { open } },
        { provide: DynamicDialogRef, useValue: ref },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { invoice: { ...invoice, parentReport: REPORT } } },
        },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-10') } },
      ],
    });
    const fixture = TestBed.createComponent(InvoiceDetailDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const click = (label: string) => {
      [...el.querySelectorAll('[data-testid="parent-report-block"] button')]
        .find((b) => b.textContent?.trim() === label)!
        .dispatchEvent(new MouseEvent('click'));
      fixture.detectChanges();
    };
    return { el, click, dismissReport, open, fixture };
  }

  it('寫家長回報，「收款」開收款對話框（那邊帶入）', () => {
    const { el, click, open } = mount();
    expect(el.querySelector('[data-testid="parent-report-text"]')?.textContent?.trim()).toBe(
      '家長 10/9 回報已轉帳 4,500 元 · 末五碼 12345',
    );
    click('收款');
    expect(open).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ header: '記錄收款' }),
    );
  });

  it('沒收到 → 確定：塊消失、關窗時帶回帳單讓列表重讀', () => {
    const { el, click, dismissReport } = mount();
    click('沒收到');
    click('確定沒收到');
    expect(dismissReport).toHaveBeenCalledWith('inv-1', 'rep-1');
    expect(el.querySelector('[data-testid="parent-report-block"]')).toBeNull();
    [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === '關閉')?.click();
    expect(ref.close).toHaveBeenCalledWith(expect.objectContaining({ parentReport: null }));
  });
});

// 擁有者 12-08：帳單有餐費明細時，收費單在明細下附整月訂餐表；沒餐費明細不讀也不畫
describe('InvoiceDetailDialog 收費單的訂餐表', () => {
  const mealItem = {
    id: 'it-meal',
    type: 'meal',
    enrollmentId: null,
    amount: 135,
    billingPeriodId: null,
    periodMonth: '2026-11-01',
    note: null,
  };
  function mount(items: unknown[], mealRecords: ReturnType<typeof vi.fn>) {
    const inv = { ...invoice, items } as Invoice;
    const add = vi.fn();
    TestBed.configureTestingModule({
      imports: [InvoiceDetailDialogComponent],
      providers: [
        { provide: MessageService, useValue: { add } },
        {
          provide: InvoicesService,
          useValue: { get: vi.fn(() => of({ data: { ...invoice, items } })), mealRecords },
        },
        { provide: DialogService, useValue: { open: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        { provide: DynamicDialogConfig, useValue: { data: { invoice: inv } } },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-10') } },
      ],
    });
    const fixture = TestBed.createComponent(InvoiceDetailDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const printMenu = () => el.querySelector<HTMLButtonElement>('button[aria-label="列印收費單"]')!;
    return { fixture, el, add, printMenu };
  }
  const captureWindow = () => {
    const docs: Document[] = [];
    const open = vi.spyOn(window, 'open').mockImplementation(() => {
      const document = window.document.implementation.createHTMLDocument('');
      docs.push(document);
      return { document, setTimeout: () => 0 } as unknown as Window;
    });
    return { docs, open };
  };

  it('有餐費明細：讀這張的訂餐表，印出來的收費單附日期（週幾）、單價、小計、份數與合計', () => {
    const mealRecords = vi.fn(() =>
      of({
        data: [
          { date: '2026-11-20', unitPrice: 65 },
          { date: '2026-11-03', unitPrice: 70 },
        ],
      }),
    );
    const { printMenu } = mount([mealItem], mealRecords);
    expect(mealRecords).toHaveBeenCalledWith('inv-1');
    const { docs, open } = captureWindow();
    printMenu().click();
    const sheet = docs[0]!.querySelector('[data-testid="print-meal-sheet"]')!;
    expect(
      [...sheet.querySelectorAll('tbody tr')].map((tr) =>
        [...tr.querySelectorAll('td')].map((td) => td.textContent!.trim()),
      ),
    ).toEqual([
      ['11/3（二）', '70', '70'],
      ['11/20（五）', '65', '65'],
    ]);
    expect(docs[0]!.body.textContent).toContain('共 2 份 · 合計 135 元');
    open.mockRestore();
  });

  it('沒有餐費明細：不讀、收費單沒有訂餐表', () => {
    const mealRecords = vi.fn();
    const { printMenu } = mount(
      [{ ...mealItem, id: 'it-t', type: 'tuition', amount: 3000 }],
      mealRecords,
    );
    expect(mealRecords).not.toHaveBeenCalled();
    const { docs, open } = captureWindow();
    printMenu().click();
    expect(docs[0]!.body.textContent).not.toContain('訂餐表');
    open.mockRestore();
  });

  it('讀不到：收費單寫一行沒附上（不悄悄少印）', () => {
    const { printMenu } = mount(
      [mealItem],
      vi.fn(() => throwError(() => new Error('x'))),
    );
    const { docs, open } = captureWindow();
    printMenu().click();
    expect(docs[0]!.querySelector('[data-testid="print-meal-sheet"]')).toBeNull();
    expect(docs[0]!.body.textContent).toContain('訂餐表讀不到，這張收費單沒有附上');
    open.mockRestore();
  });

  it('還在讀：不開列印視窗，提示稍候再印', () => {
    const { printMenu, add } = mount(
      [mealItem],
      vi.fn(() => NEVER),
    );
    const { open } = captureWindow();
    printMenu().click();
    expect(open).not.toHaveBeenCalled();
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '訂餐表還在讀取' }));
    open.mockRestore();
  });
});

// 擁有者 12-08：明細表與收費單的類型欄，調整依正負寫「折扣」／「補收」，雜項寫「雜項」
describe('InvoiceDetailDialog 明細類型的字', () => {
  it('折扣／補收／雜項（畫面明細與收費單同一個字）', () => {
    const items = [
      {
        id: 'i1',
        type: 'misc',
        enrollmentId: null,
        amount: 800,
        billingPeriodId: null,
        periodMonth: null,
        note: '教材',
      },
      {
        id: 'i2',
        type: 'adjustment',
        enrollmentId: null,
        amount: -300,
        billingPeriodId: null,
        periodMonth: null,
        note: null,
      },
      {
        id: 'i3',
        type: 'adjustment',
        enrollmentId: null,
        amount: 50,
        billingPeriodId: null,
        periodMonth: null,
        note: null,
      },
    ];
    TestBed.configureTestingModule({
      imports: [InvoiceDetailDialogComponent],
      providers: [
        MessageService,
        { provide: InvoicesService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: DynamicDialogRef, useValue: ref },
        { provide: DynamicDialogConfig, useValue: { data: { invoice: { ...invoice, items } } } },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-10') } },
      ],
    });
    const fixture = TestBed.createComponent(InvoiceDetailDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const cells = [...el.querySelectorAll('[appRtColCell="type"]')].map((td) =>
      td.textContent?.trim(),
    );
    expect(cells).toEqual(['雜項', '折扣', '補收']);
    const printed = [...el.querySelectorAll('.print-doc__table tbody tr td:first-child')].map(
      (td) => td.textContent?.trim(),
    );
    expect(printed).toEqual(['雜項', '折扣', '補收']);
  });
});

// #3696：負號跟學生檔案、家長端同一個「−」，不是鍵盤的「-」
describe('InvoiceDetailDialog 的負數金額', () => {
  const item = {
    id: 'i1',
    type: 'misc',
    enrollmentId: null,
    amount: 3600,
    billingPeriodId: null,
    periodMonth: null,
    note: null,
  };
  const items = [item, { ...item, id: 'i2', type: 'adjustment', amount: -3600 }];

  function mount(over: object) {
    TestBed.configureTestingModule({
      imports: [InvoiceDetailDialogComponent],
      providers: [
        MessageService,
        { provide: InvoicesService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: DynamicDialogRef, useValue: ref },
        { provide: DynamicDialogConfig, useValue: { data: { invoice: { ...invoice, ...over } } } },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-10') } },
      ],
    });
    const fixture = TestBed.createComponent(InvoiceDetailDialogComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }
  const texts = (el: HTMLElement, selector: string) =>
    [...el.querySelectorAll(selector)].map((n) => n.textContent!.replace(/\s+/g, ' ').trim());

  it('畫面明細', () => {
    expect(texts(mount({ items }), 'td[appRtColCell="amount"]')).toEqual(['3,600', '−3,600']);
  });

  it('列印的收費單', () => {
    expect(texts(mount({ items }), '.print-doc__table tbody .print-doc__amount')).toEqual([
      '3,600',
      '−3,600',
    ]);
  });

  // 收費單是給家長看的：溢繳印「尚欠 −300」會被讀成欠錢，字跟畫面一樣
  it('多退：畫面與列印都寫「多退」，已收是負數', () => {
    const el = mount({ status: 'overrefunded', netPaid: -1500 });
    expect(texts(el, 'dl > div')).toEqual(expect.arrayContaining(['已收 −1,500', '多退 1,500']));
    expect(texts(el, '.print-doc__total')).toContain('已收 −1,500 元 · 多退 1,500 元');
  });

  it('溢繳：畫面與列印都寫「溢繳」', () => {
    const el = mount({ status: 'paid', netPaid: 6000 });
    expect(texts(el, 'dl > div')).toEqual(expect.arrayContaining(['已收 6,000', '溢繳 1,500']));
    expect(texts(el, '.print-doc__total')).toContain('已收 6,000 元 · 溢繳 1,500 元');
  });

  it('還沒繳完：列印照舊寫「尚欠」', () => {
    const el = mount({ status: 'partial', netPaid: 1000 });
    expect(texts(el, '.print-doc__total')).toContain('已收 1,000 元 · 尚欠 3,500 元');
  });
});

// #3469：0 元單。免收的原因寫在明細備註，是給行政看的；紙本印給家長，不能出現
describe('InvoiceDetailDialog 0 元單（#3469）', () => {
  const REASON = '老師的孩子免收';
  function mount(over: Partial<Invoice>) {
    TestBed.configureTestingModule({
      imports: [InvoiceDetailDialogComponent],
      providers: [
        MessageService,
        // 有餐費明細會去讀訂餐表；這裡只看紙本的字，讓它一直在讀
        { provide: InvoicesService, useValue: { mealRecords: vi.fn(() => NEVER) } },
        { provide: DialogService, useValue: {} },
        { provide: DynamicDialogRef, useValue: ref },
        { provide: DynamicDialogConfig, useValue: { data: { invoice: { ...invoice, ...over } } } },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-10') } },
      ],
    });
    const fixture = TestBed.createComponent(InvoiceDetailDialogComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const printArea = el.querySelector('.print-doc')!;
    return { el, printArea, print: (printArea.textContent ?? '').replace(/\s+/g, ' ') };
  }
  const tuition = {
    id: 't',
    type: 'tuition',
    enrollmentId: 'e1',
    amount: 0,
    billingPeriodId: null,
    periodMonth: '2026-10-01',
    note: REASON,
    className: '國二英文班',
  };
  const free = {
    status: 'paid',
    total: 0,
    netPaid: 0,
    payments: [],
    items: [tuition],
  } as unknown as Partial<Invoice>;

  it('7 不用繳的紙本：免收原因的字不出現在列印區；不印「請於期限前繳回」與期限；合計寫不用繳；學費列寫不收學費', () => {
    const { print } = mount(free);
    expect(print).not.toContain(REASON);
    expect(print).not.toContain('請於期限前繳回');
    expect(print).not.toContain('繳費期限');
    expect(print).not.toContain('2026-10-15');
    expect(print).toContain('應繳合計 不用繳');
    expect(print).toContain('國二英文班 · 10 月');
    expect(print).toContain('不收學費');
  });

  it('不用繳的紙本：標題「收費明細」，沒有家長簽名與繳回日期', () => {
    const { printArea, print } = mount(free);
    expect(printArea.querySelector('h1')!.textContent!.trim()).toBe('收費明細');
    expect(print).not.toContain('繳費通知單');
    expect(print).not.toContain('家長簽名');
    expect(print).not.toContain('繳回日期');
  });

  it('要繳的單：紙本標題「繳費通知單」與家長簽名、繳回日期那行都還在', () => {
    const { printArea, print } = mount({
      status: 'unpaid',
      total: 3000,
      netPaid: 0,
      payments: [],
      items: [{ ...tuition, amount: 3000, note: null }],
    } as unknown as Partial<Invoice>);
    expect(printArea.querySelector('h1')!.textContent!.trim()).toBe('繳費通知單');
    expect(print).toContain('家長簽名');
    expect(print).toContain('繳回日期');
  });

  it('畫面上：狀態「不用繳」、學費列「不收學費」，備註照顯示（只有紙本不印）', () => {
    const { el } = mount(free);
    expect(
      el.querySelector('[data-part="dialog-context"] app-status-dot')!.textContent!.trim(),
    ).toBe('不用繳');
    expect(el.querySelector('[appRtColCell="amount"]')!.textContent!.trim()).toBe('不收學費');
    expect(el.querySelector('[appRtColCell="note"]')!.textContent).toContain(REASON);
  });

  it('學費 0＋餐費 800（待繳）：紙本照印期限與繳回那句，學費列不收學費、不印原因，合計 800', () => {
    const meal = { ...tuition, id: 'm', type: 'meal', amount: 800, note: null, className: null };
    const { print } = mount({
      status: 'unpaid',
      total: 800,
      netPaid: 0,
      payments: [],
      items: [tuition, meal],
    } as unknown as Partial<Invoice>);
    expect(print).toContain('請於期限前繳回');
    expect(print).toContain('2026-10-15');
    expect(print).toContain('不收學費');
    expect(print).not.toContain(REASON);
    expect(print).toContain('應繳合計 800 元');
  });

  it('收 3,000 退 3,000 減到 0（有收退款）：狀態仍是已繳清，紙本照印期限', () => {
    const pays = [
      {
        id: 'p',
        kind: 'payment',
        amount: 3000,
        method: 'cash',
        paidAt: '2026-10-02',
        note: null,
        receiptNo: 1,
      },
      {
        id: 'r',
        kind: 'refund',
        amount: 3000,
        method: 'cash',
        paidAt: '2026-10-03',
        note: null,
        receiptNo: null,
      },
    ];
    const { el, print } = mount({ ...free, payments: pays } as unknown as Partial<Invoice>);
    expect(
      el.querySelector('[data-part="dialog-context"] app-status-dot')!.textContent!.trim(),
    ).toBe('已繳清');
    expect(print).toContain('請於期限前繳回');
  });
});
