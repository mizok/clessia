import { ApplicationRef, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError, type Observable } from 'rxjs';

import { AuthService } from '@core/auth.service';
import { ContactLogsService } from '@core/contact-logs.service';
import { InvoicesService, type Invoice } from '@core/invoices.service';
import { SystemClockService } from '@core/system-clock.service';
import { ContactParentDialogComponent } from './contact-parent-dialog.component';

const due = (id: string, month: number, amount: number, over: Partial<Invoice> = {}): Invoice => ({
  id,
  orgId: 'org-1',
  campusId: 'c1',
  campusName: '總校',
  studentId: 'stu-1',
  invoiceNo: null,
  studentName: '王小明',
  studentGrade: null,
  issuedAt: `2026-0${month}-01`,
  dueDate: `2026-0${month}-15`,
  note: null,
  status: 'unpaid',
  total: amount,
  netPaid: 0,
  voidedAt: null,
  voidedBy: null,
  voidReason: null,
  items: [
    { type: 'tuition', amount, periodMonth: `2026-0${month}-01`, note: null },
  ] as unknown as Invoice['items'],
  payments: [],
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  lastContactAt: null,
  parentReport: null,
  ...over,
});
const REPORT = {
  id: 'rep-1',
  last5: '12345',
  amount: 4800,
  note: null,
  reportedAt: '2026-10-09T02:00:00Z',
};
const PARENTS = [
  { id: 'p1', name: '王媽媽', relation: '母', phone: '0912-345-678', email: null, isPrimary: true },
  {
    id: 'p2',
    name: '王爸爸',
    relation: '父',
    phone: null,
    email: 'dad@example.com',
    isPrimary: false,
  },
];
const AUG = due('aug', 8, 4800);
const SEP = due('sep', 9, 9600);

