-- 補課名單（#3471）：這一堂只有誰要來。
--   null   ＝一般課堂，照報名日期算
--   有值   ＝只有這些學生（而且他在這班的報名那天還有效）
--   空陣列 ＝沒有人要來；**不會**變回一般課堂
--
-- 陣列沒有外鍵：讀的時候一律跟這班的報名對（`apps/api/src/lib/session-roster.ts`），學生刪掉就對不到；
-- 人數也用對到的算，不要用陣列長度。
alter table public.sessions add column attendee_ids uuid[];

comment on column public.sessions.attendee_ids is
  '補課名單：null＝一般課堂（照報名日期算）；有值＝只有這些學生；空陣列＝沒人來。沒有外鍵，讀時一律跟報名對';
