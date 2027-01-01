import {
  DestroyRef,
  Directive,
  ElementRef,
  Injector,
  afterNextRender,
  booleanAttribute,
  effect,
  inject,
  input,
} from '@angular/core';

/** line＝課表日期列的粗底線；tab＝底線分頁；fill＝膠囊式單選的整塊底色 */
export type IndicatorKind = 'line' | 'tab' | 'fill';

let seq = 0;

/**
 * 「目前選中的那一格」的標示（#1641 項 3、#3773；設計稿 motion.md）：文字不動，只有底線（或底色）滑過去。
 *
 * 標示是容器上的**一條**（styles.css `.selected-indicator::after`），量選中那一格的位置與大小
 * 寫成 `--indicator-x／y／w／h`，用 CSS transition 移過去。用量的而不是用「第 i 格 × 1/7」算：
 * 週列是橫捲的、分頁會換行、字寬各不同。容器自己就是定位基準（`position: relative`），橫捲時跟著內容捲。
 *
 * **只有換選中才滑**。進頁、數字後來才到、轉向、換行把格子推開，都是直接到位。
 *
 * tab／fill 這一排在頁內切換的淡入淡出裡留在原地（`.vt-still`）：不然整個內容區淡一次，分頁的字會跟著閃。
 * 切分頁會換路由的（系統設定）再加 `indicatorAcrossRoutes`，同層換頁時也留在原地。
 */
@Directive({
  selector: '[appSelectedIndicator]',
  host: {
    class: 'selected-indicator',
    '[class.selected-indicator--tab]': "indicatorKind() === 'tab'",
    '[class.selected-indicator--fill]': "indicatorKind() === 'fill'",
    '[class.vt-still]': "indicatorKind() !== 'line'",
    '[class.vt-still--route]': 'indicatorAcrossRoutes()',
    '[style.view-transition-name]': "indicatorKind() !== 'line' ? vtName : null",
  },
})
export class SelectedIndicatorDirective {
  /** 選中的是誰（日期字串等）。值一變就重量 */
  readonly appSelectedIndicator = input<unknown>();
  /** 怎麼找到選中的那一格 */
  readonly indicatorFor = input('[aria-pressed="true"]');
  readonly indicatorKind = input<IndicatorKind>('line');
  readonly indicatorAcrossRoutes = input(false, { transform: booleanAttribute });

  /** 全頁唯一：同名的話整段 view transition 會被跳過 */
  protected readonly vtName = `tabs-${++seq}`;

  private readonly el = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly ro =
    typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => this.measure(this.indicatorFor(), false))
      : null;
  private last = '';

  constructor() {
    effect(() => {
      this.appSelectedIndicator();
      const selector = this.indicatorFor();
      afterNextRender(() => this.measure(selector, true), { injector: this.injector });
    });
    this.ro?.observe(this.el);
    inject(DestroyRef).onDestroy(() => this.ro?.disconnect());
  }

  private measure(selector: string, slide: boolean): void {
    // 每一格都看：別格的字變寬也會把選中的推開（重複 observe 同一個不會有事）
    for (const child of this.el.children) this.ro?.observe(child);
    const target = this.el.querySelector<HTMLElement>(selector);
    if (!target) {
      this.last = '';
      this.el.style.setProperty('--indicator-w', '0px');
      return;
    }
    // offsetLeft 是相對 offsetParent；容器 position: relative，但格子外面可能還包著 <li>
    let x = 0;
    let y = 0;
    for (
      let n: HTMLElement | null = target;
      n && n !== this.el;
      n = n.offsetParent as HTMLElement | null
    ) {
      x += n.offsetLeft;
      y += n.offsetTop;
    }
    let w = target.offsetWidth;
    if (this.indicatorKind() === 'tab') {
      // 底線跟字一樣寬：手機的按鈕最小 44 寬，兩個字的分頁會比字寬一截（按得到的範圍不變）
      const range = document.createRange();
      range.selectNodeContents(target);
      // jsdom 的 Range 沒有排版
      const text = range.getBoundingClientRect?.();
      if (text?.width) {
        x += Math.round(text.left - target.getBoundingClientRect().left);
        w = Math.round(text.width);
      }
    }
    const box = { x, y, w, h: target.offsetHeight };
    const next = Object.values(box).join();
    // 換選中時字重變了，ResizeObserver 會緊接著再來一次：位置一樣就不動，不然會把正在滑的截掉
    if (next === this.last) return;
    this.last = next;
    const ready = 'selected-indicator--ready';
    if (!slide) this.el.classList.remove(ready);
    for (const [k, v] of Object.entries(box))
      this.el.style.setProperty(`--indicator-${k}`, `${v}px`);
    // 先讓新位置生效、再開 transition：同一刻做的話，第一次會從最左邊滑進來
    void this.el.offsetWidth;
    this.el.classList.add(ready);
  }
}
