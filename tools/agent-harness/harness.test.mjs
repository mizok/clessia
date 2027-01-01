/**
 * Harness self-check. Runs on the stdlib test runner — no framework, no config:
 *   npm run harness:test
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { formatGenerated } from './lib/format.mjs';
import { crossFeatureImports, layerImportsIntoFeatures } from './lib/feature-boundaries.mjs';
import { suppressionBase, suppressionTotal } from './lib/eslint-suppressions.mjs';
import { dualTrackTables } from './lib/dual-track-table.mjs';
import { touchTargetViolations } from './lib/touch-target.mjs';
import { ariaIconButtonViolations } from './lib/aria-icon-button.mjs';
import { hoverUnderlineIconViolations } from './lib/hover-underline-icon.mjs';
import { motionLiteralViolations } from './lib/motion-literal.mjs';
import { pendingWrites, toRepoPath } from './lib/hook-io.mjs';
import { missingUserSkills } from './lib/user-skills.mjs';
import { matchWriteRules, routeHints } from './lib/rules.mjs';
import { blankComments } from './lib/comments.mjs';
import { inlineCarriers } from './lib/inline-carriers.mjs';
import { recordScope, collectedScopes, diffScopes } from './lib/scan-scope.mjs';
import { preflightVerdict } from './lib/preflight-verdict.mjs';
import { extractScriptUrls, probeChunks, resolveBaseUrl, summarize } from './lib/smoke-probes.mjs';
import { definedClasses, unstyledInteractive } from './lib/orphan-class.mjs';
import { guardedParamNames, unguardedCampusParams } from './lib/campus-param-guard.mjs';
import {
  adminMounts,
  allMounts,
  relativeImports,
  unscopedCampusFiles,
  unscopedStudentRoutes,
} from './lib/student-campus-scope.mjs';
import { rootVariables, themeMappingProblems } from './lib/tailwind-theme.mjs';
import { uncoveredTemplateDirs } from './lib/tailwind-source-coverage.mjs';
import { layerOrderProblems } from './lib/css-layer-order.mjs';
import {
  contrastClassViolations,
  minHeightPx,
  touchTargetClassViolations,
} from './lib/tailwind-a11y.mjs';
import { hasInlineStyles, ledgerDiff, sourceConflicts, sourcePaths } from './lib/scss-ledger.mjs';
import {
  declaredOrgTables,
  orgTablesFromMigrations,
  unscopedOrgWrites,
} from './lib/org-scope-writes.mjs';
import {
  findOrphanEndpoints,
  matchesPrefix,
  sendsParam,
  servicePrefixes,
  staleExemptions,
  staleBlindSpots,
  stripComments,
} from './lib/api-param-coverage.mjs';
import { bandContrastViolations } from './lib/band-contrast.mjs';
import {
  contrast,
  readTokenPalette,
  resolveColor,
  usageContrastViolations,
} from './lib/scss-contrast.mjs';
import { countDesktopFirst, desktopFirstFiles } from './lib/mobile-first.mjs';
import { orphanModuleImports } from './lib/orphan-imports.mjs';
import { permissionLevelProblem } from './lib/permission-levels.mjs';
import { destructivePrimaryActions, headerActionButtons } from './lib/page-actions.mjs';
import { usesRawSupabase, usesRawPool } from './lib/parent-route-scan.mjs';
import guardRules from './rules/pre-guard.rules.json' with { type: 'json' };
import routerRules from './rules/doc-router.rules.json' with { type: 'json' };
import { compareToBaseline, failingSpecs } from './test-gate.mjs';
import { cliPinProblems } from './lib/supabase-cli-pin.mjs';

const ROOT = '/repo';
const guard = (filePath, text) =>
  matchWriteRules([{ filePath, text }], guardRules.rules).map((v) => v.id);

test('toRepoPath 去掉 worktree 前綴，路徑錨點才咬得住', () => {
  assert.equal(toRepoPath('/repo/apps/web/a.scss', ROOT), 'apps/web/a.scss');
  assert.equal(toRepoPath('/repo/.worktrees/x/apps/web/a.scss', ROOT), 'apps/web/a.scss');
});

test('pendingWrites 只取新寫入的內容，不取整個檔案', () => {
  const payload = {
    tool_input: {
      file_path: '/repo/a.scss',
      old_string: 'height: 100vh;',
      new_string: 'height: 100%;',
    },
  };
  const [write] = pendingWrites(payload, ROOT);
  assert.equal(write.text, 'height: 100%;');
  assert.ok(!write.text.includes('100vh'), '舊內容不該進入判斷 — 否則修掉違規反而會被擋');
});

test('c6 擋新的 viewport 單位，不擋既有檔案的其他編輯', () => {
  assert.deepEqual(guard('apps/web/a.scss', 'height: 100vh;'), ['c6']);
  assert.deepEqual(guard('apps/web/a.scss', 'height: calc(var(--window-height) * 1);'), []);
});

/**
 * c6 的邊界：**拿 viewport 當值**是違規，**`var()` 的 fallback** 不是。
 *
 * 理由是 fallback 就是「變數解不到」的那條分支 —— 例如 dialog 被 appendTo 到 <body>，
 * 落在寫入 `--window-height` 的節點外面，那時 fallback 就是真正生效的值，
 * 換成某個 px 數字只會把「不精確」變成「一定是錯的」。使用者 2026-08-29 裁決。
 *
 * 同一份規則同時餵給 PreToolUse hook（新違規）與 harness gate A12（存量），
 * 所以這四條也就是 gate 的驗收案例。
 */
test('c6 放過 var() 的 fallback 與註解，直接當值才擋', () => {
  // 直接當值 → 違規
  assert.deepEqual(guard('apps/web/a.scss', 'min-height: 100vh;'), ['c6']);
  assert.deepEqual(guard('apps/web/a.scss', '  max-height: 55vh;'), ['c6']);
  // var() 的 fallback → 放行
  assert.deepEqual(guard('apps/web/a.scss', 'height: var(--window-height, 100dvh);'), []);
  assert.deepEqual(
    guard('apps/web/a.scss', 'width: calc(var(--window-width, 100vw) - 32px) !important;'),
    [],
  );
  // 同一行先有 var() 收尾、後面才拿 viewport 當值 —— 不能被前面的 var( 蓋掉
  assert.deepEqual(guard('apps/web/a.scss', 'margin: var(--space-2, 8px); height: 100vh;'), ['c6']);
});

/**
 * **這一條反轉了先前的決定。** 舊版明文斷言「註解不豁免」，理由是
 * 「豁免邏輯本身會腐化，寧可要求註解別寫那個字面值」。
 *
 * 推翻它的兩個理由：
 *
 * 一、那個負擔的實際形狀是「**你不能寫下「不要用 90vw」這句話**」——
 * 而那正是最該留在檔案裡的註解（解釋為什麼不這樣做的那種）。
 * design-web 席 2026-09-04 實際中招。
 *
 * 二、原理由擔心的是**逐案豁免清單**會腐化，那個擔心是對的。但抹白註解不是清單，
 * 是**詞法規則** —— 它沒有要維護的條目，不會過期。
 *
 * 判斷權在共用 matcher，所以修這裡等於 gate 與 pre-write hook 同時修好。
 */
test('c6 不打註解裡的 viewport 單位 —— 解釋「為何不用」的那種註解最該留著', () => {
  assert.deepEqual(guard('apps/web/a.scss', '// flex col 100dvh 之後高度交給 flex'), []);
  assert.deepEqual(guard('apps/web/a.scss', '/* 這裡不能用 90vw，容器不是視窗寬 */'), []);
  // 程式碼與註解同時存在時，**程式碼那筆照樣擋**
  assert.deepEqual(guard('apps/web/a.scss', '// 別用 90vw\n.a { width: 90vw; }'), ['c6']);
  // 抹白保長度 —— 行號與位移不變，gate 報的第幾行才點得到
  assert.equal(blankComments('// 90vw\n.a{}', 'x.scss').length, '// 90vw\n.a{}'.length);
  // `https://` 不是註解，別把它後面的東西洗掉
  assert.equal(blankComments("const u = 'https://x/a';", 'x.ts'), "const u = 'https://x/a';");
  // c7：註解掉的舊寫法是死程式碼，不是違規
  assert.deepEqual(guard('apps/web/a.html', '<!-- 舊版是 *ngIf，已改 @if -->'), []);
  assert.deepEqual(guard('apps/web/a.html', '<div *ngIf="x"></div>'), ['c7']);
});

// A12（存量 gate）靠 id 從 pre-guard.rules.json 撈 c6 出來掃。
// 規則被改名或移除的話它會靜靜地什麼都不掃，而且**永遠是綠的** —— 這條守那個。
//
// c6 有**兩條**規則（.scss 與 .ts），因為兩種檔的**出路不一樣**：
// SCSS 改用 --window-* 變數，TS（PrimeNG dialog 寬度）改用 breakpoints 選項。
// 同一段訊息餵給兩邊，其中一邊拿到的建議會是行不通的。
test('c6 三個載體的規則都在，A12 的三次掃描才撈得到', () => {
  const c6 = guardRules.rules.filter((rule) => rule.id === 'c6');

  // **斷言涵蓋的載體，不是規則數量。** 數量是會一直要維護的脆判準
  // （加第三個載體時這條就紅了，而紅得沒有意義）；
  // 「`.scss` / `.ts` / `.html` 三種都有人守」才是真正的不變量。
  const covered = (ext) => c6.some((r) => new RegExp(r.path).test(`apps/web/src/app/a.${ext}`));
  for (const ext of ['scss', 'ts', 'html', 'css']) {
    assert.ok(covered(ext), `c6 的 .${ext} 載體沒人守 —— 那個檔型會靜默失效`);
  }

  // 每個載體的出路不一樣，訊息就不能共用：
  // SCSS 用 --window-* 變數、TS 用 PrimeNG breakpoints、HTML 是 [style.] 綁定與 index.html。
  // 訊息重複代表有人複製貼上，其中一邊拿到的建議會是行不通的。
  assert.equal(new Set(c6.map((r) => r.message)).size, c6.length, 'c6 各載體的訊息不該重複');
});

/**
 * c6 的 TS 側（2026-09-04 上線，**零 baseline**）。
 *
 * 存量是 #273 清成 0 的：14 處 PrimeNG dialog 的寬度從 min(400px, 96vw)
 * 換成 width: '400px' 配 breakpoints: { '640px': '96%' }。
 *
 * **為什麼 TS 這側不能叫人改用 var(--window-*)**：dialog 都掛在 body 上
 * （appendTo: 'body'），而變數是 WindowSizeDirective 寫在 .app 元素上的 ——
 * overlay 在它外面，變數解不到，那條路走不通。PrimeNG 自己的 breakpoints 才是出路。
 * 所以兩條規則的訊息不能共用：給 TS 的人一句「改用 CSS 變數」等於叫他繞遠路撞牆。
 */
test('c6 TS 側：dialog 寬度不准用 vw，breakpoints 放行', () => {
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', "width: 'min(400px, 96vw)',"), ['c6']);
  // 正解 —— 不能連它一起擋，不然這道 gate 就是死路
  assert.deepEqual(
    guard('apps/web/src/app/a.component.ts', "breakpoints: { '640px': '96%' },"),
    [],
  );
  // spec 排除：測試可以合法斷言含 vw 的字串
  assert.deepEqual(guard('apps/web/src/app/a.component.spec.ts', "width: '96vw'"), []);
  // 掃描範圍是 web，不是 api
  assert.deepEqual(guard('apps/api/src/routes/a.ts', "const x = '96vw';"), []);
  // 註解豁免同樣適用（靠 blankComments）—— #273 之後最可能被寫的正是這種註解
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', '// 別用 96vw，改 breakpoints'), []);
});

/**
 * c2 的 SQL 側（2026-09-04 上線，載體盲區掃描的產物）。
 *
 * gate 原本只掃 `apps/api/**\/*.ts`。它在那一側精確追蹤 5 筆永久豁免、每筆都有查證過的
 * `why`，程式碼裡還寫著「真債歸零」—— 而 `seed.sql` 有 9 條直接寫 ba_* 的語句，
 * `session_cleanup_cron` migration 還有 1 條 DELETE，**全都在掃描範圍外**。
 *
 * 「真債歸零」當時的真實含義是「**在我們碰巧會掃的那個載體裡**歸零」。
 *
 * ## 判準：擋 DML，不擋 schema
 *
 * `REFERENCES public.ba_user(id) ON DELETE SET NULL` 與 `ALTER TABLE public.ba_user`
 * 都**不是**違規 —— 那是關聯與約束，不是動資料。migrations 裡這兩種形狀有十幾處，
 * 全部要放行，不然這道 gate 第一天就會被關掉。
 *
 * `ON DELETE` 特別容易誤傷：它含 "DELETE" 但不是 `DELETE FROM`。
 */
test('c2 SQL 側：擋 DML，放行 schema 宣告', () => {
  // 用 seed.sql 當載體：`supabase/migrations/*` 這個路徑**同時**會命中 c3
  // （已提交的 migration 不可修改），那是正確行為但會讓 deepEqual 對不上。
  // migrations 路徑另外用最後一條斷言蓋。
  const sql = (text) => guard('supabase/seed.sql', text);

  assert.deepEqual(sql('DELETE FROM public.ba_session WHERE "expiresAt" < NOW();'), ['c2']);
  assert.deepEqual(sql('INSERT INTO public.ba_user (id) VALUES (1);'), ['c2']);
  assert.deepEqual(sql('UPDATE public.ba_user SET name = 1;'), ['c2']);
  // 沒有 public. 前綴也要抓
  assert.deepEqual(sql('DELETE FROM ba_account;'), ['c2']);

  // ── 放行：schema 宣告不是寫資料 ──
  // 這行同時含 "ba_user" 與 "DELETE"，是最容易誤傷的形狀
  assert.deepEqual(sql('user_id text REFERENCES public.ba_user(id) ON DELETE SET NULL,'), []);
  assert.deepEqual(
    sql('ALTER TABLE public.ba_user ADD CONSTRAINT ba_user_phone_key UNIQUE (phone);'),
    [],
  );
  // 別的表的 DML 不歸 c2 管
  assert.deepEqual(sql('DELETE FROM public.students;'), []);

  // 註解豁免：migrations 裡真的有「使用 ba_user(id) 而非 profiles(id)」這種說明
  assert.deepEqual(sql('-- 舊版是 DELETE FROM public.ba_user，已改走 API'), []);

  // migrations 路徑：c2 照樣抓，而且會**多帶一條 c3** —— 已提交的 migration
  // 不可修改。兩條都對：這種寫入既違反 c2，也不該用改舊檔的方式進來。
  assert.deepEqual(guard('supabase/migrations/x.sql', 'DELETE FROM public.ba_user;'), ['c2', 'c3']);
});

/**
 * inline 載體抽取（2026-09-04，gate 載體盲區掃描的產物）。
 *
 * **在 Angular 裡，`.ts` 檔同時也是模板、也是樣式表。** repo 有 15 支 inline template、
 * 2 支 inline styles，其中 `leave-form-dialog` 兩者皆是（沒有 `.html` 也沒有 `.scss`），
 * 於是它同時對 c7、雙軌表格、對比、ghost-token、page-actions 五道 gate 隱形。
 */
test('inline 載體：抽得出模板與樣式，抽不到的安靜跳過', () => {
  const comp = (body) => [{ path: 'a.component.ts', source: `@Component({${body}})` }];

  const both = inlineCarriers(
    comp('template: `<div *ngIf="x"></div>`, styles: [`.a { color: red; }`]'),
  );
  assert.equal(both.templates.length, 1);
  assert.equal(both.styles.length, 1);
  assert.match(both.templates[0].source, /\*ngIf/);
  assert.match(both.styles[0].source, /color: red/);

  // `styles: ``` 是空的樣板字串 —— repo 真的有一支（sessions.component.ts）。
  // 抽出空字串要當成「沒有樣式載體」，不然下游會拿到一堆空殼。
  assert.equal(inlineCarriers(comp('template: `<p>x</p>`, styles: ``')).styles.length, 0);

  // 用 templateUrl / styleUrl 的元件：沒有 inline 載體，兩邊都不該出現
  const external = inlineCarriers(comp("templateUrl: './a.html', styleUrl: './a.scss'"));
  assert.equal(external.templates.length, 0);
  assert.equal(external.styles.length, 0);

  // 不是元件的 .ts（service、guard…）不該被當成載體
  assert.equal(
    inlineCarriers([{ path: 'a.service.ts', source: 'const template = `<p>x</p>`;' }]).templates
      .length,
    0,
  );
});

/**
 * c7 的 inline template 載體。**立法時零違規**（repo 15 支 inline template
 * 一個 `*ngIf` 都沒有），所以零 baseline —— 那是最便宜的立法時機。
 */
test('c7 的 inline template 載體：.ts 裡的舊指令照擋', () => {
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', 'template: `<div *ngIf="x">`'), ['c7']);
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', 'template: `@if (x) { <div> }`'), []);
  // 註解掉的舊寫法是死程式碼，不是違規
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', '// 舊版是 *ngIf，已改 @if'), []);
  assert.deepEqual(
    guard('apps/web/src/app/a.component.spec.ts', 'template: `<div *ngIf="x">`'),
    [],
  );
});

/**
 * c6 的 HTML 載體：`[style.height]` / `[ngStyle]` 綁定，以及 index.html 的
 * `<style>` 區塊 —— 那是全螢幕啟動畫面，**最容易伸手拿 100vh 的地方**，
 * 而它先前只被 c7 掃過（.html），c6 看不到。
 */
