/**
 * 守「動態時長走 token」（#3201）：超過 150ms 的字面時長一出現就紅，要改用 styles.css 的 `--motion-*`
 * （TS 用 `motionMs()`），不然調 `--motion-scale` 時那一處不會跟著變。
 *
 * 150ms 以內算狀態回饋（hover、按下、顏色），不管；無限循環（骨架掃光、轉圈）不管。
 * 邊界：看不到「150ms 以內但其實是位移」的，也看不到從變數組出來的時長 —— 那兩種靠 review。
 */
const LIMIT_MS = 150;

/** 刻意不跟倍率走的，要加一條就寫理由 */
const EXEMPT = [
  'session-flash 1.6s', // 課堂閃框：停留給人找到，不是移動
  'transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1)', // 匯入圖示的 hover
  'opacity_1s_ease', // 流場背景淡入，環境裝飾
  'vt-fade-out_1.5s', // 更新結果字的停留後淡出
  'stroke-dashoffset 1s linear', // 倒數圈，一格一秒
  'duration-500', // 老師課表標出那一堂的外框色
];

const PATTERNS = [
  /\bduration-(?:\[[^\]]*\]|\d+)/g,
  /\[transition:[^\]]*\]|animate-\[[^\]]*\]/g,
  /(?<![\w-])(?:transition|animation)(?:-duration)?\s*:\s*[^;{}]*;/g,
  /\.transition\s*=\s*[^;]*;|\[style\.transition\]="[^"]*"/g,
  /(?<![\w-])duration:\s*\d+/g,
  // 元件覆寫 token 時也要乘倍率（`calc(0.22s*var(--motion-scale))`），不能蓋成固定值
  /--(?:motion|text-swap)-[a-z-]+:\s*(?!calc)\d*\.?\d+m?s\b/g,
];

/**
 * @param {Array<{ path: string, text: string }>} files
 * @returns {Array<{ path: string, snippet: string }>}
 */
export function motionLiteralViolations(files) {
  const out = [];
  for (const { path, text } of files) {
    const src = text.replace(/\/\*[\s\S]*?\*\/|<!--[\s\S]*?-->/g, '');
    for (const re of PATTERNS) {
      for (const [hit] of src.matchAll(re)) {
        if (/\binfinite\b|_infinite/.test(hit) || EXEMPT.some((e) => hit.includes(e))) continue;
        const times = [...hit.matchAll(/(?<![\w.])(\d*\.?\d+)(ms|s)(?![a-z])/g)].map(
          (m) => Number(m[1]) * (m[2] === 's' ? 1000 : 1),
        );
        // `_0.3s_`：底線是 \w，上面的邊界擋不住，另外抓
        for (const m of hit.matchAll(/_(\d*\.?\d+)(ms|s)(?=[_,\]])/g))
          times.push(Number(m[1]) * (m[2] === 's' ? 1000 : 1));
        const bare = /^duration(?:-|:\s*)(\d+)$/.exec(hit);
        if (bare) times.push(Number(bare[1]));
        if (times.some((t) => t > LIMIT_MS))
          out.push({ path, snippet: hit.replace(/\s+/g, ' ').slice(0, 140) });
      }
    }
  }
  return out;
}
