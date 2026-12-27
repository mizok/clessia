-- 開好帳以後班延期（#3529，擁有者 2026-12-27 選甲）：學費明細直接改成新開課那期，不作廢重開。
-- 這幾欄記「原本是哪期」：整批開帳跑過沒看原本那期（不然新那期被當成開過、別的學生漏開）、
-- 帳單旁寫「原 10–12 月，班延到 1/5 開課」、班又改早時改得回去。改回原本那期就整組清空。誰、何時改的不放這裡，在 audit_logs。
--
-- original_billing_period_id 刻意不掛外鍵：billing_periods 已經有一條（billing_period_id），多一條會讓
-- PostgREST 的 billing_periods(...) 關聯變成兩個選擇而報錯（PGRST201），帳單列表讀不到。
-- 所以期名另存一份（original_period_label），那期之後刪掉也寫得出來。
--
-- 只加可空欄位，不補舊資料（還沒上線）。

ALTER TABLE public.invoice_items
  ADD COLUMN original_billing_period_id uuid,
  ADD COLUMN original_period_month date,
  ADD COLUMN original_period_label text,
  ADD COLUMN moved_opens_on date,
  -- 月繳改月份、期繳改期別，不互換；沒改過的整組是空的
  ADD CONSTRAINT invoice_items_original_period CHECK (
    CASE WHEN original_period_label IS NULL THEN
      num_nonnulls(original_billing_period_id, original_period_month, moved_opens_on) = 0
    ELSE
      type = 'tuition'
      AND moved_opens_on IS NOT NULL
      AND num_nonnulls(original_billing_period_id, original_period_month) = 1
      AND (original_billing_period_id IS NOT NULL) = (billing_period_id IS NOT NULL)
      AND (original_period_month IS NOT NULL) = (period_month IS NOT NULL)
    END);

COMMENT ON COLUMN public.invoice_items.original_billing_period_id IS
  '期繳學費開立時掛的那期（班延期後改過期才有）。「這期開過帳沒」看這欄；不掛外鍵，原因見 migration';
COMMENT ON COLUMN public.invoice_items.original_period_month IS
  '月繳學費開立時的月份（班延期後改過才有）';
COMMENT ON COLUMN public.invoice_items.original_period_label IS
  '原本那期給人看的名字（「10 月」或期名），改期當下抄下來';
COMMENT ON COLUMN public.invoice_items.moved_opens_on IS
  '改期當下班的開課日，帳單上寫「班延到 1/5 開課」';