test('c6 的 HTML 載體：inline style 綁定與 index.html 的 <style>', () => {
  const html = (t) => guard('apps/web/src/app/a.component.html', t);

  assert.deepEqual(html('<div [style.height]="\'100vh\'"></div>'), ['c6']);
  assert.deepEqual(html('<div style="width: 90vw"></div>'), ['c6']);
  // var() 的 fallback 在這個載體一樣放行 —— 判準跨載體要一致
  assert.deepEqual(html('<div [style.height]="\'var(--window-height, 100dvh)\'"></div>'), []);
  // HTML 註解裡的不算
  assert.deepEqual(html('<!-- 這裡不能用 90vw -->'), []);
});

/**
 * 掃描範圍的 ratchet（2026-09-04）。
 *
 * A17 少掃 `shared/` 不知道多久，而**它一直是綠的** —— 因為沒有東西看著範圍本身。
 * review-steward 講得最準：「gate 說 0 筆，但它沒說『我只看了這些地方』」。
 *
 * 所以這支要抓的**主要**不是範圍擴大（那通常是刻意的），是**範圍靜靜縮小**。
 */
test('掃描範圍：縮小與擴大分開講，縮小才是主戲', () => {
  const was = { a: { roots: ['x', 'y'], exts: ['.scss'] } };

  // 縮小 —— 訊息要點名「不再掃什麼」，不然收到紅燈的人得自己比對兩份 JSON
  const shrunk = diffScopes({ a: { roots: ['x'], exts: ['.scss'] } }, was);
  assert.equal(shrunk.length, 1);
  assert.match(shrunk[0], /縮小/);
  assert.match(shrunk[0], /y/);

  // 擴大 —— 也要報（不然新 gate 的範圍永遠不會被記下來），但用字不同
  const grown = diffScopes({ a: { roots: ['x', 'y', 'z'], exts: ['.scss'] } }, was);
  assert.equal(grown.length, 1);
  assert.match(grown[0], /擴大/);

  // 整道 gate 消失 —— 最嚴重的一種，不能只當成「roots 空了」
  const gone = diffScopes({}, was);
  assert.match(gone[0], /整道 gate 不見了/);

  // 副檔名跟目錄要分開講：只掃 .scss 改成只掃 .ts 是「換了載體」不是「換了地方」
  const ext = diffScopes({ a: { roots: ['x', 'y'], exts: ['.ts'] } }, was);
  assert.equal(ext.length, 2, '一縮一擴要各報一筆');

  // **沒有變動就一個字都不印** —— 12 道每次刷一片會稀釋訊號
  assert.deepEqual(diffScopes({ a: { roots: ['x', 'y'], exts: ['.scss'] } }, was), []);
});

/**
 * 範圍收的是 walk 的**參數**，不是走出來的檔案路徑。
 *
 * 第一版從檔案路徑推導根目錄：零漂移，但**噪音太大** —— 新增一個
 * `apps/api/src/routes/<新功能>/` 子目錄就會讓 gate 變紅，而那跟範圍無關。
 * **每次都紅的 gate，人的反應是把它關掉。**
 */
test('掃描範圍：同一道 gate 記多次會累加，不會互相覆蓋', () => {
  // c2 掃兩處（apps/api 的 .ts 與 supabase 的 .sql），靠兩次 recordScope 疊起來
  recordScope('t', { roots: ['apps/api/src'], exts: ['.ts'] });
  recordScope('t', { roots: ['supabase'], exts: ['.sql'] });

  const { t } = collectedScopes();
  assert.deepEqual(t.roots, ['apps/api/src', 'supabase']);
  assert.deepEqual(t.exts, ['.sql', '.ts']);
});

/**
 * 推之前的分支狀態檢查（2026-09-05）。
 *
 * 起因是我一天內踩了兩次「本地認知過期」：推到已合併並刪支的分支、
 * 換掉別人正在收的 head。兩條規則**都已經在 charter 裡**，兩次我都沒想起來要查 ——
 * 所以「寫成一行指令」只解決了「想不起來怎麼查」，沒解決「想不起來要查」。
 *
 * review-steward 給的形狀：**不要做 pre-push hook**（push 沒有單一收口，
 * 那會變成每一席各裝一份），改成掛在**已經會跑的那一步**（`npm run preflight`
 * = harness + harness:test + 這支）。
 *
 * 判斷抽成純函式，是因為**第三種情況在不真的推出去的前提下做不出來** ——
 * 而那正是最糟的一種。
 */
test('preflight：分支被刪掉的話，推上去的 commit 永遠不會進 main', () => {
  const v = preflightVerdict({
    tracking: '## foo...origin/foo [gone]',
    localHead: 'aaaaaaaa',
    run: null,
  });
  assert.equal(v.level, 'warn');
  assert.equal(v.code, 'branch-gone');
});

/**
 * **這一則是整支的重點。** `status` 單獨看只說「有沒有 CI 在跑」；
 * 加上 `headSha` 才分得出「遠端已經跑掉了」—— 別人 update-branch 過而我不知道。
 * 那是我 09-05 撞到的形狀，**只看 status 完全看不到**。
 */
test('preflight：遠端 CI 停在別的 SHA = 遠端已經跑掉了，不是「沒人在等」', () => {
  const v = preflightVerdict({
    tracking: '## foo...origin/foo',
    localHead: 'aaaaaaaa',
    run: { status: 'completed', headSha: 'bbbbbbbb', conclusion: 'success' },
  });
  assert.equal(v.level, 'warn');
  assert.equal(v.code, 'remote-ahead');
  assert.match(v.message, /fetch/);

  // in_progress 也一樣 —— 判準是 SHA 對不對得上，不是 CI 跑不跑
  assert.equal(
    preflightVerdict({
      tracking: '## foo...origin/foo',
      localHead: 'aaaaaaaa',
      run: { status: 'in_progress', headSha: 'bbbbbbbb', conclusion: null },
    }).code,
    'remote-ahead',
  );
});

test('preflight：CI 正跑在我這顆 = 有人在等，別推', () => {
  for (const status of ['in_progress', 'queued']) {
    const v = preflightVerdict({
      tracking: '## foo...origin/foo',
      localHead: 'aaaaaaaa',
      run: { status, headSha: 'aaaaaaaa', conclusion: null },
    });
    assert.equal(v.code, 'ci-running', `${status} 應該視為有人在等`);
  }
});

/**
 * 反方向：**該安靜的要安靜**。一個把「可以推」也講成警告的檢查，
 * 跑三次之後就沒有人會讀它了。
 */
test('preflight：沒有理由攔的時候不要發警告', () => {
  assert.equal(
    preflightVerdict({ tracking: '## foo...origin/foo', localHead: 'aaaaaaaa', run: null }).level,
    'ok',
  );
  assert.equal(
    preflightVerdict({
      tracking: '## foo...origin/foo',
      localHead: 'aaaaaaaa',
      run: { status: 'completed', headSha: 'aaaaaaaa', conclusion: 'success' },
    }).level,
    'ok',
  );
});

/**
 * 線上 smoke 探測（2026-09-05）。
 *
 * 這一支的核心不是「會不會探」，是**探測本身會不會永遠通過**。
 * 工單原本列的 `/health` 就是那種：它掛在 `/health` 而不是 `/api/health`，
 * 而正式站只有 `/api/*` 進 Worker —— 所以線上 `GET /health` 由 Pages 回
 * SPA 的 index.html、**HTTP 200，就算 Worker 整個死掉也一樣**。
 */
/**
 * **這一則是事故之後補的。**
 *
 * 原本寫 `process.env.SMOKE_BASE_URL ?? process.argv[2] ?? '<正式站>'`。
 * 而 GitHub Actions 把沒填的 input 傳成**空字串** —— `??` 只對
 * `null` / `undefined` 退回，空字串會直接通過。
 *
 * 結果：`fetch('' + '/api/system-time')` → `Failed to parse URL`，
 * **這支 workflow 合併後每一次排程都會失敗並開一張 issue**，
 * 對著一個健康的正式站喊狼來了。
 *
 * 諷刺的地方是它自己的檔頭就寫著「壞掉的監控比沒有監控糟」。
 * **空字串是那種「測得到卻沒人想到要測」的輸入** —— 而環境變數與 CI input
 * 正是它最常出現的地方。
 */
test('smoke：空字串的環境變數要退回預設，不是當成有值', () => {
  const DEFAULT = 'https://demo.clessia.cc';

  // 事故本身：CI 傳空字串
  assert.equal(resolveBaseUrl({ env: '', arg: undefined }), DEFAULT);
  // 只有空白也一樣
  assert.equal(resolveBaseUrl({ env: '   ', arg: undefined }), DEFAULT);
  // 完全沒傳
  assert.equal(resolveBaseUrl({}), DEFAULT);
  assert.equal(resolveBaseUrl(), DEFAULT);

  // 反方向：真的有值就要用它，不能被「防呆」吃掉
  assert.equal(resolveBaseUrl({ env: 'https://a.test' }), 'https://a.test');
  assert.equal(resolveBaseUrl({ env: '', arg: 'https://b.test' }), 'https://b.test');
  // env 優先於 argv
  assert.equal(resolveBaseUrl({ env: 'https://a.test', arg: 'https://b.test' }), 'https://a.test');
  // 尾斜線要去掉，否則會組出 //api/system-time
  assert.equal(resolveBaseUrl({ env: 'https://a.test/' }), 'https://a.test');
});

test('smoke：script 網址從剛部署的 index.html 讀出來，不維護清單', () => {
  const html = `
    <html><head>
      <script src="/main-A1B2.js" type="module"></script>
      <script src="polyfills-C3D4.js"></script>
      <script>console.log('inline')</script>
    </head></html>`;
  const urls = extractScriptUrls(html, 'https://x.test');

  // 根相對與相對路徑都要解成絕對網址
  assert.deepEqual(urls, ['https://x.test/main-A1B2.js', 'https://x.test/polyfills-C3D4.js']);
  // inline script 沒有東西可以 fetch —— 不該混進來
  assert.equal(urls.length, 2);
});

test('smoke：同一個 src 出現兩次只算一次', () => {
  const html = '<script src="/a.js"></script><script src="/a.js"></script>';
  assert.equal(extractScriptUrls(html, 'https://x.test').length, 1);
});

/**
 * **這一則是寫壞之後改的，留著當紀錄。**
 *
 * 我原本斷言「解析不出來的 src 會被跳過」，而 lib 的註解也是那樣寫的。
 * **兩個都錯**：`new URL` 對看不懂的字串不丟例外，它當成相對路徑解掉。
 * 所以那個 `catch` 幾乎永遠不會執行。
 *
 * 註解寫錯比行為錯更糟 —— 行為錯會被測試抓到，**註解錯會被下一個人相信**。
 * 現在斷言的是真實行為，並在 lib 裡寫明為什麼不加驗證：
 * 壞 src 會在 fetch 那步變成 404 被抓到，而多驗一層是拿「探測自己誤判」
 * 去換一個 Angular 產物不會有的問題。
 */
test('smoke：看不懂的 src 會被當成相對路徑，不是被跳過', () => {
  const html = '<script src="ht tp://壞掉"></script><script src="/good.js"></script>';
  const urls = extractScriptUrls(html, 'https://x.test');

  assert.equal(urls.length, 2);
  assert.ok(urls.includes('https://x.test/good.js'));
  assert.ok(urls.some((u) => u.startsWith('https://x.test/ht%20tp')));
});

/** #3515：剛換版時節點可能還給舊首頁，舊 chunk 已經 404。`homes`＝每次抓首頁拿到的（最後一個一直重複） */
function chunkSite(homes, live, { missing = 404 } = {}) {
  const log = { homes: 0, waits: [] };
  const get = async (url) => {
    const reply = (status, type, body = '') => ({
      res: { status, headers: new Headers({ 'content-type': type }) },
      body,
    });
    if (url === 'https://x.test') {
      const js = homes[Math.min(log.homes++, homes.length - 1)];
      return reply(200, 'text/html', `<script src="/${js}"></script>`);
    }
    return url === `https://x.test/${live}`
      ? reply(200, 'application/javascript')
      : reply(missing, 'text/html');
  };
  const wait = async (ms) => void log.waits.push(ms);
  return { log, run: () => probeChunks({ get, base: 'https://x.test', wait }) };
}

test('smoke：首頁與 chunk 一致，一次就過、不等', async () => {
  const site = chunkSite(['main-new.js'], 'main-new.js');
  assert.equal(await site.run(), null);
  assert.deepEqual(site.log, { homes: 1, waits: [] });
});

test('smoke：先拿到舊首頁（chunk 404），重抓拿到新首頁就過（#3515）', async () => {
  const site = chunkSite(['main-old.js', 'main-old.js', 'main-new.js'], 'main-new.js');
  assert.equal(await site.run(), null);
  assert.deepEqual(site.log, { homes: 3, waits: [10_000, 10_000] });
});

test('smoke：chunk 真的不在，試到上限仍然紅，寫試了幾次', async () => {
  const site = chunkSite(['main-new.js'], 'main-gone.js');
  assert.equal(await site.run(), 'https://x.test/main-new.js → HTTP 404（重抓首頁共試了 12 次）');
  assert.equal(site.log.homes, 12);
  assert.equal(site.log.waits.length, 11);
});

test('smoke：不是 404 的壞法不重試，馬上紅', async () => {
  const site = chunkSite(['main-new.js'], 'main-gone.js', { missing: 500 });
  assert.equal(await site.run(), 'https://x.test/main-new.js → HTTP 500');
  assert.equal(site.log.homes, 1);
});

test('smoke：全過就是 ok，一支壞掉就整體不 ok', () => {
  const pass = [{ name: 'a', ok: true, detail: '正常' }];
  assert.equal(summarize(pass).ok, true);

  const mixed = [
    { name: 'a', ok: true, detail: '正常' },
    { name: 'b', ok: false, detail: 'HTTP 500' },
  ];
  const s = summarize(mixed);
  assert.equal(s.ok, false);
  assert.equal(s.failed.length, 1);
  // 標題要看得出壞了幾支 —— 人讀 issue 列表時只看得到標題
  assert.match(s.title, /1\/2/);
  // 內文要**兩種都列**：只列壞的話，看的人不知道其他探測有沒有跑
  assert.match(s.body, /a/);
  assert.match(s.body, /b/);
});

/**
 * A20：可互動元素的 class 不得全部沒定義（2026-09-05）。
 *
 * 守「**可點的東西看起來不可點**」—— 那種元素會吃全域 `button` reset、
 * 渲染成一段純文字，於是沒有人會去點它。而它的失效完全沉默：
 * 編譯過、測試過、review 過，**畫面上也「正常」，只是長得像別的東西**。
 */
test('A20 的定義集合一定要解析 & 巢狀，否則幾乎每個 BEM class 都會被誤判', () => {
  // `.courses { &__badge {} }` 編出來是 `.courses__badge`，
  // 而那個字串在 SCSS 原始碼裡**根本不存在**。
  // 2026-09-05 一則錯誤的 bug 診斷就是這樣來的：字面 grep 回零筆 →
  // 判成「這個 class 全庫沒定義」→ 差點用這個假前提立了一道真規則。
  const defined = definedClasses(['.courses { &__badge { color: red; } }']);

  assert.ok(defined.has('courses__badge'), '沒解析 & 的話，這裡會是 false');
  assert.ok(defined.has('courses'));
});

test('A20 抓「可點但 class 全部沒定義」，放過有定義的', () => {
  const defined = definedClasses(['.courses { &__badge { color: red; } }']);

  // 該抓的
  assert.deepEqual(
    unstyledInteractive('<button class="nope-xyz" (click)="x()">go</button>', defined),
    ['nope-xyz'],
  );
  // 有定義 → 安靜
  assert.deepEqual(
    unstyledInteractive('<button class="courses__badge" (click)="x()">go</button>', defined),
    [],
  );
  // **一個沒定義但另一個有 → 放行**：元素至少有樣式，
  // 剩下的是設計判斷不是缺陷。判準是「全部」沒定義，不是「有一個」。
  assert.deepEqual(
    unstyledInteractive('<button class="courses__badge nope-xyz">go</button>', defined),
    [],
  );
});

/**
 * **這一則是整支最重要的反例。**
 *
 * Angular 模板經 prettier 之後，有幾個屬性的 button 幾乎一定是多行的。
 * 只配對單行的 regex 會漏掉**幾乎所有真實案例** —— 而那樣得到的 0
 * 跟真正的 0 在輸出上一模一樣，於是會拿一個沒驗過的綠燈去立法。
 */
test('A20 認得多行標籤 —— 那是真實模板的實際形狀', () => {
  const defined = definedClasses(['.a { color: red; }']);
  const html = `<button
      type="button"
      class="nope-xyz"
      (click)="x()"
    >
      需介入 3 個課程
    </button>`;
  assert.deepEqual(unstyledInteractive(html, defined), ['nope-xyz']);
});

test('A20 跳過外部 class 與沒有 class 的元素', () => {
  const defined = definedClasses(['.a { color: red; }']);

  // PrimeNG 與圖示的定義不在本 repo，不該被當成孤兒
  assert.deepEqual(unstyledInteractive('<button class="p-button">x</button>', defined), []);
  assert.deepEqual(unstyledInteractive('<a class="pi pi-check">x</a>', defined), []);
  // 完全沒有 class 的可點元素：沒有東西可比對，不是這支管的事
  assert.deepEqual(unstyledInteractive('<button (click)="x()">x</button>', defined), []);
  // 不可互動的元素不管，即使 class 沒定義（那是廣義孤兒，刻意不納入）
  assert.deepEqual(unstyledInteractive('<div class="nope-xyz">x</div>', defined), []);
});

/**
 * #1078 把 A20 的比對集合從 `defined`（SCSS 定義）放寬成 `known`（@source 目錄裡再加
 * Tailwind 會產生的 class）。放寬的那一刀**只能**開在 @source 目錄、**只能**放行真的會產生
 * CSS 的 class —— 這兩個邊界都在 check-harness.mjs 的組裝裡，純函式測不到，所以整支跑起來：
 * 在真的目錄裡種檔，看 gate 紅不紅。
 */
