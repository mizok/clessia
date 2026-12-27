-- 開帳時記下這筆學費涵蓋幾堂、什麼時候開的（#3501）。只給人看、給後面判斷「收班以前開的嗎」，不拿來算退費（#3245）。
-- 只加可空欄位，不補舊資料（還沒上線）。

ALTER TABLE public.invoice_items
  ADD COLUMN billed_sessions integer,
  ADD COLUMN priced_at timestamptz;

COMMENT ON COLUMN public.invoice_items.billed_sessions IS
  '開帳當時這位學生在這張帳單上要上幾堂（不是整班的堂數）。只有月繳、期繳的學費有；數不到、堂數制、餐費、調整是 null';
COMMENT ON COLUMN public.invoice_items.priced_at IS
  '這筆學費是什麼時候開的。作廢重開照抄第一張的；null＝看 invoices.created_at';
