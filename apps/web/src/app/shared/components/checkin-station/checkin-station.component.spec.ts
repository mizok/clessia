import { HttpErrorResponse } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Subject, of, throwError } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DailyCheckinsService, type DailyCheckinConfirmation } from '@core/daily-checkins.service';
import { SystemClockService } from '@core/system-clock.service';
import { AppVersionService } from '@core/app-version.service';
import {
  CheckinStationComponent,
  FAILURE_SECONDS,
  RECENT_COUNT,
  SAME_CARD_MS,
} from './checkin-station.component';

import { QR_DECODER_FACTORY } from './qr-camera';

/**
 * 解碼器換成可控的替身：真的解碼器要真的影像（選型邏輯在 qr-camera.spec 測）。
 * 走 DI 不走 `vi.mock('./qr-camera')` —— 本地模組被 builder 打包，mock 換不到（實測：拿到的是真的 jsqr 解碼器）。
 */
const decoderMock = vi.fn();

const confirmation: DailyCheckinConfirmation = {
  id: 'c1',
  studentId: 'stu-1',
  campusId: null,
  checkinDate: '2026-10-03',
  checkedInAt: '2026-10-03T09:40:00Z',
  student: { name: '王小明' },
  alreadyCheckedIn: false,
  attendanceMode: 'daily_checkin',
  todaySessions: [
    {
      sessionId: 's1',
      className: '國小五年級英文班',
      startTime: '17:00:00',
      endTime: '18:30:00',
      onLeave: false,
      attendance: 'present',
    },
  ],
};

