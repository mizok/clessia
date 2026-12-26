-- 退費證明（擁有者 2026-12-26「那就是退費要出一張退費證明」，#3505；設計見 issue 留言 8101428690＋8101438637）
-- 只新增：
--   refund_actions.receipt_no  退到錢那筆收款紀錄的號碼（assign_receipt_no 取的，跟收據共用流水號）。
--                              撤回選「還沒給」會刪掉那筆收款紀錄，號碼只剩這裡留得住。沒退到錢的是 null。
--   refund_actions.proof       退費當下存的證明內容快照（為什麼退的每一行、經手人姓名）：撤回、作廢、重開之後
--                              明細會變，補印要跟正本一字不差。沒退到錢的是 null。
--   invoice_items.proof_action_id  這筆少收／補收明細印在哪一張退費證明上：退多繳時只列還沒印過的。
--                              作廢重開照抄（同 waiver_role）；撤回選「還沒給」時清掉，下次退費再列。
--   notification_kind          refund_recorded（家長：有一筆退費）、refund_revoked（家長：退費取消／撤回後還要繳）。
ALTER TABLE public.refund_actions
  ADD COLUMN receipt_no integer,
  ADD COLUMN proof jsonb;
CREATE UNIQUE INDEX refund_actions_org_receipt_no_key
  ON public.refund_actions (org_id, receipt_no) WHERE receipt_no IS NOT NULL;

ALTER TABLE public.invoice_items
  ADD COLUMN proof_action_id uuid REFERENCES public.refund_actions(id) ON DELETE SET NULL;

ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'refund_recorded';
ALTER TYPE public.notification_kind ADD VALUE IF NOT EXISTS 'refund_revoked';
