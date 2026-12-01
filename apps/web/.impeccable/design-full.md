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

> 由 `$impeccable document` 從 `src/styles.css`、`src/tailwind.css`、`src/app/app.config.ts` 的 PrimeNG preset
> 與 A6 設計稿（`../../.design-explorations/973-layout/a6-editorial/`）掃出來，2026-12-01。
> **值的真相在 `src/styles.css` 的 `:root`**（c11：這裡是映射，不是第二份來源）；token 改了就重跑 document。
> 裁定的出處：`../../kb/wiki/architecture/design-language.md`（方向 D）、`../../kb/wiki/architecture/a6-adoption-rules.md`（R1–R7 與 R5 表）。

## Overview

**Creative North Star: "朝氣的編輯台"**

把補習班每天的名冊、課表、帳本當成一份正在排版的刊物：白紙是工作面，資料是版面，
章名用大字與負字距壓住頁邊，數字一律等寬對齊。版面本身不喧嘩，喧嘩的只有刊頭——
每一頁開場的那一道暖橘色帶，亮橘配近黑字，像運動品牌的海報那樣明快，而不是像警示牌。

氣質是**明快、溫暖**。明快來自亮橘與近黑的高對比、短句、少裝飾、少細線；溫暖來自整組偏暖的灰階
（不是冷灰）、Noto Sans TC 的筆畫，以及灰底分區取代框線的柔和。密度刻意高：這是行政每天盯著看的工具，
一屏要放得下一班的名單，手機優先但桌機不劣化。

已否決、不要再試的方向：冷灰＋天藍的「安全」配色（使用者評為無聊，2026-02 版）；黑色塊當結構
（A4，手機黑面太多）；橘當狀態色（O1：橘只代表品牌與位置）；要使用者點了才懂的說明按鈕。

**Key Characteristics:**

- 四種面各司其職：橘＝品牌與位置、黑＝全站導覽與暫時出現的操作、白＝內容、灰＝次要分區與收起來的東西
- 橘面上一律近黑字（6.32:1），白字壓亮橘只有 2.85:1 所以禁用
- 語意色（草綠、琥珀、硃紅）只活在白面，不上橘也不上黑
- 編輯排版手法：章名大字、負字距、tabular 數字、以留白與灰底分區取代框線
- 手機優先：可點元素基底 44px，桌機用 `wide:`（≥861px）縮小，coarse pointer 一律 44
- 扁平：幾乎沒有陰影，層次靠字重、灰階與一條近黑細線

## Colors

暖橘只出現在入口，其餘是一組偏暖的灰與紙白；語意色是借來的、只在白面上說話。

### Primary

