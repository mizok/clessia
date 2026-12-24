-- ============================================================
-- 請假蓋掉的出勤記住原值，撤假時還原（#3228，擁有者 2026-12-24 R2）
--
-- 請假會把既有的出勤（刷卡或點名）蓋成 on_leave，撤假時只能刪紀錄，原本的出席／缺席就沒了，
-- 扣堂跟著少。這三欄記下「被請假蓋掉之前」的狀態與是誰記的：
--   - 沒蓋到東西（那堂本來沒有紀錄）→ 三欄都是 NULL，撤假＝刪紀錄
--   - 蓋到東西 → 記原值，撤假＝還原後清空
--
-- replaced_status 不會是 on_leave：請假蓋請假不算蓋掉，寫入端保留第一次的原值。
--
-- 純 schema、不補既有資料（產品未上線，launch-status launched=false）。
-- ============================================================

ALTER TABLE public.attendance_records
  ADD COLUMN replaced_status public.attendance_status
    CONSTRAINT attendance_records_replaced_status_check CHECK (replaced_status <> 'on_leave'),
  ADD COLUMN replaced_by text REFERENCES public.ba_user(id) ON DELETE SET NULL,
  ADD COLUMN replaced_by_role text;

COMMENT ON COLUMN public.attendance_records.replaced_status IS
  '被請假蓋掉之前的狀態；NULL＝沒蓋到東西。撤假時還原（#3228）';
COMMENT ON COLUMN public.attendance_records.replaced_by IS
  '原紀錄的 recorded_by（不是「被誰蓋掉」）';
COMMENT ON COLUMN public.attendance_records.replaced_by_role IS
  '原紀錄的 recorded_by_role';
