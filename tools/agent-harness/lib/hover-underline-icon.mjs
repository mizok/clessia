/**
 * 守「hover 底線只畫在文字上」（#3050，擁有者 12-12）。
 *
 * `<a>`／`<button>` 是 inline-flex 時，`hover:underline` 會傳到每個 flex 子項 —— icon 也是子項，
 * 於是底線從「›」一路畫到字尾。修法：底線放在文字 `<span>` 上（`group/link` ＋ `group-hover/link:underline`）。
 *
 * 判準：開標籤的 class 有 `hover:underline`（不含 `hover:underline-offset-*`），而元素內容含
 * `<i class="pi …">` 或 `<svg`。存量 0，所以不走帳本：一出現就紅。
 *
 * 邊界：跟 aria-icon-button 一樣用正則掃 template，巢狀同名標籤（button 裡又有 button）會截在第一個關標籤。
 */
const HOVER_UNDERLINE = /class="(?:[^"]*\s)?hover:underline(?=\s|")/;
const ICON = /<i\b[^>]*class="[^"]*\bpi\b|<svg\b/;

/**
 * @param {Array<{ path: string, text: string }>} files
 * @returns {Array<{ path: string, snippet: string }>}
 */
export function hoverUnderlineIconViolations(files) {
  const out = [];
  for (const { path, text } of files) {
    for (const m of text.matchAll(/<(a|button)\b((?:"[^"]*"|[^>"])*)>(.*?)<\/\1\s*>/gs)) {
      if (!HOVER_UNDERLINE.test(m[2]) || !ICON.test(m[3])) continue;
      out.push({ path, snippet: m[0].replace(/\s+/g, ' ').trim().slice(0, 140) });
    }
  }
  return out;
}
