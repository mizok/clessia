-- ============================================================
-- 退費先問原因、共用的「不收」紀錄（#3434 R22，擁有者 2026-12-26 定案）
--
-- refund_actions —— 一次退費（含只減帳單、不退錢的）。原因留在這裡（沒繳過錢時沒有退費紀錄，
--   原因仍要留）；撤回不刪列，填 revoked_*。waiver_topups 記這次把哪幾列「不收」補高多少、
--   差額是哪筆明細，撤回時照數減回；meals 記退餐費取消了哪幾份餐（撤回時還沒過的訂回）。
-- session_waivers —— 同一堂只能免一次（停權恢復、請假、退費、轉班、退班、停課、收班共用）。
--   amount 是這堂免多少：可以只免一部分，0＝問過、決定照收（例：恢復停權選不退）。
--   whole＝整堂免（學費改了重算時照新的每堂金額；部分免的維持原金額、上限新的每堂金額）。
--   invoice_id 空＝那期還沒開單，整批開帳時扣掉再回填；有帳單時要嘛有負明細、要嘛金額 0。
--   堂數制記 session_pack_id＋pack_count（剩餘照舊從 session_packs.released_count 推）。
-- invoice_items.waiver_role —— 「不收」寫的明細（waive 負明細、topup 補免差額、recharge 補收）。
--   算每堂金額時排除這三種，作廢重開不照抄（重開時每班重開一筆）。
-- ============================================================

CREATE TYPE public.waiver_source AS ENUM (
  'refund', 'withdrawal', 'class_end', 'class_cancel', 'suspension', 'unpaid_absence', 'leave', 'transfer'
);
CREATE TYPE public.refund_reason AS ENUM (
  'overpaid', 'withdrawn', 'class_ended', 'sessions', 'item', 'mistake', 'transfer'
);
CREATE TYPE public.waiver_item_role AS ENUM ('waive', 'topup', 'recharge');

CREATE TABLE public.refund_actions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id         uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  invoice_id     uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  enrollment_id  uuid REFERENCES public.enrollments(id) ON DELETE CASCADE,
  reason         public.refund_reason NOT NULL,
  payment_id     uuid REFERENCES public.payment_records(id) ON DELETE SET NULL,
  -- 退教材、餐費退的是哪一項：同一項沒撤回前不能再退（重開時跟著搬到新單那一列）
  invoice_item_id uuid REFERENCES public.invoice_items(id) ON DELETE SET NULL,
  -- 退費當下這筆報名已經退班了沒：status_changed_at 只有日期，同一天先退班再退費分不出先後，
  -- 撤回只擋「退費之後才退班」的
  after_withdrawal boolean NOT NULL DEFAULT false,
  amount         integer NOT NULL CHECK (amount >= 0),
  note           text,
  waiver_topups  jsonb NOT NULL DEFAULT '[]'::jsonb,
  meals          jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by     text REFERENCES public.ba_user(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  revoked_at     timestamptz,
  revoked_by     text REFERENCES public.ba_user(id) ON DELETE SET NULL,
  revoke_note    text,
  money_returned boolean,
  CONSTRAINT refund_actions_revoked_check
    CHECK ((revoked_at IS NULL) = (money_returned IS NULL))
);
CREATE INDEX refund_actions_invoice_idx ON public.refund_actions (invoice_id, created_at);
CREATE INDEX refund_actions_enrollment_idx ON public.refund_actions (enrollment_id);

ALTER TABLE public.invoice_items
  ADD COLUMN waiver_role public.waiver_item_role,
  ADD COLUMN refund_action_id uuid REFERENCES public.refund_actions(id) ON DELETE SET NULL;

CREATE TABLE public.session_waivers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  enrollment_id      uuid NOT NULL REFERENCES public.enrollments(id) ON DELETE CASCADE,
  session_id         uuid REFERENCES public.sessions(id) ON DELETE RESTRICT,
  session_pack_id    uuid REFERENCES public.session_packs(id) ON DELETE CASCADE,
  pack_count         integer,
  source             public.waiver_source NOT NULL,
  amount             integer NOT NULL CHECK (amount >= 0),
  whole              boolean NOT NULL,
  invoice_id         uuid REFERENCES public.invoices(id) ON DELETE RESTRICT,
  -- 明細被刪＝那班從帳單移除（待繳費報名移除），那班在這張的不收一起拿掉
  adjustment_item_id uuid REFERENCES public.invoice_items(id) ON DELETE CASCADE,
  refund_action_id   uuid REFERENCES public.refund_actions(id) ON DELETE SET NULL,
  reason             text,
  created_by         text REFERENCES public.ba_user(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  recharged_at       timestamptz,
  recharged_by       text REFERENCES public.ba_user(id) ON DELETE SET NULL,
  CONSTRAINT session_waivers_target_check
    CHECK ((session_id IS NULL) <> (session_pack_id IS NULL)),
  CONSTRAINT session_waivers_pack_count_check
    CHECK ((session_pack_id IS NULL) = (pack_count IS NULL) AND (pack_count IS NULL OR pack_count > 0)),
  CONSTRAINT session_waivers_invoice_check
    CHECK ((invoice_id IS NULL AND adjustment_item_id IS NULL)
        OR (invoice_id IS NOT NULL AND (adjustment_item_id IS NOT NULL OR amount = 0)))
);
-- 同一堂只能免一次（DB 擋，不靠程式記得）
CREATE UNIQUE INDEX session_waivers_enrollment_session_key
  ON public.session_waivers (enrollment_id, session_id) WHERE session_id IS NOT NULL;
CREATE INDEX session_waivers_invoice_idx ON public.session_waivers (invoice_id);
CREATE INDEX session_waivers_action_idx ON public.session_waivers (refund_action_id);

-- 業務表一律 fail-closed：開 RLS、不給 policy（只有 service role 讀寫）
ALTER TABLE public.refund_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.session_waivers ENABLE ROW LEVEL SECURITY;
