-- ============================================================
-- 退費「不收了」（#3297 R22，擁有者 2026-12-25 裁）
--
-- 退費時選「不收了」：同一張帳單補一列負的 adjustment 明細（應繳跟著減少、帳單留著），
-- 選「收錯了，要重收」則不補（帳單回到待繳）。選錯可以改選，所以那列要記得：
--   refund_payment_id —— 這列是哪一筆退費寫的；改選「重收」時靠它找回來刪掉
--   released_sessions —— 堂數制一起扣掉幾堂（session_packs.released_count 加了多少），改選時照數還原
-- 一般折扣／補收、R23 退班的明細兩欄都是 null。
-- ============================================================

ALTER TABLE public.invoice_items
  ADD COLUMN refund_payment_id uuid REFERENCES public.payment_records (id),
  ADD COLUMN released_sessions integer,
  ADD CONSTRAINT invoice_items_released_sessions_check
    CHECK (released_sessions IS NULL OR (released_sessions > 0 AND refund_payment_id IS NOT NULL));

-- 一筆退費最多一列「不收了」
CREATE UNIQUE INDEX invoice_items_refund_payment_id_key
  ON public.invoice_items (refund_payment_id)
  WHERE refund_payment_id IS NOT NULL;
