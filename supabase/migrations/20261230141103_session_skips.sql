-- ============================================================
-- 刪掉的課不會長回來（#3481，討論席 12-30 定案甲、反方席審查 A）。
--
-- 課表單堂 ⋯「刪除這堂」（排錯了）刪掉一堂時記一筆：這班這天刪過。之後產生課堂時，
-- 那天這班沒有課的時段預設不排、預覽寫「這天刪過 19:00 的課」，可以勾回來。
--
-- 比對只看「這班這天」，不看時段：直接編輯固定時段的時間、或刪掉時段重建之後，
-- 用時段比對會對不上、課又長回來。start_time／end_time 只存給人看（刪的是哪一堂）。
-- 勾回來重新產生不刪這筆（「已經有課」先判斷）；同一天再刪一次 ON CONFLICT 更新。
-- 固定時段刪掉之後也不清（討論席 12-30）。
--
-- 誰、何時刪的也記在 audit_logs（同一筆交易、刪課之前寫，受限的管理員才查得到分校）。
--
-- 加表＋一個 enum 值＋invoice_items 一個可空欄位；api 讀新表 → 套完才部署。RLS 啟用、不加 policy（fail-closed 後盾）。產品未上線，不 backfill。
-- ============================================================
CREATE TABLE public.session_skips (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  class_id     uuid NOT NULL REFERENCES public.classes(id) ON DELETE CASCADE,
  session_date date NOT NULL,
  start_time   time NOT NULL,
  end_time     time NOT NULL,
  deleted_by   text NULL REFERENCES public.ba_user(id) ON DELETE SET NULL,
  deleted_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT session_skips_class_date UNIQUE (class_id, session_date)
);

ALTER TABLE public.session_skips ENABLE ROW LEVEL SECURITY;

-- 課表更正的少收按比例算（討論席與反方席 12-30 定案）：要開帳當時的「他的堂數 ÷ 總堂數」。
-- billed_sessions 已經有分子，這裡補分母。寫 billed_sessions 的地方一起寫（整批開帳、恢復補開、首期、
-- 改計費方式、退班當場開；作廢重開照抄；改期兩個一起重數）。只加可空欄位，不補舊資料（還沒上線）。
ALTER TABLE public.invoice_items
  ADD COLUMN billed_total_sessions integer;

COMMENT ON COLUMN public.invoice_items.billed_sessions IS
  '開帳當時這位學生在這張帳單上要上幾堂（不是整班的堂數）。只有月繳、期繳的學費有；數不到、堂數制、餐費、調整是 null。'
  '刪課的課表更正拿它和 billed_total_sessions 算少收的比例；停課、退班的少收仍由財務填，不拿它算';
COMMENT ON COLUMN public.invoice_items.billed_total_sessions IS
  '開帳當時這期（這個月）整班排了幾堂，billed_sessions 的分母。只有課表更正拿來算；billed_sessions 是 null 時也是 null';

-- 刪課的課表更正（擁有者 12-30 定案）：照堂數折算的人當場少收，記成一筆退費動作。
-- 待退清單標「課表更正，已通知家長會退」、退費紀錄分得出來，靠這個原因（不靠 note 文字）。
-- ADD VALUE 不能跟「使用這個新值」放在同一筆交易（20260906083827）—— 這支只加值、不用它。
ALTER TYPE public.refund_reason ADD VALUE IF NOT EXISTS 'schedule_fix';
