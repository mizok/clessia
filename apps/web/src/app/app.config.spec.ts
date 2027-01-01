import { TestBed } from '@angular/core/testing';
import { Component } from '@angular/core';
import { MultiSelectModule } from 'primeng/multiselect';
import { DatePickerModule } from 'primeng/datepicker';
import { FormsModule } from '@angular/forms';
import { MessageService } from 'primeng/api';
import { ApplicationInitStatus } from '@angular/core';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { AuthService } from '@core/auth.service';

import { appConfig } from './app.config';

/**
 * #951：開站時 `/api/me` 不排在 `/api/system-time` 後面。
 *
 * 時鐘 initializer 會擋住啟動（同步前不能用瀏覽器的時間算「今天」去渲染或發查詢），
 * 而 `/api/me` 原本要等到路由守衛第一次注入 AuthService 才出發 —— 守衛又要等啟動完成。
 * 兩段往返依序走，每次整頁重新載入多一段 Worker 往返。
 *
 * 守的是**真的 `appConfig`**，不是另外組一套 providers：要驗的就是實際的接線。
 */
describe('appConfig 開站請求', () => {
  it('system-time 還沒回來時，/api/me 已經發出去了（兩者同時在路上）', () => {
    TestBed.configureTestingModule({
      providers: [...appConfig.providers, provideHttpClientTesting()],
    });
    TestBed.inject(ApplicationInitStatus);
    const http = TestBed.inject(HttpTestingController);

    const systemTime = http.match((req) => req.url.endsWith('/api/system-time'));
    const me = http.match((req) => req.url.endsWith('/api/me'));

    expect(systemTime.length, 'system-time requests').toBe(1);
    expect(me.length, '/api/me requests').toBe(1);
    // 啟動仍然等時鐘 —— 同步前不渲染任何依賴「今天」的畫面（約束不變）
    expect(TestBed.inject(ApplicationInitStatus).done).toBe(false);

    // 守衛之後注入的是同一個 root 單例 —— 不會再發第二支 /me
    TestBed.inject(AuthService);
    expect(http.match((req) => req.url.endsWith('/api/me')).length, 'second /api/me').toBe(0);
  });
});

/**
 * #1615：`MessageService` 是全站一份，由這裡提供；出口是 App 的 `<app-toast>`。
 * 各元件 spec 都會在 TestBed 自己給一份，所以這裡少了它，那些 spec 照樣全綠 —— 只有這支看得到。
 */
/**
 * #3175：原生 dialog 的 Esc（cancel）改走延後退場 —— 接線在 appConfig 的 initializer。
 * util 自己的 spec 是直接呼叫 installOverlayLeave，拿掉 app.config 那行它照樣全綠（#3184 二讀 D13），
 * 所以這裡跟 #951 一樣用**真的 appConfig** 開站，再對 document 上的 dialog 發 cancel。
 */
describe('appConfig 開站就接上延後退場（#3175）', () => {
  it('對 document 上的 <dialog> 發 cancelable 的 cancel → 擋下原生關閉、改加 --leaving，退完才 close()', async () => {
    TestBed.configureTestingModule({
      providers: [...appConfig.providers, provideHttpClientTesting()],
    });
    TestBed.inject(ApplicationInitStatus);
    const dialog = document.createElement('dialog');
    dialog.setAttribute('open', '');
    // jsdom 的 dialog 沒有 close()
    const close = vi.fn();
    // 有一段退場過渡（沒有過渡的 leaveOverlay 會當下關）：跑完才 close()
    Object.assign(dialog, { close, getAnimations: () => [{ finished: Promise.resolve() }] });
    document.body.append(dialog);
    try {
      const ev = new Event('cancel', { cancelable: true });
      dialog.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(dialog.classList.contains('overlay-motion--leaving')).toBe(true);
      expect(close).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    } finally {
      dialog.remove();
    }
  });
});

describe('appConfig 的 toast 通道', () => {
  it('全域提供 MessageService', () => {
    expect(appConfig.providers).toContain(MessageService);
  });
});

describe('appConfig 載入時套上 PrimeNG autofocus 補丁（#2004）', () => {
  it('匯入 app.config 之後 AutoFocus 原型已經補上', async () => {
    const { AutoFocus } = await import('primeng/autofocus');
    expect((AutoFocus.prototype as unknown as { __clessiaFixed?: boolean }).__clessiaFixed).toBe(
      true,
    );
  });
});

/** 手機點 p-multiselect 不彈鍵盤：隱藏 combobox input 帶 inputmode=none，角色與可聚焦不變。 */
@Component({
  imports: [MultiSelectModule],
  template: `<p-multiselect [options]="[]" />`,
})
class MultiselectHost {}

describe('appConfig 的 PrimeNG 全域 pt', () => {
  it('p-multiselect 隱藏 input 帶 inputmode=none，仍是 combobox、可聚焦', () => {
    TestBed.configureTestingModule({
      providers: [...appConfig.providers, provideHttpClientTesting()],
    });
    const f = TestBed.createComponent(MultiselectHost);
    f.detectChanges();
    const input = (f.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      '.p-hidden-accessible input',
    )!;
    expect(input.getAttribute('inputmode')).toBe('none');
    expect(input.getAttribute('role')).toBe('combobox');
    expect(input.tabIndex).toBe(0);
  });
});

/**
 * #2842：PrimeNG 的字全站繁中、週一起始。守的是**真的 `appConfig`** 渲染出來的月曆，
 * 不是 translation 物件本身 —— 物件寫對了但沒接上 providePrimeNG，月曆照樣英文。
 */
describe('appConfig 的 PrimeNG 繁中化（#2842）', () => {
  @Component({
    imports: [DatePickerModule, FormsModule],
    template: `<p-datepicker [inline]="true" [ngModel]="day" />`,
  })
  class Host {
    day = new Date(2026, 11, 7); // 2026-12-07（週一）
  }

  it('月曆標題是「十二月」、星期列是「一…日」週一起始，沒有英文月份或星期', async () => {
    TestBed.configureTestingModule({
      imports: [Host],
      providers: [...appConfig.providers, provideHttpClientTesting()],
    });
    const fixture = TestBed.createComponent(Host);
    fixture.detectChanges();
    // ngModel 晚一步才把日期寫進月曆；不等的話看到的是「今天」的月份
    await fixture.whenStable();
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    const month = el.querySelector('.p-datepicker-select-month')?.textContent?.trim();
    expect(month).toBe('十二月');
    const weekdays = [...el.querySelectorAll('.p-datepicker-weekday')].map((n) =>
      n.textContent?.trim(),
    );
    expect(weekdays).toEqual(['一', '二', '三', '四', '五', '六', '日']);
    expect(el.textContent).not.toMatch(/Dec|Mon|Sun|January/);
  });
});
