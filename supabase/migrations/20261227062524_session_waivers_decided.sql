-- ============================================================
-- 停課沒補課：誰在什麼時候選了退或不退（#3472）
--
-- decided_at／decided_by —— 停課名單的寫入口（退錢、不退、不補課也不退、改選）記下最近一次決定；
--   null＝沿用 created_at／created_by（別的來源寫的列不填）。收班（#3404）照收也填 decided_at。
-- keep_reason —— 不退（照收）的原因，自由文字、必填由 API 擋（擁有者：「不退的原因不用有選項」）。
--   有原因就一定是不退（金額 0），而且不能空白；其他來源的 0 元列沒有原因，所以不設 NOT NULL。
-- ============================================================

ALTER TABLE public.session_waivers
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN decided_by text REFERENCES public.ba_user(id) ON DELETE SET NULL,
  ADD COLUMN keep_reason text,
  ADD CONSTRAINT session_waivers_keep_reason_check
    CHECK (keep_reason IS NULL OR (amount = 0 AND btrim(keep_reason) <> ''));
