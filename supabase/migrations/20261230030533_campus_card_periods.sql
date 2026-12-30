-- 分校記「哪幾段時間是刷卡」，取代「現在是哪一種」（#3492、#3493，擁有者 12-26 定案⑬）。
--
-- 原本切換後，以前的課會跟著改用新的方式算：扣過的缺席消失，或多出缺席。改成每堂課看自己的下課時刻
-- 落在哪一段：在段內＝刷卡，不在＝隨堂點名。
--
-- 每段左開右閉：剛好在切換那刻下課的課，照切換前的方式。新分校預設一直是刷卡。
-- 擁有者同意的條件：每間分校搬完還是原本那一種；不一致就中止整支；只有這一支。
-- 舊的 enum 型別 attendance_mode 留著不刪。

ALTER TABLE public.campuses ADD COLUMN card_periods tstzmultirange NOT NULL
  DEFAULT '{("2000-01-01 00:00+08",)}';

-- 含停用的分校
UPDATE public.campuses SET card_periods = '{}' WHERE attendance_mode = 'per_session';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.campuses
              WHERE (attendance_mode = 'daily_checkin') IS DISTINCT FROM (card_periods @> now())) THEN
    RAISE EXCEPTION '分校點名方式新舊不一致，中止';
  END IF;
END $$;

ALTER TABLE public.campuses DROP COLUMN attendance_mode;

COMMENT ON COLUMN public.campuses.card_periods IS
  '哪幾段時間是刷卡（左開右閉）；課的下課時刻在段內＝刷卡，不在＝隨堂點名（#3492、#3493）';