/**
 * 一個**不在 `@source` 裡**的目錄（`app/…`，相對 `apps/web/src`）。整支跑的測試要它當對照：
 * 「@source 以外寫 Tailwind class 沒有樣式」「@source 單檔不連累同目錄」。
 * 全站 `.scss` 歸零（#991 S-c）之後不再有「還沒遷的目錄」可用，所以改挑一個沒被 @source 蓋到的固定目錄；
 * 需要「同目錄有 .scss」的測試自己在裡面暫時放一支（見 A27 單檔那條）。
 * `@source './app'` 一行（#3116）之後整個 app 都被蓋到：先用 narrowSource 把 tailwind.css 暫時收窄，跑完還原。
 */
function narrowSource(src) {
  const twFile = join(src, 'tailwind.css');
  const original = readFileSync(twFile, 'utf8');
  const narrowed = original.replace(
    /^@source '\.\/app';$/m,
    "@source './app/app.component.html';\n@source './app/features';\n@source './app/shared';",
  );
  writeFileSync(twFile, narrowed);
  return { narrowed, restore: () => writeFileSync(twFile, original) };
}

function uncoveredDir(src) {
  const covered = sourcePaths(readFileSync(join(src, 'tailwind.css'), 'utf8')).map((p) =>
    p.replace(/^\.\//, '').replace(/\/$/, ''),
  );
  const rel = 'app/core';
  if (covered.some((c) => rel === c || rel.startsWith(`${c}/`) || c.startsWith(`${rel}/`))) {
    throw new Error(`${rel} 已被 @source 蓋到 —— 挑另一個沒被蓋到的目錄給這兩條測試`);
  }
  return rel;
}

test('A20 的 Tailwind 放寬只放行 @source 目錄裡真的會產生 CSS 的 class', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const app = join(here, '../../apps/web/src/app');
  const covered = join(app, 'features/admin/pages/changes/__a20-trap__.html'); // 在 @source 裡
  const { restore } = narrowSource(join(here, '../../apps/web/src'));
  const uncoveredRel = uncoveredDir(join(here, '../../apps/web/src'));
  const uncovered = join(here, '../../apps/web/src', uncoveredRel, '__a20-trap__.html'); // 不在
  const tw = 'flex items-center min-h-11';
  try {
    writeFileSync(
      covered,
      `<button class="nope-xyz-trap" (click)="x()">a</button>\n<button class="${tw}" (click)="x()">b</button>\n`,
    );
    writeFileSync(uncovered, `<button class="${tw}" (click)="x()">c</button>\n`);
    const run = spawnSync(process.execPath, [join(here, 'check-harness.mjs')], {
      encoding: 'utf8',
    });
    const hits = run.stderr
      .split('\n')
      .filter((l) => l.includes('__a20-trap__.html 有一個可點的元素'));
    // 陷阱 1：@source 目錄裡，拼不出 CSS 的 class 仍然紅
    assert.ok(
      hits.some((l) => l.includes('changes/__a20-trap__') && l.includes('nope-xyz-trap')),
      run.stderr,
    );
    // 陷阱 2：@source 以外的目錄寫 Tailwind class 沒有樣式（不會被掃），仍然紅
    assert.ok(
      hits.some((l) => l.includes(`${uncoveredRel}/__a20-trap__`) && l.includes(tw)),
      run.stderr,
    );
    // 對照：@source 目錄裡真的會產生 CSS 的 class 放行
    assert.ok(!hits.some((l) => l.includes('changes/__a20-trap__') && l.includes(tw)), run.stderr);
  } finally {
    restore();
    rmSync(covered, { force: true });
    rmSync(uncovered, { force: true });
  }
});

/**
 * doc-router 的工單規則（2026-09-06）。
 *
 * 起因：一天內三支「幻影工單」—— 派人去做一件已經做完、或前提根本不成立的事。
 * 每一支都帶著**站得住腳的推導**，那正是它們通過檢查的原因。
 *
 * ## 為什麼注入的是「去查」而不是「想一想」
 *
 * 原本的提案是注入一個反思式問句（「這份工單的依據是觀察還是類比？」）。
 * **但那三支的實際被發現方式全都是「查了某個東西」**：對照已合併的 PR、
 * 發現工作十七小時前就合掉了、去讀 migration 的 enum 定義。**沒有一支是想出來的。**
 *
 * 而且**問一個人「你的信念是觀察還是類比」，他會回答「觀察」** ——
 * 那三席當下都相信自己的推導。反思會確認既有信念，查詢不會。
 *
 * 形式上也一致：既有 8 條規則的 hints **全部是「去讀這個檔」**，沒有一條是提問。
 *
 * ## 觸發要窄
 *
 * doc-router 掛在 UserPromptSubmit，**每則 prompt 都跑**。噪音會稀釋既有的架構提示，
 * 所以寧可漏也不要每則都噴 —— 下面的反例就是在守這件事。
 */
test('doc-router：工單型 prompt 才注入「先查它做掉沒」', () => {
  const fired = (prompt) =>
    routeHints(prompt, routerRules.rules).some((h) => h.includes('動工前先查'));

  // 該觸發的：工單抵達的那一刻
  assert.ok(fired('新工單：把 README 通則掛上載體'));
  assert.ok(fired('計畫席派工，接手 #465'));
  assert.ok(fired('補貨：磁碟 watch 照掛'));

  // **反例比正例重要** —— 每則 prompt 都跑，亂噴會讓人連既有的架構提示一起略過
  assert.ok(!fired('幫我把這個 component 的 scss 改成 BEM'));
  assert.ok(!fired('這支 PR 為什麼紅了'));
  assert.ok(!fired('修一下 enrollment 的日期邏輯'));
  assert.ok(!fired('把 migration 的欄位加上 index'));
});

/**
 * doc-router 指向 silent-tool-failures（2026-09-06）。
 *
 * 那一頁的讀取時機是「**卡住的當下**」，不是「讀文件的時候」——
 * 我 grep 回零筆、我預期會紅的沒紅、我的檢查沒觸發。
 * 沒有人會在那個當下想到去翻一份 lessons 頁，所以它的載體只能是 hook。
 *
 * ## 觸發字是重新設計的，提議版兩個方向都不準
 *
 * 原提議是 `零命中／回空／找不到／沒有紅／沒撈到／grep`。實測（用今天真的出現過的句子）：
 *
 * - **裸 `grep` 會誤報**：「我 grep 過全 repo，只有那一處」是**成功的搜尋**，不是卡住
 * - **`沒有紅` 抓不到「沒紅」**，而那正是 BSD sed 陷阱沒塞進去那次的原話
 * - 「`gh run list` 查 conclusion 得到 0」也漏掉，而那是 rerun 覆寫結論那次
 *
 * 收窄成「**預期落空**」那一族（零命中／回空／查不到／沒紅／沒觸發／得到 0…），
 * 拿掉裸 `grep` —— 判準是**結果為空或與預期相反**，不是「有沒有在搜尋」。
 *
 * ## MAX_HINTS 不是這裡的約束
 *
 * `MAX_HINTS = 8`，而實測十個真實句子最多只累積到 **5 行**。多這一條不會擠掉既有提示。
 */
test('doc-router：預期落空時才指向 silent-tool-failures', () => {
  const fired = (prompt) =>
    routeHints(prompt, routerRules.rules).some((h) => h.includes('silent-tool-failures'));

  // 該觸發：查了、而結果是空的或與預期相反
  assert.ok(fired('掃描回空 —— 先懷疑 pattern'));
  assert.ok(fired('我預期會紅的沒紅，陷阱可能沒塞進去'));
  assert.ok(fired('gh run list 查 conclusion 會得到 0'));
  assert.ok(fired('那個 class 全庫找不到定義'));

  // **反例**：搜尋成功、或根本不是在查東西
  assert.ok(!fired('我 grep 過全 repo，只有那一處'), '成功的搜尋不是卡住');
  assert.ok(!fired('幫我把 component 的 scss 改成 BEM'));
  assert.ok(!fired('這支 PR 為什麼紅了'));
  assert.ok(!fired('磁碟滿了清一下 docker cache'));
});

/**
 * A21：分校過濾參數不得繞過 campusRequestGuard（2026-09-06，零 baseline）。
 *
 * 守衛攔的是**列舉出來的那幾個參數名**（`url.searchParams.getAll('campusId')` 等），
 * 所以任何叫別的名字的分校參數會**直接穿過它** —— 程式編得過、測試也綠，
 * 而使用者拿得到別的分校的資料。**那是授權漏洞，不是缺一道檢查。**
 */
test('A21：守衛集合從 auth.ts 的原始碼推導，不是另一份清單', () => {
  // 抓的是守衛**真正讀的東西**，不是註解或型別 —— 有人加第五個名字，這裡自動跟上。
  const guarded = guardedParamNames(`
    const requested = [
      ...url.searchParams.getAll('campusId'),
      ...url.searchParams.getAll('campus_id'),
      // 註解裡提到 campusNickname 不該被算進去
      ...url.searchParams.getAll('campusIds').flatMap((v) => v.split(',')),
    ];
  `);
  assert.deepEqual([...guarded].sort(), ['campusId', 'campusIds', 'campus_id']);
  assert.ok(!guarded.has('campusNickname'), '註解裡的名字不該被當成守衛認得的');
});

test('A21：名字裡有 campus 但不在集合裡就是繞過', () => {
  const guarded = new Set(['campusId', 'campus_id', 'campusIds', 'campus_ids']);
  const hits = unguardedCampusParams(
    {
      '/api/sessions': ['campusId', 'page'],
      '/api/reports': ['campusFilter'],
      '/api/staff': ['homeCampusId'],
      '/api/courses': ['campus_ids', 'search'],
      '/api/x': ['studentId', 'classId'],
    },
    guarded,
  );

  // 該抓的兩筆
  assert.deepEqual(
    hits.map((h) => h.param),
    ['campusFilter', 'homeCampusId'],
  );

  // **反例比正例重要**：合規的三支必須完全安靜，
  // 否則這道 gate 會對每一支帶分校參數的端點亂叫，然後被關掉。
  assert.ok(!hits.some((h) => h.path === '/api/sessions'));
  assert.ok(!hits.some((h) => h.path === '/api/courses'), 'snake_case 複數也是合規的');
  assert.ok(!hits.some((h) => h.path === '/api/x'), '不含 campus 的參數不歸這支管');
});

test('A21：大小寫與位置都算 —— campus 出現在名字任何地方都要被守衛認得', () => {
  const guarded = new Set(['campusId']);
  const hits = unguardedCampusParams({ '/api/a': ['CampusName', 'primaryCampus'] }, guarded);
  assert.equal(hits.length, 2, '大寫開頭與結尾出現都要抓到');
});

test('c7 擋舊版結構指令', () => {
  assert.deepEqual(guard('a.component.html', '<div *ngIf="x">'), ['c7']);
  assert.deepEqual(guard('a.component.html', '@if (x) { <div></div> }'), []);
});

test('c8 擋裝飾器 API，但放過 spec 檔', () => {
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', '@Input() name!: string;'), ['c8']);
  assert.deepEqual(guard('apps/web/src/app/a.component.spec.ts', '@Input() name!: string;'), []);
  assert.deepEqual(
    guard('apps/web/src/app/a.component.ts', 'readonly name = input<string>();'),
    [],
  );
});

test('c9 擋平行文件目錄', () => {
  assert.deepEqual(guard('docs/foo.md', '# hi'), ['c9']);
  assert.deepEqual(guard('kb/foo.md', '# hi'), []);
});

test('c2 擋寫入 ba_* 表，但放過讀取', () => {
  assert.deepEqual(
    guard('apps/api/src/routes/students.ts', "await supabase.from('ba_user')\n  .insert({ id })"),
    ['c2'],
  );
  assert.deepEqual(
    guard(
      'apps/api/src/routes/students.ts',
      "await supabase.from('ba_user').select('id').eq('id', x)",
    ),
    [],
  );
});

test('c3 只在檔案已進版控時才由 hook 生效', () => {
  const [hit] = matchWriteRules(
    [{ filePath: 'supabase/migrations/20260101000000_x.sql', text: 'alter table foo;' }],
    guardRules.rules,
  );
  assert.equal(hit.id, 'c3');
  assert.equal(hit.whenTracked, true, 'whenTracked 缺失會讓新建 migration 也被擋');
});

test('doc router 命中才出手，沒命中保持安靜', () => {
  assert.ok(routeHints('幫我改 migration 加欄位', routerRules.rules).length > 0);
  assert.deepEqual(routeHints('今天天氣如何', routerRules.rules), []);
});

// ── 收工閘門的基線比對 ───────────────────────────────────────────────────────────────────

test('failingSpecs 從 vitest 輸出撈出失敗的 spec 檔，且去重', () => {
  const output = [
    ' ✓  web apps/web/src/app/a.spec.ts (3 tests)',
    ' FAIL  web apps/web/src/app/b.spec.ts > Suite > case one',
    ' FAIL  web apps/web/src/app/b.spec.ts > Suite > case two',
    ' FAIL  web apps/web/src/app/c.spec.ts > Other',
  ].join('\n');
  assert.deepEqual(failingSpecs(output), [
    'apps/web/src/app/b.spec.ts',
    'apps/web/src/app/c.spec.ts',
  ]);
});

test('failingSpecs 不把通過的檔案算進去', () => {
  assert.deepEqual(failingSpecs(' ✓  web apps/web/src/app/a.spec.ts (3 tests)'), []);
});

test('基線內的紅燈不算 regression，基線外的才算', () => {
  const known = ['apps/web/a.spec.ts'];
  assert.deepEqual(compareToBaseline(['apps/web/a.spec.ts'], known).regressions, []);
  assert.deepEqual(
    compareToBaseline(['apps/web/a.spec.ts', 'apps/web/b.spec.ts'], known).regressions,
    ['apps/web/b.spec.ts'],
  );
});

test('基線項目恢復時要被指出來，但不擋人', () => {
  const result = compareToBaseline([], ['apps/web/a.spec.ts']);
  assert.deepEqual(result.recovered, ['apps/web/a.spec.ts']);
  assert.deepEqual(result.regressions, [], '恢復不該被當成 regression');
});

// ── 現況表的掃描範圍 ─────────────────────────────────────────────────────────
// 這組測試存在的理由：feature-map 曾經只掃 features/admin/pages，於是家長端 11 個空殼
// 從來沒出現在任何報告裡，而所有優先順序決策都以那張表為依據。
// 見 kb/wiki/lessons/status-table-blind-spot.md

const featureMap = await import('./feature-map.mjs');

test('現況表掃遍三個角色，不是只有 admin', () => {
  assert.deepEqual(featureMap.ROLES, ['admin', 'teacher', 'parent']);

  for (const role of featureMap.ROLES) {
    const found = featureMap.diskPages.filter((p) => p.startsWith(`${role}/`));
    assert.ok(found.length > 0, `${role} 底下一個頁面都沒掃到，掃描範圍可能又縮回去了`);
  }
});

test('磁碟上每個角色的頁面都被藍圖認領，沒有靜默消失的', () => {
  assert.deepEqual(featureMap.failures, []);
});

test('產出的表格每個角色各一欄', () => {
  const body = featureMap.render();

  for (const label of ['管理端', '老師端', '家長端']) {
    assert.ok(body.includes(label), `表頭少了「${label}」欄`);
  }
});

// ── 使用者層級 skill 的可見度 ─────────────────────────────────────────────────
// kb-wiki 裝在使用者的 home、不進版控，但 AGENTS.md 的指令表把它寫得像專案工具。
// 換一台機器就撲空 —— 真的踩過。這裡守的是「看得見但不擋人」這個性質。

test('使用者層級 skill：裝了不吭聲，沒裝才報', () => {
  assert.deepEqual(
    missingUserSkills('/home/nobody', () => true),
    [],
  );
  assert.deepEqual(
    missingUserSkills('/home/nobody', () => false).map((skill) => skill.name),
    ['kb-wiki'],
  );
});

// 這條刻意整支跑起來而不是測純函式：會回歸的不是偵測邏輯，是有人把它從 warnings
// 挪進 failures，於是別人的機器（和 CI）第一次跑 harness 就紅。
test('使用者層級 skill 缺席只警告，exit code 仍是 0', () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'check-harness.mjs');
  const run = spawnSync(process.execPath, [script], {
    // os.homedir() 在 POSIX 上優先讀 $HOME —— 指到一個不存在的家目錄就等於「沒裝」
    env: { ...process.env, HOME: '/nonexistent-home-for-test' },
    encoding: 'utf8',
  });

  assert.equal(run.status, 0, `缺 skill 不該讓 gate 紅：\n${run.stderr}`);
  assert.match(run.stderr, /kb-wiki 是使用者層級 skill/);
  assert.match(run.stdout, /harness gate 全綠/);
});

// 格式化是 --write 的收尾，不是它的目的。prettier 掛掉（沒裝、逾時、路徑不存在）時
// 必須讓重生成照樣算成功 —— 否則一個格式化問題會偽裝成「現況表重生失敗」。
test('formatGenerated 失敗只警告，不往上拋', () => {
  assert.doesNotThrow(() =>
    formatGenerated(
      ['this-file-does-not-exist-anywhere.md'],
      dirname(fileURLToPath(import.meta.url)),
    ),
  );
});

// ── 現況表的強制點在 main，不在分支 ────────────────────────────────────────────────────
//
// 為什麼要測：這條分流的價值全在「分支上不紅」。有人把它改回無條件 process.exit(1)，
// 或把條件寫反，症狀都不是報錯而是**衝突稅默默回來** —— 沒有測試的話沒人會發現。

const FEATURE_MAP = join(dirname(fileURLToPath(import.meta.url)), 'feature-map.mjs');

