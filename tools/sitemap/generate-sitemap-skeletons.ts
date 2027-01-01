/**
 * 從 `routes-catalog.ts` 生成 UI 地圖的骨架檔（issue #685 Phase 0）。
 *
 *   npx tsx tools/sitemap/generate-sitemap-skeletons.ts          # 生成 / 更新
 *   npx tsx tools/sitemap/generate-sitemap-skeletons.ts --check  # 只檢查，不寫檔
 *
 * **為什麼是 import 而不是 regex 掃原始碼**：`RoutesCatalog` 是一個會執行的類別，
 * 路由清單是 `register()` 的副作用。要知道它註冊了什麼，**問它本人最準** ——
 * 讀原始碼推論的話，任何一種我沒想到的寫法（條件註冊、迴圈、繼承）都會靜靜漏掉，
 * 而漏掉的樣子跟「本來就沒有」一模一樣。`user-type.ts` 與 `navigation-group.ts`
 * 都是無依賴的純 TS，所以 import 得動，不需要 Angular。
 *
 * **為什麼骨架檔可以重複生成而不會蓋掉人寫的內容**：只有 `<!-- generated:... -->`
 * 兩個標記之間那一段是這支腳本擁有的（路由、角色、選單位置這些「從程式碼來」的事實），
 * 其餘一律不動。Phase 1 會 fan out 給多席同時寫，**一次重跑洗掉別人半天的工作
 * 是這支腳本唯一真正危險的失敗模式**，所以預設就不具備那個能力。
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getCurrentTaipeiDateString } from '../../apps/api/src/lib/taipei-date';
import {
  RoutesCatalog,
  type RouteObj,
} from '../../apps/web/src/app/core/smart-enums/routes-catalog';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const OUT_ROOT = join(REPO_ROOT, 'kb', 'wiki', 'specs', 'sitemap');

const GEN_START = '<!-- generated:route-facts start —— 這一段由 tools/sitemap 生成，不要手改 -->';
const GEN_END = '<!-- generated:route-facts end -->';

/**
 * 新建骨架的 `created:` / `updated:`。
 *
 * **台灣日期，不是 `toISOString().slice(0, 10)`**（#702）—— 後者是 UTC，
 * 台灣凌晨 0–8 點會寫成前一天。`refresh()` 不碰日期，所以這只影響新建的頁面，
 * 但一個寫錯的 `created:` 沒有任何東西會叫。
 *
 * 借後端那支：它零 import，這裡 import 得動；web 的 `taipeiDateString` 那個檔要 Angular，不行。
 * 原本用的 `todayLocal` 被 #3440 刪掉，這支就壞了（#3700）—— `tools/` 不在型別檢查範圍，沒有東西會叫。
 */
const TODAY = getCurrentTaipeiDateString();

interface RouteFacts {
  readonly route: RouteObj;
  readonly role: string;
  readonly slug: string;
  readonly relPath: string;
}

/** `/admin/courses/:courseId/classes/:classId` → `courses-courseId-classes-classId` */
function slugFor(route: RouteObj, role: string): string {
  const segments = route.absolutePath.split('/').filter(Boolean);
  // 角色前綴（admin / teacher / parent）不重複進檔名 —— 它已經是目錄名了
  const rest = segments[0] === role ? segments.slice(1) : segments;
  if (rest.length === 0) return 'index';
  return rest.map((s) => (s.startsWith(':') ? s.slice(1) : s)).join('-');
}

function roleFor(route: RouteObj): string {
  return route.role?.role ?? 'public';
}

function collect(): RouteFacts[] {
  return RoutesCatalog.values.map((route) => {
    const role = roleFor(route);
    const slug = slugFor(route, role);
    return { route, role, slug, relPath: join(role, `${slug}.md`) };
  });
}

/** 選單位置：群組標籤 › 頁面標籤，或明講它不在選單上 */
function menuLocation(route: RouteObj): string {
  if (!route.showInMenu) return '**選單不露出**（只能從別頁導過來或直接打網址）';
  const group = route.group?.label;
  return group ? `${group} › ${route.label}` : `（無群組）${route.label}`;
}

