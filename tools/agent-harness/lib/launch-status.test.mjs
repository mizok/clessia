// 上線旗標（使用者 12-01）：doc-router 的 when 條件只在未上線時提示，上線後同一條規則自動失效。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeHints } from './rules.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const rules = JSON.parse(readFileSync(join(here, '../rules/doc-router.rules.json'), 'utf8')).rules;
const status = JSON.parse(readFileSync(join(here, '../launch-status.json'), 'utf8'));
const notLaunchedRule = rules.find((r) => r.when && r.when.launched === false);

test('旗標檔格式：launched 是 boolean，未上線時 launchedAt 是 null', () => {
  assert.equal(typeof status.launched, 'boolean');
  if (!status.launched) assert.equal(status.launchedAt, null);
  else assert.match(String(status.launchedAt), /^\d{4}-\d{2}-\d{2}$/);
});

test('未上線：提到過渡／相容／legacy 的 prompt 會被提醒', () => {
  assert.ok(notLaunchedRule, 'doc-router.rules.json 要有 when.launched=false 的規則');
  const hints = routeHints('舊卡要不要留過渡期', rules, { launched: false });
  assert.ok(hints.some((h) => h.includes('還沒上線')));
});

test('已上線：同一條規則不再提示；沒有 when 的規則不受影響', () => {
  const launched = routeHints('舊卡要不要留過渡期', rules, { launched: true });
  assert.ok(!launched.some((h) => h.includes('還沒上線')));
  const plain = routeHints('migration 怎麼寫', rules, { launched: true });
  assert.ok(plain.some((h) => h.includes('c3')));
});
