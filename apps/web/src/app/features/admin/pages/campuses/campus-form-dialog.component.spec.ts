import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { MessageService } from 'primeng/api';

import { AuthService } from '@core/auth.service';
import { CampusesService, type Campus } from '@core/campuses.service';
import { CampusFormDialogComponent } from './campus-form-dialog.component';

const CAMPUS: Campus = {
  id: 'cp-1',
  orgId: 'org-1',
  name: '中正',
  address: null,
  phone: null,
  businessHours: null,
  isActive: true,
  paymentInfo: '中正專戶',
  attendanceMode: 'daily_checkin',
  photoUrl: null,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
};

function setup(
  permissions: string[],
  campus: Campus | null = CAMPUS,
  locked: boolean | 'error' = false,
) {
  const get = vi.fn((_id: string) =>
    locked === 'error'
      ? throwError(() => new Error('x'))
      : of({ data: { ...CAMPUS, attendanceModeLocked: locked } }),
  );
  const update = vi.fn((_id: string, _input: unknown) => of({ data: CAMPUS }));
  const create = vi.fn((_input: unknown) => of({ data: CAMPUS }));
  const add = vi.fn();
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  const proto = HTMLDialogElement.prototype as any;
  proto.showModal = function (this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  proto.close = function (this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  TestBed.configureTestingModule({
    imports: [CampusFormDialogComponent],
    providers: [
      provideHttpClient(),
      provideHttpClientTesting(),
      {
        provide: CampusesService,
        useValue: {
          get,
          update,
          create,
          photoEndpoint: (id: string) => `/api/campuses/${id}/photo`,
        },
      },
      { provide: MessageService, useValue: { add } },
      {
        provide: AuthService,
        useValue: {
          hasPermission: (p: string) => permissions.includes(p) || permissions.includes('*'),
        },
      },
    ],
  });
  const fixture = TestBed.createComponent(CampusFormDialogComponent);
  const closed = vi.fn();
  fixture.componentInstance.closed.subscribe(closed);
  fixture.componentInstance.open(campus);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const cmp = fixture.componentInstance as any;
  const save = () => cmp.save();
  const type = (id: string, value: string) => {
    const input = el.querySelector(`#${id}`) as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
  };
  return { el, fixture, cmp, get, update, create, add, closed, save, type };
}

/**
 * #1073：分校的帳戶資訊覆寫。改它要 `manage_finance`（改帳號＝改家長匯款的去向）——
 * 沒有那個權限的管理員看不到欄位，送出的 body 也不帶這個 key（帶了 API 會 403，整張表單存不了）。
 */
// setup() 把 matchMedia stub 成永遠 true；不還原的話同一個 worker 之後的 spec 都以為是手機
// （dialog-steps 的「沒有 matchMedia 當桌機」因此隨執行順序紅，#2396 L4 驗證時撞到）
afterEach(() => vi.unstubAllGlobals());

describe('CampusFormDialogComponent —— 帳戶資訊（#1073）', () => {
  it('有 manage_finance：看得到欄位（帶分校目前的值），儲存送 paymentInfo', () => {
    const { el, update, save } = setup(['manage_finance']);

    const textarea = el.querySelector('textarea') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(el.textContent).toContain('收款帳戶');

    save();
    expect(update).toHaveBeenCalledWith(
      'cp-1',
      expect.objectContaining({ paymentInfo: '中正專戶' }),
    );
  });

  it('沒有 manage_finance：沒有欄位，body 不帶 paymentInfo', () => {
    const { el, update, save } = setup(['manage_org_settings']);

    expect(el.querySelector('textarea')).toBeNull();

    save();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[1]).not.toHaveProperty('paymentInfo');
  });
});

/**
 * #1314 SE3：A6 campusForm 的標題、狀態、點名方式、底部提示。
 * 點名方式要 `manage_org_settings`（#1112）—— 沒有的人不出欄位、body 不帶 key。
 * 只有分校一層（12-05）：必選，沒有「沿用機構預設」。
 */
describe('CampusFormDialogComponent —— A6 campusForm（#1314 SE3）', () => {
  it('標題照稿：編輯「編輯分校：名稱」；新增「新增分校」，說明句不放（#2396 A）', () => {
    expect(setup([]).el.querySelector('h2')!.textContent!.trim()).toBe('編輯分校：中正');
    TestBed.resetTestingModule();
    const { el } = setup([], null);
    expect(el.querySelector('h2')!.textContent!.trim()).toBe('新增分校');
    expect(el.textContent).not.toContain('建好之後就可以在這個分校開課');
    expect(el.querySelector('.dialog-header-inline__sub')).toBeNull();
  });

  it('送出鈕指回表單（順手修既有：換殼前就在 form 外）：在欄位按 Enter 送一次', () => {
    const { el, update, type } = setup([]);
    type('campus-name', '中正二館');
    const form = el.querySelector('form')!;
    expect(el.querySelector<HTMLButtonElement>('button[form="campus-form"]')!.form).toBe(form);

    form.requestSubmit(); // 瀏覽器在欄位按 Enter 走的就是這條路
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('共用殼（#2290）：原生 dialog 的可及名稱指到殼的 h2', async () => {
    const { el, fixture } = setup([]);
    await fixture.whenStable();
    const dialog = el.querySelector('dialog')!;
    const h2 = el.querySelector('h2')!;
    expect(h2.id).toBeTruthy();
    expect(dialog.getAttribute('aria-labelledby')).toBe(h2.id);
  });

  it('有 manage_org_settings：出現必選的「點名方式」，只有兩個選項（沒有沿用機構預設）；送分校目前值', () => {
    const { el, cmp, update, save } = setup(['manage_org_settings']);
    expect(el.textContent).toContain('點名方式');
    expect(el.textContent).not.toContain('沿用');
    // 兩個選項各寫選了會怎樣（#2991）
    const help = el.querySelector('[data-part="mode-help"]')!.textContent!;
    expect(help).toContain('日到班：學生在門口刷一次卡，當天所有的課都算到');
    expect(help).toContain('隨堂點名：每堂課逐一點名');
    expect((cmp as any).modeOptions.map((o: { label: string }) => o.label)).toEqual([
      '日到班',
      '隨堂點名',
    ]);

    save();
    expect(update.mock.calls[0]?.[1]).toMatchObject({ attendanceMode: 'daily_checkin' });

    cmp.attendanceMode.set('per_session');
    cmp.loading.set(false);
    save();
    expect(update.mock.calls[1]?.[1]).toMatchObject({ attendanceMode: 'per_session' });
  });

  // R9 B（#3246）
  const modeTrigger = (el: HTMLElement) =>
    el.querySelector('app-select-field')!.querySelector<HTMLElement>('[role="combobox"]')!;
  const isDisabled = (t: HTMLElement) =>
    t.getAttribute('aria-disabled') === 'true' || t.hasAttribute('disabled');

  it('這個月已有出勤：點名方式灰掉、寫什麼時候能切；其他欄位照存、帶的是原值', () => {
    const { el, get, update, save, type } = setup(['manage_org_settings'], CAMPUS, true);
    expect(get).toHaveBeenCalledWith('cp-1');
    expect(isDisabled(modeTrigger(el))).toBe(true);
    expect(el.textContent).toContain('這個月已有出勤紀錄，下個月 1 日起才能切換');
    type('campus-phone', '02-1234-5678');
    save();
    expect(update.mock.calls[0]?.[1]).toMatchObject({
      phone: '02-1234-5678',
      attendanceMode: 'daily_checkin',
    });
  });

  it.each([
    ['沒有出勤', false],
    ['讀不到（存的時候 API 會再擋）', 'error'],
  ] as const)('%s：可以切，不寫那句', (_label, locked) => {
    const { el } = setup(['manage_org_settings'], CAMPUS, locked);
    expect(isDisabled(modeTrigger(el))).toBe(false);
    expect(el.textContent).not.toContain('下個月 1 日起才能切換');
  });

  it('新增、或沒有權限：不查，新增可以選', () => {
    const { el, get } = setup(['manage_org_settings'], null, true);
    expect(get).not.toHaveBeenCalled();
    expect(isDisabled(modeTrigger(el))).toBe(false);
    TestBed.resetTestingModule();
    expect(setup([], CAMPUS, true).get).not.toHaveBeenCalled();
  });

  it('點名方式清不掉：選單送 null 時維持原值，不會送出 null', () => {
    const { cmp, update, save } = setup(['manage_org_settings']);
    (cmp as any).setMode(null);
    save();
    expect(update.mock.calls[0]?.[1]).toMatchObject({ attendanceMode: 'daily_checkin' });
  });

  it('編輯：點名方式帶分校目前的值 —— 只改電話就存，不會悄悄改成預設', () => {
    const { update, save, type } = setup(['manage_org_settings'], {
      ...CAMPUS,
      attendanceMode: 'per_session',
    });
    type('campus-phone', '02-1234-5678');
    save();
    expect(update.mock.calls[0]?.[1]).toMatchObject({
      phone: '02-1234-5678',
      attendanceMode: 'per_session',
    });
  });

  it('#2677 營業時間：帶目前的值、改了就存（去空白）、清空存 null；不需要額外權限', async () => {
    const first = setup([], { ...CAMPUS, businessHours: '週一至週五 14:00–21:00' });
    await first.fixture.whenStable();
    expect(first.el.querySelector<HTMLInputElement>('#campus-hours')!.value).toBe(
      '週一至週五 14:00–21:00',
    );
    first.type('campus-hours', ' 每天 9:00–18:00 ');
    first.save();
    expect(first.update.mock.calls[0]?.[1]).toMatchObject({ businessHours: '每天 9:00–18:00' });

    TestBed.resetTestingModule();
    const second = setup([], { ...CAMPUS, businessHours: '每天 9:00–18:00' });
    second.type('campus-hours', '   ');
    second.save();
    expect(second.update.mock.calls[0]?.[1]).toMatchObject({ businessHours: null });
  });

  it('沒有 manage_org_settings：沒有選單，body 不帶 attendanceMode', () => {
    const { el, update, save } = setup([]);

    expect(el.textContent).not.toContain('點名方式');
    save();
    expect(update.mock.calls[0]?.[1]).not.toHaveProperty('attendanceMode');
  });

  it('狀態選停用：送 isActive false', () => {
    const { el, fixture, update, save } = setup([]);
    const off = [...el.querySelectorAll<HTMLInputElement>('input[name="campus-status"]')].find(
      (r) => r.parentElement?.textContent?.includes('停用'),
    )!;
    expect(off.checked).toBe(false);

    off.click();
    fixture.detectChanges();
    save();
    expect(update.mock.calls[0]?.[1]).toMatchObject({ isActive: false });
  });

  it('新增：狀態預設啟用、點名方式預設日到班；有權限就出點名方式與帳戶；成功關掉並帶回那一筆', () => {
    const { el, create, closed, add, save, type } = setup(['*'], null);
    expect(el.textContent).toContain('點名方式');
    expect(el.querySelector('textarea')).not.toBeNull();

    type('campus-name', ' 新分校 ');
    save();
    expect(create.mock.calls[0]?.[0]).toEqual({
      name: '新分校',
      address: null,
      phone: null,
      businessHours: null,
      isActive: true,
      attendanceMode: 'daily_checkin',
      paymentInfo: null,
    });
    expect(add).toHaveBeenCalledWith(expect.objectContaining({ summary: '已新增分校「新分校」' }));
    expect(closed).toHaveBeenCalledWith(CAMPUS);
  });

  it('新增、沒有細部權限：不出兩欄，body 不帶 key', () => {
    const { el, create, save, type } = setup([], null);
    expect(el.textContent).not.toContain('點名方式');
    expect(el.querySelector('textarea')).toBeNull();
    type('campus-name', '新分校');
    save();
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('attendanceMode');
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty('paymentInfo');
  });

  it('名稱沒填：送出鈕不鎖、寫出還差什麼，不送請求', () => {
    const { el, create, fixture, save, type } = setup([], null);
    type('campus-name', '   ');
    save();
    fixture.detectChanges();
    expect(create).not.toHaveBeenCalled();
    expect(el.textContent).toContain('還沒填：分校名稱');
  });

  it('失敗：訊息寫在底部，不關、填的不清；取消關掉帶 null', () => {
    const { el, fixture, cmp, create, closed, save, type } = setup([], null);
    create.mockReturnValueOnce(
      throwError(() => ({ error: { error: '此組織已有同名分校' } })) as never,
    );
    type('campus-name', '中正');
    save();
    fixture.detectChanges();
    expect(el.textContent).toContain('此組織已有同名分校');
    expect(closed).not.toHaveBeenCalled();
    expect((el.querySelector('#campus-name') as HTMLInputElement).value).toBe('中正');

    cmp.close();
    expect(closed).toHaveBeenCalledWith(null);
  });
});

/** #2695：門口照片。圖片是獨立端點，選了就傳；新增時還沒有 id */
describe('CampusFormDialogComponent —— 門口照片（#2695）', () => {
  it('新增：沒有上傳框，只有一行「建立之後就能上傳照片」', () => {
    const { el } = setup([], null);
    expect(el.querySelector('app-image-upload-field')).toBeNull();
    expect(el.querySelector('[data-part=photo-later]')?.textContent?.trim()).toBe(
      '建立之後就能上傳照片',
    );
  });

  it('編輯：有「門口照片」欄，沒有那行', () => {
    const { el } = setup([]);
    expect(el.querySelector('app-image-upload-field')?.textContent).toContain('門口照片');
    expect(el.querySelector('[data-part=photo-later]')).toBeNull();
  });

  it('傳過照片後按取消：仍把帶新照片的分校交出去（列表要重讀）', () => {
    const { el, fixture, cmp, closed } = setup([]);
    const input = el.querySelector('input[type=file]') as HTMLInputElement;
    Object.defineProperty(input, 'files', {
      value: [new File([new Uint8Array([1])], 'a.png', { type: 'image/png' })],
    });
    input.dispatchEvent(new Event('change'));
    TestBed.inject(HttpTestingController)
      .expectOne('/api/campuses/cp-1/photo')
      .flush({ data: { url: 'http://sb/new.png' } });
    fixture.detectChanges();

    cmp.close();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(closed.mock.calls[0]?.[0]).toMatchObject({ id: 'cp-1', photoUrl: 'http://sb/new.png' });
  });

  it('沒動照片就取消：照舊交出 null（不重讀）', () => {
    const { cmp, closed } = setup([]);
    cmp.close();
    expect(closed).toHaveBeenCalledWith(null);
  });
});
