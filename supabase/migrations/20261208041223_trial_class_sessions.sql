-- ============================================================
-- 試聽掛班、指定幾堂、開試聽單（擁有者 12-07「報名一律開單」提案第二段，③）
--
-- 之前的試聽只掛「課程」、排一個日期時間（#1727），老師名單上沒有他、也沒有單據。
-- 改成：安排試聽＝選這門課底下的一個班 → 勾那個班接下來的 1～N 堂 → 開一張試聽單
-- （一筆 type='trial' 的明細，金額 0 或試聽費）。三件事由 API 在同一個交易寫完。
--
-- 三段：
--   1. invoice_item_type 加 'trial'
--   2. trial_requests 加 class_id、invoice_id（待處理的申請還沒排，兩欄都可空）
--   3. 新表 trial_sessions：一筆試聽申請 × 一堂課，同一堂不重複
--   4. DROP 舊的排定日期三欄（改由 trial_sessions 推導）
--
-- **`ADD VALUE` 不能跟「用這個新值」放在同一個交易**（20261003073117_kiosk_role.sql）——
-- 這支只加值、不用它；第一次用到 'trial' 是 API 開試聽單，那時已經 commit 了。`ADD VALUE` 不可逆。
--
-- 班要屬於申請的那門課（trial_requests.course_id）：classes 沒有 (id, course_id) 的 UNIQUE 可以掛複合 FK，
-- 由 API 在安排時檢查：同一個交易裡 SELECT … FOR SHARE 鎖住班與那幾堂，班的 course_id、堂的 class_id
-- 對不上就回 400（計畫席 12-08 裁）。
--
-- 4. **DROP** 舊的 scheduled_date／scheduled_start_time／scheduled_end_time（#1727）連同 CHECK：
--    試聽日期改由 trial_sessions → sessions 推導（計畫席 12-08 裁；擁有者 Approve DROP）。
--    API、管理端、家長端、application-reminders、seed-demo 同一張 PR 一起改，未上線不留相容。
--
-- **部署順序**：CI 先套再部署。從套完到新版 API 部署完成之間，舊版 API 讀這三欄的
-- 試聽申請列表（管理端申請頁、家長端試聽頁）會 500，持續幾分鐘；未上線，可以接受（同 #2821 的 DROP）。
-- 不做 backfill（未上線，正式站是 demo）。
-- ============================================================

-- 1. 試聽明細
ALTER TYPE public.invoice_item_type ADD VALUE IF NOT EXISTS 'trial';

-- 2. 試聽申請掛班、指向試聽單
ALTER TABLE public.trial_requests
  -- 班刪掉時申請留著（回到「沒掛班」），試聽的堂由 trial_sessions 的 CASCADE 一起清掉
  ADD COLUMN IF NOT EXISTS class_id uuid REFERENCES public.classes(id) ON DELETE SET NULL,
  -- 帳單不會被刪（只會作廢）；SET NULL 只是讓契約清場刪 invoices 時不被擋
  ADD COLUMN IF NOT EXISTS invoice_id uuid REFERENCES public.invoices(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS trial_requests_class_idx ON public.trial_requests (class_id);
CREATE INDEX IF NOT EXISTS trial_requests_invoice_idx ON public.trial_requests (invoice_id);

COMMENT ON COLUMN public.trial_requests.class_id IS '試聽哪一班（課程底下的班）；null＝還沒安排';
COMMENT ON COLUMN public.trial_requests.invoice_id IS '試聽單（一筆 type=trial 明細）；null＝還沒安排';

-- 3. 試聽哪幾堂
CREATE TABLE public.trial_sessions (
  trial_request_id uuid NOT NULL REFERENCES public.trial_requests(id) ON DELETE CASCADE,
  -- 那堂刪掉（班刪掉會連帶刪堂）就不再算試聽的堂；取消的堂 status 改 cancelled、列還在
  session_id       uuid NOT NULL REFERENCES public.sessions(id) ON DELETE CASCADE,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (trial_request_id, session_id)
);

-- 老師名單（③）從堂找試聽生：session → trial_sessions → trial_requests → student
CREATE INDEX trial_sessions_session_idx ON public.trial_sessions (session_id);

-- 業務表一律啟用 RLS、不給 policy（fail-closed 後盾，AGENTS.md）
ALTER TABLE public.trial_sessions ENABLE ROW LEVEL SECURITY;

-- 4. 舊的排定日期三欄
ALTER TABLE public.trial_requests
  DROP CONSTRAINT IF EXISTS trial_requests_schedule_check,
  DROP COLUMN IF EXISTS scheduled_date,
  DROP COLUMN IF EXISTS scheduled_start_time,
  DROP COLUMN IF EXISTS scheduled_end_time;