/** 把現況表弄過期，跑一次 feature-map，然後**一定**還原。 */
function withStaleRoadmap(env = {}) {
  const roadmap = join(dirname(fileURLToPath(import.meta.url)), '../../kb/wiki/roadmap.md');
  const original = readFileSync(roadmap, 'utf8');
  const stale = original.replace(/^\| 請假 .*$/m, (row) => row.replace('| 1 ', '| 9 '));
  assert.notEqual(stale, original, '沒有成功弄過期 —— 表格格式變了，這條測試要跟著改');
  try {
    writeFileSync(roadmap, stale);
    return spawnSync(
      process.execPath,
      [join(dirname(fileURLToPath(import.meta.url)), 'feature-map.mjs')],
      { env: { ...process.env, ...env }, encoding: 'utf8' },
    );
  } finally {
    writeFileSync(roadmap, original);
  }
}

// **這條守的是一個死結不要復活。** 一度是「分支警告、main 紅燈」，而讓 main 紅的正是這一行；
// 當時會重生表的 `sync-feature-map` job 掛著 `needs: verify`，於是能修的人只在沒壞時才來
// —— main 自己好不了，2026-08-30 真的卡住過（5be7927 人工代打解堵）。那個 job 2026-11-02 拿掉了
// （main 分支保護），現在連自動修都沒有：main 轉紅＝每張以 main 為底的 PR 一起紅，更不能加回來。
test('現況表過期在哪個環境都只警告，main 也不例外', () => {
  for (const ref of ['refs/heads/feat/whatever', 'refs/heads/main', undefined]) {
    // 清掉 GITHUB_STEP_SUMMARY：CI 上跑 self-test 時不要把假的「過期」寫進真的 summary
    const run = withStaleRoadmap({ GITHUB_STEP_SUMMARY: '', ...(ref ? { GITHUB_REF: ref } : {}) });
    assert.equal(run.status, 0, `${ref ?? '(本機)'} 不該紅：\n${run.stderr}`);
    assert.match(run.stderr, /現況表過期/);
  }
});

// 對照組：同一支腳本的另一組檢查沒有被降級。降錯範圍的話藍圖破洞會靜靜溜過去。
test('「有東西沒被功能區認領」維持紅燈 —— 那個 job 修不了', () => {
  const source = readFileSync(FEATURE_MAP, 'utf8');
  assert.match(
    source,
    /failures\.length > 0 && mode !== 'write'[\s\S]{0,200}process\.exit\(1\)/,
    'orphan 檢查必須無條件 exit 1',
  );
});

// --write 要冪等：PR 作者重跑一次不該再出 diff，否則每張 PR 都會帶一份假的「表過期」改動。
test('--write 冪等：第二次不再改動檔案', () => {
  const roadmap = join(dirname(fileURLToPath(import.meta.url)), '../../kb/wiki/roadmap.md');
  const original = readFileSync(roadmap, 'utf8');
  const script = join(dirname(fileURLToPath(import.meta.url)), 'feature-map.mjs');
  try {
    spawnSync(process.execPath, [script, '--write'], { encoding: 'utf8' });
    const first = readFileSync(roadmap, 'utf8');
    spawnSync(process.execPath, [script, '--write'], { encoding: 'utf8' });
    assert.equal(readFileSync(roadmap, 'utf8'), first, '--write 不冪等 → 每次重生都出 diff');
  } finally {
    writeFileSync(roadmap, original);
  }
});

// 過期時把警告寫進 CI 的 job summary：沒有自動重生之後，這是 main 上唯一看得見的訊號
test('現況表過期：有 GITHUB_STEP_SUMMARY 時寫進 job summary', () => {
  const summary = join(mkdtempSync(join(tmpdir(), 'fm-summary-')), 'summary.md');
  writeFileSync(summary, '');
  const run = withStaleRoadmap({ GITHUB_STEP_SUMMARY: summary });
  assert.equal(run.status, 0, run.stderr);
  assert.match(readFileSync(summary, 'utf8'), /現況表過期[\s\S]*harness:write/);
});

// main 要開「只能經 PR 合併」的保護（2026-11-02）：verify 不能再有會直接 push 的 job。
// 2026-11-02 之前的 `sync-feature-map` 就是用 `contents: write` 的 GITHUB_TOKEN 直接 push 到 main
// 重生現況表 —— 分支保護一開，它會被擋、main 紅。要自動改 main 的東西一律走 PR。
test('verify.yml 沒有 contents: write 的 job（main 不靠機器人直接 push）', () => {
  const workflow = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../.github/workflows/verify.yml'),
    'utf8',
  );
  const lines = workflow
    .split('\n')
    .map((l) => l.replace(/#.*/, ''))
    .filter((l) => /\bcontents\s*:\s*write\b/.test(l));
  assert.deepEqual(lines, [], 'verify.yml 不得宣告 contents: write');
});

// ── hook-only clause 的存量那一半（A13–A16）──────────────────────────────────────────
//
// 這幾條 gate 與 PreToolUse hook **共用 pre-guard.rules.json 的同一條規則**。所以真正會
// 回歸的不是 regex 本身（hook 的測試已經蓋住），而是「gate 有沒有把規則餵對」——
// 尤其 c8 的路徑排除與 c2 的跨行比對，兩者都只有在整份檔案餵進去時才成立。

test('c7 擋舊版結構指令，@if / @for 放行', () => {
  assert.deepEqual(guard('apps/web/a.html', '<div *ngIf="x">'), ['c7']);
  assert.deepEqual(guard('apps/web/a.html', '<div *ngFor="let x of xs">'), ['c7']);
  assert.deepEqual(guard('apps/web/a.html', '@if (x) { <div></div> }'), []);
});

test('c8 擋裝飾器版 API，但 @HostListener 不在範圍內', () => {
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', '  @Input() value = 1;'), ['c8']);
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', "  @ViewChild('op') op!: X;"), ['c8']);
  // 使用者 2026-08-29 釐清：沒有 functional 對應物，window-size.directive.ts 還在用
  assert.deepEqual(guard('apps/web/src/app/a.directive.ts', "  @HostListener('resize')"), []);
  assert.deepEqual(guard('apps/web/src/app/a.component.ts', '  readonly value = input(1);'), []);
});

// gate 掃 .ts 時是**整棵樹**餵進去的，路徑排除因此是 gate 正確性的一部分，
// 不只是 hook 的細節：漏掉它會讓既有的 spec 檔（真的有 @ViewChild）變成假紅燈。
test('c8 排除 .spec.ts —— 測試檔裡的裝飾器不算違規', () => {
  assert.deepEqual(guard('apps/web/src/app/a.component.spec.ts', "  @ViewChild('t') t!: X;"), []);
});

// c2 的 regex 跨行（from 與 .update 之間容許 120 字元），所以 gate **必須整份檔案餵**。
// 逐行掃的話這條會完全看不到東西 —— 而且是靜靜地看不到。
// orgId 的機制豁免：Better Auth 的 API 明確拒收它（auth.ts 宣告 input: false），
// 直寫是唯一路徑。但豁免必須**只放行「payload 就只有 orgId」** —— 夾帶其他欄位就是
// 把整條 c2 開了個洞，而那種洞不會有人發現（它長得跟合法呼叫一樣）。
test('c2 只豁免「單寫 orgId」，夾帶其他欄位照樣擋', () => {
  assert.deepEqual(
    guard('apps/api/src/routes/x.ts', "supabase.from('ba_user').update({ orgId })"),
    [],
  );
  assert.deepEqual(
    guard('apps/api/src/routes/x.ts', "supabase.from('ba_user').update({ orgId: orgId })"),
    [],
  );
  // 換行寫法（三處實際程式碼都是這種）
  assert.deepEqual(
    guard('apps/api/src/routes/x.ts', "supabase\n  .from('ba_user')\n  .update({ orgId })"),
    [],
  );
  // **反例**：夾帶就不再是「沒有 API 路徑」的情境
  assert.deepEqual(
    guard('apps/api/src/routes/x.ts', "supabase.from('ba_user').update({ orgId, email })"),
    ['c2'],
  );
});

test('c2 跨行也要抓得到；讀取放行', () => {
  const multiline = "await supabase\n  .from('ba_user')\n  .update({ name })";
  assert.deepEqual(guard('apps/api/src/routes/x.ts', multiline), ['c2']);
  assert.deepEqual(
    guard('apps/api/src/routes/x.ts', "await supabase.from('ba_user').select()"),
    [],
  );
});

// ── 橘帶對比地板 ─────────────────────────────────────────────────────────────────────────
const bandCss = ({ ink = 'rgb(26 22 20 / 80%)', rule = 'rgb(26 22 20 / 60%)' } = {}) => `
:root {
  --zinc-900: #1a1614;
  --accent-vivid: #ff6a3d;
  --accent-vivid-2: #ff8557;
  --band-ink-muted: ${ink};
  --band-rule: ${rule};
}
`;

test('橘帶地板：現行值（次要字 0.80、描邊 0.60）全部合格', () => {
  assert.deepEqual(bandContrastViolations(bandCss()), []);
});

test('橘帶地板：次要字 0.72 掉出 AA，深端與亮端都要報', () => {
  const found = bandContrastViolations(bandCss({ ink: 'rgb(26 22 20 / 72%)' }));
  assert.equal(found.length, 2, '兩個漸層端各一則');
  assert.ok(
    found.every((m) => m.includes('--band-ink-muted') && m.includes('4.5:1')),
    '訊息要指出是哪個 token、門檻是多少',
  );
  // 反直覺但實測如此：近黑降透明度壓在**深端**對比更低，不是亮端
  assert.ok(found.some((m) => m.includes('--accent-vivid 上只有 4.00:1')));
  assert.ok(found.some((m) => m.includes('--accent-vivid-2 上只有 4.43:1')));
});

test('橘帶地板：0.78 是文字的臨界點，剛好過', () => {
  assert.deepEqual(bandContrastViolations(bandCss({ ink: 'rgb(26 22 20 / 78%)' })), []);
  assert.equal(bandContrastViolations(bandCss({ ink: 'rgb(26 22 20 / 77%)' })).length, 1);
});

test('橘帶地板：描邊走 3:1 不是 4.5:1，所以 0.60 過而 0.34 不過', () => {
  assert.deepEqual(bandContrastViolations(bandCss({ rule: 'rgb(26 22 20 / 60%)' })), []);
  const found = bandContrastViolations(bandCss({ rule: 'rgb(26 22 20 / 34%)' }));
  assert.equal(found.length, 2);
  assert.ok(found.every((m) => m.includes('--band-rule') && m.includes('3:1')));
});

test('橘帶地板：近黑字跟 --zinc-900 脫鉤要擋（#97 的教訓）', () => {
  const found = bandContrastViolations(bandCss({ ink: 'rgb(24 24 27 / 80%)' }));
  assert.ok(
    found.some((m) => m.includes('--band-ink-muted') && m.includes('--zinc-900')),
    '硬編碼的三元組漂掉會讓橘帶留在上一代色系',
  );
});

test('橘帶地板：token 還沒鑄進去的分支不該報錯', () => {
  assert.deepEqual(bandContrastViolations(':root { --zinc-900: #1a1614; }'), []);
});

// ── 使用處的文字對比 ─────────────────────────────────────────────────────────────────────
const palette = readTokenPalette(`
:root {
  --zinc-50: #faf9f8;
  --zinc-600: #57504b;
  --warning-100: #fef3c7;
  --warning-200: #fde68a;
  --warning-600: #b45309;
  --warning-800: #92400e;
  --accent-500: #c93f14;
  --color-white: #fff;
}
`);
const scan = (scss) => usageContrastViolations(scss, palette);

test('對比掃描：hover 換底 + 繼承的文字色（琥珀 chip 陷阱）', () => {
  const found = scan(`
.chip {
  background: var(--warning-100);
  color: var(--warning-600);

  &:hover {
    background: var(--warning-200);
  }
}
`);
  // 靜止態 4.51 過關，hover 態 4.03 不過 —— 只該報 hover 那一個
  assert.equal(found.length, 1);
  assert.equal(found[0].fg, 'var(--warning-600)');
  assert.equal(found[0].bg, 'var(--warning-200)');
  assert.ok(found[0].ratio > 4.0 && found[0].ratio < 4.1, `ratio=${found[0].ratio}`);
});

test('對比掃描：hover 改用 --warning-800 就過', () => {
  assert.deepEqual(
    scan(`
.chip {
  background: var(--warning-100);
  color: var(--warning-800);

  &:hover {
    background: var(--warning-200);
  }
}
`),
    [],
  );
});

test('對比掃描：宣告順序不影響判斷（收合時才判，不是看到就判）', () => {
  // color 在 background 前面。看到 color 就判斷的話會拿祖先的白底去比，誤報白字白底
  assert.deepEqual(
    scan(`
.card {
  background: var(--color-white);

  &__badge {
    color: var(--color-white);
    background: var(--accent-500);
  }
}
`),
    [],
  );
});

test('對比掃描：background: transparent 會遮蔽祖先的底，不是被略過', () => {
  // --zinc-600 疊在 --accent-500 上只有 1.58，但 transparent 之後真正的底
  // 是這支檔案不知道的東西 —— 不知道就不要報
  assert.deepEqual(
    scan(`
.pill {
  background: var(--accent-500);

  &--off {
    background: transparent;
    color: var(--zinc-600);
  }
}
`),
    [],
  );
});

test('對比掃描：::before 的裝飾方塊不算文字的底', () => {
  assert.deepEqual(
    scan(`
.item {
  color: var(--zinc-600);

  &::before {
    content: '';
    background: var(--accent-500);
  }
}
`),
    [],
  );
});

test('對比掃描：算不出來的值一律跳過，不猜', () => {
  assert.deepEqual(
    scan(`
.x {
  background: linear-gradient(140deg, var(--warning-100), var(--warning-200));
  color: var(--warning-600);
}
.y {
  background: color-mix(in srgb, var(--warning-100) 70%, white);
  color: var(--warning-600);
}
`),
    [],
  );
});

// ── 手機優先的 ratchet ───────────────────────────────────────────────────────
// 守的是「桌機優先的寫法只准變少」。這支 gate 的紅綠判定單位是**檔案**不是次數，
// 因為遷移的單位是檔案 —— 一支檔案改到一半沒有意義。

test('手機優先：抓得到 respond-to，放過 respond-from', () => {
  assert.deepEqual(
    desktopFirstFiles([
      { path: 'a.scss', source: "@include bp.respond-to('mobile') { color: red; }" },
      { path: 'b.scss', source: "@include bp.respond-from('mobile') { color: red; }" },
      { path: 'c.scss', source: '.x { color: red; }' },
    ]),
    ['a.scss'],
  );
});

test('手機優先：respond-to-container 也算桌機優先', () => {
  assert.deepEqual(
    desktopFirstFiles([
      {
        path: 'a.scss',
        source: "@include bp.respond-to-container(main, 'mobile') { color: red; }",
      },
    ]),
    ['a.scss'],
  );
});

// 這條是給正則的 `g` flag 留的防線：`g` 的 lastIndex 有狀態，
// 沿用同一個實例跑第二個檔案會從上一次的位置繼續找 —— 症狀是**間歇性漏報**，
// 而漏報的 gate 看起來跟通過的 gate 一模一樣。
test('手機優先：連續多檔不會因為正則的 lastIndex 而漏報', () => {
  const many = Array.from({ length: 5 }, (_, i) => ({
    path: `f${i}.scss`,
    source: "@include bp.respond-to('mobile') { color: red; }",
  }));
  assert.equal(desktopFirstFiles(many).length, 5);
});

test('手機優先：沒有斷點的檔案不算違規（它是另一個問題）', () => {
  assert.deepEqual(desktopFirstFiles([{ path: 'a.scss', source: '.x { display: flex; }' }]), []);
});

test('手機優先：countDesktopFirst 數的是次數，給人看規模用', () => {
  assert.equal(
    countDesktopFirst("@include bp.respond-to('mobile'){} @include bp.respond-to('desktop'){}"),
    2,
  );
  assert.equal(countDesktopFirst("@include bp.respond-from('mobile'){}"), 0);
});

// ── A17：可點元素的尺寸下限 ──────────────────────────────────────────────────────────
//
// 這支的規則是**反過來**的，而「反過來」正是最容易在重構時被改回直覺版的地方。
// 改回去的症狀不是報錯，是**最嚴重的那類違規再也抓不到**（它們沒有數字可抓）。

const tt = (source) => touchTargetViolations([{ path: 'a.scss', source }]).map((v) => v.kind);

// ── #3201 動態時長走 token ───────────────────────────────────────────────────────────
const ml = (text) => motionLiteralViolations([{ path: 'a', text }]).length;

test('#3201：超過 150ms 的字面時長就紅；token、150ms 以內、無限循環、註解不紅', () => {
  for (const bad of [
    'class="transition-[left] duration-200"',
    'class="duration-[320ms]"',
    'class="[transition:opacity_0.3s_ease]"',
    'class="animate-[overlay-arrive_200ms_var(--arrive)]"',
    '.a { transition: opacity 0.1s, left 0.2s; }',
    '.a { animation-duration: 280ms; }',
    'el.animate(k, { duration: 320, easing });',
    "el.style.transition = 'transform 200ms';",
    'class="[--motion-sheet-enter:0.22s]"',
  ])
    assert.equal(ml(bad), 1, bad);
  for (const ok of [
    'class="duration-150 duration-[120ms] duration-(--motion-enter)"',
    '.a { transition: left var(--motion-enter) var(--arrive); }',
    '.a { animation: spin 0.8s linear infinite; }',
    '/* transition: left 200ms; */',
    'class="[--motion-sheet-enter:calc(0.22s*var(--motion-scale))]"',
    "el.animate(k, { duration: motionMs('--motion-enter') });",
  ])
    assert.equal(ml(ok), 0, ok);
});

// ── #3050 hover 底線只畫在文字上 ─────────────────────────────────────────────────────
const hu = (text) => hoverUnderlineIconViolations([{ path: 'a.html', text }]).length;

test('#3050：a／button 有 pi icon 又有 hover:underline 就紅；底線在 span 上、純文字、只有 offset 都不紅', () => {
  assert.equal(
    hu(
      '<a class="inline-flex hover:underline" routerLink="/x">看課表<i class="pi pi-arrow-right"></i></a>',
    ),
    1,
  );
  assert.equal(
    hu(
      '<button type="button" class="flex hover:underline">\n  <i class="pi pi-chevron-right"></i>國中英文\n</button>',
    ),
    1,
  );
  assert.equal(hu('<a class="hover:underline"><svg viewBox="0 0 1 1"></svg>x</a>'), 1);
  // 合規：父層 group/link、文字 span 畫線
  assert.equal(
    hu(
      '<a class="inline-flex group/link"><span class="group-hover/link:underline">看課表</span><i class="pi pi-arrow-right"></i></a>',
    ),
    0,
  );
  // 純文字可以留著
  assert.equal(hu('<button class="hover:underline">國二數學 A</button>'), 0);
  // 只有 underline-offset 不算
  assert.equal(hu('<a class="underline hover:underline-offset-4">x<i class="pi pi-x"></i></a>'), 0);
});

// ── A22（#930）icon-only 按鈕的可及名稱 ─────────────────────────────────────────────
const aria = (text) => ariaIconButtonViolations([{ path: 'a.html', text }]).map((v) => v.kind);

test('陷阱一：p-button 有 icon 沒 label 也沒 ariaLabel —— 螢幕閱讀器只唸「按鈕」', () => {
  assert.deepEqual(aria('<p-button icon="pi pi-trash" (onClick)="del()" />'), ['p-button']);
  // 有 label 就有可及名稱（icon 只是裝飾）
  assert.deepEqual(aria('<p-button icon="pi pi-trash" label="刪除" />'), []);
  // ariaLabel 是 p-button 自己的 input，這裡是合規寫法
  assert.deepEqual(aria('<p-button icon="pi pi-trash" ariaLabel="刪除" />'), []);
  assert.deepEqual(aria('<p-button icon="pi pi-trash" [ariaLabel]="t()" />'), []);
});

test('陷阱二：原生 button 內容只有圖示標籤，沒有 aria-label', () => {
  assert.deepEqual(aria('<button type="button"><i class="pi pi-times"></i></button>'), ['native']);
  assert.deepEqual(
    aria('<button type="button" aria-label="關閉"><i class="pi pi-times"></i></button>'),
    [],
  );
  // `{{ }}` 插值是**動態名稱**不是沒有名稱 —— 誤報這個形狀會逼人替每顆有文字的鈕加 aria
  assert.deepEqual(aria('<button type="button">{{ label() }}</button>'), []);
  // 註解不算文字（否則加一行註解就能讓違規消失）
  assert.deepEqual(
    aria('<button type="button"><!-- 關閉 --><i class="pi pi-times"></i></button>'),
    ['native'],
  );
});

test('陷阱三：原生 button 上寫 ariaLabel —— 做了一半，而 grep「aria」會命中它', () => {
  // 這是整支 gate 最值得存在的一條：DOM 上不會出現 aria-label，畫面完全正常，
  // 作者以為處理好了。存量 0，所以它從第一天就是純防回歸。
  assert.deepEqual(
    aria('<button type="button" [ariaLabel]="\'關閉\'"><i class="pi pi-times"></i></button>'),
    ['wrong-aria-label'],
  );
  assert.deepEqual(
    aria('<button type="button" ariaLabel="關閉"><i class="pi pi-times"></i></button>'),
    ['wrong-aria-label'],
  );
  // 正確載體不該被誤報
  assert.deepEqual(
    aria('<button type="button" [attr.aria-label]="t()"><i class="pi pi-times"></i></button>'),
    [],
  );
});

test('pButton directive 版帶 label 算合規 —— PrimeNG 會把它渲染成文字', () => {
  assert.deepEqual(aria('<button pButton icon="pi pi-plus" label="新增學校"></button>'), []);
});

test('沒有尺寸下限的可點元素要抓到 —— 那是實際踩過的形狀', () => {
  // 老師端 dashboard 改動前的原樣：整頁僅有的兩個導覽動作，實測 100×20
  assert.deepEqual(
    tt(`.d {
      &__link { padding: 0; border: none; cursor: pointer; font-size: 0.875rem; }
    }`),
    ['no-floor'],
  );
});

test('40px + pointer:coarse 抬到 44 是合規形狀，不可誤報', () => {
  // 誤報這個形狀會逼人把桌機也做成 44px —— design-web 席實測過那會讓桌機退步
  assert.deepEqual(
    tt(`.d {
      &__link { min-height: 40px; cursor: pointer; }
    }
    @media (pointer: coarse) { .d__link { min-height: 44px; } }`),
    [],
  );
});

test('明寫的過小尺寸也要抓，但裝飾性元素不算', () => {
  assert.deepEqual(tt('.b { cursor: pointer; min-height: 32px; }'), ['below-threshold']);
  // 狀態圓點：沒有 cursor: pointer 就不是點擊目標
  assert.deepEqual(tt('.dot { width: 6px; height: 6px; border-radius: 50%; }'), []);
});

// 頂層 `@use ...;` 不清 buffer 的話會跟下一個 selector 黏成一體，而它以 `@` 開頭
// → 整個區塊被當 at-rule、selector 變空字串，所有 `&__x` 的父層解析全毀。
// 症狀是安靜的：不報錯，只是合規比對對不上 —— 第一版就是這樣把已修好的程式碼誤報成違規。
test('頂層 @use 不能污染後續 selector 的父層解析', () => {
  assert.deepEqual(
    tt(`@use 'shared/breakpoints' as bp;

    .d {
      &__link { min-height: 40px; cursor: pointer; }
    }
    @media (pointer: coarse) { .d__link { min-height: 44px; } }`),
    [],
  );
});

// ── PrimeNG 模組的孤兒 import ────────────────────────────────────────────────
// Angular 的 NG8113 不涵蓋 NgModule，所以這個坑在 repo 裡長出來過兩次。

test('孤兒 import：模板沒用到就抓出來', () => {
  assert.deepEqual(
    orphanModuleImports([
      { path: 'a.ts', ts: 'imports: [TagModule],', template: '<div></div>' },
      { path: 'b.ts', ts: 'imports: [TagModule],', template: '<p-tag value="x" />' },
    ]),
    [{ path: 'a.ts', module: 'TagModule' }],
  );
});

// **這條防的是誤報，而誤報的 gate 會被關掉。**
// 第一版的對映表只列了元件選擇器 `<p-button`，結果 7 支用 `<button pButton>`
// 指令的檔案全部被誤判成孤兒。一個模組常常同時提供元件與指令，兩種都要列。
test('孤兒 import：pButton 指令算有用到 ButtonModule，不是孤兒', () => {
  assert.deepEqual(
    orphanModuleImports([
      { path: 'a.ts', ts: 'imports: [ButtonModule],', template: '<button pButton>送出</button>' },
    ]),
    [],
  );
});

test('孤兒 import：inline template 也算', () => {
  assert.deepEqual(
    orphanModuleImports([
      { path: 'a.ts', ts: 'imports: [TagModule], template: `<p-tag value="x" />`', template: '' },
    ]),
    [],
  );
});

// 對映表上沒有的模組不掃 —— 寧可漏報不要誤報
test('孤兒 import：不認識的模組不掃', () => {
  assert.deepEqual(
    orphanModuleImports([{ path: 'a.ts', ts: 'imports: [SomeUnknownModule],', template: '' }]),
    [],
  );
});

// ── 拇指區的兩條規則 ─────────────────────────────────────────────────────────

test('拇指區：抓得到標頭裡直接放的 p-button', () => {
  assert.deepEqual(
    headerActionButtons([
      { path: 'a.html', source: '<div class="x__header-actions"><p-button label="新增" /></div>' },
      {
        path: 'b.html',
        source: '<app-page-actions [primary]="p"><p-button label="匯入" /></app-page-actions>',
      },
      { path: 'c.html', source: '<div class="x__header-actions"></div>' },
    ]),
    ['a.html'],
  );
});

// 投影進 app-page-actions 的次要行動**不算違規** —— 它們本來就該在標頭。
// 這條防的是 gate 誤報，而誤報的 gate 會被關掉，那比沒有 gate 更糟。
test('拇指區：投影進 app-page-actions 的按鈕不算違規', () => {
  assert.deepEqual(
    headerActionButtons([
      {
        path: 'a.html',
        source:
          '<app-page-actions [primary]="p">\n  <p-button label="操作紀錄" />\n</app-page-actions>',
      },
    ]),
    [],
  );
});

test('拇指區：破壞性動詞當主要行動會被抓到', () => {
  const hits = destructivePrimaryActions([
    { path: 'a.ts', source: "readonly primaryAction: PageAction = { label: '刪除課程' };" },
    { path: 'b.ts', source: "readonly primaryAction: PageAction = { label: '新增課程' };" },
  ]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, 'a.ts');
  assert.equal(hits[0].word, '刪除');
});

test('拇指區：破壞性清單涵蓋停用與結束，不只刪除', () => {
  const hits = destructivePrimaryActions([
    { path: 'a.ts', source: "PageAction = { label: '停用班級' };" },
    { path: 'b.ts', source: "PageAction = { label: '結束考試' };" },
  ]);
  assert.equal(hits.length, 2);
});

// ── A18：feature 之間不得互相 import（c5）────────────────────────────────────────────
//
// 這支跑真的檔案系統（它的工作就是解析相對路徑），所以用 mkdtemp 建一棵小樹，
// 而不是餵字串 —— 餵字串會把「路徑解析」這個唯一的重點測掉。
test('c5 只擋跨 feature，同 feature 與 features 外都放行', () => {
  const root = mkdtempSync(join(tmpdir(), 'c5-'));
  const features = join(root, 'features');
  const mk = (rel, body) => {
    mkdirSync(dirname(join(features, rel)), { recursive: true });
    writeFileSync(join(features, rel), body);
  };

  mk('admin/pages/a.ts', "import { x } from '../../teacher/pages/b';");
  mk('admin/pages/same.ts', "import { y } from '../other/c';");
  mk('admin/pages/out.ts', "import { z } from '../../../core/svc';");
  mk('teacher/pages/b.ts', 'export const x = 1;');

  const hits = crossFeatureImports(features, root);
  assert.equal(hits.length, 1, `只該有一筆跨 feature：${JSON.stringify(hits)}`);
  assert.equal(hits[0].from, 'admin');
  assert.equal(hits[0].to, 'teacher');
});

// **第一版漏掉別名。** 我掃了實際 import 用法、看到零次 `@features/`，就下了
// 「沒有這個別名」的結論 —— 但 tsconfig 裡它一直都在。**「沒有人用」不等於「不能用」**：
// 別名擺在那，任何人明天就能寫出一個只擋相對路徑的 gate 看不見的跨 feature import。
// 這條測試同時釘住兩件事：別名要抓得到、而且 tsconfig 真的有定義它們。
test('c5 也要抓別名寫法（@features/ 與 @app/features/）', () => {
  const root = mkdtempSync(join(tmpdir(), 'c5a-'));
  const app = join(root, 'app');
  const features = join(app, 'features');
  const mk = (rel, body) => {
    mkdirSync(dirname(join(features, rel)), { recursive: true });
    writeFileSync(join(features, rel), body);
  };
  const aliases = { '@features/': features, '@app/': app };

  mk('admin/a.ts', "import { x } from '@features/teacher/b';");
  mk('admin/b.ts', "import { y } from '@app/features/teacher/b';");
  mk('admin/c.ts', "import { z } from '@core/svc';"); // 不在 features 底下 → 放行
  mk('admin/d.ts', "import { w } from '@features/admin/other';"); // 同 feature → 放行
  mk('teacher/b.ts', 'export const x = 1;');

  const hits = crossFeatureImports(features, root, aliases);
  assert.equal(hits.length, 2, `兩種別名寫法都該抓到：${JSON.stringify(hits)}`);
  assert.ok(hits.every((h) => h.from === 'admin' && h.to === 'teacher'));
});

// tsconfig 真的定義了那些別名 —— 前提變了（例如有人加 @pages/*）這條會提醒去擴充 gate
test('c5 的別名清單與 tsconfig 對得上', () => {
  const raw = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '../../apps/web/tsconfig.json'),
    'utf8',
  )
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const paths = Object.keys(JSON.parse(raw).compilerOptions?.paths ?? {});
  const reachFeatures = paths.filter((p) => p === '@features/*' || p === '@app/*');
  assert.deepEqual(
    reachFeatures.sort(),
    ['@app/*', '@features/*'],
    `能走到 features 的別名變了（現有：${paths.join(', ')}）—— check-harness 的 aliases 要跟著改`,
  );
});

