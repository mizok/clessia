-- ============================================================
-- 到班打卡改成「一人一校一天一筆」（擁有者 2026-12-06 裁定）
--
-- 原本 UNIQUE (student_id, checkin_date) 不含分校：同一學生同一天先在 A 校機台刷、再到 B 校刷，
-- 第二筆被 ignoreDuplicates 吞掉，B 校的名單、到班數、家長端都顯示沒到。
--
-- 改成 (student_id, checkin_date, campus_id)，NULLS NOT DISTINCT（PG 15+）：
-- campus_id NULL＝行政掃碼站不限分校，那種卡一人一天也只能一筆。
--
-- 產品未上線（launch-status.json），不寫資料搬遷：舊約束下的資料本來就滿足新約束（舊的更嚴）。
-- ============================================================

ALTER TABLE public.daily_checkins
  DROP CONSTRAINT daily_checkins_student_id_checkin_date_key;

ALTER TABLE public.daily_checkins
  ADD CONSTRAINT daily_checkins_student_date_campus_key
  UNIQUE NULLS NOT DISTINCT (student_id, checkin_date, campus_id);
