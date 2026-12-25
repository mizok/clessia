-- ============================================================
-- 堂數包加「釋放堂數」（#3300 退班、#3297 不收了；計畫席 2026-12-25 裁）
--
-- 帳單少收了堂數的錢，那幾堂就不能再用。買了幾堂（purchased_count）是當時的事實，不改；
-- 沒收錢、收回的那幾堂記在這裡，之後改選收法也還原得回來。
-- 剩餘堂數＝Σ(購買 − 釋放) − 應扣出勤，照舊推導、不存。
-- ============================================================

ALTER TABLE public.session_packs
  ADD COLUMN released_count integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT session_packs_released_count_check
    CHECK (released_count BETWEEN 0 AND purchased_count);