// #2542：分層方向 —— core／shared 不得 import features；app 根目錄（路由表）與 features 自己不掃
test('A18 分層：core／shared 往 features 的 import 要抓（相對與別名），其他放行', () => {
  const root = mkdtempSync(join(tmpdir(), 'c5l-'));
  const app = join(root, 'app');
  const mk = (rel, body) => {
    mkdirSync(dirname(join(app, rel)), { recursive: true });
    writeFileSync(join(app, rel), body);
  };
  const aliases = { '@features/': join(app, 'features'), '@app/': app };

  mk('core/a.service.ts', "import { x } from '../features/admin/x';");
  mk('shared/b.component.ts', "import { y } from '@features/teacher/y';");
  mk('shared/c.component.ts', "import { z } from '@app/features/parent/z';");
  mk('shared/ok.ts', "import { s } from '../core/a.service';"); // shared → core 放行
  mk('app.routes.ts', "import { r } from './features/admin/r';"); // 路由表放行
  mk('features/admin/x.ts', "import { s } from '../../shared/ok';"); // feature → shared 放行

  const hits = layerImportsIntoFeatures(app, root, aliases);
  assert.deepEqual(
    hits.map((h) => `${h.layer}->${h.to}`),
    ['core->admin', 'shared->teacher', 'shared->parent'],
  );
});

// #2542 A31：ESLint 原生 suppressions 帳的筆數（只減不增要比的那個數）
test('A31 suppressionTotal 加總每檔每規則的 count；壞 JSON 直接丟', () => {
  const text = JSON.stringify({
    'a.ts': { 'r/one': { count: 2 }, 'r/two': { count: 1 } },
    'b.ts': { 'r/one': { count: 3 } },
  });
  assert.equal(suppressionTotal(text), 6);
  assert.equal(suppressionTotal('{}'), 0);
  assert.throws(() => suppressionTotal('{'));
});

test('A31 suppressionBase：main 有帳用 main 的筆數；沒有用立帳上限（預設 0）', () => {
  const text = '{"a.html":{"r":{"count":4}}}';
  assert.equal(suppressionBase(text, 10), 4);
  assert.equal(suppressionBase(null, 10), 10);
  assert.equal(suppressionBase(null), 0);
});

// ── A19：家長端檔案不得出現 c.get('supabase') ──────────────────────────────────────────
// 兩個方向都要測：抓得到真違規、不誤判解釋「不要這樣寫」的註解。後者不是假設性的 ——
// `routes/parent/children.ts` 自己的檔頭說明就寫了 `c.get('supabase')` 這個字面值，
// 第一版沒抹白註解，gate 抓到了自己的文件。
test('A19 抓到真的 c.get(supabase) 呼叫', () => {
  assert.equal(usesRawSupabase("const s = c.get('supabase');", 'x.ts'), true);
  assert.equal(usesRawSupabase('const s = c.get("supabase");', 'x.ts'), true);
});

test('A19 第二條：抓到 getAuth( 與 .pool，不誤判註解與相近的字', () => {
  assert.equal(usesRawPool('const pool = getAuth(c).pool;', 'x.ts'), true);
  assert.equal(usesRawPool('await x.pool.query(sql);', 'x.ts'), true);
  assert.equal(usesRawPool('// 不用 getAuth(c).pool，走 childDb', 'x.ts'), false);
  assert.equal(usesRawPool('const poolSize = 3; const spool = 1;', 'x.ts'), false);
});

test('A19 不誤判註解裡提到 c.get(supabase) 的說明文字', () => {
  const source = [
    "// 這裡不用 c.get('supabase')，一律用 c.get('childDb')",
    "const childDb = c.get('childDb');",
  ].join('\n');
  assert.equal(usesRawSupabase(source, 'x.ts'), false);
});

// icon 是非文字元素，WCAG 1.4.11 的門檻是 3:1 不是 4.5:1。
// warning-600 疊 warning-200 = 4.03，正好落在兩個門檻之間，四種情況一次分得開。
const ICON_BG = 'var(--warning-200)';
const ICON_FG = 'var(--warning-600)';

test('對比掃描：4.03 是文字就要抓', () => {
  // fixture 一律寫多行 —— 掃描是逐行的，而 PostToolUse 的 Prettier 保證 repo 裡
  // 不存在單行規則，所以這不是漏洞，但測試也不能寫成單行否則等於什麼都沒測
  assert.equal(
    scan(`
.x {
  background: ${ICON_BG};
  color: ${ICON_FG};
}
`).length,
    1,
  );
});

test('對比掃描：同樣的 4.03 落在 .pi 裡走 3:1，放行', () => {
  assert.deepEqual(
    scan(`
.x {
  background: ${ICON_BG};

  .pi {
    color: ${ICON_FG};
  }
}
`),
    [],
  );
});

test('對比掃描：class 名字帶 icon 也算非文字', () => {
  assert.deepEqual(
    scan(`
.x__icon {
  background: ${ICON_BG};
  color: ${ICON_FG};
}
`),
    [],
  );
});

