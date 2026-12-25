-- 一張帳單只屬於一間分校；訂餐時記下算哪間分校（#3298，走查六 R24 B）。
--
-- 帳單原本沒有分校，要從「明細 → 報名 → 班」推：餐費、雜項沒有班就推不出來，跨校帳單則兩校都沾到，
-- 只管一校的主任看不到、各校數字加起來也不等於全部。改成帳單自己記一間，範圍、選校、報表都只看這一欄。
--
-- 外鍵用預設的 NO ACTION（不是 RESTRICT）：刪機構時分校與帳單在同一句連帶刪掉，NO ACTION 到句尾才檢查。
-- 有帳單或餐記錄的分校刪不掉。

ALTER TABLE public.invoices ADD COLUMN campus_id uuid REFERENCES public.campuses(id);
ALTER TABLE public.meal_records ADD COLUMN campus_id uuid REFERENCES public.campuses(id);

-- 既有列填一次才能設 NOT NULL。作廢單有防改觸發器，填的時候暫停（同 20261010021232 的做法）
ALTER TABLE public.invoices DISABLE TRIGGER invoices_guard_void;
ALTER TABLE public.invoices DISABLE TRIGGER invoices_updated_at;
ALTER TABLE public.meal_records DISABLE TRIGGER meal_records_updated_at;

-- 帳單：明細有班的看班；以前的跨校單取金額最多的那校
WITH by_campus AS (
  SELECT ii.invoice_id, cl.campus_id, sum(ii.amount) AS amount
    FROM public.invoice_items ii
    JOIN public.enrollments e ON e.id = ii.enrollment_id
    JOIN public.classes cl    ON cl.id = e.class_id
   GROUP BY ii.invoice_id, cl.campus_id
), picked AS (
  SELECT DISTINCT ON (invoice_id) invoice_id, campus_id
    FROM by_campus
   ORDER BY invoice_id, amount DESC, campus_id
)
UPDATE public.invoices i SET campus_id = p.campus_id FROM picked p WHERE p.invoice_id = i.id;

-- 試聽單沒有報名：看試聽申請的班
UPDATE public.invoices i SET campus_id = cl.campus_id
  FROM public.trial_requests tr JOIN public.classes cl ON cl.id = tr.class_id
 WHERE tr.invoice_id = i.id AND i.campus_id IS NULL;

-- 餐：已開進帳單的跟帳單；其他看那天最早一堂課的分校
UPDATE public.meal_records m SET campus_id = i.campus_id
  FROM public.invoice_items ii JOIN public.invoices i ON i.id = ii.invoice_id
 WHERE ii.id = m.invoice_item_id AND i.campus_id IS NOT NULL;

UPDATE public.meal_records m SET campus_id = x.campus_id
  FROM (
    SELECT DISTINCT ON (e.student_id, s.session_date) e.student_id, s.session_date, cl.campus_id
      FROM public.enrollments e
      JOIN public.sessions s ON s.class_id = e.class_id
      JOIN public.classes cl ON cl.id = e.class_id
     WHERE e.status <> 'void'
     ORDER BY e.student_id, s.session_date, s.start_time, cl.campus_id
  ) x
 WHERE x.student_id = m.student_id AND x.session_date = m.meal_date AND m.campus_id IS NULL;

-- 剩下的（純餐費、雜項、空帳單；沒課那天的餐）：學生最近一筆報名的分校；沒有報名就用機構最早建的分校
CREATE TEMP TABLE _student_campus ON COMMIT DROP AS
SELECT st.id AS student_id,
       coalesce(
         (SELECT cl.campus_id
            FROM public.enrollments e JOIN public.classes cl ON cl.id = e.class_id
           WHERE e.student_id = st.id
           ORDER BY (e.status = 'active') DESC, (e.status <> 'void') DESC, e.effective_from DESC, e.id
           LIMIT 1),
         (SELECT c.id FROM public.campuses c WHERE c.org_id = st.org_id ORDER BY c.created_at, c.id LIMIT 1)
       ) AS campus_id
  FROM public.students st;

UPDATE public.invoices i SET campus_id = x.campus_id
  FROM _student_campus x WHERE x.student_id = i.student_id AND i.campus_id IS NULL;
UPDATE public.meal_records m SET campus_id = x.campus_id
  FROM _student_campus x WHERE x.student_id = m.student_id AND m.campus_id IS NULL;

ALTER TABLE public.invoices ENABLE TRIGGER invoices_guard_void;
ALTER TABLE public.invoices ENABLE TRIGGER invoices_updated_at;
ALTER TABLE public.meal_records ENABLE TRIGGER meal_records_updated_at;

ALTER TABLE public.invoices ALTER COLUMN campus_id SET NOT NULL;
ALTER TABLE public.meal_records ALTER COLUMN campus_id SET NOT NULL;

COMMENT ON COLUMN public.invoices.campus_id IS '這張帳單屬於哪間分校；範圍、選校、報表都看這欄（#3298）';
COMMENT ON COLUMN public.meal_records.campus_id IS '這份便當算哪間分校，開帳時進那校的帳單（#3298）';

CREATE INDEX invoices_org_campus_idx ON public.invoices (org_id, campus_id);
CREATE INDEX meal_records_org_campus_date_idx ON public.meal_records (org_id, campus_id, meal_date);

-- 稽核紀錄的分校：帳單與餐直接看自己那一欄（其餘照 20261113132234）
CREATE OR REPLACE FUNCTION public.audit_campus_ids(p_type text, p_id text)
RETURNS uuid[]
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
  v    uuid[];
