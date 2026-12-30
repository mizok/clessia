import {
  Component,
  DestroyRef,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';

/** 離內容的底不到這麼多就算到底：最後一顆按鈕（44px）只被切掉一點時就收起，不壓在它上面（#3584） */
const NEAR_END_PX = 36;
/** 手機整頁表單黏在底部的「取消／建立」那列：箭頭要在它上面 */
const FORM_FOOT = '.form-page .form-dialog__footer';
const TAIL = '--scroll-hint-tail';

/**
 * 「還能往下捲」的箭頭（#3552，擁有者 12-27 選「一直輕輕漂，捲到底才消失」）。只是提示，不能按。
 *
 * 放在捲動區**後面**當兄弟（宿主不佔高度，箭頭往上疊在捲動區下緣），才不會跟著捲走、跟著左右滑。
 * 判斷：在捲動區最後放一個不佔高度的記號，用 `IntersectionObserver` 看它露出來沒——
 * 內容變長變短、捲到底都會更新，捲動時不算版面。
 * 頁尾留白不算內容（#3584）：記號往上移 `page-wrap` 的下方留白，每頁不同所以現場量。
 * 讓開貼底按鈕列、有批次列／對話框時不顯示、動畫：都在 styles.css 的 `.scroll-hint`。
 */
@Component({
  selector: 'app-scroll-hint',
  template: `
    @if (shown()) {
      <span class="scroll-hint__arrow">
        <svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6" /></svg>
      </span>
    }
  `,
  host: {
    class: 'scroll-hint',
    'aria-hidden': 'true',
    '[style.--scroll-hint-foot]': 'footHeight()',
  },
})
export class ScrollHintComponent {
  /** 會捲的那個元素 */
  readonly of = input.required<HTMLElement>();
  /** 換頁中等暫時不判斷的時候 */
  readonly paused = input(false);

  private readonly more = signal(false);
  protected readonly shown = computed(() => this.more() && !this.paused());

  protected readonly footHeight = signal<string | null>(null);

  private mark: HTMLElement | null = null;

  constructor() {
    // 還能往下捲才量；移上去後若已看得到，觀察器會再回報、箭頭收起（在淡入前的等待內，不會閃）。
    // 暫停時歸零：新頁不能沿用上一頁的數字。
    // ponytail: 同一頁裡留白變了（例如轉橫）要等下次「還能往下捲」才重量，差的只是那一段空白
    effect(() => {
      if (this.paused()) this.mark?.style.removeProperty(TAIL);
      else if (this.more()) this.mark?.style.setProperty(TAIL, `${this.tail(this.mark)}px`);
    });
    // 箭頭出現時才找底部列、量高度（班級表單「還差什麼」會讓它變兩行）；收起就停量。
    // 表單等資料才出現也沒關係：內容變長，箭頭才會出現
    effect((onCleanup) => {
      if (!this.shown()) return;
      const foot = this.of().querySelector<HTMLElement>(FORM_FOOT);
      if (!foot || !globalThis.ResizeObserver) return;
      const observer = new ResizeObserver(() => this.footHeight.set(`${foot.offsetHeight}px`));
      observer.observe(foot);
      onCleanup(() => {
        observer.disconnect();
        this.footHeight.set(null);
      });
    });
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      if (!globalThis.IntersectionObserver) return;
      const root = this.of();
      const mark = root.ownerDocument.createElement('div');
      mark.className = 'scroll-hint__mark';
      mark.setAttribute('aria-hidden', 'true');
      root.append(mark);
      this.mark = mark;
      const observer = new IntersectionObserver(
        (entries) => this.more.set(!entries.at(-1)!.isIntersecting),
        { root, rootMargin: `0px 0px ${NEAR_END_PX}px 0px` },
      );
      observer.observe(mark);
      destroyRef.onDestroy(() => {
        observer.disconnect();
        mark.remove();
      });
    });
  }

  /** 頁尾留白多高；不是 page-wrap 收尾的頁、手機整頁表單照舊不扣 */
  private tail(mark: HTMLElement): number {
    const root = this.of();
    const wrap = [...root.querySelectorAll<HTMLElement>('.page-wrap')].at(-1);
    if (!wrap || root.querySelector(FORM_FOOT)) return 0;
    mark.style.removeProperty(TAIL);
    const below = mark.getBoundingClientRect().top - wrap.getBoundingClientRect().bottom;
    return Math.abs(below) > 2 ? 0 : parseFloat(getComputedStyle(wrap).paddingBottom) || 0;
  }
}
