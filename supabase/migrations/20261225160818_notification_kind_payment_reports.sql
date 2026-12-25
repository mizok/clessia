-- R25（擁有者 2026-12-25，#3352）：繳費相關只發三種事件通知
--   payment_reported  家長按「我已轉帳」→ 該分校 manage_finance 管理員（含總管理者）
--   payment_confirmed 櫃檯確認收到（帶入或繳清自動結掉）→ 家長：實收、還差多少
--   payment_dismissed 櫃檯標「沒收到」→ 家長再回報一次
-- 現場繳費、退費、作廢不發。家長那兩種推播走排程，可在設定頁關（PUSH_MATRIX）。
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'payment_reported';
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'payment_confirmed';
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'payment_dismissed';
