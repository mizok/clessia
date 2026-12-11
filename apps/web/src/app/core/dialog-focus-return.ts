/**
 * 對話框關閉後，鍵盤使用者的焦點回到打開它的那顆鈕（WCAG 2.4.3）。
 *
 * 全站對話框走 PrimeNG DynamicDialog（約 50 個開啟點、`showHeader:false`），關閉時焦點掉回 `<body>`，
 * 鍵盤使用者得從頁首重新 Tab。改一個全域觀察點，比在每個開啟點記一次觸發鈕可靠：
 * - 記最近幾次 focusin 的元素；`.p-dialog-mask` 出現時（焦點多半已經進了對話框），取最近一個**不在這一層裡**的當觸發鈕
 * - 那一層移除、焦點在 `<body>`、且最後一次操作是鍵盤，就把焦點還給記下的元素（還在 DOM 裡才還）
 * - 疊兩層時，內層關閉還給的是外層裡的元素
 * 滑鼠操作不還焦點（Safari 點按鈕不會聚焦，還回去反而跳到過期的元素）。
 */
export function watchDialogFocusReturn(doc: Document): () => void {
  const trail: Element[] = []; // 最近幾次 focusin，新的在後
  let keyboard = false;
  const opener = new WeakMap<Element, { el: Element | null; keyboard: boolean }>();

  const onFocusIn = (e: Event) => {
    if (!(e.target instanceof Element)) return;
    trail.push(e.target);
    if (trail.length > 8) trail.shift();
  };
  const onKey = () => (keyboard = true);
  const onPointer = () => (keyboard = false);
  doc.addEventListener('focusin', onFocusIn, true);
  doc.addEventListener('keydown', onKey, true);
  doc.addEventListener('pointerdown', onPointer, true);

  const masks = new Set<Element>();
  const observer = new MutationObserver(() => {
    const now = new Set(doc.querySelectorAll('.p-dialog-mask'));
    for (const m of now) {
      if (masks.has(m)) continue;
      const el = [...trail].reverse().find((t) => t.isConnected && !m.contains(t)) ?? null;
      opener.set(m, { el, keyboard });
    }
    for (const m of masks) {
      if (now.has(m)) continue;
      const from = opener.get(m);
      const active = doc.activeElement;
      if (from?.keyboard && from.el?.isConnected && (!active || active === doc.body)) {
        (from.el as HTMLElement).focus?.();
      }
    }
    masks.clear();
    for (const m of now) masks.add(m);
  });
  observer.observe(doc.body, { childList: true, subtree: true });

  return () => {
    observer.disconnect();
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('keydown', onKey, true);
    doc.removeEventListener('pointerdown', onPointer, true);
  };
}
