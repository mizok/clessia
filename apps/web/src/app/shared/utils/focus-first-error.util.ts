/**
 * 送出被擋時，捲到第一個有錯的欄位並把游標放進去（#1665 公開表單的做法，#3566 提出來共用）。
 *
 * 預設認 `aria-invalid="true"`，照畫面順序取第一個；標記在外框上的表單給自己的選擇器——捲外框、游標進裡面的
 * 輸入框（勾選框不搶游標）。捲的是欄位所在的捲動區；減少動態時直接到位。
 */
export function focusFirstError(host: HTMLElement, selector = '[aria-invalid="true"]'): void {
  // 錯誤標記要等這一輪變更偵測畫上去
  requestAnimationFrame(() => {
    const at = host.querySelector<HTMLElement>(selector);
    if (!at) return;
    const smooth = !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    at.scrollIntoView?.({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
    const field = at.matches('input, textarea, [role="combobox"]')
      ? at
      : at.querySelector<HTMLElement>('input:not([type=checkbox]):not([type=radio]), textarea');
    field?.focus({ preventScroll: true });
  });
}