/**
 * 「角色」那一欄（#693）。
 *
 * **原本對所有沒有 `role` 的路由都印「公開（未登入可進）」** —— 而 `/login` 掛
 * `guestGuard`（登入著的人進不去）、`/link-line` 與 `/select-role` 掛 `authGuard`
 * （未登入進不去）。那一欄**多講了一句它查不到的話**，而它印在「不要手改」的
 * 生成區塊裡，讀的人不會去質疑它。
 *
 * 現在 `RouteObj.access` 是同一份宣告的來源（`app.routes.ts` 也讀它掛 guard），
 * 所以這裡不必再猜。**真正公開的三頁措辭一字未動** —— 它們的 `access` 是
 * 預設的 `'public'`，字串照舊。
 */
function roleLine(route: RouteObj): string {
  if (route.role) return `${route.role.label}（\`${route.role.role}\`）`;
  switch (route.access) {
    case 'guest-only':
      return '只限未登入（`guestGuard`；已登入會被導去自己的角色 shell）';
    case 'authenticated':
      return '要登入，但不綁角色（`authGuard`）';
    case 'public':
      return '公開（未登入可進）';
  }
}

function generatedBlock(f: RouteFacts): string {
  const { route } = f;
  const lines = [
    GEN_START,
    '',
    `**路由**：\`${route.absolutePath}\``,
    `**角色**：${roleLine(route)}`,
    `**選單位置**：${menuLocation(route)}`,
    `**額外權限**：${
      route.permission
        ? `${[route.permission]
            .flat()
            .map((p) => `\`${p}\``)
            .join(' 或 ')}（\`permissionGuard\` + 選單隱藏）`
        : '無'
    }`,
    '',
    GEN_END,
  ];
  return lines.join('\n');
}

function skeleton(f: RouteFacts): string {
  const { route } = f;
  const title = `${route.label}`;
  return `---
title: ${title}（${route.absolutePath}）
summary: ${route.absolutePath} 的實際 UI 地圖：畫面區塊、互動元素、狀態與子頁面（對話框）。
category: spec
status: seedling
tags: [sitemap, ${f.role}]
created: ${TODAY}
updated: ${TODAY}
---

# ${title}

${generatedBlock(f)}

**進入方式**：<!-- TODO: 選單 / 從 <某頁> 的 <某按鈕> / 直接網址 -->

## 畫面區塊

<!-- TODO: 由上而下、由左而右，每個區塊一小節：它顯示什麼、資料從哪裡來 -->

## 互動元素

| 元素（畫面上的字） | 類型 | 出現條件 | 按了之後 |
| --- | --- | --- | --- |
| <!-- TODO --> | | | |

## 狀態

<!-- TODO: 空狀態 / 載入中 / 錯誤 / 無權限 -->

## 驗證紀錄

<!-- TODO: 照 kb/wiki/specs/sitemap/README.md 的兩向比對做完再填。
     未驗證的頁面 status 保持 seedling；驗完改成 developing。 -->

- **狀態**：未驗證
`;
}

/** 既有檔案只換生成區塊，其餘一字不動 */
function refresh(existing: string, f: RouteFacts): string {
  const start = existing.indexOf(GEN_START);
  const end = existing.indexOf(GEN_END);
  if (start === -1 || end === -1) {
    // 標記不見了（被手改掉或檔案是別的來源）—— 不猜，交給人處理
    throw new Error(
      `${f.relPath} 找不到 generated 標記。要嘛是手改時刪掉了，要嘛這個檔不是這支腳本生的。\n` +
        `不自動修復：這種情況下任何自動處置都可能蓋掉人寫的東西。`,
    );
  }
  return existing.slice(0, start) + generatedBlock(f) + existing.slice(end + GEN_END.length);
}

const LEVELS_FILE = join(OUT_ROOT, '_shared', 'permission-matrix.md');
const LEVELS_START =
  '<!-- generated:admin-levels start —— 這一段由 tools/sitemap 生成，不要手改 -->';
const LEVELS_END = '<!-- generated:admin-levels end -->';

/**
 * 權限矩陣頁的「哪一級進得去哪一頁」（#3705）。普通只有 `basic_operations`；
 * 高級有目錄會用到的全部權限（`owner` 那兩個不擋頁）。
 */
function levelsPage(facts: readonly RouteFacts[]): string {
  const rows = facts
    .filter((f) => f.role === 'admin')
    .map(({ route }) => {
      const needs = [route.permission ?? []].flat();
      const basic = needs.length === 0 || needs.includes('basic_operations');
      const text = needs.map((p) => `\`${p}\``).join(' 或 ') || '不用';
      return `| ${route.label} | \`${route.absolutePath}\` | ${text} | ${basic ? '✓' : ''} | ✓ |`;
    });
  const block = [
    LEVELS_START,
    '',
    '| 頁 | 路由 | 要的權限 | 普通 | 高級 |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    LEVELS_END,
  ].join('\n');
  const existing = readFileSync(LEVELS_FILE, 'utf8');
  const start = existing.indexOf(LEVELS_START);
  const end = existing.indexOf(LEVELS_END);
  if (start === -1 || end === -1) throw new Error(`${LEVELS_FILE} 找不到 generated 標記`);
  return existing.slice(0, start) + block + existing.slice(end + LEVELS_END.length);
}

