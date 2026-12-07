-- ============================================================
-- 期制（billing_calendars）：期的上一層（擁有者 12-07 裁）
--
-- 原本期（billing_periods）只有機構層，期 run 按「日期跟這期重疊」撈**全機構**的期繳報名 ——
-- 兩個日期重疊的期會把重疊那段的期繳生收兩次。可是機構裡本來就有不同的期：國中部照學期、
-- 會考衝刺班照自己的檔期，硬要「全機構的期不重疊」是錯的。
--
-- 所以多一層：
--   - 期制＝一組彼此不重疊的期（「國中部學期制」「會考衝刺制」）。每個期屬於一個期制
--   - 期繳方案指一個期制；報名的期制＝它方案的期制（報名不加欄位）
--   - 期 run 只撈「方案的期制＝這期的期制」且日期重疊的期繳報名
--   - **同期制的期不得重疊**（API 檢查，409 說撞到哪一期）；**不同期制可以重疊** —— 它們收的是不同報名
--
-- 規則真相：kb/wiki/rules/billing-rules.md 規則 1「期制」。
-- ============================================================

CREATE TABLE public.billing_calendars (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  name        text NOT NULL,
  description text,
  -- 停用不刪：期與方案還指著它。停用＝不能再新增期、不能再被新方案選
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT billing_calendars_name_check CHECK (length(btrim(name)) > 0),
  -- 給下面兩支複合 FK 用：期與方案的期制一定是同一個機構的
  CONSTRAINT billing_calendars_org_id_id_key UNIQUE (org_id, id)
);

-- 同一機構不得同名 —— 行政是用名字認期制的
CREATE UNIQUE INDEX billing_calendars_org_name_unique ON public.billing_calendars (org_id, name);

CREATE TRIGGER billing_calendars_updated_at
  BEFORE UPDATE ON public.billing_calendars
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at();

-- fail-closed 後盾（c1：授權在 Hono；見 kb/wiki/lessons/rls-backstop-drift）
ALTER TABLE public.billing_calendars ENABLE ROW LEVEL SECURITY;

-- 純 schema、不補既有資料（產品未上線，launch-status launched=false）：正式站若已有期或期繳方案，
-- 這支會因 NOT NULL／CHECK 套不上，先由擁有者重置 demo。本機由 seed.sql／seed-demo.sql 建期制。

-- ── 期：屬於一個期制 ──────────────────────────────────────────
ALTER TABLE public.billing_periods
  ADD COLUMN calendar_id uuid NOT NULL,
  -- 期制底下還有期就刪不掉（期制本來就只停用不刪）。NO ACTION 不是 RESTRICT：刪機構時期與期制
  -- 一起被 CASCADE，RESTRICT 是逐列立即檢查、會擋掉同一句裡的串聯刪除；NO ACTION 到句尾才檢查
  ADD CONSTRAINT billing_periods_calendar_fk
    FOREIGN KEY (org_id, calendar_id)
    REFERENCES public.billing_calendars (org_id, id);

-- 重疊檢查與期 run 都是「這個期制的期」
CREATE INDEX billing_periods_calendar_start_idx
  ON public.billing_periods (calendar_id, start_date);

-- ── 方案：期繳一定指一個期制，其他模式一定不指 ─────────────────
ALTER TABLE public.fee_templates
  ADD COLUMN calendar_id uuid,
  ADD CONSTRAINT fee_templates_calendar_fk
    FOREIGN KEY (org_id, calendar_id)
    REFERENCES public.billing_calendars (org_id, id),  -- NO ACTION，理由同上
  -- 期 run 靠方案的期制挑報名：期繳方案沒有期制＝那些報名永遠不會被開
  ADD CONSTRAINT fee_templates_calendar_mode_check
    CHECK ((billing_mode = 'period') = (calendar_id IS NOT NULL));

CREATE INDEX fee_templates_calendar_id_idx ON public.fee_templates (calendar_id);

-- ── 稽核：加 'billing_calendar'（utils/audit.ts 的 union 同步加 —— 兩份清單要一起改）──
-- 分校反查（audit_campus_ids）不動：期制是機構層級，API 寫稽核時明確帶 campusIds = {}
ALTER TABLE public.audit_logs DROP CONSTRAINT audit_logs_resource_type_check;
ALTER TABLE public.audit_logs ADD CONSTRAINT audit_logs_resource_type_check
  CHECK (
    resource_type IN (
      'class','course','campus','staff','session','student','parent',
      'enrollment','attendance','leave','academy_exam','school_exam','school',
      'contact_book_entry','class_log',
      'billing_period','fee_template','billing_calendar',
      'invoice','payment_record','session_pack',
      'meal_record','billing_run',
      'subject','organization',
      'announcement',
      'public_application',
      'enrollment_request','trial_request',
      'grade_promotion'
    )
  );