test('對比掃描：icon 的 3:1 不是免死金牌 —— 2.35 連 3:1 都不過，照抓', () => {
  const dim = readTokenPalette(`
:root {
  --zinc-100: #f4f4f5;
  --zinc-400: #a1a1aa;
}
`);
  const found = usageContrastViolations(
    `
.y {
  background: var(--zinc-100);

  .pi {
    color: var(--zinc-400);
  }
}
`,
    dim,
  );
  assert.equal(found.length, 1, 'zinc-400 疊 zinc-100 只有 2.35，是 icon 也救不了');
  assert.ok(found[0].ratio < 3, `ratio=${found[0].ratio}`);
});

// ── A17 的三項邊界（2026-09-04）────────────────────────────────────────────────────
//
// 焦點哨兵：鍵盤陷阱用的 1×1 元素是給 Tab 走的，使用者永遠不會用手指點它。
// 判準必須窄 —— 放寬到「很小就算哨兵」會把 32px 的小按鈕一起放掉，而那正是要抓的。
// **兩層寫法有三種等價的 SCSS 形式，三種都要認。**
//
// 2026-09-04 teacher-pages 首次外用時回報：他照交接文件寫兩層，gate 一筆都沒認。
// 原因是我的 self-test **只測了「@media 在頂層、選擇器已展開」那一種** ——
// 剛好是 dashboard 用的那種，也就是我唯一看過的那種。
// 巢狀 @media（SCSS 最慣用的寫法）的 44px 掛不到任何 selector 上，於是看不見。
//
// 這條測試存在的意義不是「測兩層寫法」，是**測三種形式的等價性** ——
// 只測其中一種，就是把「我看過的案例」誤當成「案例的全集」。
test('A17 認得兩層寫法的三種 SCSS 形式', () => {
  const t = (src) => touchTargetViolations([{ path: 'a.scss', source: src }]).map((v) => v.kind);

  // A：@media 在頂層、選擇器已展開
  assert.deepEqual(
    t(`.d { &__skip { min-height: 40px; cursor: pointer; } }
       @media (pointer: coarse) { .d__skip { min-height: 44px; } }`),
    [],
  );
  // B：@media 巢狀在規則裡面（最慣用）
  assert.deepEqual(
    t(`.d { &__skip { min-height: 40px; cursor: pointer;
           @media (pointer: coarse) { min-height: 44px; } } }`),
    [],
  );
  // C：@media 在父層區塊裡、內含展開的選擇器
  assert.deepEqual(
    t(`.d { &__skip { min-height: 40px; cursor: pointer; }
           @media (pointer: coarse) { .d__skip { min-height: 44px; } } }`),
    [],
  );

  // **反例**：放寬到三種形式之後，這些仍然要擋
  assert.deepEqual(t('.d { &__skip { min-height: 40px; cursor: pointer; } }'), ['below-threshold']);
  assert.deepEqual(t('.d { &__skip { padding: 0; cursor: pointer; } }'), ['no-floor']);
  assert.deepEqual(
    t(`.d { &__skip { cursor: pointer;
           @media (pointer: coarse) { min-height: 32px; } } }`),
    ['below-threshold'],
  );
});

test('A17 放行 1×1 焦點哨兵，但不放行小按鈕', () => {
  const t = (src) => touchTargetViolations([{ path: 'a.scss', source: src }]).map((v) => v.kind);
  assert.deepEqual(t('.sentinel { width: 1px; height: 1px; cursor: pointer; }'), []);
  assert.deepEqual(t('.s2 { width: 2px; height: 2px; cursor: pointer; }'), []);
  // **反例**：32px 的小按鈕仍然要擋
  assert.deepEqual(t('.btn { width: 32px; height: 32px; cursor: pointer; }'), ['below-threshold']);
  // 只有一軸很小 → 不是哨兵（可能是一條可點的細長條）
  assert.deepEqual(t('.bar { height: 1px; cursor: pointer; }'), ['below-threshold']);
});

// ── 雙軌表格 ────────────────────────────────────────────────────────────────────────
//
// 訊號是 SCSS 裡**互補的 display 開關**：基準藏 A、條件顯 A、條件藏 B。
// 反例比正例重要，因為第一版（認 \`__mobile*\` 命名）就是被反例的反面咬到的 ——
// 它漏掉手機版叫 \`__record-cards\` 的那一支，還把它誤判成「破版」推出了一個假需求。
const SCSS_PAIR = `
  .b {
    &__cards { display: none; }
  }
  @include respond-to('tablet-portrait') {
    .b {
      &__table-wrap { display: none; }
      &__cards { display: grid; }
    }
  }
`;

test('雙軌表格認互補 display 開關，不認命名', () => {
  const t = (template, scss) => dualTrackTables([{ path: 'a.html', template, scss }]);
  const TABLE = '<table><tr><td>x</td></tr></table>';

  const hit = t(TABLE, SCSS_PAIR);
  assert.equal(hit.length, 1);
  // 報告要說出是哪一組在翻面，不然收到紅燈的人得自己再找一次
  assert.equal(hit[0].shown, '.b__cards');
  assert.equal(hit[0].hidden, '.b__table-wrap');

  // 命名完全無關 —— 這是第一版漏掉第四支的原因
  assert.equal(t(TABLE, SCSS_PAIR.replaceAll('cards', 'zzz')).length, 1);

  // 反例一：沒有 <table> —— 非表格元件的手機變體，不歸這支管
  assert.equal(t('<div>no table</div>', SCSS_PAIR).length, 0);

  // 反例二：有表格、有基準 display:none，但**沒有翻面** ——
  // invoice-detail-dialog 的列印節點就長這樣，它不是雙軌
  assert.equal(t(TABLE, '.b { &__print-source { display: none; } }').length, 0);

  // 反例三：條件裡只藏東西、沒有任何軌道被放出來
  assert.equal(
    t(TABLE, "@include respond-to('x') { .b { &__table-wrap { display: none; } } }").length,
    0,
  );

  // 反例四：responsive-table 的形狀 —— 單軌，零個 display:none
  assert.equal(t(TABLE, "@include respond-to('x') { .b { &__cell { padding: 4px; } } }").length, 0);
});

// 去重的鍵是「這一對宣告的位置」，不是顏色值。這組測試守的是一個真的踩過的洞：
// 舊版用 `fg.src|bg.src`，於是同一支檔案裡第二個湊出同樣配色的地方會靜靜消失 ——
// 第一筆若被 baseline 或豁免蓋住，那個新違規等於完全不存在。
// 實際吞掉過 class-form-dialog 的 `&__dash`。
test('對比掃描：同一支檔案裡兩個不同的地方湊出同樣配色，兩筆都要報', () => {
  const found = scan(`
.a {
  background: ${ICON_BG};
  color: ${ICON_FG};
}

.b {
  background: ${ICON_BG};
  color: ${ICON_FG};
}
`);
  assert.equal(found.length, 2, '兩個獨立的宣告位置就是兩筆違規，不能只報第一筆');
  assert.deepEqual(
    found.map((v) => v.selector),
    ['.a', '.b'],
  );
});

test('對比掃描：後代從同一個祖先繼承同一組配色，只報一次（噪音仍然要收）', () => {
  const found = scan(`
.card {
  background: ${ICON_BG};
  color: ${ICON_FG};

  .one {
    font-weight: 600;
  }

  .two {
    font-weight: 400;
  }
}
`);
  assert.equal(found.length, 1, 'fg / bg 來自同兩行，是同一個問題');
});

test('對比掃描：違規要帶著選擇器回報（baseline 與豁免的鍵靠它才夠精確）', () => {
  const found = scan(`
.x__thing {
  background: ${ICON_BG};
  color: ${ICON_FG};
}
`);
  assert.equal(found[0].selector, '.x__thing');
});

// ── API query 參數覆蓋率 ─────────────────────────────────────────────────────────────
// **反例優先。** 這道 gate 的第一版有兩個洞，都是「用訊號看得到的案例去驗證訊號」
// 造成的：整檔 grep 對普通名字全盲（`status` 因為註解提到就算數）、
// 只認引號害物件簡寫 `{ params: { date } }` 被誤報成缺漏。
// 所以這裡兩個方向都測：**該紅的要紅，該安靜的要安靜。**

test('過期的豁免要被報出來 —— 不然它會變成一張預先簽好的空白支票', () => {
  // 前端有送 `dateFrom`，所以那筆豁免對不上任何落差 = 過期。
  // 留著的話，哪天前端把它拿掉，gate 本來會叫，而這筆豁免會替它蓋章放行。
  const services = [{ source: `const url = '/api/x'; q = q.set('dateFrom', a);` }];
  const stale = staleExemptions(
    { '/api/x': ['dateFrom'] },
    services,
    new Map([['/api/x|dateFrom', '前端不支援']]),
  );
  assert.deepEqual(stale, ['/api/x|dateFrom']);
});

test('仍然必要的豁免要安靜 —— 誤報會讓人把整道檢查關掉', () => {
  // 這次前端**沒有**送 `dateFrom`，所以豁免真的擋著一個落差，不該被判過期。
  const services = [{ source: `const url = '/api/x'; q = q.set('other', a);` }];
  const stale = staleExemptions(
    { '/api/x': ['dateFrom'] },
    services,
    new Map([['/api/x|dateFrom', '前端刻意不支援']]),
  );
  assert.deepEqual(stale, []);
});

test('註解裡提到參數名不算前端有送 —— 否則豁免會被誤判成過期', () => {
  // stripComments 那個洞的鏡像方向：註解裡的 `dateFrom` 若被當成有送，
  // 這筆仍然必要的豁免就會被誤報成過期，然後有人把它刪掉。
  const services = [{ source: `const url = '/api/x'; // 未來要送 dateFrom` }];
  assert.deepEqual(
    staleExemptions({ '/api/x': ['dateFrom'] }, services, new Map([['/api/x|dateFrom', 'why']])),
    [],
  );
});

test('已知盲點：同檔別的方法送了同名參數時 gate 看不到，帳上這筆要安靜（#2079 d）', () => {
  // `/api/x` 的 list 沒送 courseId，但同檔另一個方法（`/api/x/students`）送了 —— gate 判成「有送」
  const services = [
    {
      source: `const base = '/api/x';
      list() { return http.get(base, { params: { page } }); }
      byCourse() { const query = { courseId }; return http.get(base + '/students', { params: query }); }`,
    },
  ];
  const api = { '/api/x': ['courseId'], '/api/x/students': ['courseId'] };
  assert.deepEqual(staleBlindSpots(api, services, new Map([['/api/x|courseId', 'why']])), []);
});

test('已知盲點：gate 自己看得到了、或端點不再收它，就過期', () => {
  const services = [{ source: `const url = '/api/x'; q = q.set('other', a);` }];
  const blind = new Map([['/api/x|courseId', 'why']]);
  // 檔裡沒人送 courseId → gate 自己會報 → 帳上這筆多餘
  assert.deepEqual(staleBlindSpots({ '/api/x': ['courseId'] }, services, blind), [
    '/api/x|courseId',
  ]);
  // 端點不收 courseId 了
  assert.deepEqual(staleBlindSpots({ '/api/x': ['other'] }, services, blind), ['/api/x|courseId']);
});

test('sendsParam 認得四種組 query 的寫法', () => {
  assert.equal(sendsParam(`p = p.set('dateFrom', x);`, 'dateFrom'), true, 'HttpParams .set()');
  assert.equal(sendsParam(`query['status'] = params.status;`, 'status'), true, 'Record 賦值');
  assert.equal(sendsParam(`this.http.get(url, { params: { date } });`, 'date'), true, '物件簡寫');
  assert.equal(
    sendsParam(`const query: Record<string, string> = { dateFrom: a, dateTo: b };`, 'dateFrom'),
    true,
    '先組物件再傳',
  );
});

// 誤報方向：名字出現在註解裡不算「有支援」。
// invoices.service.ts 的檔頭寫著「`status` / `total` 全由後端推導」，
// 第一版因此認為它支援 status —— 即使組 query 那一行被刪掉也不會紅。
test('sendsParam 不把註解裡的名字當成有支援', () => {
  const source = ` * **狀態不是欄位** —— \`status\` 由後端推導\n  return this.http.get(url);`;
  assert.equal(sendsParam(stripComments(source), 'status'), false);
});

// #2079 (d) 修法 1：方法簽名的型別註記 `params: { x: string }` 跟 `{ params: { x } }` 長得一樣，
// 第 ③ 條曾把它當成「有送」—— #2162 突變把真正送 courseId 的那行改名，gate 照綠（審核席 11-02）
test('sendsParam 不把方法參數的型別註記當成有送', () => {
  const typeOnly = [
    '  studentAggregatesByCourse(params: {',
    '    courseId: string;',
    '    page?: number;',
    '  }) {',
    '    return this.http.get(url, { params: { cid: params.courseId } });',
    '  }',
  ].join('\n');
  assert.equal(sendsParam(typeOnly, 'courseId'), false, '只有型別註記、實際送的是 cid');
  assert.equal(sendsParam(typeOnly, 'cid'), true, '真的傳進 http client 的照認');
  // 參數列的第二個參數、箭頭函式也一樣是型別
  assert.equal(sendsParam(`list(id: string, params: { status?: string }) {}`, 'status'), false);
  assert.equal(sendsParam(`const f = (params: { status: string }) => g();`, 'status'), false);
  // 物件字面值裡 params 前面有別的鍵（逗號在前）仍然算送
  assert.equal(
    sendsParam(`this.http.get(url, { withCredentials: true, params: { status } });`, 'status'),
    true,
  );
});

test('sendsParam 對純粹出現在別處的名字保持否定', () => {
  assert.equal(sendsParam(`interface Q { status?: InvoiceStatus }`, 'status'), false);
});

test('servicePrefixes 不綁前面的變數名，也剔除註解', () => {
  const source = [
    '  private readonly endpoint = `${this.baseUrl}/api/classes`;',
    '  // 見 /api/leaves 的說明',
  ].join('\n');
  assert.deepEqual(servicePrefixes(source), ['/api/classes'], 'baseUrl 也要抓到、註解裡的不算');
});

test('matchesPrefix 有邊界，不會讓 /api/classes 命中 /api/classes-archive', () => {
  assert.equal(matchesPrefix('/api/classes/{id}/sessions', '/api/classes'), true);
  assert.equal(matchesPrefix('/api/classes-archive', '/api/classes'), false);
});

test('findOrphanEndpoints 把沒人認領的端點列出來，不靜靜跳過', () => {
  const apiParams = { '/api/meals': ['date'], '/api/session-packs': ['studentId'] };
  const services = [{ file: 'meals.service.ts', source: '`${environment.apiUrl}/api/meals`' }];
  assert.deepEqual(findOrphanEndpoints(apiParams, services), ['/api/session-packs']);
});

// ── A23：對 org 表的 update / delete 要帶 org_id（c1，#966 B 批）─────────────────────────

const ORG_TABLES = new Set(['campuses', 'sessions']);
const orgWrites = (text) =>
  unscopedOrgWrites([{ path: 'a.ts', text }], ORG_TABLES).map((h) => `${h.table}.${h.op}`);

test('A23 紅：org 表的 update / delete 只用 id 定位', () => {
  assert.deepEqual(orgWrites(`await supabase.from('campuses').update(x).eq('id', id);`), [
    'campuses.update',
  ]);
  assert.deepEqual(
    orgWrites(
      `const { error } = await supabase\n  .from('sessions')\n  .delete()\n  .in('id', ids);`,
    ),
    ['sessions.delete'],
  );
});

test('A23 綠：帶 .eq(org_id)、被 inOrg 包住、子表、只讀 —— 都不算', () => {
  assert.deepEqual(
    orgWrites(`await supabase.from('campuses').update(x).eq('id', id).eq('org_id', orgId);`),
    [],
  );
  assert.deepEqual(
    orgWrites(
      `await inOrg(\n  supabase\n    .from('campuses')\n    .delete()\n    .eq('id', id),\n  orgId,\n);`,
    ),
    [],
  );
  assert.deepEqual(orgWrites(`await supabase.from('schedules').delete().eq('id', id);`), []);
  assert.deepEqual(orgWrites(`await supabase.from('campuses').select('*').eq('id', id);`), []);
});

test('A23 的 org 表集合從 migration 推導：create 帶欄位、alter 補欄位、drop 移除', () => {
  const tables = orgTablesFromMigrations([
    `create table public.campuses (id uuid primary key, org_id uuid not null references organizations(id));`,
    `CREATE TABLE public.schedules (id uuid, class_id uuid references classes(id));`,
    `create table public.old_thing (id uuid, org_id uuid);`,
    `ALTER TABLE public.events ADD COLUMN org_id uuid;`,
    `-- create table public.commented (org_id uuid);\nDROP TABLE IF EXISTS public.old_thing;`,
  ]);
  assert.deepEqual([...tables].sort(), ['campuses', 'events']);
});

test('A23 的 org 表集合跟著 RENAME TO 走（#1687）；子表改名不會變成 org 表', () => {
  const tables = orgTablesFromMigrations([
    `create table public.push_deliveries (id uuid, org_id uuid not null);`,
    `create table public.child (id uuid, parent_id uuid);`,
    `ALTER TABLE public.push_deliveries RENAME TO notifications;\nALTER TABLE public.notifications RENAME COLUMN sent_at TO push_updated_at;`,
    `alter table public.child rename to kid;`,
  ]);
  assert.deepEqual([...tables].sort(), ['notifications']);
});

test('A23 讀得到 OrgTable union（型別即清單，要跟 migration 對照）', () => {
  const src = `export type OrgTable =\n  | 'campuses'\n  | 'subjects';\nexport function inOrg() {}`;
  assert.deepEqual([...declaredOrgTables(src)].sort(), ['campuses', 'subjects']);
  assert.equal(declaredOrgTables('export type Other = string;'), null);
});

// ── A25：tailwind.css 的 @theme 映射（#991 T0）────────────────────────────────────────

const STYLES = `:root {\n  --zinc-500: #786f69;\n  --font-medium: 500;\n  --text-xs: 11px;\n}\n.x { --not-root: 1; }`;

