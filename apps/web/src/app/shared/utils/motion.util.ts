/**
 * 給 WAAPI 與計時器用的時長，跟 CSS 同一份 token（styles.css `:root`，#3201）。
 * 這張表是 1.0 倍的值，只在變數讀不到（測試環境沒有樣式表）時用；motion.util.spec.ts 盯著它跟 styles.css 同值。
 */
export const MOTION_BASE_MS = {
  '--motion-enter': 200,
  '--motion-exit': 140,
  '--motion-value': 170,
  '--motion-drawer-exit': 200,
  '--motion-height-max': 500,
  '--motion-pane': 320,
  '--motion-settle-min': 300,
  '--motion-settle-max': 540,
  '--motion-launch-slide': 420,
  '--motion-launch-open': 360,
  '--motion-launch-fade': 160,
  '--text-swap-exit': 350,
  '--text-swap-enter': 650,
} as const;

/** 毫秒，已乘 `--motion-scale`。自訂屬性不會先算好，讀回來是 `calc(0.2s * 1.25)` 這種字，所以在這裡乘 */
export function motionMs(token: keyof typeof MOTION_BASE_MS): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(token);
  const m = /([\d.]+)(ms|s)(?:\s*\*\s*([\d.]+))?/.exec(raw);
  if (!m) return MOTION_BASE_MS[token];
  return Number(m[1]) * (m[2] === 's' ? 1000 : 1) * Number(m[3] ?? 1);
}
