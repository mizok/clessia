import { ChangeDetectionStrategy, Component } from '@angular/core';

/**
 * 品牌 mark：等角立方體的三片面（#2422 的 app icon 去底版；11-12 換立方體版）。
 * 幾何是從 logo master 擬合每條邊的直線、取交點當角（不是抓像素極值：圓角會把極值往內拉），
 * 右半以中線鏡射左半、三道縫統一 80（使用者 11-12 兩次要再大一點；43 → 56 → 80）；master 是 tools/app-icon/logo.svg，同一組 points，
 * 圓角用「每條邊沿法線內縮 r、再用 2r 寬的 round-join stroke 補回」做（等距內縮，不是往質心縮，縫才會等寬）。
 * 顏色只有兩種（使用者 11-30：所有地方的 logo 顏色要一致）：
 *   預設＝app icon 同色：--mark-side 側面 zinc-700、--mark-base 底面品牌橘，淺色底直接用，不要覆寫；
 *   深色底上把兩個變數都給 white（三片全白）；公開頁橘色面板給 var(--zinc-900)（三片全墨，擁有者 12-02，R5 例外）。不要再調出第三種配色。
 * 尺寸由父層的 class 給（例：`class="h-6"`），svg 自己撐寬。
 */
@Component({
  selector: 'app-brand-mark',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'inline-block shrink-0 leading-none' },
  template: `
    <svg
      class="block h-full w-auto"
      viewBox="240 240 772 820"
      stroke-width="44"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <polygon
        points="283,442 565,268 565,601 283,772"
        style="fill: var(--mark-side, #3d3733); stroke: var(--mark-side, #3d3733)"
      />
      <polygon
        points="689,268 971,442 971,772 689,601"
        style="fill: var(--mark-side, #3d3733); stroke: var(--mark-side, #3d3733)"
      />
      <polygon
        points="627,708 887,866 627,1023 367,866"
        style="fill: var(--mark-base, #ff6a3d); stroke: var(--mark-base, #ff6a3d)"
      />
    </svg>
  `,
})
export class BrandMarkComponent {}
