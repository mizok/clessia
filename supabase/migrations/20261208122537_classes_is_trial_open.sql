-- 擁有者 2026-12-08 裁：班級加「開放試聽」開關。
-- 「可試聽課程」＝底下有「可報名班且 is_trial_open」的課程（判準在 apps/api/src/lib/catalog-class.ts）。
-- 只加欄位（帶預設值），不改既有資料 —— 不是 backfill。
-- ADD COLUMN … NOT NULL DEFAULT <常數> 在 Postgres 11+ 只改目錄、不重寫表。
ALTER TABLE public.classes
  ADD COLUMN is_trial_open boolean NOT NULL DEFAULT true;

-- 同一次裁定：試聽改成**選班**（公開表單與家長端都是），trial_requests.class_id 在申請時就有值，
-- 不再是「安排了才有」。只改說明，不動結構。
COMMENT ON COLUMN public.trial_requests.class_id IS
  '試聽哪一班：申請時家長選的（擁有者 2026-12-08）；行政安排時可改班。班刪掉回 null';
