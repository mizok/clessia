-- ============================================================
-- 課堂改日期／時間時，同一筆交易把它的 event 跟著改（老師課表重做前置 ③，計畫席 12-04 准 Q2）
--
-- `events` 只在建立點名用的 event 時寫一次日期（lib/attendance-session-events.ts），之後調課
-- （單堂、批次）、改時間、班級改時段都只改 `sessions`，event 停在原日期 —— 用 events.event_date
-- 的地方（出勤列表、請假對應、連續請假、到班打卡、工作台今天）就把調走的課算在舊日期。
--
-- 用觸發器而不是在各支路由補一句：改 sessions 日期／時間的寫入分散在 sessions.ts 單堂調課（REST）、
-- 六支 batch-*（pg 交易）、classes.ts 改時段 —— 觸發器跟著那句 UPDATE 在**同一筆交易**，漏不掉
-- 下一個新增的寫入點。event 與課堂一對一（建立時一堂一個 event，`events.id` 隨機）。
--
-- 純加函式＋觸發器；「套完才部署」或「部署完才套」都安全。產品未上線，不 backfill
-- （launch-status.json launched=false）：本機與正式的展示資料重套即可。
-- ============================================================

CREATE FUNCTION public.sync_session_event_datetime()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.events
     SET event_date = NEW.session_date,
         start_time = NEW.start_time,
         end_time   = NEW.end_time
   WHERE id = NEW.event_id
     AND event_type = 'session';
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.sync_session_event_datetime() IS
  '課堂改日期／時間時同步它的 event（老師課表重做前置 ③）';

CREATE TRIGGER sessions_sync_event_datetime
  AFTER UPDATE OF session_date, start_time, end_time ON public.sessions
  FOR EACH ROW
  WHEN (NEW.event_id IS NOT NULL AND (
        OLD.session_date IS DISTINCT FROM NEW.session_date
     OR OLD.start_time   IS DISTINCT FROM NEW.start_time
     OR OLD.end_time     IS DISTINCT FROM NEW.end_time))
  EXECUTE FUNCTION public.sync_session_event_datetime();
