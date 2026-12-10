-- 建置進度頁（易用性策略第 1 線）：使用者按「略過」的步驟記在機構上。
-- 只有「學校」「人員」可以略過 —— 其餘步驟沒建好系統用不起來，CHECK 守住。
-- 純加值：預設空陣列，沒有任何既有寫入路徑受影響。
ALTER TABLE public.organizations
  ADD COLUMN setup_skipped text[] NOT NULL DEFAULT '{}'
  CONSTRAINT organizations_setup_skipped_check
    CHECK (setup_skipped <@ ARRAY['schools', 'staff']::text[]);
