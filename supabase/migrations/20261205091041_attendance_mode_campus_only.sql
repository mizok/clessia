-- ============================================================
-- 點名方式只留分校層、拿掉機構層（擁有者 2026-12-05 裁定）
--
-- 原本兩層：`organizations.attendance_mode`（機構預設，NOT NULL DEFAULT 'daily_checkin'，#976）
-- ＋ `campuses.attendance_mode`（NULL＝跟機構走，#1112）。改成只有分校一層，分校值直接生效：
--
--   1. 還是 NULL 的分校，補成**所屬機構當下的值** —— 套完前後每間分校的實際點名方式不變。
--      產品未上線（launch-status.json），這不是保護性 backfill，而是 DROP 之前把值搬過來，
--      跟 schema 變更必須在同一個 transaction（拆開的話 DROP 那支會把資訊丟掉）。
--   2. 分校欄 NOT NULL，DEFAULT 'daily_checkin'（沿用 #976 使用者裁定「日到班才是系統預設」）。
--   3. 機構欄 DROP。
--
-- 部署順序：CI 先套再部署（schema 類）。套完到部署完成之間，舊版 api 讀 `organizations.attendance_mode`
-- 會 500 —— 產品未上線、正式站是 demo，接受那幾分鐘，不寫過渡路徑。
-- ============================================================

UPDATE public.campuses c
SET attendance_mode = o.attendance_mode
FROM public.organizations o
WHERE o.id = c.org_id
  AND c.attendance_mode IS NULL;

ALTER TABLE public.campuses
  ALTER COLUMN attendance_mode SET DEFAULT 'daily_checkin',
  ALTER COLUMN attendance_mode SET NOT NULL;

COMMENT ON COLUMN public.campuses.attendance_mode IS
  '分校點名方式（唯一一層；機構層 12-05 拿掉）';

ALTER TABLE public.organizations
  DROP COLUMN attendance_mode;
