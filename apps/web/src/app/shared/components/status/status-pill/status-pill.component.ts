import { ChangeDetectionStrategy, Component, input } from '@angular/core';

/**
 * 「啟用／停用」狀態 pill（#3049，擁有者 12-12：啟用綠字、停用灰字、要有 pill）。
 *
 * 字由元件自己決定，不吃投影 —— 全站同一件事只有一種說法（以前有「啟用中」「已停用 · …」
 * 「狀態：啟用」各寫各的）。補充說明（例如「不出現在報名選單」）放在 pill 外面。
 *
 * 跟 `app-status-dot` 的分工：status-dot 是流程進度（已點名、逾期…），這支只管「這筆資料開著還是關著」。
 * 只活在白工作面；色面（band）上不用它（語意色疊在暖橘上讀不出來，見 styles.css）。
 */
@Component({
  selector: 'app-status-pill',
  imports: [],
  templateUrl: './status-pill.component.html',
  host: { class: 'inline-flex' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StatusPillComponent {
  readonly active = input.required<boolean>();
}
