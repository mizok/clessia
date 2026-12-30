import { HttpErrorResponse, HttpHeaders } from '@angular/common/http';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { MessageService } from 'primeng/api';
import { vi } from 'vitest';

import { SystemClockService } from '@core/system-clock.service';
import { AppVersionService } from '@core/app-version.service';

import { ApplicationFormComponent } from './application-form.component';
import type { FormKind, FormValues, PublicCatalog } from './application-form.model';
import { PublicFormsService } from './public-forms.service';

/**
 * #1665 PR-4：公開試聽／報名表單（A6 `pub-trial.html`、`pub-enrollment.html`）。
 * API 換成替身；驗的是畫面上的字與送出去的內容。
 */

const CATALOG: PublicCatalog = {
  data: [
    {
      classId: 'c1',
      className: '國小數學 A 班',
      gradeLevels: ['P5'],
      courseId: 'co1',
      courseName: '國小數學',
      subject: '數學',
      campusName: '信義校',
      startDate: '2026-09-01',
      endDate: '2027-01-31',
      trialOpen: true,
      slots: [{ weekday: 3, startTime: '18:30', endTime: '20:00' }],
      remainingSeats: 2,
      fee: { amount: 4800, billingMode: 'monthly', sessionCount: null },
      teacherNicknames: ['大文老師'],
    },
    {
      classId: 'c2',
      className: '國小數學 B 班',
      gradeLevels: ['P5'],
      courseId: 'co1',
      courseName: '國小數學',
      subject: '數學',
      campusName: '信義校',
      startDate: null,
      endDate: null,
      // 關了試聽：試聽頁不列，報名頁照列
      trialOpen: false,
      slots: [{ weekday: 6, startTime: '09:00', endTime: '11:00' }],
      remainingSeats: 0,
      fee: null,
      teacherNicknames: [],
    },
  ],
  campuses: [
    {
      name: '信義校',
      phone: '02-2345-6789',
      address: '台北市信義區松仁路 1 號',
      businessHours: null,
    },
  ],
};

const FILLED: Partial<FormValues> = {
  parentName: '王小明',
  phone: '0912345678',
  relation: 'mother',
  studentName: '王柏翰',
  grade: 'P5',
  school: '興隆國小',
  consent: true,
};

function httpError(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new HttpErrorResponse({ status, error: body, headers: new HttpHeaders(headers) });
}

async function setup(
  kind: FormKind,
  overrides: Partial<Record<keyof PublicFormsService, ReturnType<typeof vi.fn>>> = {},
) {
  const api = {
    catalog: vi.fn().mockResolvedValue(CATALOG),
    captcha: vi.fn().mockResolvedValue({ provider: 'altcha', challenge: { parameters: {} } }),
    solveAltcha: vi.fn().mockResolvedValue('payload-1'),
    submit: vi.fn().mockResolvedValue({ id: 'app-1', waitlistClassIds: [] }),
    ...overrides,
  };
  const messages = { add: vi.fn() };
  TestBed.configureTestingModule({
    imports: [ApplicationFormComponent],
    providers: [
      provideRouter([]),
      { provide: PublicFormsService, useValue: api },
      { provide: MessageService, useValue: messages },
      { provide: SystemClockService, useValue: { todayTaipei: signal('2026-10-16') } },
    ],
  });
  const fixture = TestBed.createComponent(ApplicationFormComponent);
  fixture.componentRef.setInput('kind', kind);
  const settle = async () => {
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 0));
      fixture.detectChanges();
    }
  };
  await settle();
  const c = fixture.componentInstance as unknown as {
    values: { update(fn: (v: FormValues) => FormValues): void; (): FormValues };
    catalog: { set(v: PublicCatalog): void };
    toggleTarget(id: string, checked: boolean): void;
    submit(): Promise<void>;
    again(): void;
  };
  const fill = (extra: Partial<FormValues> = {}) =>
    c.values.update((v) => ({ ...v, ...FILLED, ...extra }));
  // 連續空白收成一格：模板換行不影響斷言
  const text = () =>
    ((fixture.nativeElement as HTMLElement).textContent ?? '').replace(/\s+/g, ' ');
  return { fixture, c, api, messages, fill, text, settle };
}

