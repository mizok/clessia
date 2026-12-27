-- 開帳時因為停權已經扣掉哪幾堂（#3455）。退費清單、恢復停權的視窗拿它避開已扣的堂，免得同一堂少收兩次。
-- 只記哪幾堂，不拿來算錢。不設外鍵：陣列設不了，堂不在了就對不到，不影響帳單。
-- 只加可空欄位，不補舊資料（還沒上線）。

ALTER TABLE public.invoice_items
  ADD COLUMN suspended_session_ids uuid[];

COMMENT ON COLUMN public.invoice_items.suspended_session_ids IS
  '系統開這筆學費時，因為停權扣掉、沒收錢的堂（sessions.id）。null＝沒扣過（手動開的、照原價開的都是）。作廢重開時金額不變或改低照抄，改高清空';