test('A25 :root 只讀 tokens 那一塊', () => {
  assert.deepEqual([...rootVariables(STYLES)].sort(), ['--font-medium', '--text-xs', '--zinc-500']);
});

test('A25 綠：引用存在、字重在 --font-weight-*、同名映射放在 reference 區塊', () => {
  const css = `@theme inline reference {\n  --*: initial;\n  --color-zinc-500: var(--zinc-500);\n  --font-weight-medium: var(--font-medium);\n  --text-xs: var(--text-xs);\n}\n@theme static { --spacing: 4px; }`;
  assert.deepEqual(themeMappingProblems(css, STYLES), []);
});

test('A25 紅：引用不存在的 token', () => {
  const p = themeMappingProblems(
    `@theme inline reference { --color-zinc-950: var(--zinc-950); }`,
    STYLES,
  );
  assert.equal(p.length, 1);
  assert.match(p[0], /--zinc-950 不在 styles\.css/);
});

test('A25 紅：字重寫進 --font-*（Tailwind 的字體家族命名空間）', () => {
  const p = themeMappingProblems(
    `@theme inline reference { --font-medium: var(--font-medium); }`,
    STYLES,
  );
  assert.equal(p.length, 1);
  assert.match(p[0], /--font-weight-medium/);
});

test('A25 紅：同名自我參照放在會輸出的區塊（少了 reference）', () => {
  const p = themeMappingProblems(`@theme inline { --text-xs: var(--text-xs); }`, STYLES);
  assert.equal(p.length, 1);
  assert.match(p[0], /自我參照/);
});

// ── A26：cascade layer 順序三處一致（#991 T4）──────────────────────────────────────────

const LAYERS = {
  tailwindCss: `/* x */\n@layer theme, base, primeng, legacy, utilities;\n@import 'x';`,
  stylesCss: `@use 'bp';\n:root { --a: 1; }\n@layer theme, base, primeng, legacy, utilities;\n@layer legacy {\n}`,
  appConfigTs: `cssLayer: { name: 'primeng', order: 'theme, base, primeng, legacy' },`,
};

test('A26 綠：三處一致、PrimeNG 的 order 是前綴', () => {
  assert.deepEqual(layerOrderProblems(LAYERS), []);
});

test('A26 紅：PrimeNG 的 order 漏了 legacy 以外的順序（legacy 會排到 primeng 前面）', () => {
  const p = layerOrderProblems({
    ...LAYERS,
    appConfigTs: `cssLayer: { name: 'primeng', order: 'theme, base, legacy, primeng' },`,
  });
  assert.equal(p.length, 1);
  assert.match(p[0], /不是 tailwind\.css 順序的前綴/);
});

test('A26 紅：cssLayer 被改回 false', () => {
  const p = layerOrderProblems({ ...LAYERS, appConfigTs: `cssLayer: false,` });
  assert.equal(p.length, 1);
  assert.match(p[0], /utilities 永遠贏不了 Aura/);
});

test('A26 紅：styles.css 的順序跟 tailwind.css 不一致', () => {
  const p = layerOrderProblems({
    ...LAYERS,
    stylesCss: `@layer theme, base, legacy, primeng, utilities;`,
  });
  assert.equal(p.length, 1);
  assert.match(p[0], /styles\.css 的 layer 順序/);
});

// ── A27／A28：Tailwind 頁的觸控與對比（#991 T3）─────────────────────────────────────

test('A27 尺寸 class 換算：spacing 4px、任意值 px、其他不算', () => {
  assert.equal(minHeightPx('h-11'), 44);
  assert.equal(minHeightPx('min-h-12'), 48);
  assert.equal(minHeightPx('size-11'), 44);
  assert.equal(minHeightPx('h-[48px]'), 48);
  // #1903 工具列控制項：手機基底 44（桌機 40 帶在 utility 裡，觸控只看基底）
  assert.equal(minHeightPx('tbar-control'), 44);
  assert.equal(minHeightPx('tbar-control-square'), 44);
  assert.equal(minHeightPx('h-full'), null);
  assert.equal(minHeightPx('w-11'), null);
});

test('A27 紅：可點元素沒有基底的 44px 下限（含 @if 裡、只在 lg: 才有、(click) 的 div）', () => {
  const v = touchTargetClassViolations(
    `<button class="text-md">a</button>
     @if (x) { <a routerLink="/x" class="lg:h-11">b</a> }
     <div (click)="f()" class="h-10">c</div>
     <summary class="py-4">d</summary>`,
  );
  assert.deepEqual(
    v.map((x) => x.tag),
    ['button', 'a', 'div', 'summary'],
  );
});

// Angular 21 的 @switch 是 SwitchBlock.groups[].children（舊版是 cases）。walker 只認 cases 時
// 全 repo 每個 @switch 裡的元素都沒被檢查（#2035 查到）。@case 與 @default 都要走到
test('A27 紅：@switch 的 @case／@default 裡也檢查', () => {
  const v = touchTargetClassViolations(
    `@switch (k) {
       @case ('a') { <button class="text-md">a</button> }
       @case ('b') @case ('c') { <a routerLink="/x" class="h-10">b</a> }
       @default { <div (click)="f()" class="h-8">c</div> }
     }`,
  );
  assert.deepEqual(
    v.map((x) => x.tag),
    ['button', 'a', 'div'],
  );
});

test('A27 綠：min-h-11／size-11／h-[44px]；不可點的元素不管', () => {
  const v = touchTargetClassViolations(
    `<button class="min-h-11">a</button><a href="/x" class="size-11">b</a>
     <button class="h-[44px]">c</button><span class="text-md">d</span>`,
  );
  assert.deepEqual(v, []);
});

const PAL = readTokenPalette(
  `:root {\n  --zinc-100: #f4f1ef;\n  --zinc-400: #a8a29e;\n  --zinc-900: #1a1614;\n}`,
);
const COLORS = {
  colorOf: (c) =>
    ({
      'text-zinc-400': 'var(--zinc-400)',
      'text-zinc-900': 'var(--zinc-900)',
      'bg-zinc-100': 'var(--zinc-100)',
      'bg-[#1a1614]': '#1a1614',
    })[c] ?? null,
  resolve: (v) => resolveColor(v, PAL),
  contrast,
};

test('A28 紅：文字色從祖先繼承、底色從祖先找，條件 class 也算', () => {
  const v = contrastClassViolations(
    `<section class="bg-zinc-100"><div class="text-zinc-400"><p>淡字</p></div></section>
     <div [class.bg-[#1a1614]]="dark"><span class="text-zinc-900">深字疊深底</span></div>`,
    COLORS,
  );
  assert.equal(v.length, 2);
  assert.equal(v[0].fg, 'text-zinc-400');
  assert.equal(v[1].bg, 'bg-[#1a1614]');
});

test('A28 紅：@switch 裡的文字，底色從 @switch 外的祖先找', () => {
  const v = contrastClassViolations(
    `<section class="bg-zinc-100">@switch (k) { @case ('a') { <p class="text-zinc-400">淡字</p> } }</section>`,
    COLORS,
  );
  assert.equal(v.length, 1);
  assert.equal(v[0].bg, 'bg-zinc-100');
});

test('A28 綠：對比夠、找不到底色不判、font-size 的 text-* 不是顏色', () => {
  const v = contrastClassViolations(
    `<div class="bg-zinc-100 text-zinc-900 text-md">夠</div><p class="text-zinc-400">底色在殼裡，不判</p>`,
    COLORS,
  );
  assert.deepEqual(v, []);
});

// #1359：巢狀任意變體（`[&_x]:`、`[&>x]:`）也算 —— 套到符合 x 的子孫／子元素上。
// empty-state 的圖示寫成 `[&_i]:text-zinc-400`，原本 A28 只讀不帶 `:` 的 class，整組看不到
test('A28 紅：[&_i]／[&>i]／[&_.pi] 的前景套到符合的子孫或子元素，回報寫原本的 class', () => {
  const v = contrastClassViolations(
    `<div class="bg-zinc-100 [&_i]:text-[28px] [&_i]:text-zinc-400"><span><i [class]="icon"></i></span></div>
     <div class="bg-zinc-100 [&>i]:text-zinc-400"><i></i></div>
     <div class="bg-zinc-100 [&_.pi]:text-zinc-400"><span class="pi pi-check"></span></div>`,
    COLORS,
  );
  assert.deepEqual(
    v.map((x) => [x.line, x.fg, x.bg, x.threshold]),
    [
      [1, '[&_i]:text-zinc-400', 'bg-zinc-100', 3],
      [2, '[&>i]:text-zinc-400', 'bg-zinc-100', 3],
      [3, '[&_.pi]:text-zinc-400', 'bg-zinc-100', 3],
    ],
  );
});

test('A28 綠：巢狀變體只套到符合的元素 —— [&>i] 不套孫子、[&_svg] 不套 i、疊了別的 variant 不算', () => {
  const v = contrastClassViolations(
    `<div class="bg-zinc-100 [&>i]:text-zinc-400"><span><i></i></span></div>
     <div class="bg-zinc-100 [&_svg]:text-zinc-400"><i></i></div>
     <div class="bg-zinc-100 [&_i]:hover:text-zinc-400"><i></i></div>
     <div class="bg-zinc-100 [&_i]:text-zinc-900"><i></i></div>`,
    COLORS,
  );
  assert.deepEqual(v, []);
});

// ── c6 的 Tailwind class 載體（#991 T1）────────────────────────────────────────────────
// 舊的 regex 要求「數字緊接單位」，所以 `h-screen`、`min-h-dvh` 這種名稱裡沒有數字的 class 全部看不到。

test('c6 擋 Tailwind 會產生 viewport 單位的 class —— 含 variant、important、任意 variant、邏輯屬性族', () => {
  for (const cls of [
    'h-screen',
    'md:h-screen',
    'hover:min-h-dvh',
    'h-screen!',
    '!h-screen',
    'lg:max-inline-svw',
    'dark:md:w-dvw',
    '[&>div]:h-svh',
    'group-hover:block-lvh',
    'size-screen',
  ]) {
    assert.deepEqual(
      guard('apps/web/src/app/a.html', `<div class="p-4 ${cls}"></div>`),
      ['c6'],
      cls,
    );
  }
  // inline template 與 [ngClass]（.ts）、@apply（.css／.scss）同一條規則
  assert.deepEqual(guard('apps/web/src/app/a.ts', 'template: `<div class="min-h-screen"></div>`'), [
    'c6',
  ]);
  assert.deepEqual(guard('apps/web/src/app/a.css', '.x { @apply h-dvh; }'), ['c6']);
  assert.deepEqual(guard('apps/web/src/app/a.scss', '.x { @apply w-screen; }'), ['c6']);
});

test('c6 放過：h-window、var() fallback 的任意值、只是名字相近的 class、註解', () => {
  for (const cls of [
    'h-window',
    'min-h-window',
    'h-screen-x',
    'my-h-screen',
    'h-[calc(var(--window-height,100dvh)*0.9)]',
    'w-svg',
    'h-full',
    'inline-flex',
    'inline-block',
    'block',
  ]) {
    assert.deepEqual(guard('apps/web/src/app/a.html', `<div class="${cls}"></div>`), [], cls);
  }
  assert.deepEqual(
    guard(
      'apps/web/src/app/a.css',
      '/* 不要用 h-screen */\n.x { height: var(--window-height, 100dvh); }',
    ),
    [],
  );
});

/**
 * **清單不手抄（c11）**：直接問已安裝的 Tailwind「哪些 class 會輸出 viewport 單位」，
 * 斷言 c6 的 regex 一個不漏、也不誤判。Tailwind 升版多了新族（#995 就漏過 block／inline 兩族）
 * 這條會自己紅。
 *
 * ⚠️ 用的是 `__unstable__loadDesignSystem` —— 名字就寫著不穩定。這條紅的時候先分清楚：
 * 是 **API 變了**（loadDesignSystem 不存在、getClassList 形狀變了 → 改這支 test），
 * 還是 **regex 漏了**（下面的 missed 有東西 → 改 pre-guard.rules.json 的 c6）。
 */
test('c6 的 class regex 涵蓋 Tailwind 全部會產生 viewport 單位的 class（窮舉）', async () => {
  const tw = await import('tailwindcss');
  assert.equal(
    typeof tw.__unstable__loadDesignSystem,
    'function',
    'Tailwind 的 design system API 變了 —— 改這支 test，不是 regex 的問題',
  );
  // 這個檔的 ROOT 是假的 '/repo'（給路徑比對用）；這裡要讀真的 node_modules
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
  const themeCss = readFileSync(join(repoRoot, 'node_modules/tailwindcss/theme.css'), 'utf8');
  const ds = await tw.__unstable__loadDesignSystem(themeCss);
  const classes = ds.getClassList().map(([name]) => name);
  const css = ds.candidatesToCss(classes);
  const viewport = classes.filter(
    (_, i) => css[i] && /[0-9.](vh|vw|dvh|dvw|svh|svw|lvh|lvw)\b/.test(css[i]),
  );
  assert.ok(
    classes.length > 10_000 && viewport.length > 0,
    `窮舉看起來沒跑起來（${classes.length} 個 class、${viewport.length} 個 viewport）`,
  );

  const rule = guardRules.rules.find((r) => r.id === 'c6' && r.path.includes('html'));
  const forbid = new RegExp(rule.forbid);
  const missed = viewport.filter((cls) => !forbid.test(`class="${cls}"`));
  const falsePositive = classes.filter(
    (cls) => !viewport.includes(cls) && forbid.test(`class="${cls}"`),
  );
  assert.deepEqual(missed, [], 'c6 的 regex 漏抓這些會產生 viewport 單位的 class');
  assert.deepEqual(falsePositive, [], 'c6 的 regex 誤判這些不產生 viewport 單位的 class');
});

// ── A24：SCSS 歸零帳面（#991 T2）───────────────────────────────────────────────────────

test('A24 紅：帳面外出現新的 SCSS；綠：帳面上的檔都還在、沒有新的', () => {
  const book = ['apps/web/src/a.scss', 'apps/web/src/b.component.ts'];
  assert.deepEqual(ledgerDiff(book, book), { added: [], gone: [] });
  assert.deepEqual(ledgerDiff([...book, 'apps/web/src/new.scss'], book).added, [
    'apps/web/src/new.scss',
  ]);
});

test('A24 紅：帳面上的檔被刪了而帳面沒改（下一個人可以免費加回去）', () => {
  assert.deepEqual(
    ledgerDiff(['apps/web/src/a.scss'], ['apps/web/src/a.scss', 'apps/web/src/gone.scss']).gone,
    ['apps/web/src/gone.scss'],
  );
});

test('A24 內嵌 styles: 也是 SCSS（inlineStyleLanguage 是 scss）', () => {
  assert.equal(
    hasInlineStyles("@Component({\n  selector: 'x',\n  styles: [`:host { display: block; }`],\n})"),
    true,
  );
  assert.equal(hasInlineStyles('@Component({\n  styles: `:host { display: block; }`,\n})'), true);
  assert.equal(hasInlineStyles("@Component({\n  styleUrl: './x.scss',\n})"), false);
});

test('A24 @source：註解裡的不算、not 排除不算', () => {
  const css =
    "/* 每支頁面 PR 加一行 `@source './app/…';` */\n@source './app/features/admin/pages/changes';\n@source not './app/x';";
  assert.deepEqual(sourcePaths(css), ['./app/features/admin/pages/changes']);
});

test('A24 交叉檢查：列入 @source 的目錄底下不得還有 SCSS（前綴要以目錄為界）', () => {
  const entries = [
    'apps/web/src/app/pages/changes/changes.component.scss',
    'apps/web/src/app/pages/changes-log/x.scss',
  ];
  assert.deepEqual(sourceConflicts(['apps/web/src/app/pages/changes'], entries), [
    {
      dir: 'apps/web/src/app/pages/changes',
      entries: ['apps/web/src/app/pages/changes/changes.component.scss'],
    },
  ]);
  assert.deepEqual(sourceConflicts(['apps/web/src/app/pages/other'], entries), []);
});

test('A24 交叉檢查：@source 列單一檔案時只算同一個元件的 SCSS，同目錄別頁的不算', () => {
  const dir = 'apps/web/src/app/pages/students';
  const entries = [
    `${dir}/students.page.scss`,
    `${dir}/detail/student-detail.page.scss`,
    `${dir}/student-form-dialog.component.scss`,
  ];
  // 列表頁已遷（.scss 已刪）：同目錄的 dialog、detail 還沒遷，不得誤紅
  assert.deepEqual(sourceConflicts([`${dir}/students.page.html`], entries.slice(1)), []);
  // 但列了檔案、自己的 .scss 還在 —— 兩套並存，照樣紅
  assert.deepEqual(sourceConflicts([`${dir}/students.page.html`], entries), [
    { dir: `${dir}/students.page.html`, entries: [`${dir}/students.page.scss`] },
  ]);
});

/**
 * `@source` 列單一檔案時，A27 要真的掃到它（不是因為 walk 不認檔案而靜默跳過），
 * A24 也不能把同目錄還沒遷的 .scss 當衝突。兩個邊界都在 check-harness.mjs 的組裝裡，
 * 所以整支跑：暫時在 tailwind.css 加一行指向陷阱檔的 @source，跑完還原。
 */
