-- ============================================================
-- 不同期制的期可不可以重疊（易用性第 2 線④／C，擁有者 12-10 裁）
--
-- 預設 false：建期（或改期的日期）跟**別的期制**的期重疊時 API 回 400，講撞到哪一期、提示到
-- 「系統設定 › 繳費」打開。true＝照舊允許（billing-rules 規則 1：不同期制各收各的報名）。
-- 同一期制的期不重疊照舊由 API 擋（409），跟這個開關無關。
--
-- 純加欄位（NOT NULL DEFAULT false），不依賴資料。**必須套完才部署**：api 的 org-settings 讀取與
-- 建期檢查直接選這個欄位，api 先上線會讓 GET /api/org/settings 與建期都 500（migrate.yml 本來就是先套）。
-- 既有已重疊的期不動（只擋之後的新建／改日期）。
-- ============================================================
ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS allow_cross_calendar_overlap boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.organizations.allow_cross_calendar_overlap IS
  '不同期制的收費期間可否重疊；false＝建期／改日期撞到別期制的期回 400（易用性第 2 線④）';
