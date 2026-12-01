---
title: 上線旗標：產品有沒有上線只看 launch-status.json
summary: 使用者 12-01 裁：產品還沒上線、沒有真實使用者，agent 卻一直替「既有資料」寫過渡期與相容路徑（#2053 的舊 QR 30 天過渡就是）。唯一的機械式旗標是 tools/agent-harness/launch-status.json，doc-router 在未上線時對過渡／相容／legacy 類 prompt 提醒，harness 驗格式並印狀態；翻旗標只有擁有者本人。
category: architecture
status: draft
updated: 2026-12-01
tags: [architecture, process, launch]
---

# 上線旗標：產品有沒有上線只看 `launch-status.json`

## 為什麼要有這個

產品到 2026-12-01 為止**沒有上過線**：`demo.clessia.cc` 上的是 demo 資料，沒有任何真實的補習班、學生或家長。
但 agent 寫碼時會不自覺地假設「已經有人在用」，於是替既有資料寫過渡期、相容路徑、保護性 backfill：

- #2053 的舊 QR（學生 id）掃碼路徑留了「30 天過渡期」，再開一張 PR 關掉 —— 兩張 PR 保護的是**不存在的舊卡持有人**。
- 到班卡「一印新卡舊卡即失效」那段查詢，同樣在守一個沒有人的過渡。

這類假設每一個都講得通，所以 review 擋不住；要擋得住得靠一個**機械讀得到**的事實：上線了沒。

## 旗標在哪、誰能動

`tools/agent-harness/launch-status.json`：

```json
{ "launched": false, "launchedAt": null }
```

- `launched: false`：沒有真實使用者、沒有要保護的既有資料。
- 翻成 `true` **只有專案擁有者本人**改這個檔，並填 `launchedAt`（YYYY-MM-DD）。agent 不得動它，
  使用者口頭說「上線了」也不等於授權 agent 改（跟修憲同一個道理，見 AGENTS.md「Architecture Constitution」）。

## 誰讀它

| 讀的人                                | 做什麼                                                                                                                             |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `doc-router`（UserPromptSubmit hook） | 未上線時，prompt 提到過渡／相容／legacy／舊版／backfill／遷移／上線 等字眼就注入一行提醒；上線後同一條規則自動失效（`rules.when`） |
| `npm run harness`                     | 驗旗標格式（`launched` 是 boolean；true 時 `launchedAt` 要是日期、false 時要是 null），並印一行「上線狀態」                        |
| `harness:test`                        | `lib/launch-status.test.mjs` 守 when 條件兩面都對                                                                                  |

## 未上線時的規矩

- 不寫過渡期、相容路徑、legacy 分支；舊路徑直接拿掉，不留「N 天後再關」的工單。
- 不替「既有資料」做保護性 backfill。資料模型要改就改成對的樣子；正式站 demo 資料可由使用者重置
  （schema migration 仍遵 c3，已提交的檔不改）。
- 工單裡「上線後 30 天」「使用者手上還有舊卡」這類前提，先對照旗標再接。

## 上線那天要翻查的

翻旗標之前，把下面的事做完，不然旗標翻了規矩就立刻變成「要保護既有資料」：

1. 正式站重置成乾淨開站（`npm run bootstrap`，零 demo 資料），確認 `seed-demo` 沒有被套到正式站。
2. 備份：Supabase 免費方案沒有自動備份，要先有自己的 pg_dump 排程與一次實際還原演練（roadmap P6）。
3. 從這天起，資料改動都要走「加法優先、過渡期、after-deploy backfill」那套（`deploying.md`）。

## 相關

- [[architecture/constitution]] — c3 不改已提交 migration，上線前後都一樣
- [[architecture/deploying]] — after-deploy backfill 的規則，上線後才真的需要
- [[architecture/kiosk-checkin]] — 舊 QR 過渡期是這條規矩的起因
