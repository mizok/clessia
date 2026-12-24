import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

/**
 * 待辦告警的統一呈現——「一句話 + 可點的入口」。
 *
 * 這是 kb/wiki/architecture/admin-todo-alerts.md 的元件半：管理端五處各自刻了
 * 一份的告警（考試/繳費/課堂/課程）收斂成這一份，只換視覺容器，不動各自的
 * 資料查詢與篩選邏輯——那些邏輯已經是對的（或已經在同一份設計文件裡修對），
 * 呼叫端只需要決定 `count`、投影訊息內容、接住 `action`。
 *
 * `count === 0` 時整條不渲染（沒有待辦就不佔位）。訊息用內容投影而不是字串
 * input，因為每個呼叫端的措辭與強調（`<strong>`）都不一樣，統一格式反而會
 * 逼呼叫端遷就一個格式。
 */
@Component({
  selector: 'app-todo-banner',
  imports: [],
  templateUrl: './todo-banner.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TodoBannerComponent {
  readonly count = input.required<number>();
  /** 目前這個篩選是不是已經套用在頁面上（toggle 樣式的呼叫端才需要） */
  readonly active = input(false);
  /**
   * 嚴重度。`high`（預設）是**淡橘**（跟色面同色系，#1855；原本是淡黃警示色，使用者覺得跟全站調性不搭），`low` 是**中性色**。
   *
   * 不是「同一個黃色淡一點」——**色相表示「好 vs 壞」，深淺才表示「還在等 vs
   * 不再等」**。「登到一半」是進度，不是壞事；給它一個淡黃色等於宣稱它是輕微
   * 的壞事，而它每天都會出現。整欄都是警示的話，警示就不再有意義。
   *
   * 淡化**不能**用 `opacity`：harness 的對比 gate 看的是 `color` 與
   * `background` 的配對，`opacity` 之後的實際對比它算不到。要淡就換 token。
   */
  /**
   * `warning`（開帳入口搬家④，計畫席 12-08）是**淡黃**：時間到了還沒做（「已進入繳費期間，還有帳單沒開」）。
   * 只給「已經過了該做的時間點」的待辦用 —— 預告型的（「12/15 起…」）照舊 `high`
   */
  readonly tone = input<'high' | 'low' | 'warning'>('high');
  readonly icon = input('pi-exclamation-circle');
  readonly action = output<void>();
}
