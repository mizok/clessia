-- ============================================================
-- 價目表加堂數（#2945）：堂數包方案自己帶「幾堂」
--
-- 原本堂數只存在每一筆購買（session_packs.purchased_count，報名時才填），所以公開目錄講不出
-- 「6,000 元／12 堂」，只能寫「堂數請洽櫃檯」。堂數是方案的一部分（12 堂 6,000 和 10 堂 6,000
-- 是兩個方案），放在價目表上；報名時拿它當購買堂數的預設，行政仍可改（實際買幾堂照存購買那筆）。
--
-- 只有堂數包有堂數：堂數包一定有、且大於 0；月繳／期繳一定沒有（同 calendar_id 的做法）。
--
-- 純 schema、不補既有資料（產品未上線，launch-status launched=false）：正式站若已有堂數包方案，
-- 這支會因 CHECK 套不上，先由擁有者重置 demo。本機由 seed.sql／seed-demo.sql 帶堂數。
-- ============================================================

ALTER TABLE public.fee_templates
  ADD COLUMN session_count integer,
  ADD CONSTRAINT fee_templates_session_count_mode_check
    CHECK ((billing_mode = 'session_pack') = (session_count IS NOT NULL)),
  ADD CONSTRAINT fee_templates_session_count_positive_check
    CHECK (session_count > 0);
