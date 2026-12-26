-- ============================================================
-- 預定退班（R23 延伸，#3405）：最後上課日選未來時先記在這裡，那天過了由排程自動退班，錢等那之後再算。
--
-- 1. enrollment_withdrawal_plans：一次預定一列，改日期＝結束舊的、開新的。同一筆報名同時只有一筆進行中（部分唯一索引）。
--    預定期間 enrollments.effective_to 就是 last_day（名單、請假、開帳都照既有的生效區間判），原本的結束日留在
--    prior_effective_to，取消預定時還原。歷史列不刪：退班試算要知道一張帳單開立當時，這筆報名算到哪一天。
--    ended_at：取消、改日期、或帳算完的時間。已經退班而還沒有 ended_at 的＝「還沒算帳」。
-- 2. notification_kind 加 withdrawal_due：自動退班後通知有財務管理權限的人來算錢。只加值、這支不使用它。
--
-- 純加表＋加列舉值；api 讀寫新表 → 套完才部署。RLS 啟用、不加 policy（fail-closed 後盾）。
-- ============================================================
CREATE TABLE public.enrollment_withdrawal_plans (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  enrollment_id      uuid NOT NULL REFERENCES public.enrollments(id) ON DELETE CASCADE,
  last_day           date NOT NULL,
  reason             text NOT NULL,
  prior_effective_to date NULL,
  created_by         text NULL REFERENCES public.ba_user(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  ended_at           timestamptz NULL
);

CREATE UNIQUE INDEX enrollment_withdrawal_plans_one_open
  ON public.enrollment_withdrawal_plans (enrollment_id) WHERE ended_at IS NULL;
CREATE INDEX enrollment_withdrawal_plans_enrollment_idx
  ON public.enrollment_withdrawal_plans (enrollment_id, created_at);

ALTER TABLE public.enrollment_withdrawal_plans ENABLE ROW LEVEL SECURITY;

ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'withdrawal_due';
