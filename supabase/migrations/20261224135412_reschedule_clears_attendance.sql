-- ============================================================
-- 課堂改到別天時，清掉原本的出勤（#3238，擁有者 2026-12-24 R7）
--
-- 原本的觸發器（20261204034947）把 event 連同全部出勤搬到新日期：改到別天的課還沒上，
-- 卻已經有人出席、已經扣堂。改成：
--   - 日期變了 → 出勤紀錄全清、點名時間清空、課堂從 completed 退回 scheduled，新日期重新點名
--   - 同一天只改時間 → 照舊只同步 event 的時間，出勤留著
--
-- 放在觸發器裡，跟改日期同一筆交易：調課有單堂與三條批次，漏一條就會留下搬過去的出席。
-- 「已上完且點過名不能改」由 API 擋（lib/session-move-attendance.ts）；請假與刷卡在新日期的重算也由 API 接著做。
--
-- 退狀態那句只改 status，不在觸發器監看的欄位裡，不會再觸發一次。
-- 純改函式，不動資料、不 backfill（產品未上線，launch-status launched=false）。
-- ============================================================

CREATE OR REPLACE FUNCTION public.sync_session_event_datetime()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.events
     SET event_date = NEW.session_date,
         start_time = NEW.start_time,
         end_time   = NEW.end_time,
         attendance_taken_at =
           CASE WHEN OLD.session_date IS DISTINCT FROM NEW.session_date
                THEN NULL ELSE attendance_taken_at END
   WHERE id = NEW.event_id
     AND event_type = 'session';

  IF OLD.session_date IS DISTINCT FROM NEW.session_date THEN
    DELETE FROM public.attendance_records WHERE event_id = NEW.event_id;
    UPDATE public.sessions SET status = 'scheduled'
     WHERE id = NEW.id AND status = 'completed';
  END IF;
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.sync_session_event_datetime() IS
  '課堂改日期／時間時同步它的 event；改到別天時清掉出勤與點名狀態（#3238）';