BEGIN
  -- 機構層級：不屬於任何分校
  IF p_type IN ('school', 'school_exam', 'subject', 'organization', 'announcement',
                'billing_period', 'billing_run', 'fee_template', 'grade_promotion',
                'public_application') THEN
    RETURN '{}'::uuid[];
  END IF;

  IF p_id IS NULL THEN
    RETURN NULL;
  END IF;
  v_id := p_id::uuid;  -- 不是 uuid → 例外 → 下面接住回 NULL

  CASE p_type
    WHEN 'campus' THEN
      SELECT array_agg(c.id) INTO v FROM public.campuses c WHERE c.id = v_id;

    WHEN 'class' THEN
      SELECT array_agg(cl.campus_id) INTO v FROM public.classes cl WHERE cl.id = v_id;

    WHEN 'class_log' THEN
      SELECT array_agg(cl.campus_id) INTO v
        FROM public.class_logs lg JOIN public.classes cl ON cl.id = lg.class_id
       WHERE lg.id = v_id;

    WHEN 'course' THEN
      SELECT array_agg(co.campus_id) INTO v FROM public.courses co WHERE co.id = v_id;

    WHEN 'session' THEN
      SELECT array_agg(cl.campus_id) INTO v
        FROM public.sessions s JOIN public.classes cl ON cl.id = s.class_id
       WHERE s.id = v_id;

    WHEN 'attendance' THEN
      -- 出勤事件（sessions.event_id）→ 到班打卡 → 請假單
      SELECT array_agg(DISTINCT cl.campus_id) INTO v
        FROM public.sessions s JOIN public.classes cl ON cl.id = s.class_id
       WHERE s.event_id = v_id;
      IF v IS NULL THEN
        SELECT array_agg(dc.campus_id) INTO v FROM public.daily_checkins dc WHERE dc.id = v_id;
      END IF;
      IF v IS NULL THEN
        v := public.audit_campus_ids('leave', p_id);
      END IF;

    WHEN 'leave' THEN
      -- 綁了堂次就看那幾堂的班；沒綁就看學生的報名
      SELECT array_agg(DISTINCT cl.campus_id) INTO v
        FROM public.leave_request_sessions lrs
        JOIN public.sessions s  ON s.id = lrs.session_id
        JOIN public.classes  cl ON cl.id = s.class_id
       WHERE lrs.leave_request_id = v_id;
      IF v IS NULL THEN
        SELECT public.audit_campus_ids('student', lr.student_id::text) INTO v
          FROM public.leave_requests lr WHERE lr.id = v_id;
      END IF;

    WHEN 'enrollment' THEN
      SELECT array_agg(cl.campus_id) INTO v
        FROM public.enrollments e JOIN public.classes cl ON cl.id = e.class_id
       WHERE e.id = v_id;
      IF v IS NULL THEN
        -- 批次報名、複製名單那兩處 resource_id 放的是 classId
        SELECT array_agg(cl.campus_id) INTO v FROM public.classes cl WHERE cl.id = v_id;
      END IF;

    WHEN 'session_pack' THEN
      SELECT array_agg(cl.campus_id) INTO v
        FROM public.session_packs sp
        JOIN public.enrollments e ON e.id = sp.enrollment_id
        JOIN public.classes cl    ON cl.id = e.class_id
       WHERE sp.id = v_id;

    WHEN 'student' THEN
      SELECT array_agg(DISTINCT cl.campus_id) INTO v
        FROM public.enrollments e JOIN public.classes cl ON cl.id = e.class_id
       WHERE e.student_id = v_id AND e.status <> 'void';

    WHEN 'contact_book_entry' THEN
      SELECT public.audit_campus_ids('student', cb.student_id::text) INTO v
        FROM public.contact_book_entries cb WHERE cb.id = v_id;

    WHEN 'meal_record' THEN
      SELECT array_agg(m.campus_id) INTO v FROM public.meal_records m WHERE m.id = v_id;

    WHEN 'parent' THEN
      SELECT array_agg(DISTINCT cl.campus_id) INTO v
        FROM public.parent_student_relations r
        JOIN public.enrollments e ON e.student_id = r.student_id AND e.status <> 'void'
        JOIN public.classes cl    ON cl.id = e.class_id
       WHERE r.parent_id = v_id;

    WHEN 'staff' THEN
      SELECT array_agg(sc.campus_id) INTO v FROM public.staff_campuses sc WHERE sc.staff_id = v_id;

    WHEN 'invoice' THEN
      SELECT array_agg(i.campus_id) INTO v FROM public.invoices i WHERE i.id = v_id;

    WHEN 'payment_record' THEN
      SELECT public.audit_campus_ids('invoice', p.invoice_id::text) INTO v
        FROM public.payment_records p WHERE p.id = v_id;

    WHEN 'academy_exam' THEN
      SELECT array_agg(DISTINCT x.campus_id) INTO v FROM (
        SELECT ae.campus_id FROM public.academy_exams ae WHERE ae.id = v_id
        UNION
        SELECT cl.campus_id
          FROM public.academy_exam_classes aec JOIN public.classes cl ON cl.id = aec.class_id
         WHERE aec.exam_id = v_id
      ) x WHERE x.campus_id IS NOT NULL;

    WHEN 'enrollment_request' THEN
      SELECT array_agg(cl.campus_id) INTO v
        FROM public.enrollment_requests er JOIN public.classes cl ON cl.id = er.class_id
       WHERE er.id = v_id;

    WHEN 'trial_request' THEN
      SELECT array_agg(co.campus_id) INTO v
        FROM public.trial_requests tr JOIN public.courses co ON co.id = tr.course_id
       WHERE tr.id = v_id;

    ELSE
      v := NULL;
  END CASE;

  -- 對不到任何列 ＝ 推不出來（不是機構層級）
  IF cardinality(v) IS NULL OR cardinality(v) = 0 THEN
    RETURN NULL;
  END IF;
  RETURN v;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END;
$$;
