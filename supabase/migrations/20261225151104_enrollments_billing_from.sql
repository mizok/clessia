-- 付過錢的學生改計費方式，已經開的帳單照舊、下一期才用新方式（擁有者 2026-12-25 R36，#3373）。
-- 開帳只認「這個月（這一期）開過沒」，換了方式就看不到另一種方式收過的範圍 → 會重複收，所以要記新方式的起算日。

ALTER TABLE public.enrollments
  ADD COLUMN billing_from date,
  ADD COLUMN billable_from date GENERATED ALWAYS AS (GREATEST(effective_from, billing_from)) STORED;

COMMENT ON COLUMN public.enrollments.billing_from IS
  '現在這個計費方式從哪天起算；null＝沒換過，照報名開始日。改計費方式時由系統寫（lib/change-billing.ts）';
COMMENT ON COLUMN public.enrollments.billable_from IS
  '開帳、試算從哪天起算（報名開始日與 billing_from 較晚的）。算錢讀這欄；在不在籍照舊讀 effective_from';

ALTER TABLE public.session_packs ADD COLUMN closed_on date;

COMMENT ON COLUMN public.session_packs.closed_on IS
  '從這天起不算進剩餘堂數：堂數制改成月繳或期繳時寫，之後改回堂數制舊堂數不會復活。null＝還在用';
