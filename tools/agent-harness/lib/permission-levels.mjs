/** `PERMISSION_LEVEL` 的內容，「權限=級別」逐項；找不到＝空字串 */
function levelsOf(source) {
  const at = source.indexOf('export const PERMISSION_LEVEL');
  if (at === -1) return '';
  return [
    ...source
      .slice(at, source.indexOf('};', at))
      .matchAll(/^  ([a-z_]+): '(basic|advanced|owner)'/gm),
  ]
    .map(([, permission, level]) => `${permission}=${level}`)
    .join(', ');
}

/**
 * 普通／高級的分級，API 與 web 要同一份（#3705）：分得不一樣，畫面給出去的那組就跟 API 認的對不上。
 * 兩邊都讀不到時兩個空字串相等，那也是壞掉。沒問題回 null
 */
export function permissionLevelProblem(apiSource, webSource) {
  const [api, web] = [levelsOf(apiSource), levelsOf(webSource)];
  if (api && api === web) return null;
  return (
    '前端與 API 的權限分級（PERMISSION_LEVEL）不一致或讀不到（#3705）：\n' +
    `      API：${api || '（沒有）'}\n` +
    `      web：${web || '（沒有）'}`
  );
}