test('@source 列單一檔案：A27 仍抓得到陷阱、A24 不對同目錄其他 .scss 誤紅', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = join(here, '../../apps/web/src');
  const twFile = join(src, 'tailwind.css');
  const original = readFileSync(twFile, 'utf8');
  const { narrowed } = narrowSource(src);
  const dir = uncoveredDir(src);
  const trapRel = `${dir}/__a27-trap__.html`;
  const sibling = join(src, dir, '__a24-sibling__.scss'); // 同目錄的另一支 .scss（暫放）
  const trap = join(src, trapRel);
  try {
    writeFileSync(sibling, '.a { color: red; }\n');
    writeFileSync(trap, '<button class="flex items-center" (click)="x()">a</button>\n');
    writeFileSync(twFile, `${narrowed}\n@source './${trapRel}';\n`);
    const run = spawnSync(process.execPath, [join(here, 'check-harness.mjs')], {
      encoding: 'utf8',
    });
    assert.ok(
      run.stderr.split('\n').some((l) => l.includes('__a27-trap__.html:1 的 <button> 可點')),
      run.stderr,
    );
    assert.ok(
      !run.stderr.includes(`${dir}/__a27-trap__.html 已列入 tailwind.css 的 @source`),
      run.stderr,
    );
  } finally {
    writeFileSync(twFile, original);
    rmSync(trap, { force: true });
    rmSync(sibling, { force: true });
  }
});

test('權限分級（#3705）：一樣才過；不一樣、任一邊或兩邊都讀不到就紅', () => {
  const source = (level) =>
    `export const PERMISSION_LEVEL = {\n  basic_operations: 'basic',\n  manage_staff: '${level}',\n};`;
  assert.equal(permissionLevelProblem(source('advanced'), source('advanced')), null);
  for (const [api, web] of [
    [source('advanced'), source('basic')],
    [source('advanced'), ''],
    ['', source('advanced')],
    ['', ''],
  ]) {
    assert.match(permissionLevelProblem(api, web), /不一致或讀不到/);
  }
});

/**
 * 全站 `.scss` 歸零後（#991 S-c），全域樣式與 token 的唯一來源是 `apps/web/src/styles.css`。
 * 每道讀它的 gate 都可能因為路徑／副檔名改漏而**靜靜變成空轉**（band-contrast 在找不到 token 時
 * 直接 return []，ghost-token 少了載體就沒有 defined）——所以逐道整支跑：把 styles.css 改壞，
 * 它必須紅；跑完還原。
 */
test('styles.css 被改壞時，每一道讀它的 gate 都要紅（不是空轉）', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const file = join(here, '../../apps/web/src/styles.css');
  const original = readFileSync(file, 'utf8');
  const cases = [
    {
      name: 'band-contrast',
      mutate: (s) => s.replace(/(--accent-vivid:)[^;]*;/, '$1 #1a1614;'),
      expect: '壓在 --accent-vivid 上只有',
    },
    {
      name: 'A25 theme 映射',
      mutate: (s) => s.replace(/\n\s*--zinc-50:[^\n]*/, ''),
      expect: '--zinc-50 不在 styles.css 的 :root',
    },
    {
      name: 'A26 layer 順序',
      mutate: (s) =>
        s.replace(
          /^@layer theme, base, primeng, legacy, utilities;/m,
          '@layer theme, base, legacy, primeng, utilities;',
        ),
      expect: 'styles.css 的 layer 順序',
    },
    {
      name: 'c6 viewport 單位',
      mutate: (s) => `${s}\n.zz { height: 100vh; }\n`,
      expect: 'styles.css 使用了 viewport 單位',
    },
    {
      name: 'usage-contrast',
      mutate: (s) => `${s}\n.zz {\n  color: var(--zinc-300);\n  background: var(--zinc-100);\n}\n`,
      expect: '低於文字的 AA 門檻',
    },
    {
      name: 'A24 不准新增 .scss',
      mutate: (s) => s,
      extra: () =>
        writeFileSync(join(here, '../../apps/web/src/__s-c-trap__.scss'), '.a { color: red; }\n'),
      cleanup: () => rmSync(join(here, '../../apps/web/src/__s-c-trap__.scss'), { force: true }),
      expect: '是新的 SCSS',
    },
  ];
  try {
    for (const c of cases) {
      writeFileSync(file, c.mutate(original));
      c.extra?.();
      const run = spawnSync(process.execPath, [join(here, 'check-harness.mjs')], {
        encoding: 'utf8',
      });
      c.cleanup?.();
      assert.ok(run.stderr.includes(c.expect), `${c.name} 沒紅（空轉？）\n${run.stderr}`);
    }
  } finally {
    writeFileSync(file, original);
    rmSync(join(here, '../../apps/web/src/__s-c-trap__.scss'), { force: true });
  }
});

// ── A29：每個有模板的目錄都被 tailwind.css 的 @source 涵蓋（計畫席 10-23）────────────────
test('A29 純函式：沒被 @source 涵蓋的 .html／inline template 目錄列出來；spec 與沒模板的 .ts 不算', () => {
  const src = {
    'apps/web/src/app/a/a.component.html': '<p class="flex">a</p>',
    'apps/web/src/app/b/b.component.ts': "@Component({ selector: 'b', template: `<p>b</p>` })",
    'apps/web/src/app/c/c.service.ts': 'export class C {}',
    'apps/web/src/app/d/d.component.spec.ts': 'const template: string = "";',
    'apps/web/src/app/covered/x.component.html': '<p>x</p>',
  };
  const covers = (path) => path.startsWith('apps/web/src/app/covered/');
  assert.deepEqual(
    uncoveredTemplateDirs(Object.keys(src), (f) => src[f], covers),
    ['apps/web/src/app/a', 'apps/web/src/app/b'],
  );
});

/**
 * 整支跑：新開一個**沒列進 @source** 的元件目錄，gate 要紅並指名那個目錄。
 * 這正是 10-23 踩三次的形狀（新目錄忘了加 @source，class 剛好被別頁產生過，畫面正常）。
 */
test('A29 紅：新增一個沒被 @source 涵蓋的元件目錄', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const { restore } = narrowSource(join(here, '../../apps/web/src'));
  const rel = 'apps/web/src/app/core/__a29-trap__';
  const dir = join(here, '../..', rel);
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'trap.component.html'), '<p class="flex">trap</p>\n');
    const run = spawnSync(process.execPath, [join(here, 'check-harness.mjs')], {
      encoding: 'utf8',
    });
    assert.ok(
      run.stderr.split('\n').some((l) => l.includes(`${rel} 有模板，但沒被`)),
      run.stderr,
    );
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── A7c（續）：經由學生才連到分校的 ADMIN 路由（#2139）──────────────────────────────────
// #2138（餐費）、#2147（堂數帳）都是「碰學生、ADMIN 掛載、全檔沒有分校範圍」，原本那條只看字面 campus_id 的
// A7c 看不到。這裡守的是觸發條件本身：條件寫壞（角色認錯、識別字改名）的話症狀是靜默放行。
test('A7c 續：碰 student_id、ADMIN 掛載、沒有 getCampusScope 的路由要紅；接了範圍、非 admin 掛載的不紅', () => {
  const index = [
    "import mealsRoute from './routes/meals';",
    "import packsRoute from './routes/packs';",
    "import scopedRoute from './routes/scoped';",
    "import teacherRoute from './routes/teacher-only';",
    "import { dirRoute } from './routes/dir';",
    "import anyRoute from './routes/any';",
    'const ANY_ROLE = [];',
    "mount('/api/meals', mealsRoute, ADMIN_ONLY, { all: 'manage_finance' });",
    "mount('/api/packs', packsRoute, ['admin', 'teacher']);",
    "mount('/api/scoped', scopedRoute, ADMIN_ONLY);",
    "mount('/api/teacher-only', teacherRoute, ['teacher']);",
    "mount('/api/dir', dirRoute, ADMIN_ONLY);",
    "mount('/api/any', anyRoute, ANY_ROLE);",
  ].join('\n');
  const sources = {
    './routes/meals': "supabase.from('meal_records').eq('student_id', id)",
    './routes/packs': "supabase.from('students').select('id')",
    './routes/scoped': "const scope = getCampusScope(c); q.eq('student_id', id)",
    './routes/teacher-only': "q.eq('student_id', id)",
    './routes/dir': "q.eq('student_id', id)", // 目錄型：sourceOf 串起來的整個目錄
    './routes/any': "childDb.from('enrollments', 'student_id')",
  };
  const mounts = adminMounts(index);
  assert.deepEqual(
    mounts.map((m) => m.path),
    ['/api/meals', '/api/packs', '/api/scoped', '/api/dir', '/api/any'],
    '角色含 admin 的掛載（ADMIN_ONLY、ANY_ROLE、陣列字面）都要認得；純老師的不算',
  );
  const flagged = unscopedStudentRoutes(mounts, (spec) => sources[spec] ?? null).map((r) => r.path);
  assert.deepEqual(flagged, ['/api/meals', '/api/packs', '/api/dir', '/api/any']);
  // 找不到原始碼（import 了不存在的檔）就跳過，不當成沒接範圍
  assert.deepEqual(
    unscopedStudentRoutes([{ path: '/api/x', spec: './routes/x' }], () => null),
    [],
  );
});

test('A7c 續：例外帳本每條都有理由、出處、裁定，而且還在觸發（只降不升）', () => {
  const ledger = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'student-campus-scope-exceptions.json'),
      'utf8',
    ),
  );
  for (const e of ledger) {
    assert.ok(e.route && e.reason && e.evidence && e.ruling, JSON.stringify(e));
    assert.match(e.evidence, /^apps\/api\/src\/routes\/.+\.ts:\d+(-\d+)?$/);
  }
  // **新增例外一定得改到這一行**（計畫席 11-02）：帳本的「只降不升」gate 只擋得住「刪少了」，擋不住「加一條」——
  // 漏洞版的 meals 自己往帳本加一條就過了。釘死集合之後，加例外就要改這個測試，審查一眼看得到
  assert.deepEqual(
    ledger.map((e) => e.route).sort(),
    ['/api/notifications', '/api/schools'],
    '例外帳本多了或少了一條：加例外要有計畫席裁定，並同步更新這個斷言',
  );
});

// ── A7c 原本那條：從掛載出發、每個檔自己看（#2139 計畫席 11-02）──────────────────────────────
test('A7c：每個檔自己看 —— 碰 campus_id 卻沒接範圍的子檔要紅；範圍 helper 的呼叫、家長範圍的使用算有接', () => {
  const files = [
    {
      file: 'routes/me.ts',
      source: "const scope = getCampusScope(c); import x from './parent/a';",
    },
    // 整串（me.ts）有接範圍，這支子檔自己沒有 —— 整串一起看會漏掉它
    { file: 'routes/parent/a.ts', source: "q.select('classes(campus_id)')" },
    {
      file: 'routes/parent/b.ts',
      source: "if (!isChildAllowed(scope, id)) …; q.select('campus_id')",
    },
    {
      file: 'routes/parent/c.ts',
      source: "childDb.from('enrollments').select('classes(campus_id)')",
    },
    {
      file: 'routes/students/read-scope.ts',
      source: "(scope: CampusScope) => studentInScope(db, scope, id) && q.eq('campus_id', x)",
    },
    { file: 'routes/login-links/scope.ts', source: 'resolveCampusScope(input); row.campus_id' },
    { file: 'routes/no-campus.ts', source: "q.eq('name', x)" },
  ];
  assert.deepEqual(unscopedCampusFiles(files), ['routes/parent/a.ts']);
});

test('A7c：家長範圍（childDb）只算在 A7c 原本那條；ADMIN＋碰學生那條不吃它', () => {
  const mounts = [{ path: '/api/notifications', spec: './routes/notifications' }];
  const source = "childDb.from('enrollments', 'student_id')";
  assert.deepEqual(
    unscopedStudentRoutes(mounts, () => source).map((r) => r.path),
    ['/api/notifications'],
    '家長分支用 childDb 不代表管理員分支有接分校範圍',
  );
});

test('A7c：所有掛載都是起點（mount 不分角色、app.route 也算），相對 import 都認得', () => {
  const index = [
    "import aRoute from './routes/a';",
    "import { bRoute } from './routes/public/b';",
    "import cRoute from './routes/c';",
    "mount('/api/a', aRoute, ['teacher']);",
    "app.route('/api/public/b', bRoute);",
  ].join('\n');
  assert.deepEqual(allMounts(index), [
    { path: '/api/a', spec: './routes/a' },
    { path: '/api/public/b', spec: './routes/public/b' },
  ]);
  assert.deepEqual(
    relativeImports(
      "import x from './parent/x';\nimport { y } from '../lib/y';\nimport z from 'zod';",
    ),
    ['./parent/x', '../lib/y'],
  );
});

test('A7c：檔案例外帳本每條都有理由、出處、裁定', () => {
  const ledger = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'campus-scope-file-exceptions.json'),
      'utf8',
    ),
  );
  for (const e of ledger) {
    assert.ok(e.file && e.reason && e.evidence && e.ruling, JSON.stringify(e));
    assert.match(e.evidence, /^apps\/api\/src\/routes\/.+\.ts:\d+(-\d+)?$/);
  }
  // 同 A7c 續那份帳本：釘死集合，新增例外一定得改到這一行（計畫席 11-02）
  assert.deepEqual(
    ledger.map((e) => e.file).sort(),
    [
      'apps/api/src/routes/announcements/visibility.ts',
      'apps/api/src/routes/attendance/rows.ts', // 只有型別（計畫席 11-18，#2545）
      'apps/api/src/routes/billing-calendars.ts', // 機構層，只帶稽核 campusIds: []（計畫席 12-07，#2854）
      'apps/api/src/routes/enrollments/list-query.ts',
      'apps/api/src/routes/leaves/rows.ts', // 只有型別，同 attendance/rows.ts（計畫席 11-18，#2545；#3256）
    ],
    '例外帳本多了或少了一條：加例外要有計畫席裁定，並同步更新這個斷言',
  );
});

// 審核席擋下 #2154 的那個洞：識別字改成不分大小寫、兩條 gate 共用之後，型別名稱 `CampusScope` 也被當成「有接範圍」——
// 漏洞版的 meals.ts 只要多一行 `import type { CampusScope }` 就放行。認的是**呼叫**，不是名字出現過
test('A7c：只 import type CampusScope（沒有呼叫）的路由要紅 —— 兩條 gate 都一樣', () => {
  const typeOnly = [
    "import type { CampusScope } from '../lib/campus-scope';",
    "supabase.from('meal_records').eq('student_id', id).eq('campus_id', x);",
  ].join('\n');
  const mounts = [{ path: '/api/meals', spec: './routes/meals' }];
  assert.deepEqual(
    unscopedStudentRoutes(mounts, () => typeOnly).map((r) => r.path),
    ['/api/meals'],
  );
  assert.deepEqual(unscopedCampusFiles([{ file: 'routes/meals.ts', source: typeOnly }]), [
    'routes/meals.ts',
  ]);
  // 只是提到名字也不算：註解、變數名、字串
  for (const mention of [
    '// TODO: getCampusScope',
    'const campusScope = null;',
    "logger.info('childDb')",
  ])
    assert.deepEqual(
      unscopedCampusFiles([{ file: 'routes/x.ts', source: `${mention}\nq.eq('campus_id', x)` }]),
      ['routes/x.ts'],
      mention,
    );
  // 對照組：真的呼叫才算
  const called = `${typeOnly}\nconst scope = getCampusScope(c);`;
  assert.deepEqual(
    unscopedStudentRoutes(mounts, () => called),
    [],
  );
  assert.deepEqual(unscopedCampusFiles([{ file: 'routes/meals.ts', source: called }]), []);
});

// ── Supabase CLI 釘版（2026-11-02：verify 用 latest，新版拒絕 [inbucket]，deploy 被 skip）────────
const wf = (name, version, pinned) => ({
  name,
  text: `${pinned ? `env:\n  SUPABASE_CLI_VERSION: ${pinned}\n` : ''}jobs:\n  a:\n    steps:\n      - uses: supabase/setup-cli@v1\n        with:\n          version: ${version}\n`,
});
const VAR = '${{ env.SUPABASE_CLI_VERSION }}';

test('CLI 釘版：verify 與 migrate 同一個數字、都用變數 → 安靜', () => {
  assert.deepEqual(
    cliPinProblems([wf('verify', VAR, '2.119.0'), wf('migrate', VAR, '2.119.0')]),
    [],
  );
});

test('CLI 釘版：latest、沒釘、兩邊不同都要紅', () => {
  assert.equal(cliPinProblems([wf('verify', 'latest', '2.119.0')]).length, 1, 'latest');
  assert.equal(cliPinProblems([wf('verify', VAR, null)]).length, 1, '沒有 SUPABASE_CLI_VERSION');
  assert.equal(cliPinProblems([wf('verify', VAR, 'latest')]).length, 1, '變數本身是 latest');
  const diff = cliPinProblems([wf('verify', VAR, '3.0.0'), wf('migrate', VAR, '2.119.0')]);
  assert.equal(diff.length, 1);
  assert.match(diff[0], /不一樣/);
});

const pkg = (version) =>
  JSON.stringify({ devDependencies: version === undefined ? {} : { supabase: version } });

test('CLI 釘版（#2252）：package.json 的 supabase 跟 workflow 同一個 x.y.z → 安靜', () => {
  assert.deepEqual(
    cliPinProblems([wf('verify', VAR, '2.119.0'), wf('migrate', VAR, '2.119.0')], pkg('2.119.0')),
    [],
  );
});

test('CLI 釘版（#2252）：package.json 沒宣告、帶 ^、版本不同都要紅', () => {
  const both = [wf('verify', VAR, '2.119.0'), wf('migrate', VAR, '2.119.0')];
  assert.match(cliPinProblems(both, pkg(undefined)).join(), /package\.json.*沒寫/, '沒宣告');
  assert.equal(cliPinProblems(both, pkg('^2.119.0')).length, 1, '帶 ^');
  const diff = cliPinProblems(both, pkg('3.0.0'));
  assert.equal(diff.length, 1);
  assert.match(diff[0], /package\.json=3\.0\.0/);
});

test('CLI 釘版：沒用 setup-cli 的 workflow 不管', () => {
  assert.deepEqual(cliPinProblems([{ name: 'smoke', text: 'jobs:\n  a:\n    runs-on: x\n' }]), []);
});
