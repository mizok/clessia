/**
 * Rule evaluation, shared by the pre-write guard and the doc router.
 * Pure functions only — no I/O, no process access — so `harness.test.mjs` can exercise them.
 */

import { blankComments } from './comments.mjs';

/**
 * Match pending writes against constitution guard rules.
 *
 * Rule shape:
 *   { id, message, path, forbid?, whenTracked? }
 *   path        — regex the repo-relative path must match for the rule to apply (required)
 *   forbid      — regex that must NOT appear in the newly written **code**; omit to block on path alone
 *                 （註解先抹白 —— 見 comments.mjs。「解釋為何不用 90vw」的註解不是違規）
 *   whenTracked — advisory flag consumed by the hook (only block if the file is already in git)
 */
export function matchWriteRules(writes, rules) {
  const hits = [];
  for (const { filePath, text } of writes) {
    for (const rule of rules) {
      if (!new RegExp(rule.path).test(filePath)) continue;
      if (rule.forbid && !new RegExp(rule.forbid, 'm').test(blankComments(text, filePath)))
        continue;
      hits.push({ ...rule, filePath });
    }
  }
  return hits;
}

/**
 * Prompt keywords → doc pointers, de-duplicated in rule order.
 * rule.when（選填）— { key: value } 全部等於 ctx 裡的值時規則才生效（例：{ launched: false } 只在未上線時提示）。
 */
export function routeHints(prompt, rules, ctx = {}) {
  const hints = new Set();
  for (const rule of rules) {
    if (rule.when && Object.entries(rule.when).some(([k, v]) => ctx[k] !== v)) continue;
    if (!new RegExp(rule.match, 'i').test(prompt)) continue;
    for (const hint of rule.hints) hints.add(hint);
  }
  return [...hints];
}
