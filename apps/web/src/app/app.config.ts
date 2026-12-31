import { DOCUMENT, registerLocaleData } from '@angular/common';
import localeZhTW from '@angular/common/locales/zh-Hant';
import {
  ApplicationConfig,
  inject,
  provideAppInitializer,
  provideBrowserGlobalErrorListeners,
} from '@angular/core';
import {
  PreloadAllModules,
  RouteReuseStrategy,
  provideRouter,
  withComponentInputBinding,
  withNavigationErrorHandler,
  withPreloading,
  withViewTransitions,
} from '@angular/router';
import { provideAnimationsAsync } from '@angular/platform-browser/animations/async';
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { providePrimeNG } from 'primeng/config';
import { MessageService } from 'primeng/api';
import { definePreset } from '@primeuix/themes';
import Aura from '@primeuix/themes/aura';

import { routes } from './app.routes';
import { authInterceptor } from '@core/auth.interceptor';
import { etagInterceptor } from '@core/etag.interceptor';
import { provideSystemClock } from '@core/system-clock.providers';
import { installOverlayLeave } from '@shared/utils/overlay-enter.util';
import { AuthService } from '@core/auth.service';
import { handleChunkNavigationError, provideChunkRecovery } from '@core/chunk-recovery.providers';
import { onRouteViewTransition } from '@core/route-transition';
import { TabReuseStrategy } from '@core/tab-reuse.strategy';
import { fixPrimeAutoFocus } from '@core/primeng-autofocus-fix';

registerLocaleData(localeZhTW, 'zh-TW');

