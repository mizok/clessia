-- ============================================================
-- 家長「我已轉帳」回報 payment_reports（R5-7，擁有者 12-04 裁）
--
-- 家長繳費頁按「我已轉帳」寫一筆待確認單，櫃檯在帳務頁看得到：
--   - 收款時「帶入」→ 同一交易標 confirmed、連到那筆 payment_record
--   - 對不到 → 「沒收到」標 dismissed（家長端看得到，可以再報一次）
--
-- **回報不等於收款**：不碰 invoices／payment_records 的金額，帳單狀態照舊只由收款推導。
-- 一張帳單同時只有一筆 pending（partial unique index）：家長連按兩次、兩支手機同時按 → 第二筆被擋。
--
-- 慣例：
--   - student_id 冗餘（invoice 已有）：家長端寫入走 childDb 的 scope 檢查，要有學生欄位（同 leave_requests）
--   - reported_by／resolved_by 同 invoices.created_by（ba_user.id，text）
--   - 業務表啟用 RLS、不給 policy（fail-closed；api 走 service role）
--
-- 純新增（新 enum、新表），不動既有表。api 讀寫新表 → schema 類，**套完才部署**。
-- ============================================================

CREATE TYPE public.payment_report_status AS ENUM ('pending', 'confirmed', 'dismissed');

CREATE TABLE public.payment_reports (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES public.organizations (id) ON DELETE CASCADE,
  invoice_id        uuid NOT NULL REFERENCES public.invoices (id) ON DELETE CASCADE,
  student_id        uuid NOT NULL REFERENCES public.students (id) ON DELETE CASCADE,
  reported_by       text REFERENCES public.ba_user (id) ON DELETE SET NULL,
  -- 都是選填：家長可能只按一下「我已轉帳」
  last5             text CHECK (last5 ~ '^[0-9]{5}$'),
  amount            numeric(10, 0) CHECK (amount > 0),
  note              text CHECK (char_length(note) <= 200),
  status            public.payment_report_status NOT NULL DEFAULT 'pending',
  -- confirmed 時連到櫃檯記的那筆收款；收款被刪（不會發生，收款不刪）就斷開
  payment_record_id uuid REFERENCES public.payment_records (id) ON DELETE SET NULL,
  resolved_by       text REFERENCES public.ba_user (id) ON DELETE SET NULL,
  resolved_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_reports_resolved CHECK ((status = 'pending') = (resolved_at IS NULL)),
  CONSTRAINT payment_reports_record_confirmed CHECK (payment_record_id IS NULL OR status = 'confirmed')
);

CREATE UNIQUE INDEX payment_reports_one_pending
  ON public.payment_reports (invoice_id) WHERE status = 'pending';
-- 家長端（這個孩子的帳單各取最新一筆）與管理端（這一頁帳單的 pending）都依帳單查
CREATE INDEX payment_reports_invoice_idx ON public.payment_reports (invoice_id, created_at DESC);

ALTER TABLE public.payment_reports ENABLE ROW LEVEL SECURITY;