describe('ContactParentDialog（#3596）', () => {
  const list = vi.fn();
  const create = vi.fn();
  const close = vi.fn();

  function mount(
    dues: Invoice[],
    opts: {
      data?: Record<string, unknown>;
      parents?: typeof PARENTS;
      info?: (id: string) => string | null;
      canManage?: boolean;
      failing?: boolean;
    } = {},
  ) {
    TestBed.resetTestingModule();
    list.mockReset().mockReturnValue(of({ data: dues, meta: {} }));
    create.mockReset();
    close.mockReset();
    const info = opts.info ?? (() => '帳戶 012');
    const ok = (id: string): Observable<unknown> => {
      const text = info(id);
      return of({
        data: {
          ...dues.find((d) => d.id === id)!,
          parents: opts.parents ?? PARENTS,
          paymentInfo: text ? [{ campusName: null, text }] : [],
        },
      });
    };
    const get = vi.fn(opts.failing ? () => throwError(() => new Error('boom')) : ok);
    TestBed.configureTestingModule({
      imports: [ContactParentDialogComponent],
      providers: [
        MessageService,
        provideRouter([]),
        {
          provide: AuthService,
          useValue: {
            activeRole: signal('admin'),
            hasPermission: (p: string) => p === 'manage_finance' && (opts.canManage ?? true),
          },
        },
        { provide: InvoicesService, useValue: { list, get } },
        { provide: ContactLogsService, useValue: { create } },
        { provide: DynamicDialogRef, useValue: { close } },
        {
          provide: DynamicDialogConfig,
          useValue: { data: { studentId: 'stu-1', studentName: '王小明', ...opts.data } },
        },
        { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-10') } },
      ],
    });
    const fixture = TestBed.createComponent(ContactParentDialogComponent);
    const el = fixture.nativeElement as HTMLElement;
    const settle = async () => {
      fixture.detectChanges();
      await TestBed.inject(ApplicationRef).whenStable();
      fixture.detectChanges();
    };
    const q = (id: string) => el.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    return {
      el,
      get,
      ok,
      settle,
      q,
      text: (id: string) => q(id)?.textContent?.replace(/\s+/g, ' ').trim(),
      body: () => q('sms-body') as HTMLTextAreaElement | null,
      main: () => q('contact-main')!,
      rows: () => [...el.querySelectorAll('[data-testid="contact-due"]')],
    };
  }
  const press = (e: Element) => e.dispatchEvent(new MouseEvent('click', { cancelable: true }));

  it('自己查這位學生全部沒繳的；兩張：期限早的在前，寫總數，簡訊逐張寫金額與期限', async () => {
    const m = mount([SEP, AUG]);
    await m.settle();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ studentId: 'stu-1', outstanding: true }),
    );
    expect(m.text('contact-dues')).toBe('2 張帳單還沒繳NT$ 14,400');
    expect(m.rows().map((r) => r.textContent!.replace(/\s+/g, ''))).toEqual([
      '8月學費逾期56天（期限8/15）4,800',
      '9月學費逾期25天（期限9/15）9,600',
    ]);
    expect(m.body()!.value).toBe(
      '王小明 家長您好：目前有 2 張帳單還沒繳，共 NT$14,400：8 月學費 4,800（期限 8/15）、9 月學費 9,600（期限 9/15）。\n匯款資訊：帳戶 012',
    );
  });

  it('付過一部分的只算還欠的，清單也寫已收多少；沒有欠款的不列', async () => {
    const m = mount([{ ...AUG, status: 'partial', netPaid: 1800 }, due('zero', 9, 0)]);
    await m.settle();
    expect(m.text('contact-dues')).toBe(
      '還沒繳 NT$ 3,000 8 月學費 逾期 56 天（期限 8/15） 已收 1,800 / 4,800',
    );
    expect(m.body()!.value).toContain('本期帳單尚有 NT$3,000 未繳，繳費期限 8/15');
  });

  it('家長回報已轉帳的那張標出來；簡訊、Email 主旨的張數與總數都不含它', async () => {
    const m = mount([{ ...AUG, parentReport: REPORT }, SEP]);
    await m.settle();
    expect(m.text('due-reported')).toBe(
      '家長回報已轉帳 10/9 · 4,800 元 · 末五碼 12345，簡訊不催這張',
    );
    expect(m.body()!.value).toContain('本期帳單尚有 NT$9,600 未繳');
    expect(m.body()!.value).not.toContain('4,800');
    // 只比主旨：內文也有同一句
    const mail = new URL(m.el.querySelector('a[href^="mailto:"]')!.getAttribute('href')!);
    expect(mail.searchParams.get('subject')).toBe('【繳費提醒】王小明 尚有 NT$9,600 未繳');
  });

  it('全部都回報過：沒有簡訊框、傳簡訊與 Email，叫人先確認；電話與記下已聯絡還在', async () => {
    const m = mount([{ ...AUG, parentReport: REPORT }]);
    await m.settle();
    expect(m.body()).toBeNull();
    expect(m.text('all-reported')).toContain('家長回報已轉帳，請先確認');
    expect(m.el.querySelector('a[href^="sms:"], a[href^="mailto:"]')).toBeNull();
    expect(m.el.querySelector('a[href^="tel:"]')).not.toBeNull();
    expect(m.main().textContent).toContain('記下已聯絡');
  });

  describe('要催的帳單分屬兩間分校（#3644 二讀）', () => {
    const other = { ...SEP, campusId: 'c2', campusName: '二校' };
    const head = '王小明 家長您好：目前有 2 張帳單還沒繳，共 NT$14,400：';
    const marked = '總校 8 月學費 4,800（期限 8/15）、二校 9 月學費 9,600（期限 9/15）。';

    it('一間有帳戶、一間沒填：逐張寫分校，沒填的那間寫「請洽櫃檯」', async () => {
      const m = mount([AUG, other], { info: (id) => (id === 'aug' ? 'A 帳戶' : null) });
      await m.settle();
      expect(m.body()!.value).toBe(`${head}${marked}\n匯款資訊：\n總校：A 帳戶\n二校：請洽櫃檯`);
    });

    it('兩間帳戶不同：逐張寫分校，兩個帳戶都標分校', async () => {
      const m = mount([AUG, other], { info: (id) => (id === 'aug' ? 'A 帳戶' : 'B 帳戶') });
      await m.settle();
      expect(m.body()!.value).toBe(`${head}${marked}\n匯款資訊：\n總校：A 帳戶\n二校：B 帳戶`);
    });

    it('兩間帳戶一樣：只寫一次，都不標分校；兩間都沒填就不寫匯款資訊', async () => {
      const plain = '8 月學費 4,800（期限 8/15）、9 月學費 9,600（期限 9/15）。';
      let m = mount([AUG, other]);
      await m.settle();
      expect(m.body()!.value).toBe(`${head}${plain}\n匯款資訊：帳戶 012`);
      m = mount([AUG, other], { info: () => null });
      await m.settle();
      expect(m.body()!.value).toBe(`${head}${plain}`);
    });
  });

  it('匯款資訊每間分校只讀一張', async () => {
    const other = { ...SEP, campusId: 'c2', campusName: '二校' };
    let m: ReturnType<typeof mount>;
    // 回報過的那張在別校：簡訊沒催它，也不帶那間的帳戶
    m = mount([{ ...AUG, parentReport: REPORT }, other], {
      info: (id) => (id === 'aug' ? 'A 帳戶' : 'B 帳戶'),
    });
    await m.settle();
    expect(m.body()!.value).toMatch(/\n匯款資訊：B 帳戶$/);
    // 同一間分校的兩張只讀一次
    m = mount([AUG, SEP]);
    expect(m.get).toHaveBeenCalledTimes(1);
  });

  it('家長：撥號、傳簡訊帶框裡現在的字、Email；沒留的寫出來', async () => {
    const m = mount([AUG]);
    await m.settle();
    m.body()!.value = '改過的內文';
    m.body()!.dispatchEvent(new Event('input'));
    await m.settle();
    const [mom, dad] = [...m.el.querySelectorAll('[data-testid="parent-contact"]')];
    expect(mom.textContent).toContain('主要聯絡人');
    expect(mom.querySelector('a[href^="tel:"]')!.getAttribute('href')).toBe('tel:0912345678');
    const sms = mom.querySelector('a[href^="sms:"]')!.getAttribute('href')!;
    expect(sms).toBe(`sms:0912345678?&body=${encodeURIComponent('改過的內文')}`);
    expect(mom.textContent).toContain('沒有留 email');
    expect(dad.textContent).toContain('沒有留電話');
    expect(dad.querySelector('a[href^="mailto:"]')!.getAttribute('href')).toContain(
      encodeURIComponent('改過的內文'),
    );
    const writeText = vi.fn(() => Promise.resolve());
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    press(m.q('copy-sms-body')!);
    press(mom.querySelector('[aria-label="複製王媽媽的電話"]')!);
    vi.unstubAllGlobals();
    expect(writeText.mock.calls).toEqual([['改過的內文'], ['0912-345-678']]);
  });

  it('記下已聯絡只有一顆：撥過號記成電話；寫出時間、鈕變〔關閉〕、當下通知開窗端', async () => {
    const onContacted = vi.fn();
    const m = mount([AUG], { data: { onContacted } });
    await m.settle();
    expect(m.text('contact-status')).toBe(
      '還沒聯絡過。聯絡完按〔記下已聯絡〕留紀錄，不會通知家長。',
    );
    expect(m.el.textContent!.match(/記下已聯絡(?!〕)/g)).toHaveLength(1);
    create.mockReturnValue(of({ data: { createdAt: '2026-10-10T09:05:00.000Z' } }));
    press(m.el.querySelector('a[href^="sms:"]')!);
    press(m.el.querySelector('a[href^="tel:"]')!);
    press(m.main());
    await m.settle();
    expect(create.mock.calls).toEqual([[{ studentId: 'stu-1', channel: 'phone' }]]);
    expect(m.text('contact-status')).toBe('已記下 17:05 聯絡');
    expect(onContacted).toHaveBeenCalledWith('stu-1', '2026-10-10T09:05:00.000Z');
    press(m.main());
    expect(create).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(undefined);
  });

  it('傳過簡訊記的是「其他」；記不下來就說、可以再按、不通知', async () => {
    const onContacted = vi.fn();
    const m = mount([AUG], { data: { onContacted } });
    await m.settle();
    create.mockReturnValue(throwError(() => new Error('boom')));
    press(m.el.querySelector('a[href^="sms:"]')!);
    press(m.main());
    await m.settle();
    expect(create).toHaveBeenCalledWith({ studentId: 'stu-1', channel: 'other' });
    expect(m.text('contact-status')).toBe('沒能記下這次聯絡，請再試一次。');
    expect(m.main().textContent).toContain('記下已聯絡');
    expect(onContacted).not.toHaveBeenCalled();
  });

  it('上次聯絡：寫幾天前；沒帶到就不寫，不說「還沒聯絡過」', async () => {
    let m = mount([{ ...AUG, lastContactAt: '2026-10-04T10:00:00Z' }]);
    await m.settle();
    expect(m.text('contact-status')).toMatch(/^上次聯絡：6 天前。/);
    m = mount([{ ...AUG, lastContactAt: undefined }]);
    await m.settle();
    expect(m.text('contact-status')).toBe('聯絡完按〔記下已聯絡〕留紀錄，不會通知家長。');
  });

  it('點某一張（或單張的「看帳單詳情」）把那張交回開窗端，帶著剛記下的聯絡時間', async () => {
    let m = mount([AUG, SEP]);
    await m.settle();
    expect(m.q('contact-open-detail')).toBeNull();
    create.mockReturnValue(of({ data: { createdAt: '2026-10-10T09:05:00.000Z' } }));
    press(m.main());
    press(m.rows()[1].querySelector('button')!);
    expect(close).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'sep', lastContactAt: '2026-10-10T09:05:00.000Z' }),
    );
    m = mount([AUG]);
    await m.settle();
    press(m.q('contact-open-detail')!);
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ id: 'aug' }));
  });

  it('從詳情開的：不放「看帳單詳情」，清單也不能點（關掉就回詳情）', async () => {
    let m = mount([AUG], { data: { fromDetail: true } });
    await m.settle();
    expect(m.q('contact-open-detail')).toBeNull();
    m = mount([AUG, SEP], { data: { fromDetail: true } });
    await m.settle();
    expect(m.rows().map((r) => r.querySelector('button'))).toEqual([null, null]);
  });

  it('讀不到：整塊說讀不到並可重試，不放簡訊與記下已聯絡', async () => {
    const m = mount([AUG], { failing: true });
    await m.settle();
    expect(m.el.textContent).toContain('沒有讀到這位學生的欠款與家長電話');
    expect(m.body()).toBeNull();
    expect(m.main().textContent!.trim()).toBe('關閉');
    m.get.mockImplementation(m.ok);
    press([...m.el.querySelectorAll('button')].find((b) => b.textContent!.includes('重試'))!);
    await m.settle();
    expect(m.text('contact-dues')).toContain('4,800');
  });

  it('沒有登記家長：說出來，沒有聯絡可記；沒有欠款了：說出來', async () => {
    let m = mount([AUG], { parents: [] });
    await m.settle();
    expect(m.el.textContent).toContain('這位學生還沒有登記家長');
    expect(m.main().textContent!.trim()).toBe('關閉');
    m = mount([]);
    await m.settle();
    expect(m.text('no-dues')).toBe('這位學生現在沒有還沒繳的帳單。');
    expect(m.main().textContent!.trim()).toBe('關閉');
  });

  it('匯款資訊的 i：只給改得動的人，連到分校設定、點了連底下的詳情一起關；沒填就說簡訊不會帶', async () => {
    let m = mount([AUG]);
    await m.settle();
    expect(m.q('payment-info-source')!.getAttribute('href')).toBe('/admin/settings/campuses');
    expect(m.q('payment-info-source')!.getAttribute('aria-label')).toContain('來自分校設定');
    press(m.q('payment-info-source')!);
    expect(close).toHaveBeenCalledWith('leave');
    m = mount([AUG], { info: () => null });
    await m.settle();
    expect(m.q('payment-info-source')!.getAttribute('aria-label')).toContain('簡訊不會帶');
    expect(m.body()!.value).not.toContain('匯款資訊');
    m = mount([AUG], { canManage: false });
    await m.settle();
    expect(m.q('payment-info-source')).toBeNull();
  });
});