function main(): void {
  const check = process.argv.includes('--check');
  const facts = collect();

  // slug 撞名會讓兩條路由共用一個檔案，而症狀是「其中一頁的地圖莫名其妙被另一頁蓋掉」。
  // 與其設計一套保證不撞的命名，不如撞到就大聲喊 —— 現在沒撞，將來撞了也不會靜靜發生。
  const seen = new Map<string, string>();
  for (const f of facts) {
    const clash = seen.get(f.relPath);
    if (clash) {
      throw new Error(`slug 撞名：${f.route.absolutePath} 與 ${clash} 都會寫到 ${f.relPath}`);
    }
    seen.set(f.relPath, f.route.absolutePath);
  }

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const missing: string[] = [];

  for (const f of facts) {
    const abs = join(OUT_ROOT, f.relPath);
    const exists = existsSync(abs);

    if (check) {
      if (!exists) missing.push(f.relPath);
      continue;
    }

    const next = exists ? refresh(readFileSync(abs, 'utf8'), f) : skeleton(f);
    if (exists && next === readFileSync(abs, 'utf8')) {
      unchanged++;
      continue;
    }
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, next, 'utf8');
    exists ? updated++ : created++;
  }

  const levels = levelsPage(facts);
  // 不比空白與表格線的長度：prettier 會把表格對齊
  const flat = (text: string) => text.replace(/ +|-{3,}/g, '');
  const levelsStale = flat(levels) !== flat(readFileSync(LEVELS_FILE, 'utf8'));
  if (!check && levelsStale) writeFileSync(LEVELS_FILE, levels, 'utf8');

  if (check) {
    if (levelsStale) {
      console.error('✖ 權限矩陣的頁面表跟路由目錄對不上，重跑這支腳本（不帶 --check）');
      process.exit(1);
    }
    console.log(`路由總數：${facts.length}`);
    if (missing.length > 0) {
      console.error(`✖ ${missing.length} 條路由沒有地圖檔：`);
      for (const m of missing) console.error(`  - ${m}`);
      process.exit(1);
    }
    console.log('✓ 每一條路由都有對應的地圖檔');
    return;
  }

  console.log(`路由總數：${facts.length}`);
  console.log(`新建 ${created}、更新生成區塊 ${updated}、未變動 ${unchanged}`);

  const byRole = new Map<string, number>();
  for (const f of facts) byRole.set(f.role, (byRole.get(f.role) ?? 0) + 1);
  console.log('依角色：' + [...byRole].map(([r, n]) => `${r} ${n}`).join('、'));
}

main();
