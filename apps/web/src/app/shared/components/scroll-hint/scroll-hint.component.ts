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

/** 離底不到這麼多就算到底，只差一點點不用提示 */
const NEAR_END_PX = 24;
/** 手機整頁表單黏在底部的「取消／建立」那列：箭頭要在它上面 */
const FORM_FOOT = '.form-page .form-dialog__footer';

/**
 * 「還能往下捲」的箭頭（#3552，擁有者 12-27 選「一直輕輕漂，捲到底才消失」）。只是提示，不能按。
 *
 * 放在捲動區**後面**當兄弟（宿主不佔高度，箭頭往上疊在捲動區下緣），才不會跟著捲走、跟著左右滑。
 * 判斷：在捲動區最後放一個不佔高度的記號，用 `IntersectionObserver` 看它露出來沒——
 * 內容變長變短、捲到底都會更新，捲動時不算版面。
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

  constructor() {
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
}
