---
name: Clessia
description: 補習班管理系統的視覺系統——白紙工作面、每頁一道暖橘入口帶、近黑字、編輯排版的章法
colors:
  paper: '#ffffff'
  paper-warm: '#faf9f8'
  paper-tint: '#f5f3f1'
  rule: '#ebe7e4'
  rule-strong: '#ddd8d4'
  ink-faint: '#a89f99'
  ink-muted: '#786f69'
  ink-soft: '#57504b'
  ink-2: '#3d3733'
  ink-deep: '#2a2523'
  ink: '#1a1614'
  sunrise: '#ff6a3d'
  sunrise-2: '#ff8557'
  brick: '#c93f14'
  brick-deep: '#a8340f'
  brick-darkest: '#8c2a0b'
  peach-tint: '#fff0ea'
  peach: '#ffdcce'
  peach-2: '#ffc9b3'
  band-ink-muted: 'rgb(26 22 20 / 80%)'
  band-rule: 'rgb(26 22 20 / 60%)'
  leaf-tint: '#dcfce7'
  leaf: '#15803d'
  amber-tint: '#fffbeb'
  amber-2: '#fef3c7'
  amber-3: '#fde68a'
  amber: '#b45309'
  amber-deep: '#92400e'
  vermilion-tint: '#fee2e2'
  vermilion-2: '#fecaca'
  vermilion: '#dc2626'
  vermilion-deep: '#b91c1c'
typography:
  display:
    fontFamily: "Inter, 'Noto Sans TC', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: '48px'
    fontWeight: 700
    lineHeight: 1.14
    letterSpacing: '-0.035em'
  headline:
    fontFamily: "Inter, 'Noto Sans TC', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: '28px'
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: '-0.025em'
  title:
    fontFamily: "Inter, 'Noto Sans TC', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: '20px'
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: '-0.02em'
  body:
    fontFamily: "Inter, 'Noto Sans TC', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: '14px'
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: '0em'
  body-dense:
    fontFamily: "Inter, 'Noto Sans TC', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: '13px'
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: '0em'
  label:
    fontFamily: "Inter, 'Noto Sans TC', -apple-system, BlinkMacSystemFont, sans-serif"
    fontSize: '12px'
    fontWeight: 600
    lineHeight: 1.5
    letterSpacing: '0em'
rounded:
  sm: '4px'
  md: '6px'
  lg: '8px'
  xl: '10px'
  full: '9999px'
spacing:
  '1': '4px'
  '2': '8px'
  '3': '12px'
  '4': '16px'
  '5': '20px'
  '6': '24px'
  '8': '32px'
  '9': '36px'
  '10': '40px'
  '12': '48px'
components:
  button-primary:
    backgroundColor: '{colors.sunrise}'
    textColor: '{colors.ink}'
    typography: '{typography.body}'
    rounded: '{rounded.md}'
    padding: '8px 16px'
    height: '44px'
  button-primary-hover:
    backgroundColor: '{colors.sunrise-2}'
    textColor: '{colors.ink}'
  button-secondary:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.ink}'
    typography: '{typography.body}'
    rounded: '{rounded.md}'
    padding: '8px 16px'
    height: '44px'
  button-ghost:
    backgroundColor: 'transparent'
    textColor: '{colors.ink}'
    rounded: '{rounded.md}'
    padding: '8px'
    height: '44px'
  button-disabled:
    backgroundColor: '{colors.rule}'
    textColor: '{colors.ink-soft}'
  nav-link:
    backgroundColor: 'transparent'
    textColor: '{colors.rule-strong}'
    typography: '{typography.body}'
    padding: '2px 0'
    height: '44px'
  nav-link-current:
    backgroundColor: 'transparent'
    textColor: '{colors.paper}'
  filter-chip:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.ink-deep}'
    typography: '{typography.body-dense}'
    rounded: '{rounded.full}'
    padding: '0 12px'
    height: '36px'
  input-text:
    backgroundColor: '{colors.paper}'
    textColor: '{colors.ink}'
    typography: '{typography.body}'
    rounded: '{rounded.md}'
    padding: '0 14px'
    height: '44px'
  page-band:
    backgroundColor: '{colors.sunrise}'
    textColor: '{colors.ink}'
    rounded: '{rounded.xl}'
    padding: '32px'
  card-section:
    backgroundColor: '{colors.paper-tint}'
    textColor: '{colors.ink}'
    rounded: '{rounded.lg}'
    padding: '16px 20px'
---

# Design System: Clessia

<!-- impeccable:design-map -->

Name: Clessia
Colors: primary: sunrise #ff6a3d; neutral: ink #1a1614; semantic: leaf #15803d; primary: brick #c93f14; neutral: paper #ffffff; semantic: amber #b45309; semantic: vermilion #dc2626
Fonts: Inter (display, headline, title, body, body-dense, label)
Spacing: 1 4px, 2 8px, 3 12px, 4 16px, 5 20px, 6 24px, 8 32px, 9 36px, 10 40px, 12 48px
Radius: sm 4px, md 6px, lg 8px, xl 10px, full 9999px
North Star: "朝氣的編輯台"
Rules:

- The One Band Rule. 橘在內部頁只出現一次：開場那一道帶。橫線以下回到白與灰，主要按鈕以外不再有橘面。
- The Ink-on-Orange Rule. 橘面上只有近黑字：主要文字實色 `--band-ink`、次要字 `--band-ink-muted`（不透明度地板 0.78，取 0.80）、非文字描邊 `--band-rule`（0.60）。不用透明度做更多層次，層次交給字級與字重；harness A-band...
- The Tight-Big Rule. 任何 ≥20px 的字都帶負字距；它裡面的小字（單位、狀態小標）用 `tracking-normal` 重設回來。
- The Tabular Rule. 會對齊、會變動的數字（計數、金額、日期格、分頁）一律 tabular-nums。
- The Flat-At-Rest Rule. 靜止的表面沒有陰影；陰影是「這東西浮在上面」的訊號，不是裝飾。
- (+1 more)
  Elevation:
- shadow-sm: 0 1px 2px rgba(0,0,0,.04)
- shadow-md: 0 4px 6px -1px rgba(0,0,0,.05), 0 2px 4px -1px rgba(0,0,0,.03)
- dock: 0 10px 28px -8px rgb(26 22 20 / 28%)
- header-scrolled: 0 6px 16px -6px rgb(26 22 20 / 28%)
  Don't:
- Don't 白字壓亮橘（2.85:1）；Don't 語意色上橘或上黑。
- Don't 用橘表示狀態、完成、警示；Don't 用 `ink-faint`（zinc-400）當文字。
- Don't 黑色塊當結構：黑只給頂欄與暫時出現的操作列。
- Don't 給靜止的卡片陰影或立體感；Don't 在元件裡自寫進出場動畫（只有 `styles.css` 那一段）。
- Don't 用 viewport 單位（c6）、`*ngIf`（c7）、裝飾器 API（c8）。
- Don't 加「說明按鈕」或要使用者點了才懂的提示；用字沿用行政熟悉的說法（切換身分、帳號設定、批次調整課堂）。
- Don't 回到冷灰＋天藍，也不要把橘散成小色點。
  Map: src/styles.css
  Map: src/tailwind.css
  Map: src/app/app.config.ts
  Full: .impeccable/design-full.md (read a section when you need its detail)
