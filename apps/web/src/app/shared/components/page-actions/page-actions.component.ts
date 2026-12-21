import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { ButtonModule } from 'primeng/button';

/**
 * 頁面層級行動的**唯一宣告點**。桌機渲染在標頭右上，手機渲染成貼在底部導覽正上方的
 * 停靠列 —— **頁面不需要知道斷點**。
 *
 * ## 為什麼是元件而不是各頁自己加 media query
 *
 * 行政人員 **80% 以上在手機上工作**（2026-09 使用者裁定），而且是抱著小孩、
 * 隨時被打斷的情境。右上角是滑鼠時代的位置，單手持握時最難按到。
 *
 * 直覺的做法是「桌機那顆留著、手機再放一顆」—— 那等於**同一個行動宣告兩次**，
 * 而這輪的全站分析已經有三個實例證明分岔必然發生（點名兩份實作、成績登錄兩份、
 * `selectionMode="range"` 有能力沒用）。所以這裡只收一次宣告，由元件決定渲染在哪。
 *
 * ## 手機的形態：淺橘貼底欄（#3076，擁有者 12-17）
 *
 * 現行：手機渲染成**貼底方角欄**——滿版、坐在底部分頁列正上方（`--bottom-chrome`）、品牌淺橘底
 * （accent-50），不加頂線（擁有者 12-17 看過 B5 後再裁掉橘頂線），無圓角、無陰影。最多兩顆：**次要在左、主要在右、兩顆等寬**；
 * **一顆時主要鈕滿版**。次要鈕白底＋橘框＋深橘字（淺橘底上 zinc-300 框太淡），主要鈕是站內橘鈕。
 *
 * 為什麼換掉 2026-10 的浮起托盤（離右 12px、圓角、灰底、陰影；一顆時只包住按鈕靠右，#2005）：
 * 擁有者 12-17 嫌它「漂浮、視覺體驗不好」——圓角陰影像浮在內容上，一顆時左半條空灰。
 * 提案裡白底／灰底的貼底欄被裁「太薄、容易跟其他 UI 混雜」，zinc-900 深色欄被裁「太深」，最後選品牌淺橘（B5）。
 * 批次模式那條深色欄（courses／sessions）是另一個東西：zinc-900、蓋住分頁列、帶選取數，兩者不會混。
 *
 * ### 2026-10 的浮起托盤（已被上面取代）
 *
 * A6 推翻了下面「歷史」的「貼邊的整條橫線」與「只收一顆」：托盤離邊浮起、收一顆次要＋一顆主要。
 * 按鈕本身有完整文字，不是右下角圓鈕 —— 這點現在的貼底欄照樣保留。
 *
 * ### 歷史（2026-10 前的決定，已被 A6 推翻，留著是因為理由仍有參考價值）
 *
 * **「為什麼是全寬停靠列而不是浮動圓鈕」**：圓鈕在右下角，對左手使用者是最遠的角落；
 * 而且圓鈕只放得下圖示，「＋」在不同頁面意思不同，使用者無法從圖示預測按下去會發生什麼。
 * 全寬列左右手都在範圍內，也放得下完整文字。——**托盤保留了這兩點**，只是不再貼邊。
 *
 * **「只收一顆主要行動」**：停靠列放兩顆以上，它就變成第二排導覽。——
 * A6 的反例是**兩顆都是同一個脈絡的動作**（登記請假／收款都是在處理這一個學生），
 * 不是導覽；所以現在放寬到「一顆次要＋一顆主要」，**仍然不收第三顆**（型別上就放不進）。
 *
 * ## 破壞性行動永遠不要放進來
 *
 * 拇指範圍是最容易誤觸的地方。誤觸「新增」只是多一筆草稿，誤觸「刪除」是資料沒了。
 * 刪除／停用／結束一律留在選單裡並且要確認。
 */
export interface PageAction {
  readonly label: string;
  /** 手機托盤上的標籤（A6 托盤比桌機鈕短，例如「櫃台代刷」對「櫃台代刷到班」）；不給就沿用 `label` */
  readonly mobileLabel?: string;
  /** primeicons 的 class，例如 `pi pi-plus` */
  readonly icon?: string;
  readonly disabled?: boolean;
  /** 停用時為什麼不能按（滑過去看得到的 title；#2387） */
  readonly disabledReason?: string;
}

