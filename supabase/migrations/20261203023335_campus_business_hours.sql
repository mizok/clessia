-- #2677：分校營業時間（櫃台時間）。單行自由文字，例「週一至週五 14:00–21:00、週六 9:00–17:00」。
--
-- 不做結構化週表：沒有任何東西依時間運算，管理員一行打完最快（同 payment_info 的自由文字作法）。
-- NULL ＝ 沒填，顯示面整行不渲染（不寫「未提供」）。長度上限由 API 擋（60），DB 不設 CHECK。
-- 是對外聯絡資訊（家長頁、公開報名成功畫面與電話一起顯示），沒有個資。

ALTER TABLE public.campuses ADD COLUMN business_hours text;

COMMENT ON COLUMN public.campuses.business_hours IS
  '分校營業時間（櫃台時間），單行自由文字（#2677）。NULL＝沒填';