describe('ApplicationFormComponent', () => {
  // jsdom 沒有這兩個：捲到錯誤欄位、減少動態的判斷
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true }));
    Element.prototype.scrollIntoView = vi.fn();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('個資使用聲明：共用殼的 h2 是對話框的可及名稱，按 ✕ 關掉（#2290）', async () => {
    const { fixture } = await setup('trial');
    const dialog = (fixture.nativeElement as HTMLElement).querySelector('dialog')!;
    const h2 = dialog.querySelector('h2')!;
    expect(h2.textContent?.trim()).toBe('個資使用聲明');
    expect(dialog.getAttribute('aria-labelledby')).toBe(h2.id);

    dialog.setAttribute('open', '');
    dialog.close = vi.fn();
    dialog.querySelector<HTMLButtonElement>('button[aria-label="關閉"]')!.click();
    expect(dialog.close).toHaveBeenCalled();
  });

  // 擁有者 12-08：試聽選班不選課程，只列開放試聽的班；不顯示課程封面
  it('試聽：一班一列、只列開放試聽的班、帶上課期間；也有「與學生的關係」（Q1）', async () => {
    const { text, fixture } = await setup('trial');

    expect(text()).toContain('試聽申請');
    expect(text()).toContain('與學生的關係');
    expect(text()).toContain('想試聽的班');
    expect(text()).toContain('國小數學 A 班');
    expect(text()).not.toContain('國小數學 B 班');
    expect(text()).toContain('上課期間 9/1–1/31');
    expect(
      (fixture.nativeElement as HTMLElement).querySelectorAll('input[type=checkbox]').length,
    ).toBe(
      2, // 一個班＋同意
    );
    // 試聽不寫學費與名額
    expect(text()).not.toContain('剩 2 位');
  });

  // #2924 第五輪 U2：互跳的連結帶 #form，手機點了直接是那頁的表單面
  it('試聽表單的「填報名表」、報名表單的「試聽申請表單」都帶 #form', async () => {
    const trial = await setup('trial');
    const link = (label: string) =>
      [...(trial.fixture.nativeElement as HTMLElement).querySelectorAll('a')].find((a) =>
        a.textContent?.includes(label),
      )!;
    expect(link('填報名表').getAttribute('href')).toBe('/enrollment#form');
    TestBed.resetTestingModule();
    const enroll = await setup('enrollment');
    const a = [...(enroll.fixture.nativeElement as HTMLElement).querySelectorAll('a')].find((x) =>
      x.textContent?.includes('試聽申請表單'),
    )!;
    expect(a.getAttribute('href')).toBe('/trial#form');
  });

  // 審核 U7：互跳連結要帶 publicForm state，返回列才會 location.back() 回到剛剛那張表單
  it('點試聽表單的「填報名表」：導航帶 publicForm state（返回回到原表單）', async () => {
    const { fixture } = await setup('trial');
    const nav = vi.spyOn(TestBed.inject(Router), 'navigateByUrl').mockResolvedValue(true);
    [...(fixture.nativeElement as HTMLElement).querySelectorAll('a')]
      .find((a) => a.textContent?.includes('填報名表'))!
      .click();
    expect(nav).toHaveBeenCalledTimes(1);
    expect(String(nav.mock.calls[0]![0])).toBe('/enrollment#form');
    expect(nav.mock.calls[0]![1]).toMatchObject({ state: { publicForm: true } });
  });

  it('不顯示課程封面（擁有者 12-08，試聽與報名都是）', async () => {
    for (const kind of ['trial', 'enrollment'] as const) {
      TestBed.resetTestingModule();
      const { fixture } = await setup(kind);
      expect((fixture.nativeElement as HTMLElement).querySelector('label img')).toBeNull();
    }
  });

  // 擁有者 12-08：每次打開重抓（拿掉整次造訪只抓一次的快取），錯誤重試也重抓
  it('目錄每次載入都打 API；讀失敗按重試再打一次', async () => {
    const catalog = vi.fn().mockRejectedValueOnce(httpError(500, {})).mockResolvedValue(CATALOG);
    const { fixture, settle, text } = await setup('enrollment', { catalog });
    expect(catalog).toHaveBeenCalledTimes(1);
    (fixture.componentInstance as unknown as { reload(): void }).reload();
    await settle();
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(text()).toContain('國小數學 A 班');
  });

  // 擁有者 12-08：目錄載入中班清單畫 skeleton 列，讀到換成清單；表單其他欄位先出來
  it('載入中：班清單是 skeleton、表單欄位已在；目錄到了 skeleton 消失換成清單', async () => {
    let arrive!: (c: PublicCatalog) => void;
    const catalog = vi.fn(() => new Promise<PublicCatalog>((r) => (arrive = r)));
    const { fixture, settle, text } = await setup('trial', { catalog });
    const skeleton = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="catalog-skeleton"]');
    expect(skeleton()).not.toBeNull();
    expect(skeleton()!.children.length).toBeGreaterThanOrEqual(5);
    expect(text()).toContain('學生姓名');
    expect(text()).not.toContain('目前沒有開放試聽的班');
    arrive(CATALOG);
    await settle();
    expect(skeleton()).toBeNull();
    expect(text()).toContain('國小數學 A 班');
  });

  it('「再幫另一個孩子申請」：重抓目錄，抓的時候也是 skeleton', async () => {
    const { c, api, fill, settle, fixture } = await setup('trial');
    fill();
    c.toggleTarget('c1', true);
    await c.submit();
    await settle();
    let arrive!: (v: PublicCatalog) => void;
    api.catalog.mockReturnValue(new Promise<PublicCatalog>((r) => (arrive = r)));
    c.again();
    await settle();
    const skeleton = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid="catalog-skeleton"]');
    expect(api.catalog).toHaveBeenCalledTimes(2);
    expect(skeleton()).not.toBeNull();
    arrive(CATALOG);
    await settle();
    expect(skeleton()).toBeNull();
  });

  it('報名：每班一列；老師暱稱有才寫；額滿寫「已額滿 · 勾選即登記候補」', async () => {
    const { text } = await setup('enrollment');

    expect(text()).toContain('週三 18:30–20:00 · 大文老師');
    expect(text()).toContain('剩 2 位');
    expect(text()).toContain('4,800 元／月');
    expect(text()).toContain('已額滿 · 勾選即登記候補');
    expect(text()).toContain('上課期間 9/1–1/31 · 剩 2 位');
  });

  it('選了年級，適合的班標「適合小五」', async () => {
    const { c, settle, text } = await setup('trial');
    expect(text()).not.toContain('適合小五');
    c.values.update((v) => ({ ...v, grade: 'P5' }));
    await settle();
    expect(text()).toContain('適合小五');
  });

  // #2924 U3：選了年級，別的年級的班收起來，按「看其他年級的班」全列
  it('報名選了別的年級（沒有適合的班）全列；有適合的就收起別年級、按鈕全列', async () => {
    const { c, settle, text, fixture } = await setup('enrollment');
    c.values.update((v) => ({ ...v, grade: 'J3' }));
    await settle();
    expect(text()).toContain('國小數學 A 班');
    expect(fixture.nativeElement.querySelector('[data-testid="show-all-grades"]')).toBeNull();

    c.catalog.set({
      ...CATALOG,
      data: [
        ...CATALOG.data,
        { ...CATALOG.data[0], classId: 'c3', className: '國三數學', gradeLevels: ['J3'] },
      ],
    });
    await settle();
    expect(text()).toContain('國三數學');
    expect(text()).not.toContain('國小數學 A 班');
    const more = fixture.nativeElement.querySelector(
      '[data-testid="show-all-grades"]',
    ) as HTMLButtonElement;
    expect(more.textContent?.trim()).toBe('看其他年級的班（2 班）');
    more.click();
    await settle();
    expect(text()).toContain('國小數學 A 班');
  });

  it('空表單按送出：不送、按鈕旁寫「還沒填好：…」、逐欄標錯（送出鈕不停用）', async () => {
    const { c, api, settle, text, fixture } = await setup('trial');
    const button = (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>(
      'button[type=submit]',
    )!;
    expect(button.disabled).toBe(false);

    await c.submit();
    await settle();

    expect(api.submit).not.toHaveBeenCalled();
    expect(text()).toContain('還沒填好：家長姓名、Email 或電話、與學生的關係');
    expect(text()).toContain('至少選一個想試聽的班');
    expect(
      (fixture.nativeElement as HTMLElement).querySelectorAll('[data-invalid="true"]').length,
    ).toBeGreaterThan(3);
  });

  it('送出被擋：捲到第一個錯的那一格，游標進它的輸入框；補好再送就到下一格（#3566）', async () => {
    const { c, settle, fixture } = await setup('trial');
    const scroll = vi.mocked(Element.prototype.scrollIntoView);
    const firstBad = () =>
      (fixture.nativeElement as HTMLElement).querySelector('[data-invalid="true"]')!;
    const press = async () => {
      scroll.mockClear();
      await c.submit();
      await settle();
      await new Promise((r) => requestAnimationFrame(r));
    };

    await press();
    expect(scroll.mock.contexts).toEqual([firstBad()]);
    expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
    expect(firstBad().querySelector('input')).toBe(document.activeElement);
    const first = firstBad();

    c.values.update((v) => ({ ...v, parentName: '王大明' }));
    await press();
    expect(firstBad()).not.toBe(first);
    expect(scroll.mock.contexts).toEqual([firstBad()]);
    expect(firstBad().querySelector('input')).toBe(document.activeElement);
  });

  it('#2677 結果畫面：分校填了營業時間 → 電話下面寫一行；沒填 → 沒有那一行', async () => {
    const withHours = {
      ...CATALOG,
      campuses: [{ ...CATALOG.campuses[0], businessHours: '週一至週五 14:00–21:00' }],
    };
    const first = await setup('trial', { catalog: vi.fn().mockResolvedValue(withHours) });
    first.fill({ preferredTimes: '週六下午' });
    first.c.toggleTarget('c1', true);
    await first.c.submit();
    await first.settle();
    expect(first.text()).toContain('週一至週五 14:00–21:00');
    expect(
      (first.fixture.nativeElement as HTMLElement)
        .querySelector('[data-testid="campus-hours"]')
        ?.textContent?.trim(),
    ).toBe('週一至週五 14:00–21:00');
    TestBed.resetTestingModule();

    const second = await setup('trial');
    second.fill({ preferredTimes: '週六下午' });
    second.c.toggleTarget('c1', true);
    await second.c.submit();
    await second.settle();
    expect(second.text()).toContain('02-2345-6789');
    // 沒填：整行不畫（不是畫一個空的）
    expect(
      (second.fixture.nativeElement as HTMLElement).querySelector('[data-testid="campus-hours"]'),
    ).toBeNull();
    expect(second.text()).not.toContain('未提供');
  });

  it('填好送出：帶 ALTCHA 解答送出，換成結果畫面（摘要、電話、地址）', async () => {
    const { c, api, fill, settle, text, messages } = await setup('trial');
    fill({ preferredTimes: '週六下午' });
    c.toggleTarget('c1', true);

    await c.submit();
    await settle();

    expect(api.submit).toHaveBeenCalledWith(
      'trial',
      expect.objectContaining({
        classIds: ['c1'],
        captchaToken: 'payload-1',
        preferredTimes: '週六下午',
      }),
    );
    expect(text()).toContain('試聽申請已送出');
    expect(text()).toContain('國小數學 A 班 · 週三 18:30');
    expect(text()).toContain('跟你約試聽的日期。');
    expect(text()).toContain('打 0912345678');
    expect(text()).toContain('信義校（台北市信義區松仁路 1 號）');
    expect(text()).toContain('02-2345-6789');
    expect(messages.add).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '試聽申請已送出' }),
    );
  });

  it('429：讀 Retry-After 換成分鐘、附電話；填的資料都留著', async () => {
    const { c, fill, settle, text } = await setup('trial', {
      submit: vi
        .fn()
        .mockRejectedValue(httpError(429, { code: 'RATE_LIMITED' }, { 'Retry-After': '3600' })),
    });
    fill();
    c.toggleTarget('c1', true);

    await c.submit();
    await settle();

    expect(text()).toContain(
      '送出太多次了，請 60 分鐘後再試，或直接打 02-2345-6789。你填的資料都還在。',
    );
    expect(c.values().parentName).toBe('王小明');
  });

  it('429 讀不到 Retry-After：不寫分鐘數，只寫「請稍後再試」', async () => {
    const { c, fill, settle, text } = await setup('trial', {
      submit: vi.fn().mockRejectedValue(httpError(429, { code: 'RATE_LIMITED' })),
    });
    fill();
    c.toggleTarget('c1', true);
    await c.submit();
    await settle();
    expect(text()).toContain('送出太多次了，請稍後再試');
  });

  it('CAPTCHA_FAILED：重新取一題、再算一次、自動重送', async () => {
    const submit = vi
      .fn()
      .mockRejectedValueOnce(httpError(400, { code: 'CAPTCHA_FAILED' }))
      .mockResolvedValueOnce({ id: 'app-1' });
    const solveAltcha = vi.fn().mockResolvedValueOnce('old').mockResolvedValueOnce('fresh');
    const { c, api, fill, settle, text } = await setup('trial', { submit, solveAltcha });
    fill();
    c.toggleTarget('c1', true);

    await c.submit();
    await settle();

    expect(api.captcha).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]![1]).toMatchObject({ captchaToken: 'fresh' });
    expect(text()).toContain('試聽申請已送出');
  });

  it('CAPTCHA_FAILED 兩次：才顯示「驗證沒通過，請再按一次送出」', async () => {
    const { c, fill, settle, text } = await setup('trial', {
      submit: vi.fn().mockRejectedValue(httpError(400, { code: 'CAPTCHA_FAILED' })),
    });
    fill();
    c.toggleTarget('c1', true);
    await c.submit();
    await settle();
    expect(text()).toContain('驗證沒通過，請再按一次送出');
  });

  it('網路／500：「沒送出去，請再試一次」＋重試', async () => {
    const { c, fill, settle, text } = await setup('trial', {
      submit: vi.fn().mockRejectedValue(httpError(500, { code: 'SUBMIT_FAILED' })),
    });
    fill();
    c.toggleTarget('c1', true);
    await c.submit();
    await settle();
    expect(text()).toContain('沒送出去，請再試一次');
    expect(text()).toContain('重試');
  });

  it('404 PUBLIC_DISABLED（自架部署沒開公開頁，c12）：整頁換成請來電', async () => {
    const { text } = await setup('enrollment', {
      catalog: vi.fn().mockRejectedValue(httpError(404, { code: 'PUBLIC_DISABLED' })),
    });
    expect(text()).toContain('這個補習班目前沒有開放線上申請，請直接來電');
    expect(text()).not.toContain('家長資訊');
  });

  it('報名全部額滿：標題「已登記候補」', async () => {
    const { c, fill, settle, text } = await setup('enrollment', {
      submit: vi.fn().mockResolvedValue({ id: 'app-1', waitlistClassIds: ['c2'] }),
    });
    fill();
    c.toggleTarget('c2', true);
    await c.submit();
    await settle();
    expect(text()).toContain('已登記候補');
    expect(text()).toContain('國小數學 B 班 · 週六 09:00 · 已額滿 · 登記候補');
    // 擁有者 12-08：全部候補的「接下來」講候補，不寫審核與繳費單
    expect(text()).toContain('你選的班目前都額滿，已經幫你排進候補名單');
    expect(text()).toContain('有空位時，補習班會打 0912345678 聯絡你');
    const next = text().split('接下來')[1]!.split('有問題直接打給我們')[0]!;
    expect(next).not.toContain('繳費單');
  });

  it('7 天內送過同樣的班（API 200 alreadyReceived）：結果寫「已收到你的申請」', async () => {
    const { c, fill, settle, text, messages } = await setup('enrollment', {
      submit: vi.fn().mockResolvedValue({ id: 'old', waitlistClassIds: [], alreadyReceived: true }),
    });
    fill();
    c.toggleTarget('c1', true);
    await c.submit();
    await settle();
    expect(text()).toContain('已收到你的申請');
    expect(text()).toContain('不用再送一次');
    expect(messages.add).toHaveBeenCalledWith(
      expect.objectContaining({ summary: '已收到你的申請，補習班會主動聯絡' }),
    );
  });

  // 擁有者 12-08：多分校時，錯誤訊息的電話用家長選的班所屬分校
  it('多分校：失敗訊息的電話是所選班那一校的', async () => {
    const two: PublicCatalog = {
      data: [
        CATALOG.data[0]!,
        { ...CATALOG.data[0]!, classId: 'c3', className: '文山 A 班', campusName: '文山校' },
      ],
      campuses: [
        { ...CATALOG.campuses[0]! },
        { name: '文山校', phone: '02-8888-0000', address: null, businessHours: null },
      ],
    };
    const { c, fill, settle, text } = await setup('enrollment', {
      catalog: vi.fn().mockResolvedValue(two),
      submit: vi.fn().mockRejectedValue(httpError(429, { code: 'RATE_LIMITED' })),
    });
    fill();
    c.toggleTarget('c3', true);
    await c.submit();
    await settle();
    expect(text()).toContain('直接打 02-8888-0000');
    expect(text()).not.toContain('直接打 02-2345-6789');
  });

  it('報名部分額滿：寫「其中 X 已額滿，已為您登記候補」', async () => {
    const { c, fill, settle, text } = await setup('enrollment', {
      submit: vi.fn().mockResolvedValue({ id: 'app-1', waitlistClassIds: ['c2'] }),
    });
    fill();
    c.toggleTarget('c1', true);
    c.toggleTarget('c2', true);
    await c.submit();
    await settle();
    expect(text()).toContain('申請已送出');
    expect(text()).toContain('其中 國小數學 B 班 已額滿，已為您登記候補');
  });

  it('「再幫另一個孩子申請」：保留家長、清掉孩子與課程', async () => {
    const { c, fill, settle } = await setup('trial');
    fill();
    c.toggleTarget('c1', true);
    await c.submit();
    await settle();

    c.again();
    await settle();

    expect(c.values()).toMatchObject({
      parentName: '王小明',
      phone: '0912345678',
      relation: 'mother',
      studentName: '',
      grade: '',
      targets: [],
      consent: false,
    });
  });

  describe('機器人驗證：照 GET /api/public/captcha 的 provider 分流（#1665 Q4′）', () => {
    function fakeTurnstile() {
      const opts: Array<Record<string, (token?: string) => void>> = [];
      const render = vi.fn((_el: HTMLElement, o: Record<string, unknown>) => {
        opts.push(o as Record<string, (token?: string) => void>);
        return 'w1';
      });
      const reset = vi.fn();
      vi.stubGlobal('turnstile', { render, reset });
      return { render, reset, cb: () => opts[0]! };
    }

    it('turnstile：一定渲染 widget（帶 site key、畫在那一列裡），用 widget 給的 token 送出', async () => {
      const ts = fakeTurnstile();
      const { c, api, fill, settle, text, fixture } = await setup('trial', {
        captcha: vi.fn().mockResolvedValue({ provider: 'turnstile', siteKey: 'site-1' }),
      });

      expect(ts.render).toHaveBeenCalledTimes(1);
      const [el, opts] = ts.render.mock.calls[0]!;
      expect(opts).toMatchObject({ sitekey: 'site-1' });
      expect(el).toBe(
        (fixture.nativeElement as HTMLElement).querySelector('[data-part=turnstile]'),
      );
      expect(api.solveAltcha).not.toHaveBeenCalled();
      expect(text()).not.toContain('已通過機器人驗證');

      ts.cb()['callback']!('ts-token');
      await settle();
      expect(text()).toContain('已通過機器人驗證');

      fill();
      c.toggleTarget('c1', true);
      await c.submit();
      expect(api.submit.mock.calls[0]![1]).toMatchObject({ captchaToken: 'ts-token' });
    });

    it('altcha：背景解題，不碰 Turnstile', async () => {
      const ts = fakeTurnstile();
      const { api, text } = await setup('trial');

      expect(api.solveAltcha).toHaveBeenCalledTimes(1);
      expect(ts.render).not.toHaveBeenCalled();
      expect(text()).toContain('已通過機器人驗證');
    });

    // #1718：舊分頁要不到 altcha 的 chunk —— 「重試驗證」按幾次都一樣，另外亮新版提示條
    it('altcha 的 chunk 要不到：亮新版提示條（驗證照樣算失敗、不能送）', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const solveAltcha = vi
        .fn()
        .mockRejectedValue(
          new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js'),
        );
      const { fixture } = await setup('trial', { solveAltcha });
      const el = fixture.nativeElement as HTMLElement;
      expect(TestBed.inject(AppVersionService).isStale()).toBe(true);
      expect(el.querySelector('[data-part=captcha-failed]')).not.toBeNull();
    });

    it('altcha 算失敗或逾時：顯示「重試驗證」、按送出也不送；重試成功後才送得出去', async () => {
      const solveAltcha = vi
        .fn()
        .mockRejectedValueOnce(new Error('ALTCHA 解題逾時'))
        .mockResolvedValueOnce('payload-2');
      const { c, api, fill, settle, text, fixture } = await setup('trial', { solveAltcha });
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('[data-part=captcha-failed]')).not.toBeNull();

      fill();
      c.toggleTarget('c1', true);
      await c.submit();
      await settle();
      expect(api.submit).not.toHaveBeenCalled();
      expect(text()).toContain('機器人驗證沒有完成，請按「重試驗證」後再送出');

      [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('重試驗證'))!.click();
      await settle();
      expect(text()).toContain('已通過機器人驗證');

      await c.submit();
      expect(api.submit.mock.calls[0]![1]).toMatchObject({ captchaToken: 'payload-2' });
    });

    it('turnstile 驗證失敗：不送；重試是 reset 同一個 widget（不畫第二個），拿到新 token 才送', async () => {
      const ts = fakeTurnstile();
      const { c, api, fill, settle, text, fixture } = await setup('trial', {
        captcha: vi.fn().mockResolvedValue({ provider: 'turnstile', siteKey: 'site-1' }),
      });
      ts.cb()['error-callback']!();
      await settle();
      expect(text()).toContain('機器人驗證沒有完成');

      fill();
      c.toggleTarget('c1', true);
      await c.submit();
      expect(api.submit).not.toHaveBeenCalled();

      const el = fixture.nativeElement as HTMLElement;
      [...el.querySelectorAll('button')].find((b) => b.textContent?.includes('重試驗證'))!.click();
      await settle();
      expect(ts.reset).toHaveBeenCalledWith('w1');
      expect(ts.render).toHaveBeenCalledTimes(1);

      ts.cb()['callback']!('ts-token-2');
      await settle();
      await c.submit();
      expect(api.submit.mock.calls[0]![1]).toMatchObject({ captchaToken: 'ts-token-2' });
    });
  });
});
