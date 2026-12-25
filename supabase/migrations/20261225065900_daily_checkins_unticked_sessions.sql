-- 行政代刷到班時沒勾的堂（#3318）
--
-- 代刷可以勾他上了哪幾堂（#3227），但到班卡沒記下勾選：之後當天的課重新補出席（加開、復課）時只看打卡時刻，
-- 會把行政說他沒上的那堂寫成出席。這裡記「沒勾的堂」，那幾堂不自動寫；清單外的（含之後加開的）照打卡時刻算。
--
-- 純加欄、有預設值：舊程式不讀不寫也照常運作。不設外鍵 —— 課堂刪了，留著的 id 對不到任何堂，沒有作用。
ALTER TABLE public.daily_checkins
  ADD COLUMN unticked_session_ids uuid[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.daily_checkins.unticked_session_ids IS
  '行政代刷時沒勾的堂（sessions.id）：不自動寫出席。掃碼與「他到了」的卡是空的';
