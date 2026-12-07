-- ============================================================
-- 學生帳號 v1 —— 資料層（擁有者 12-07 裁，提案 tmp/student-account-proposal.html）
--
-- 學生＝「只有一個孩子、而且孩子就是自己」的家長（kb/wiki/architecture/parent-data-scope.md 擴充節）：
-- 同一套家長端 API 與 childDb，scope 只含自己那一個 student id。
--
-- 1. user_role 加 'student'。照 kiosk（20261003073117）的先例 fail-closed：
--    既有每一支 mount 的角色清單都不含它，下一張 PR 才逐支打開家長端唯讀路由。
--    notification_preferences／push_deliveries／notifications 的 role 欄位都是這個 enum，跟著就有。
-- 2. students.user_id：這位學生的登入帳號。可空（多數學生沒有帳號）、UNIQUE（一位學生最多一個帳號、
--    一個帳號只對應一位學生）。只**引用** ba_user(id)，不寫它（c2）。
-- 3. students.account_active：行政「停用帳號」用，跟學生本身的 is_active 分開 ——
--    學生還在讀、只是先不讓他登入。身分查詢把兩者 AND 起來當成這個帳號的狀態
--    （學生停用 → 帳號跟著停）。
--
-- **schema 類：要先套完才能部署**（deploying.md「檔頭寫『都安全』要自己核」）——同一張 PR 的
-- auth middleware 身分查詢（identity-sql.ts、loadIdentity）會讀 students.user_id／account_active，
-- 欄位不存在時每一個登入請求都 500。CI 的 migrate → deploy 順序天然滿足；手動先部署 api 就會壞。
-- 反方向（套了、舊程式碼還在跑）安全：舊程式碼不讀這兩欄、不寫這個值。
-- ADD VALUE 不能跟「使用這個新值」放在同一個交易 —— 這支只加值、不用它。
-- ============================================================
ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'student';

ALTER TABLE public.students
  ADD COLUMN user_id text UNIQUE REFERENCES public.ba_user(id),
  ADD COLUMN account_active boolean NOT NULL DEFAULT true;
