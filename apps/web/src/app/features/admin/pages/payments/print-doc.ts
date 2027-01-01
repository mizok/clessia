/**
 * 開一個乾淨的視窗印，**不用 `@media print` 藏東西**。
 *
 * dialog 是 modal，`window.print()` 會連同背後的遮罩與列表一起印出去；要壓掉它們
 * 得寫全域規則。搬一份節點到空白視窗換來的是「印出來就是紙上該有的樣子」，而且列印版面
 * 本來就跟螢幕版面不同 —— 那段樣式不是重複，是專門為紙寫的。
 *
 * 節點用 `importNode` 搬，不拼 HTML 字串 —— 學生姓名與備註是使用者輸入。
 * **要在點擊的同一個 tick 呼叫**，不然彈出視窗會被擋。回 false＝被擋了，呼叫端負責講。
 */
export function printDoc(node: HTMLElement, title: string): boolean {
  const win = openPrintWindow();
  if (!win) return false;
  fillPrintWindow(win, node, title);
  return true;
}

/**
 * 先開視窗、資料到了再填（退費證明要先向伺服器讀快照，#3505）：開視窗要在點擊的同一個 tick，
 * 等 fetch 回來才開會被擋。讀失敗呼叫端要 `win.close()`。
 */
export function openPrintWindow(): Window | null {
  return window.open('', '_blank', 'width=820,height=1000');
}

export function fillPrintWindow(win: Window, node: HTMLElement, title: string): void {
  win.document.title = title;
  const style = win.document.createElement('style');
  style.textContent = PRINT_STYLES;
  win.document.head.appendChild(style);
  win.document.body.appendChild(win.document.importNode(node, true));

  // 有些瀏覽器要等一個 tick 才量得到版面
  win.setTimeout(() => {
    win.focus();
    win.print();
    win.close();
  }, 0);
}

/** 彈出視窗被擋時的提示（帳單詳情與收款結果共用） */
export const PRINT_BLOCKED_TOAST = {
  severity: 'warn',
  summary: '無法開啟列印視窗',
  detail: '瀏覽器擋掉了彈出視窗，請允許本站的彈出視窗後再試',
} as const;

/** 紙上的版面。螢幕的 design token 在新視窗裡不存在，所以這裡是自足的絕對值 */
const PRINT_STYLES = `
  body { font-family: "Noto Sans TC", system-ui, sans-serif; color: #18181b; margin: 32px; }
  .print-doc__title { font-size: 20px; font-weight: 700; margin: 0 0 4px; }
  .print-doc__subtitle { font-size: 12px; color: #71717a; margin: 0 0 20px; }
  .print-doc__meta { font-size: 13px; line-height: 1.9; margin-bottom: 20px; }
  .print-doc__meta dt { display: inline; font-weight: 600; }
  .print-doc__meta dd { display: inline; margin: 0 16px 0 4px; }
  .print-doc__table { width: 100%; border-collapse: collapse; font-size: 13px; }
  .print-doc__table th, .print-doc__table td { border-bottom: 1px solid #e4e4e7; padding: 8px 4px; text-align: left; }
  .print-doc__table th { font-weight: 600; }
  /* 要壓過上面 th／td 的 text-align: left（原本金額欄其實靠左） */
  .print-doc__table .print-doc__amount { text-align: right; font-variant-numeric: tabular-nums; }
  .print-doc__total { font-size: 15px; font-weight: 700; text-align: right; margin-top: 16px; }
  .print-doc__section { font-size: 14px; font-weight: 700; margin: 28px 0 8px; }
  .print-doc__subtotal { font-size: 13px; font-weight: 600; text-align: right; margin-top: 8px; }
  .print-doc__note { font-size: 12px; color: #71717a; margin-top: 24px; }
  .print-doc__terms { font-size: 12px; line-height: 1.7; margin: 0; white-space: pre-line; }
  .print-doc__sign { margin-top: 48px; font-size: 13px; display: flex; justify-content: space-between; }
  .print-doc__header { font-size: 13px; line-height: 1.7; margin-bottom: 16px; }
  .print-doc__lines { font-size: 13px; line-height: 1.9; margin: 0 0 16px; padding-left: 20px; }
`;