- **朝陽橘 sunrise** (#ff6a3d, `--accent-vivid`): 大面積色面專用——每頁的開場橘帶、登入頁品牌面、主要按鈕底。上面一律配近黑字。
- **晨光橘 sunrise-2** (#ff8557, `--accent-vivid-2` / `--accent-400`): 橘帶漸層的亮端、主要按鈕 hover、淺色邊框。
- **磚橘 brick** (#c93f14, `--accent-500`): 白面上要寫橘字或畫焦點框時用它（對白 5.31:1）。PrimeNG 的 primary 500、focus ring、表單聚焦框色都是它。
- **深磚 brick-deep** (#a8340f, `--accent-600`): 白面上的純文字橘（6.64:1），連結 hover 等更深的一階。
- **蜜桃 peach / peach-tint** (#ffdcce / #fff0ea, `--accent-100` / `--accent-50`): 淺底與淺邊框，標示「跟品牌有關」的區塊，不當狀態色。

### Neutral

- **紙白 paper** (#ffffff, `--surface-card`): 內容面。表格、名冊、帳本都在白上。
- **暖紙 paper-warm / paper-tint** (#faf9f8 / #f5f3f1, `--zinc-50` / `--zinc-100`): 頁面底色與「灰面」——摘要列、收合區、工具列、次要資訊區、表單區塊的底。灰上的字用 ink-soft 以上。
- **細線 rule / rule-strong** (#ebe7e4 / #ddd8d4, `--zinc-200` / `--zinc-300`): 分隔線、輸入框與 chip 的邊框。
- **淡墨 ink-faint** (#a89f99, `--zinc-400`): 只當邊框 hover 與小圖示；**對白 2.6:1，不能當文字**（已知債，117 處待清）。
- **弱墨 ink-muted** (#786f69, `--zinc-500`, `--text-muted`): 次要文字、placeholder、計數。
- **軟墨 ink-soft / ink-2** (#57504b / #3d3733, `--zinc-600` / `--zinc-700`): 灰面上的正文、章節副行、品牌 mark 的側面。
- **墨黑 ink** (#1a1614, `--zinc-900`): 主文字、黑面（頁首）的底、橘面上的字。不是純黑。

### Semantic（只活在白面）

- **草綠 leaf** (#15803d / 底 #dcfce7): 已完成、已繳、已到。
- **琥珀 amber** (#b45309 文字、#92400e chip 內字 / 底 #fffbeb #fef3c7 #fde68a): 待處理、逾期提醒。**警示不借橘**，橘專屬品牌。
- **硃紅 vermilion** (#dc2626 / #b91c1c / 底 #fee2e2 #fecaca): 錯誤、危險動作（登出、作廢）。

### Named Rules

**The One Band Rule.** 橘在內部頁只出現一次：開場那一道帶。橫線以下回到白與灰，主要按鈕以外不再有橘面。
**The Ink-on-Orange Rule.** 橘面上只有近黑字：主要文字實色 `--band-ink`、次要字 `--band-ink-muted`（不透明度地板 0.78，取 0.80）、非文字描邊 `--band-rule`（0.60）。不用透明度做更多層次，層次交給字級與字重；harness A-band-contrast 把關。
**The Orange-Is-Not-Status Rule（O1）.** 橘代表品牌與「你現在在哪」（目前頁底線、選中日期、步驟頁下一步），不代表任何狀態；狀態用草綠、琥珀、硃紅，而且不上橘、不上黑。

## Typography

**Display Font:** Inter（with Noto Sans TC 承接中文，再退到系統字）
**Body Font:** 同一組；中文落在 Noto Sans TC
**Label/Mono Font:** 無獨立等寬字；數字用 `font-variant-numeric: tabular-nums`

**Character:** 一套字做完所有事，靠尺寸、字重與字距分層。大字一律收緊字距（-0.02 到 -0.04em）、小字回到 normal；數字永遠等寬，讓名冊與帳本對得齊。

### Hierarchy

- **Display**（700，48px，1.14，-0.035em）: 開場橘帶那句話；人名或班名版本 72px / 1 / -0.04em。只在橘帶上出現。
- **Big Number**（700，40–44px，1，-0.04em，tabular）: 橘帶上的統計、章頭頁邊的大字（時段、年級、狀態）。
- **Headline**（700，28px，1.2，-0.025em）: 白面的區段標題（`sec__title`）。
- **Title**（700，20px，1.2，-0.02em）: 對話框 h2、字標 Clessia（頁首 20/24px，-0.04em）。
- **Body**（400，14px，1.5）: 表格、表單、正文；列表密度高的地方用 **Body-dense** 13px。
- **Label**（600，12px，1.5）: 欄位標籤、小標；chip 文字 13px/600。
- **Caption**（400–500，11px）: 計數、單位、時間戳；9px 只給極小的角標。

### Named Rules

**The Tight-Big Rule.** 任何 ≥20px 的字都帶負字距；它裡面的小字（單位、狀態小標）用 `tracking-normal` 重設回來。
**The Tabular Rule.** 會對齊、會變動的數字（計數、金額、日期格、分頁）一律 tabular-nums。

## Layout

- **容器**：內容寬最多 1120px 置中（A6 `.wrap`），左右內距 `clamp(16px, 4%, 48px)`；手機最小 16px 邊距。
- **斷點**：`sm 640 / md 768 / lg 1024 / xl 1280` 給頁內細排；**殼與頁面的桌機版面一律用 `wide:`（≥861px）**。容器查詢用專案自己的 640/768/1024/1280。
- **頁的骨架**：黑色頂欄（56px，字標＋水平導覽＋搜尋＋分校）→ 一道開場橘帶（高度由內容決定，流場住在裡面，不黏住）→ 白面；白面向上壓進橘帶 `--band-seam` 28px 讓兩塊交扣成一個構圖。
- **章法**：白面用「章」分區（`chap`）：頁邊 208px 的大字（時段／年級／狀態）黏在左側，右邊是正文；章頭 sticky 落點 24px。
- **密度**：4px 基準的間距階（4/8/12/16/20/24/32/36/40/48）。表格與名冊密度高，列高由 44px 觸控下限撐起；桌機 `wide:` 可縮到 36px。
- **手機**：導覽掉到第二列可橫捲；頁面動作收進右下角的浮動 dock；對話框變成貼底抽屜，底部留白 24px＋safe-area。
- **禁 viewport 單位**（憲法 c6）：高度用 directive 寫入的 `--window-height` 等變數算。

## Elevation & Depth

扁平為本。層次靠四種面（橘、黑、白、灰）的色面切換、一條近黑或 `rule` 細線，以及字重；元件在靜止時沒有陰影。
陰影只給**真的浮在頁面上的東西**：浮層選單、手機右下角的動作 dock、捲離頂端的頁首下緣。

### Shadow Vocabulary

- **shadow-sm** (`0 1px 2px rgba(0,0,0,.04)`): 幾乎看不見的貼合感，卡片類極少用。
- **shadow-md** (`0 4px 6px -1px rgba(0,0,0,.05), 0 2px 4px -1px rgba(0,0,0,.03)`): 浮層與選單。
- **dock** (`0 10px 28px -8px rgb(26 22 20 / 28%)`): 手機固定在右下的動作列。
- **header-scrolled** (`0 6px 16px -6px rgb(26 22 20 / 28%)`): 頁首只有在內容捲離頂端時才長出下陰影。

### Named Rules

**The Flat-At-Rest Rule.** 靜止的表面沒有陰影；陰影是「這東西浮在上面」的訊號，不是裝飾。
**The Gray-Is-Not-Disabled Rule.** 灰面代表次要與收起來，停用的控制項另有 disabled 樣式（zinc-200 底、zinc-600 字、not-allowed 游標），不要讓灰底區塊看起來像不能用。

## Shapes

小圓角、直邊為主：`sm 4 / md 6 / lg 8 / xl 10`。按鈕與輸入框 6px、面板與橘帶 8–10px、chip 與頭像全圓。
邊框 1px，顏色 `rule`（#ebe7e4）或 `rule-strong`；聚焦時邊框換成 `ink` 或 `brick`，不另加光暈。
橘帶四角 10px 圓角、白面向上交扣；對話框桌機置中、手機貼底（上緣圓角、下緣貼齊）。

## Components

### Buttons

- **Shape:** 小圓角（6px）；基底高度 44px，桌機 `wide:h-9`（36px），coarse pointer 永遠 44。
- **Primary（A6 `btn--cta`）:** 朝陽橘底＋墨黑字（#ff6a3d / #1a1614，6.32:1），padding 8×16；hover 換晨光橘（7.48:1）；focus 外框 2px 磚橘、offset 2px（icon-only 文字鈕的框畫在裡面，offset -2px）。
- **Secondary / Outlined:** 白底、1px `rule-strong` 邊、墨黑字；hover 邊框變 `ink-muted`。
- **Ghost / Text:** 透明底、墨黑字，hover `paper-tint` 底；分頁鈕、列尾「⋯」都是這種。
- **Danger:** 硃紅文字或硃紅底白字，只給登出、作廢、刪除。
- **Disabled:** 跟 severity 脫鉤，一律 `rule` 底＋`ink-soft` 字（6.44:1）、`cursor: not-allowed`、不透明度 1——「灰階＝按不了」，不是「同一顆變淡」。

### Chips（filter-chip、data-chip）

- **Style:** 全圓（9999px）、白底、1px `rule-strong` 邊、13px/600 字、高 36px。
- **State:** 選中時邊框與字轉墨黑；琥珀 chip 的字用 `amber-deep`（#92400e）才能壓住 hover 的 #fde68a 底。

### Cards / Containers

- **Corner Style:** 8px（面板）、10px（橘帶）。
- **Background:** 主要內容白；次要分區、摘要列、表單區塊用 `paper-tint` 灰面。
- **Shadow Strategy:** 無（見 Elevation）。
- **Border:** 多半不畫，靠灰面分區；需要時 1px `rule`。
- **Internal Padding:** 16–20px；橘帶手機 20、桌機 32。

### Inputs / Fields

- **Style:** 白底、1px `rule-strong`（#ddd8d4）邊、6px 圓角、高 44px、左右內距 14px、14px/500 字；placeholder `ink-muted`。
- **Hover / Focus:** hover 邊框 `ink-muted`；focus 邊框轉墨黑（原生）或磚橘（PrimeNG），無光暈。
- **Error / Disabled:** PrimeNG `.p-invalid` 硃紅邊；disabled 同按鈕的灰階規則。
- **Checkbox / Radio:** 勾選態墨黑底（#1a1614），不是橘——橘不表示狀態。

### Navigation

- **頂欄**：墨黑底 56px，字標白色 20/24px 粗體 -0.04em，品牌 mark 三片全白；導覽是**文字連結**，不是色塊：`rule-strong` 灰字 14px/500，hover 轉白並長出 1.5px 淡底線，目前頁白字 600＋白底線。
- **手機**：導覽掉到第二列（白底、可橫捲、無捲軸），帳戶只留頭像，頁面動作收進右下 dock。
- **橘帶上的連結**：近黑文字＋1.5px `band-rule` 底線，hover 底線轉實色；不做按鈕。

### Page Band（簽名元件）

每頁開場的那一道橘帶：`--band-surface` 三段式漸層（140deg，朝陽橘 0–46% → 晨光橘 100%，中間停點防止大面積平塗偏鮭魚色），
10px 圓角，流場動畫（canvas 2D、散度為零的旋度場）用遮罩壓在右側，字在左、線在右。
內容是這一頁的那句話（Display 48px）、副句（16px/500，`band-ink-muted`）、一排 tabular 大數字。白面向上壓進 28px。

### Dialog Frame（app-dialog-frame）

h2 20px 粗體＋右上 ✕（手機 44、桌機 40）、**不放副標**；寬 sm 420 / md 520 / lg 760；內距左右 24（手機 16）；
底部動作列 sticky、次要在左主要在右；手機貼底抽屜底部留白 24＋safe-area；進場 200ms `--arrive`、出場 140ms `--leave`（貼底 240/160）。

### Motion

全站只有兩條曲線：`--arrive cubic-bezier(.23,1,.32,1)`、`--leave cubic-bezier(.4,0,1,1)`；出場永遠比進場短。
換頁只動內容區（view transition，往深從右進、返回從左、同層 12px 淡入）；頁內新列從上方 4px 淡入 240ms、數字變化從下方 4px 淡入 170ms。
持續動態（流場）只住在入口面，**資料表格後面永遠不放**；`prefers-reduced-motion` 時直接到終態、流場停成靜態一幀。

## Do's and Don'ts

### Do:

- **Do** 每頁一道橘帶開場，橫線以下回到白與灰；主要按鈕是白面上唯一的橘面。
- **Do** 橘面上用 `--band-ink` / `--band-ink-muted` / `--band-rule` 三個 token，不自己調透明度。
- **Do** 用灰面（`paper-tint`）分出次要區塊，減少細線。
- **Do** 大字收字距、數字 tabular、章名壓頁邊。
- **Do** 可點元素基底 44px；桌機才用 `wide:` 縮小。
- **Do** 白面上要橘字用 `brick`（#c93f14）或 `brick-deep`，不用 `sunrise`。
- **Do** 停用一律灰階＋not-allowed；焦點一律看得見（R6）。

### Don't:

- **Don't** 白字壓亮橘（2.85:1）；**Don't** 語意色上橘或上黑。
- **Don't** 用橘表示狀態、完成、警示；**Don't** 用 `ink-faint`（zinc-400）當文字。
- **Don't** 黑色塊當結構：黑只給頂欄與暫時出現的操作列。
- **Don't** 給靜止的卡片陰影或立體感；**Don't** 在元件裡自寫進出場動畫（只有 `styles.css` 那一段）。
- **Don't** 用 viewport 單位（c6）、`*ngIf`（c7）、裝飾器 API（c8）。
- **Don't** 加「說明按鈕」或要使用者點了才懂的提示；用字沿用行政熟悉的說法（切換身分、帳號設定、批次調整課堂）。
- **Don't** 回到冷灰＋天藍，也不要把橘散成小色點。