// Clessia Design System - PrimeNG Theme Preset
// Based on Aura with zinc primary + 橘紅 accent（`--accent-400: #ff8557`）
// 2026-09-07 訂正：原本寫「sky accent」。那是天藍時期留下的，而底下整段註解
// 講的正是「把 sky 換掉」—— 檔頭跟內文互相矛盾了不知道多久。
const ClessiaPreset = definePreset(Aura, {
  // Aura 的 `info` severity 直接吃 `{sky.100}` / `{sky.700}`（見
  // @primeuix/themes/dist/aura/tag/index.mjs），而 `info` 是本專案好幾支清單
  // 「沒有特殊狀態」的 fallback —— 結果是課堂管理整張表被天藍 chip 佔滿，
  // 那是全站最大一片上一代的顏色。
  //
  // 改 Tag 一支元件不夠：Message、Button、Badge 的 info 都指向同一組 sky。
  // 所以直接換掉**原始調色盤**，一處生效，而且之後誰再寫 info 也回不去天藍。
  //
  // 換成暖中性而不是換成另一個彩色：`info` 在這裡的語意是「正常」，
  // 正常狀態不該喊話 —— 讓真的有事的 warn / danger / success 站出來。
  primitive: {
    // Aura 的 `warn` severity 吃 `{orange.100}` / `{orange.700}`。方向 D 之後
    // 橘專屬品牌（accent），警示一律琥珀 —— 所以連 PrimeNG 的 orange 一起換掉，
    // 否則 Tag / Message / Button 的 warn 會用品牌色喊「這裡有問題」。
    //
    // 值就是琥珀階（與 styles.css 的 `--warning-*` 同一組），對比實測：
    // 700 壓在 100 上 4.51:1、壓在 200（hover）上 4.03:1 ——
    // 所以 chip 內文字在我們自己的 SCSS 裡用 800；PrimeNG 的 Tag 沒有 hover，
    // 維持它預設的 700 即可。
    orange: {
      50: '#fffbeb',
      100: '#fef3c7',
      200: '#fde68a',
      300: '#fcd34d',
      400: '#fbbf24',
      500: '#f59e0b',
      600: '#d97706',
      700: '#b45309',
      800: '#92400e',
      900: '#78350f',
      950: '#451a03',
    },
    sky: {
      50: '#faf9f8',
      100: '#f2efed',
      200: '#ebe7e4',
      300: '#ddd8d4',
      400: '#a89f99',
      500: '#756c66',
      600: '#57504b',
      700: '#3d3733',
      800: '#2a2523',
      900: '#1a1614',
      950: '#0f0d0c',
    },
  },
  semantic: {
    // Primary 是暖橘 —— PrimeNG 的按鈕、選中態、連結都從這裡取色，
    // 所以這一層換掉，17 頁的元件會一起跟上。
    //
    // **500 必須對白 >= 4.5**：主按鈕是 primary-500 底配白字。
    // 亮橘 #ff6a3d 只有 2.85:1，所以那一階不能放在這裡 ——
    // 它留給大色面（--accent-vivid），那種面上配的是近黑字。
    primary: {
      50: '#fff0ea',
      100: '#ffdcce',
      200: '#ffc9b3',
      300: '#ffa585',
      400: '#e85a2a',
      500: '#c93f14',
      600: '#a8340f',
      700: '#8c2a0b',
      800: '#6f2108',
      900: '#571a06',
      950: '#3d1204',
    },
    focusRing: {
      width: '2px',
      style: 'solid',
      color: '#c93f14', // accent-500
      offset: '2px',
    },
    // Color scheme specific tokens
    colorScheme: {
      light: {
        // 跟 styles.css 的 --zinc-* 同一組暖中性階。兩邊不同步的話，
        // PrimeNG 元件會是冷灰、周圍的自訂樣式是暖灰，同框就露餡。
        surface: {
          0: '#ffffff',
          50: '#faf9f8',
          100: '#f5f3f1',
          200: '#ebe7e4',
          300: '#ddd8d4',
          400: '#a89f99',
          500: '#756c66',
          600: '#57504b',
          700: '#3d3733',
          800: '#2a2523',
          900: '#1a1614',
          950: '#0f0d0c',
        },
        formField: {
          borderColor: '#ebe7e4', // zinc-200
          hoverBorderColor: '#a89f99', // zinc-400
          focusBorderColor: '#c93f14', // accent-500
        },
      },
    },
  },
  // 勾選是近黑不是橘（A6；#1196）：primary 的橘留給「要你做事」的按鈕與色面，
  // 勾起來的 checkbox／radio 是狀態不是行動。原生 checkbox 那邊用 `accent-zinc-900` 對齊（課表甘特、名冊）。
  components: {
    checkbox: {
      root: {
        checkedBackground: '#1a1614', // zinc-900
        checkedHoverBackground: '#2a2523', // zinc-800
        checkedBorderColor: '#1a1614',
        checkedHoverBorderColor: '#2a2523',
        checkedFocusBorderColor: '#1a1614',
      },
    },
    radiobutton: {
      root: {
        checkedBackground: '#1a1614',
        checkedHoverBackground: '#2a2523',
        checkedBorderColor: '#1a1614',
        checkedHoverBorderColor: '#2a2523',
        checkedFocusBorderColor: '#1a1614',
      },
    },
  },
});