async function setup(checkIn: ReturnType<typeof vi.fn>, opts: { camera?: 'auto' | 'manual' } = {}) {
  await TestBed.configureTestingModule({
    imports: [CheckinStationComponent],
    providers: [
      { provide: DailyCheckinsService, useValue: { checkIn } },
      { provide: SystemClockService, useValue: { todayTaipei: () => '2026-10-03' } },
      { provide: QR_DECODER_FACTORY, useValue: async () => decoderMock },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(CheckinStationComponent);
  if (opts.camera) fixture.componentRef.setInput('camera', opts.camera);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  const q = (id: string) => el.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const type = async (value: string) => {
    const input = q('checkin-code') as HTMLInputElement;
    input.value = value;
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    (el.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit'));
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  };
  const click = (id: string) => {
    (q(id)?.querySelector('button') as HTMLButtonElement).click();
    fixture.detectChanges();
  };
  return { el, q, type, click, fixture };
}

afterEach(() => vi.useRealTimers());

describe('CheckinStationComponent（#1127、#3591）', () => {
  const names = (q: (id: string) => HTMLElement | null, el: HTMLElement) =>
    [...el.querySelectorAll('[data-testid="checkin-recent-name"]')].map((n) =>
      n.textContent?.trim(),
    );
  const http = (status: number, code?: string) =>
    throwError(() => new HttpErrorResponse({ status, error: code ? { code } : null }));
  const who = (name: string, over: Partial<DailyCheckinConfirmation> = {}) =>
    ({ ...confirmation, student: { name }, ...over }) as DailyCheckinConfirmation;

  it('送卡號（去空白）＋台北今天、不送分校；送出當下先列卡號記錄中，送到了才跳名字', async () => {
    const reply = new Subject<DailyCheckinConfirmation>();
    const checkIn = vi.fn(() => reply);
    const { el, q, type, fixture } = await setup(checkIn);

    await type('  stu-1 ');

    // 掃碼站一律帶 source: 'scan'（#1100 #52）；掃到什麼都送 cardCode（#2053）
    expect(checkIn).toHaveBeenCalledWith({
      cardCode: 'stu-1',
      checkinDate: '2026-10-03',
      source: 'scan',
    });
    expect(names(q, el)).toEqual(['卡號 …tu-1']);
    expect(q('checkin-recent-label')?.textContent).toContain('記錄中');
    expect(q('checkin-result')).toBeNull(); // 還不知道是誰，不跳
    expect((q('checkin-code') as HTMLInputElement).value).toBe('');

    reply.next(confirmation);
    fixture.detectChanges();
    expect(q('checkin-headline')?.textContent?.trim()).toBe('王小明');
    expect(q('checkin-title')?.textContent?.trim()).toBe('到了');
    expect(q('checkin-result')?.querySelector('img')?.getAttribute('src')).toContain(
      'checkin-success',
    );
    expect(names(q, el)).toEqual(['王小明']);
    expect(q('checkin-recent-label')?.textContent).toContain('17:00 國小五年級英文班');
  });

  it('連續刷不擋：API 慢時連刷 3 張都送出；晚刷的先回來就顯示它，早刷的晚回來只更新清單', async () => {
    const replies = [
      new Subject<DailyCheckinConfirmation>(),
      new Subject<DailyCheckinConfirmation>(),
      new Subject<DailyCheckinConfirmation>(),
    ];
    let i = 0;
    const checkIn = vi.fn(() => replies[i++]!);
    const { el, q, type, fixture } = await setup(checkIn);

    await type('card-aaaa');
    expect((q('checkin-code') as HTMLInputElement).disabled).toBe(false); // 前一筆還在送也不鎖
    await type('card-bbbb');
    await type('card-cccc');
    expect(checkIn).toHaveBeenCalledTimes(3);
    expect(names(q, el)).toEqual(['卡號 …cccc', '卡號 …bbbb', '卡號 …aaaa']);

    replies[2]!.next(who('丙'));
    fixture.detectChanges();
    expect(q('checkin-headline')?.textContent?.trim()).toBe('丙');
    replies[0]!.next(who('甲'));
    replies[1]!.next(who('乙'));
    fixture.detectChanges();
    expect(q('checkin-headline')?.textContent?.trim()).toBe('丙');
    expect(names(q, el)).toEqual(['丙', '乙', '甲']);
  });

  it('10 張不同的卡每秒一張：10 筆都送出、畫面跟著換；清單只列最近五位', async () => {
    vi.useFakeTimers();
    let n = 0;
    const checkIn = vi.fn(() => of(who(`學生${++n}`)));
    const { el, q, type, fixture } = await setup(checkIn);
    for (let k = 1; k <= 10; k++) {
      await type(`card-${k}`);
      expect(q('checkin-headline')?.textContent?.trim()).toBe(`學生${k}`);
      vi.advanceTimersByTime(1000);
      fixture.detectChanges();
    }
    expect(checkIn).toHaveBeenCalledTimes(10);
    expect(names(q, el)).toEqual(['學生10', '學生9', '學生8', '學生7', '學生6']);
    expect(names(q, el)).toHaveLength(RECENT_COUNT);
  });

  it('自己消失：到了 2 秒；要做事的（請假）5 秒', async () => {
    vi.useFakeTimers();
    const onLeave = who('林小華', {
      todaySessions: [{ ...confirmation.todaySessions[0]!, onLeave: true, attendance: null }],
    });
    const checkIn = vi.fn().mockReturnValueOnce(of(confirmation)).mockReturnValueOnce(of(onLeave));
    const { q, type, fixture } = await setup(checkIn);
    const after = (ms: number) => {
      vi.advanceTimersByTime(ms);
      fixture.detectChanges();
    };

    await type('stu-1');
    after(1999);
    expect(q('checkin-result')).not.toBeNull();
    after(1);
    expect(q('checkin-result')).toBeNull();

    await type('stu-2');
    expect(q('checkin-title')?.textContent?.trim()).toBe('今天請假');
    expect(q('checkin-action')?.textContent).toContain('請找櫃台銷假');
    expect(q('checkin-result')?.querySelector('img')).toBeNull(); // 請假不出成功圖
    after(4999);
    expect(q('checkin-result')).not.toBeNull();
    after(1);
    expect(q('checkin-result')).toBeNull();
  });

  it('卡有問題：清單記一列（卡號＋原因）、大視窗「請找櫃台」＋讀不到卡的圖，5 秒消失', async () => {
    vi.useFakeTimers();
    const { el, q, type, fixture } = await setup(vi.fn(() => http(404)));
    await type('nobody-99');
    expect(q('checkin-failure')?.textContent).toContain('這張卡讀不到學生');
    expect(q('checkin-action')?.textContent?.trim()).toBe('請找櫃台');
    expect(q('checkin-failure-illustration')?.getAttribute('src')).toContain('card-unreadable');
    expect(names(q, el)).toEqual(['卡號 …y-99']);
    expect(q('checkin-missed')).toBeNull(); // 再刷也沒用的不進紅條
    vi.advanceTimersByTime(FAILURE_SECONDS * 1000);
    fixture.detectChanges();
    expect(q('checkin-result')).toBeNull();
  });

  it('沒網路：不佔五位、進紅條「請再刷一次」；同一張後來刷成功自動拿掉；「知道了」收掉', async () => {
    const checkIn = vi
      .fn()
      .mockReturnValueOnce(http(0))
      .mockReturnValueOnce(http(500))
      .mockReturnValueOnce(of(confirmation));
    const { el, q, type, click } = await setup(checkIn);

    await type('card-4821');
    await type('card-3307');
    expect(q('checkin-action')?.textContent?.trim()).toBe('請再刷一次');
    expect(names(q, el)).toEqual([]);
    expect(q('checkin-missed')?.textContent).toContain('2 張沒記到：…3307、…4821，請再刷一次');

    await type('card-4821');
    expect(q('checkin-missed')?.textContent).toContain('1 張沒記到：…3307');

    click('checkin-missed-clear');
    expect(q('checkin-missed')).toBeNull();
  });

  it('連續失敗：卡有問題和沒網路接連發生，兩筆都留得住、視窗是最後那張', async () => {
    const checkIn = vi.fn().mockReturnValueOnce(http(404)).mockReturnValueOnce(http(0));
    const { el, q, type } = await setup(checkIn);
    await type('bad-1111');
    await type('off-2222');
    expect(names(q, el)).toEqual(['卡號 …1111']);
    expect(q('checkin-missed')?.textContent).toContain('…2222');
    expect(q('checkin-failure')?.textContent).toContain('這次沒有記到');
  });

  it('日期不對：視窗一直留著（後面每個人都會失敗）；之後有一筆成功才換掉', async () => {
    vi.useFakeTimers();
    const checkIn = vi
      .fn()
      .mockReturnValueOnce(http(403, 'KIOSK_DATE_MISMATCH'))
      .mockReturnValueOnce(of(confirmation));
    const { q, type, fixture } = await setup(checkIn);
    await type('stu-1');
    vi.advanceTimersByTime(60_000);
    fixture.detectChanges();
    expect(q('checkin-failure')?.textContent).toContain('這台裝置的日期不對');
    await type('stu-1');
    expect(q('checkin-headline')?.textContent?.trim()).toBe('王小明');
  });

  it('減少動態：大視窗不縮放、倒數條不動', async () => {
    const { q, type } = await setup(vi.fn(() => of(confirmation)));
    await type('stu-1');
    const box = q('checkin-result')!;
    expect(box.className).toContain('motion-reduce:transition-none');
    const bar = box.querySelector('[aria-hidden="true"] > div') as HTMLElement;
    expect(bar.className).toContain('motion-reduce:w-full');
    expect(bar.className).toContain('motion-reduce:transition-none');
  });

  it('空白不送', async () => {
    const checkIn = vi.fn(() => of(confirmation));
    const { type } = await setup(checkIn);
    await type('   ');
    expect(checkIn).not.toHaveBeenCalled();
  });
});

/**
 * #1127 相機掃描。機台（`camera="auto"`）一進頁就開鏡頭；管理端預設不開、給一顆按鈕
 * （計畫席裁：行政多半在桌機，一進頁就跳權限詢問很擾人）。
 */
describe('CheckinStationComponent —— 相機', () => {
  const stopTrack = vi.fn();
  let getUserMedia: ReturnType<typeof vi.fn>;
  const original = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');

  beforeEach(() => {
    stopTrack.mockReset();
    decoderMock.mockReset().mockResolvedValue(null);
    getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  });
  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'mediaDevices', original);
    else delete (navigator as unknown as Record<string, unknown>)['mediaDevices'];
    vi.restoreAllMocks();
    TestBed.resetTestingModule();
  });

  /** 開鏡頭是一串 await（權限 → play → 解碼器），讓它們都跑完再看畫面 */
  const settle = async (fixture: { detectChanges(): void; whenStable(): Promise<unknown> }) => {
    // 用真的 macrotask（`setTimeout` 不在假時鐘裡）—— 只讓出 microtask 的話，
    // 動態 import 解碼器那一跳還沒回來
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await fixture.whenStable();
      fixture.detectChanges();
    }
  };

  it('預設（管理端）不開鏡頭，按「開啟相機」才要權限、要的是後鏡頭', async () => {
    const { el, click, fixture } = await setup(vi.fn());
    await settle(fixture);

    expect(getUserMedia).not.toHaveBeenCalled();
    click('checkin-camera-open');
    await settle(fixture);

    expect(getUserMedia).toHaveBeenCalledWith({
      video: { facingMode: 'environment' },
      audio: false,
    });
    expect(el.textContent).toContain('把 QR Code 放進框內');
  });

  // #1718：舊分頁要不到 jsqr 的 chunk —— 不是相機壞了，不顯示「相機無法使用」，亮新版提示條
  it('解碼器的 chunk 要不到：鏡頭關回去、不顯示相機錯誤，亮新版提示條', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    TestBed.overrideProvider(QR_DECODER_FACTORY, {
      useValue: async () => {
        throw new TypeError('Failed to fetch dynamically imported module: https://x/chunk-A.js');
      },
    });
    const { el, click, fixture } = await setup(vi.fn());
    click('checkin-camera-open');
    await settle(fixture);

    expect(TestBed.inject(AppVersionService).isStale()).toBe(true);
    expect(stopTrack).toHaveBeenCalled();
    expect(el.querySelector('[data-testid="checkin-camera-open"]')).not.toBeNull();
    expect(el.textContent).not.toContain('無法使用');
  });

  it('機台（auto）：一進頁就開鏡頭', async () => {
    const { el, fixture } = await setup(vi.fn(), { camera: 'auto' });
    await settle(fixture);

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('把 QR Code 放進框內');
    expect(el.querySelector('[data-testid="checkin-camera-open"]')).toBeNull();
  });

  it('權限被拒：標題＋一句怎麼開＋「重試」，按了再要一次；沒有分步清單（#2709）', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('no', 'NotAllowedError'));
    const { el, q, click, fixture } = await setup(vi.fn(), { camera: 'auto' });
    await settle(fixture);

    expect(el.textContent).toContain('鏡頭沒有開');
    expect(el.textContent).toContain('到瀏覽器的網站設定把相機改成「允許」，再按重試。');
    expect(q('checkin-camera-retry')?.textContent).toContain('重試');
    expect(el.querySelector('[data-testid="checkin-camera-denied"] ol')).toBeNull();
    click('checkin-camera-retry');
    await settle(fixture);

    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('把 QR Code 放進框內');
  });

  it('沒有鏡頭：請接掃碼槍或用卡號欄（卡號欄還在）', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('none', 'NotFoundError'));
    const { el, q, fixture } = await setup(vi.fn(), { camera: 'auto' });
    await settle(fixture);

    expect(el.textContent).toContain('這台裝置沒有可用的相機');
    expect(q('checkin-code')).not.toBeNull();
  });

  it('瀏覽器沒有 mediaDevices（非 HTTPS）：同「沒有鏡頭」', async () => {
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });
    const { el, fixture } = await setup(vi.fn(), { camera: 'auto' });
    await settle(fixture);

    expect(el.textContent).toContain('這台裝置沒有可用的相機');
  });

  it('掃到就打卡；大視窗在時照樣解碼；同一張拿著不動只算一次，離開 3 秒再出現才算新的一次', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const checkIn = vi.fn().mockReturnValue(of(confirmation));
    const { fixture } = await setup(checkIn, { camera: 'auto' });
    await settle(fixture);
    // 只用手動解碼：背景每 250ms 那一下在假時鐘裡會搶走排好的解碼結果
    clearInterval((fixture.componentInstance as any).scanTimer);
    const scan = async (code: string | null) => {
      decoderMock.mockResolvedValueOnce(code);
      await (fixture.componentInstance as any).scanOnce();
      fixture.detectChanges();
    };

    await scan('stu-1');
    expect(checkIn).toHaveBeenCalledWith({
      cardCode: 'stu-1',
      checkinDate: '2026-10-03',
      source: 'scan',
    });
    // 拿著不動：每一格都看到，一直算同一次（大視窗在也照樣解碼）
    for (let k = 0; k < 20; k++) {
      vi.advanceTimersByTime(250);
      await scan('stu-1');
    }
    expect(checkIn).toHaveBeenCalledTimes(1);
    // 換一張馬上認得
    await scan('stu-2');
    expect(checkIn).toHaveBeenCalledTimes(2);
    // 兩張同時在鏡頭前交替被解到：不一直跳
    for (let k = 0; k < 8; k++) {
      vi.advanceTimersByTime(250);
      await scan(k % 2 ? 'stu-1' : 'stu-2');
    }
    expect(checkIn).toHaveBeenCalledTimes(2);
    // 拿開 3 秒後再出現：A→B→A 也記得到
    vi.advanceTimersByTime(SAME_CARD_MS);
    await scan('stu-1');
    expect(checkIn).toHaveBeenCalledTimes(3);
  });

  it('換鏡頭：按了改用前鏡頭、畫面像鏡子、這台記住', async () => {
    localStorage.removeItem('clessia.checkin.facing');
    const { el, q, fixture } = await setup(vi.fn(), { camera: 'auto' });
    await settle(fixture);
    expect(getUserMedia).toHaveBeenLastCalledWith({
      video: { facingMode: 'environment' },
      audio: false,
    });
    expect(q('checkin-flip')?.getAttribute('aria-label')).toBe('換成前鏡頭');

    q('checkin-flip')!.click();
    await settle(fixture);
    expect(getUserMedia).toHaveBeenLastCalledWith({ video: { facingMode: 'user' }, audio: false });
    expect(el.querySelector('video')?.className).toContain('-scale-x-100');
    expect(localStorage.getItem('clessia.checkin.facing')).toBe('user');
    expect(q('checkin-flip')?.getAttribute('aria-label')).toBe('換成後鏡頭');
    localStorage.removeItem('clessia.checkin.facing');
  });

  it('頁面隱藏（平板休眠）關鏡頭，回來再開；元件銷毀也關', async () => {
    const { fixture } = await setup(vi.fn(), { camera: 'auto' });
    await settle(fixture);
    const hidden = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    const setHidden = (value: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    setHidden(true);
    expect(stopTrack).toHaveBeenCalledTimes(1);
    setHidden(false);
    await settle(fixture);
    expect(getUserMedia).toHaveBeenCalledTimes(2);

    fixture.destroy();
    expect(stopTrack).toHaveBeenCalledTimes(2);
    delete (document as unknown as Record<string, unknown>)['hidden'];
    if (hidden) Object.defineProperty(Document.prototype, 'hidden', hidden);
  });
});