@Component({
  selector: 'app-page-actions',
  standalone: true,
  imports: [ButtonModule],
  templateUrl: './page-actions.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PageActionsComponent {
  /** 這一頁的主要行動。不給就只渲染投影的次要行動（桌機），手機上完全不佔空間。 */
  readonly primary = input<PageAction | null>(null);

  /**
   * 托盤左邊那顆（與 `primary` 同一個脈絡的動作，例如「登記請假」＋「收款」）。
   * **沒有 `primary` 時不渲染** —— 托盤的存在理由是主要行動，只剩次要就不該佔一條。
   */
  readonly secondary = input<PageAction | null>(null);
  readonly secondaryClick = output<MouseEvent>();

  /**
   * 桌機標頭要不要也放 `secondary`（預設要）。**手機托盤不受影響**。
   * 頁面的章頭已經有同一個動作時傳 `false`（例如 fee-templates 的「新增期間」），
   * 不然同一個動作在同一屏出現兩次；A6 工具列只放它畫的那幾顆。
   */
  readonly secondaryOnDesktop = input(true);

  /**
   * 桌機標頭要不要放 `primary`（預設要）。**手機托盤不受影響**。
   * 手機托盤的主要行動和桌機的主鈕不是同一顆時傳 `false`（帳單：托盤是「全部提醒」，
   * 桌機橘鈕是「開立帳單」，由頁面投影進標頭），不然桌機標頭會多一顆不該有的橘鈕。
   */
  readonly primaryOnDesktop = input(true);

  /**
   * 手機要不要出貼底欄（預設要）。**桌機標頭不受影響**。
   * 手機減法把主要行動折進 ⋯ 的頁傳 `false`（#3155 盤點表：新增學生／家長／人員在櫃台辦），
   * 頁面自己把那個動作放進手機的 ⋯。
   */
  readonly primaryOnMobile = input(true);

  /**
   * 手機貼底欄要不要放 `secondary`（預設要）。**桌機標頭不受影響**。
   * 手機減法把次要行動折進頁面 ⋯ 的頁傳 `false`（#3157 盤點表：批次請假一次改很多人），
   * 貼底欄只剩主要那顆、滿版。
   */
  readonly secondaryOnMobile = input(true);

  /**
   * 帶著原始的 `MouseEvent` —— 有些主要行動要**錨定一個彈出選單**在按鈕上
   * （例如「新增考試」要先選補習班考試還是學校考試），那需要事件的 target。
   *
   * 附帶的好處：手機上事件來自停靠列那顆按鈕，所以選單會錨在畫面下方 ——
   * 正好是拇指旁邊，不用另外處理。
   */
  readonly primaryClick = output<MouseEvent>();

  /**
   * 次要鈕外觀（A6：白底、1px zinc-300 框、近黑字；`a6.css` 各頁稿的次要鈕全是這樣）。
   * 跟頁面裡「篩選」「⋯」鈕同一組 class。標頭與手機托盤共用，不各寫一份。
   */
  protected readonly secondaryClass =
    'border-zinc-300 bg-white text-zinc-900 enabled:hover:border-zinc-400 enabled:hover:bg-zinc-50';

  /**
   * 手機底欄按鈕（#3076）：44 高、14px／600、`0 16px`，撐滿自己那一格（兩顆等寬、一顆滿版）。
   * 標頭那一份掛在容器上（模板的 `page-actions__header`），連頁面投影進來的鈕一起管
   */
  protected readonly dockClass =
    'h-11 w-full min-w-0 gap-1.5 px-4 py-0 text-base leading-normal [&_.p-button-label]:font-semibold';

  /** 手機底欄的次要鈕（#3076 B5）：白底、橘框、深橘字 —— 淺橘底上 zinc-300 框太淡，跟主要橘鈕成一組 */
  protected readonly dockSecondaryClass =
    'border-accent-500 bg-white text-accent-700 enabled:hover:border-accent-500 enabled:hover:bg-accent-50';

  protected onSecondary(event: MouseEvent): void {
    if (this.secondary()?.disabled) return;
    this.secondaryClick.emit(event);
  }

  protected onPrimary(event: MouseEvent): void {
    if (this.primary()?.disabled) return;
    this.primaryClick.emit(event);
  }
}