// PrimeNG autofocus bug 的補丁（#2004）：放在這裡而不是 main.ts —— app.config.spec 匯入這個檔就會跑到，
// 拿掉這一行 spec 會紅（main.ts 沒有測試會載入，原本拿掉呼叫測試照綠，審核席 #2008）
fixPrimeAutoFocus();

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    // 手機底部列分頁常駐（#3192）：只留目前角色底部列那幾頁，見 core/tab-reuse.strategy.ts
    { provide: RouteReuseStrategy, useExisting: TabReuseStrategy },
    provideRouter(
      routes,
      withComponentInputBinding(),
      // 換頁方向（往深／返回／同層）與「減少動態」：見 core/route-transition.ts（#1641）
      withViewTransitions({ onViewTransitionCreated: onRouteViewTransition }),
      // 43 條路由全部 lazy 是為了初始 bundle 小，但沒有預載的話每頁第一次進入都要
      // 現場下載 chunk —— 使用者的體感是「每次跳轉都有微小延遲」。首屏渲染完之後
      // 讓瀏覽器閒時把其餘 chunk 拉完，初始 bundle 的大小不受影響。
      withPreloading(PreloadAllModules),
      // 部署後舊分頁要不到新 chunk 時，導覽會失敗而 router 把網址復原 ——
      // 畫面就停在空白。這裡攔下來自動重載一次。
      // 預載失敗走的是另一條路（全域 ErrorHandler → 提示條），
      // 理由見 kb/wiki/architecture/chunk-load-recovery.md。
      withNavigationErrorHandler(handleChunkNavigationError),
    ),
    provideHttpClient(withInterceptors([authInterceptor, etagInterceptor])),
    provideAnimationsAsync(),
    providePrimeNG({
      theme: {
        preset: ClessiaPreset,
        options: {
          prefix: 'p',
          darkModeSelector: '.dark-mode',
          // PrimeNG 進 `primeng` layer（#991 T4）。order 必須是 tailwind.css／styles.css 那行
          // `@layer …` 的前綴 —— PrimeNG 把這支 layer-order 插在 <head> 最前面，順序由第一次出現決定。
          // 三處一致由 harness A26 守。為什麼要 legacy：kb/wiki/architecture/tailwind-adoption.md 2.2。
          cssLayer: { name: 'primeng', order: 'theme, base, primeng, legacy' },
        },
      },
      ripple: true,
      // 全站 PrimeNG 的字（DatePicker 月曆、篩選空狀態、確認鈕）一律繁中；週一起始（#2842）。
      // 星期陣列照 PrimeNG 慣例從週日排起，`firstDayOfWeek: 1` 才是版面上的週一起始。
      translation: {
        firstDayOfWeek: 1,
        dayNames: ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'],
        dayNamesShort: ['週日', '週一', '週二', '週三', '週四', '週五', '週六'],
        dayNamesMin: ['日', '一', '二', '三', '四', '五', '六'],
        monthNames: [
          '一月',
          '二月',
          '三月',
          '四月',
          '五月',
          '六月',
          '七月',
          '八月',
          '九月',
          '十月',
          '十一月',
          '十二月',
        ],
        monthNamesShort: [
          '1月',
          '2月',
          '3月',
          '4月',
          '5月',
          '6月',
          '7月',
          '8月',
          '9月',
          '10月',
          '11月',
          '12月',
        ],
        today: '今天',
        clear: '清除',
        weekHeader: '週',
        accept: '確定',
        reject: '取消',
        emptyMessage: '沒有符合的項目',
        // 邊打邊搜的輸入框用的是另一個鍵，沒給會顯示英文 No results found
        emptySearchMessage: '沒有符合的項目',
        emptyFilterMessage: '沒有符合的項目',
      },
      // p-multiselect 的隱藏 combobox <input>（p-hidden-accessible 裡）是純文字 input，點容器會 focus 它，
      // 手機就彈出鍵盤；p-select 用 <span> 所以沒事。inputmode=none 只關虛擬鍵盤：焦點、鍵盤導航、
      // role=combobox 都不變。全域設一次，不要改各頁。
      pt: { multiselect: { hiddenInput: { inputmode: 'none' } } },
    }),
    provideSystemClock(),
    // 全站唯一的 toast 通道（#1615）：出口是 App 的 <app-toast>。元件不要再自己 provide，
    // 不然訊息只進那一層、沒有人在聽
    MessageService,
    // #951：讓 `/api/me` 跟 `/api/system-time` **同時**出發。
    //
    // 時鐘那個 initializer 會擋住啟動（同步前不能拿瀏覽器的時間算「今天」），而 AuthService
    // 原本要等路由守衛第一次注入它才發 `/me` —— 守衛又在啟動完成之後才跑，於是兩段往返依序走。
    // 這裡只是提早**建立** AuthService（它的建構子就會發 `/me`），**不回傳 promise、不擋啟動**；
    // 守衛之後 await 的 `auth.ready` 已經在路上或早就完成了。時鐘的語意完全不變。
    //
    // 代價：沒有守衛、也沒用到 AuthService 的兩個公開頁（/trial、/enrollment）
    // 每次整頁載入多一支平行的 `/me`（匿名者拿 401，AuthService 安靜處理）。不擋畫面。
    provideAppInitializer(() => {
      inject(AuthService);
    }),
    // 原生 dialog 的 Esc、宣告式 popovertarget 關的時候先滑出（WebKit 無 overlay，#3175）
    provideAppInitializer(() => installOverlayLeave(inject(DOCUMENT))),
    ...provideChunkRecovery(),
  ],
};
