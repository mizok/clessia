-- ============================================================================
-- seed-demo.sql —— 展示資料 v2（#2673）：晨曦文理補習班，一學期、相對今天
--
-- **資料故事與逐頁狀態表在 `kb/wiki/architecture/demo-data.md`** —— 那張表是驗收清單，
-- 改這支檔案的人要同時改那張表。
--
-- ## 跟 `seed.sql` 的關係
--
-- `seed.sql` 先跑（`config.toml` 的 `sql_paths` 有序），它建帳號（`ba_*`）與冒煙資料。
-- 這支**沿用那些帳號、不建使用者**（c2），並且**先清掉 demo 機構裡的業務資料再重建**：
-- `seed.sql` 的 11 間示範分校、121 門課、88 位老師跟展示資料混在一起，不清就做不到
-- 「兩個分校、六位老師」（計畫席 12-02 裁）。清的只有業務表，`ba_*` 一列都不碰。
--
-- **清場讓這支可以重跑**：對已經套過的庫再跑一次，結果一樣（驗收項目之一）。
--
-- ## 絕對不能 RAISE（#838）
--
-- `db:reset` 把所有 seed 包在同一批；這支任何一行拋錯，整批 rollback、本機變空庫。
-- 所以清場只用 `delete … where org_id = demo 機構`，整支檔案**沒有任何 RAISE 或會拋錯的守衛**。
-- 「資料到底在不在」由 `supabase/seed-sentinels.sql`（CI）與 `apps/api/src/contract/demo-data.contract.ts` 查。
--
-- ## `ba_*` 欄位走 `npm run db:demo`
--
-- 家長與老師的電話、`ba_user.name`、以及帳號不夠的 7 個家庭的家長，由 `db:demo`
-- （TypeScript，經 Better Auth admin API）在這支之後補上。這支把每位學生主要家長的
-- 姓名與電話寫在 `students.emergency_contact_*`，`db:demo` 從那裡讀。
--
-- ## 時間
--
-- 全部相對**台北的今天**（不是 DB 的 `current_date` —— DB 在 UTC，台北清晨會差一天）。
-- 學期是 今天 −10 週 ～ +6 週。今天的 5 堂課以套用當下的時刻錨定（見 anchor 區塊）。
-- 學校行事曆例外：照學年公告的固定日期。
-- ============================================================================

DO $$
DECLARE
  v_org        uuid;  -- slug = 'demo' 的機構（本機是 seed.sql 的 1111…，正式 demo 站不是），見 BEGIN 第一段
  v_tbl        text;
  v_key        text;
  v_admin      text := '22222222-2222-2222-2222-222222222222';
  v_desk       text := '30000000-0000-0000-0000-000000000001';  -- admin01：櫃台
  v_now_local  timestamp := now() AT TIME ZONE 'Asia/Taipei';
  v_today      date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  v_term_start date := (now() AT TIME ZONE 'Asia/Taipei')::date - 70;
  v_term_end   date := (now() AT TIME ZONE 'Asia/Taipei')::date + 42;
  v_month      date := date_trunc('month', (now() AT TIME ZONE 'Asia/Taipei')::date)::date;
  v_anchor     timestamp;
  v_dow        int := extract(isodow FROM (now() AT TIME ZONE 'Asia/Taipei')::date)::int;

  v_wenshan    uuid;
  v_jingmei    uuid;
  v_period_now uuid;
  v_cal_term   uuid;     -- 期制：國中部學期制
  v_cal_exam   uuid;     -- 期制：會考衝刺制
  v_t          uuid[];   -- 六位老師的 staff.id，順序同 kb 頁
  v_cls        uuid[] := ARRAY[]::uuid[];
  v_room       uuid;
  v_id         uuid;
  v_id2        uuid;
  v_inv        uuid;
  v_item       uuid;
  v_sched      uuid;
  v_d          date;
  v_m          date;
  v_amt        numeric;
  v_paid       numeric;
  v_k          int;
  v_trial      record;   -- 試聽掛班選堂（12-07 提案第二段）
  v_trial_ids  uuid[];
  v_trial_d    date[];
  r            record;
  s            record;
BEGIN
  -- 機構 id 不寫死（#2696）：正式 demo 站的 demo 機構 id 跟本機 seed.sql 不同。
  -- 找不到就整段不做 —— 只 NOTICE，**不 RAISE EXCEPTION**（拋錯＝整批 rollback＝空庫，#838）。
  SELECT id INTO v_org FROM public.organizations WHERE slug = 'demo';
  IF v_org IS NULL THEN
    RAISE NOTICE 'seed-demo：找不到 slug = demo 的機構，略過展示資料';
    RETURN;
  END IF;

  -- ==========================================================================
  -- 0. 清場：demo 機構的業務資料（依 FK 順序；不碰 ba_*）
  -- ==========================================================================
  DELETE FROM public.invoices            WHERE org_id = v_org;  -- 明細、收款、提醒一起走
  DELETE FROM public.academy_exams       WHERE org_id = v_org;
  DELETE FROM public.school_exams        WHERE org_id = v_org;
  DELETE FROM public.enrollment_requests WHERE org_id = v_org;
  DELETE FROM public.renewal_requests    WHERE org_id = v_org;
  DELETE FROM public.enrollments         WHERE org_id = v_org;  -- 堂數包一起走
  DELETE FROM public.trial_requests      WHERE org_id = v_org;
  DELETE FROM public.public_applications WHERE org_id = v_org;
  DELETE FROM public.leave_requests      WHERE org_id = v_org;
  DELETE FROM public.classes             WHERE org_id = v_org;  -- 課堂、時段、異動、日誌
  DELETE FROM public.events              WHERE org_id = v_org;  -- 出勤紀錄
  DELETE FROM public.courses             WHERE org_id = v_org;
  DELETE FROM public.students            WHERE org_id = v_org;  -- 聯絡簿、到班、餐、卡片、關聯
  DELETE FROM public.parents             WHERE org_id = v_org;
  DELETE FROM public.schools             WHERE org_id = v_org;
  DELETE FROM public.fee_templates       WHERE org_id = v_org;
  DELETE FROM public.billing_periods     WHERE org_id = v_org;
  DELETE FROM public.billing_calendars   WHERE org_id = v_org;  -- 期與方案都清掉之後才刪得動（RESTRICT）
  DELETE FROM public.notifications       WHERE org_id = v_org;
  DELETE FROM public.announcements       WHERE org_id = v_org;
  DELETE FROM public.grade_promotions    WHERE org_id = v_org;
  DELETE FROM public.campuses            WHERE org_id = v_org;  -- 教室、人員分校
  DELETE FROM public.refund_terms_versions WHERE org_id = v_org;  -- 收據印標準文字
  -- 人員只留展示要用的：六位老師、離職老師、掃碼機台、櫃台。
  -- 既有管理員的 user_roles 一列都不動（seed.sql 的權限矩陣）；第 2 段另加標準的普通、高級各一位。
  -- 多出來的老師拿掉 staff 與 teacher 角色；契約測試借的 teacher0001／0002 在保留名單裡。
  DELETE FROM public.staff
   WHERE org_id = v_org
     AND user_id NOT IN (
       '40000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002',
       '40000000-0000-0000-0000-000000000003', '40000000-0000-0000-0000-000000000004',
       '40000000-0000-0000-0000-000000000005', '40000000-0000-0000-0000-000000000006',
       '40000000-0000-0000-0000-000000000007', '40000000-0000-0000-0000-000000000088',
       v_desk);
  DELETE FROM public.user_roles
   WHERE role = 'teacher' AND user_id LIKE '40000000-0000-0000-0000-%'
     AND user_id NOT IN (SELECT user_id FROM public.staff WHERE org_id = v_org);
  DELETE FROM public.staff_subjects
   WHERE staff_id IN (SELECT id FROM public.staff WHERE org_id = v_org);
  -- teacher0006 以前被當成「0 個孩子的家長」（#685）；v2 不需要那個形態
  DELETE FROM public.user_roles
   WHERE role = 'parent' AND user_id = '40000000-0000-0000-0000-000000000006';

  -- ==========================================================================
  -- 1. 機構與分校
  -- ==========================================================================
  UPDATE public.organizations
     SET name = '晨曦文理補習班', meal_default_price = 75,
         invoice_due_days = 14,
         payment_info = '現金請到櫃台繳；匯款請寫學生姓名，帳戶見各分校。'
   WHERE id = v_org;

  INSERT INTO public.campuses (org_id, name, legal_name, license_no, address, phone, business_hours, card_periods, payment_info)
  VALUES (v_org, '文山旗艦校', '私立晨曦文理短期補習班', '示範字第 0001 號', '台北市文山區羅斯福路六段 142 號 3 樓', '02-2930-5678',
          '週一至週五 14:00–21:00、週六 9:00–17:00', '{("2000-01-01 00:00+08",)}',
          '台灣銀行 景美分行（004）帳號 0123-4567-8901，戶名 晨曦文理補習班')
  RETURNING id INTO v_wenshan;
  INSERT INTO public.campuses (org_id, name, legal_name, license_no, address, phone, business_hours, card_periods, payment_info)
  VALUES (v_org, '景美分校', '私立晨曦文理短期補習班景美分班', '示範字第 0002 號', '台北市文山區景興路 88 號 2 樓', '02-2931-2468',
          '週一至週五 15:00–21:30', '{}',
          '第一銀行 景美分行（007）帳號 2345-6789-0123，戶名 晨曦文理補習班景美分校')
  RETURNING id INTO v_jingmei;
  INSERT INTO public.campuses (org_id, name, address, phone, is_active)
  VALUES (v_org, '木柵分校（已停辦）', '台北市文山區木柵路三段 20 號', '02-2939-1100', false);

  INSERT INTO public.classrooms (org_id, campus_id, name, capacity)
  SELECT v_org, c.id, rm.name, rm.cap
    FROM (VALUES (v_wenshan), (v_jingmei)) AS c(id)
    CROSS JOIN (VALUES ('A 教室', 30), ('B 教室', 24), ('小教室', 12)) AS rm(name, cap);

  -- ==========================================================================
  -- 2. 人員：六位老師（A6 稿原名）、離職老師、櫃台、掃碼機台
  -- ==========================================================================
  UPDATE public.staff st SET display_name = x.name, status = 'active'
    FROM (VALUES
      ('40000000-0000-0000-0000-000000000001', '周雅琳'),
      ('40000000-0000-0000-0000-000000000002', '江承睿'),
      ('40000000-0000-0000-0000-000000000003', '何靜宜'),
      ('40000000-0000-0000-0000-000000000004', '蕭立恆'),
      ('40000000-0000-0000-0000-000000000005', '游佩珊'),
      ('40000000-0000-0000-0000-000000000006', '簡志明'),
      ('30000000-0000-0000-0000-000000000001', '王怡君')
    ) AS x(uid, name)
   WHERE st.user_id = x.uid AND st.org_id = v_org;
  UPDATE public.staff SET display_name = '羅子豪', status = 'inactive', notes = '已離職'
   WHERE org_id = v_org AND user_id = '40000000-0000-0000-0000-000000000007';

  SELECT array_agg(id ORDER BY user_id) INTO v_t FROM public.staff
   WHERE org_id = v_org AND user_id IN (
     '40000000-0000-0000-0000-000000000001', '40000000-0000-0000-0000-000000000002',
     '40000000-0000-0000-0000-000000000003', '40000000-0000-0000-0000-000000000004',
     '40000000-0000-0000-0000-000000000005', '40000000-0000-0000-0000-000000000006');

  -- 六位老師兩校都教；每科至少兩位（代課候選要扣掉原老師，#849、哨兵）
  INSERT INTO public.staff_campuses (staff_id, campus_id)
  SELECT t, c FROM unnest(v_t) t CROSS JOIN (VALUES (v_wenshan), (v_jingmei)) AS x(c);
  INSERT INTO public.staff_subjects (staff_id, subject_id)
  SELECT v_t[x.ti], sj.id
    FROM (VALUES (1, '數學'), (2, '英文'), (3, '國文'), (4, '自然'),
                 (5, '數學'), (5, '自然'), (6, '英文'), (6, '國文')) AS x(ti, subj)
    JOIN public.subjects sj ON sj.org_id = v_org AND sj.name = x.subj;
  INSERT INTO public.staff_campuses (staff_id, campus_id)
  SELECT id, v_wenshan FROM public.staff
   WHERE org_id = v_org AND user_id IN (v_desk, '40000000-0000-0000-0000-000000000007');

  -- 標準的普通、高級管理員各一位（#3705）。借 teacher0008／0009：上面清場後沒有角色、也沒有人員列（不建帳號，c2）。
  -- 兩組權限照 apps/api/src/lib/permissions.ts 的 BASIC_PERMISSIONS／ADVANCED_PERMISSIONS 抄，
  -- permissions.spec.ts 比對。普通只看文山；高級另外給「看全部分校」
  INSERT INTO public.staff (org_id, user_id, display_name, status)
  SELECT v_org, x.uid, x.name, 'active'
    FROM (VALUES ('40000000-0000-0000-0000-000000000008', '許庭瑜'),
                 ('40000000-0000-0000-0000-000000000009', '沈柏安')) AS x(uid, name)
    JOIN public.ba_user u ON u.id = x.uid;
  INSERT INTO public.user_roles (user_id, role, permissions)
  SELECT x.uid, 'admin', x.perms::jsonb
    FROM (VALUES
      ('40000000-0000-0000-0000-000000000008', '["basic_operations"]'),
      ('40000000-0000-0000-0000-000000000009', '["basic_operations", "manage_courses", "manage_students", "manage_finance", "manage_staff", "manage_org_settings", "view_reports", "send_announcements", "all_campuses"]')
    ) AS x(uid, perms)
    JOIN public.ba_user u ON u.id = x.uid
  ON CONFLICT (user_id, role) DO UPDATE SET permissions = EXCLUDED.permissions;
  INSERT INTO public.staff_campuses (staff_id, campus_id)
  SELECT id, v_wenshan FROM public.staff
   WHERE org_id = v_org AND user_id = '40000000-0000-0000-0000-000000000008';

  -- 掃碼機台（#1127）：只有 kiosk 角色、綁文山
  DELETE FROM public.user_roles
   WHERE user_id = '40000000-0000-0000-0000-000000000088' AND role <> 'kiosk';
  INSERT INTO public.user_roles (user_id, role, permissions)
  VALUES ('40000000-0000-0000-0000-000000000088', 'kiosk', '[]'::jsonb)
  ON CONFLICT (user_id, role) DO NOTHING;
  UPDATE public.staff SET display_name = '門口平板', status = 'active'
   WHERE org_id = v_org AND user_id = '40000000-0000-0000-0000-000000000088';
  INSERT INTO public.staff_campuses (staff_id, campus_id)
  SELECT id, v_wenshan FROM public.staff
   WHERE org_id = v_org AND user_id = '40000000-0000-0000-0000-000000000088';

  -- ==========================================================================
  -- 3. 學校與行事曆
  -- ==========================================================================
  INSERT INTO public.schools (org_id, name, short_name, level, is_active)
  VALUES (v_org, '臺北市立景美國民中學', '景美國中', 'junior', true),
         (v_org, '臺北市立木柵國民中學', '木柵國中', 'junior', true),
         (v_org, '臺北市立實踐國民中學', '實踐國中', 'junior', true),
         (v_org, '臺北市文山區興隆國民小學', '興隆國小', 'elementary', true),
         (v_org, '臺北市文山區萬芳國民小學', '萬芳國小', 'elementary', true),
         (v_org, '臺北市立北政國民中學', '北政國中', 'junior', true),      -- 0 名學生：刪得掉
         (v_org, '臺北市文山區武功國民小學', '武功國小', 'elementary', false);

  INSERT INTO public.school_calendar_events (org_id, school_id, kind, start_date, end_date, note)
  SELECT v_org, sc.id, x.kind::public.school_calendar_kind, x.s::date, x.e::date, x.note
    FROM (VALUES
      ('景美國中', 'semester_start', '2026-08-31', '2026-08-31', NULL),
      ('景美國中', 'no_class',       '2026-10-09', '2026-10-09', '國慶連假彈性放假'),
      ('景美國中', 'makeup_day',     '2026-09-26', '2026-09-26', '補 10/9 的課'),
      ('景美國中', 'semester_end',   '2027-01-20', '2027-01-20', NULL),
      ('景美國中', 'winter_break',   '2027-01-21', '2027-02-10', NULL),
      ('景美國中', 'semester_start', '2027-02-11', '2027-02-11', NULL),
      ('景美國中', 'semester_end',   '2027-06-30', '2027-06-30', NULL),
      ('景美國中', 'summer_break',   '2027-07-01', '2027-08-29', NULL),
      ('興隆國小', 'semester_start', '2026-08-31', '2026-08-31', NULL),
      ('興隆國小', 'semester_end',   '2027-01-20', '2027-01-20', NULL),
      ('興隆國小', 'winter_break',   '2027-01-21', '2027-02-10', NULL),
      ('興隆國小', 'semester_start', '2027-02-11', '2027-02-11', NULL),
      ('興隆國小', 'other',          '2027-04-10', '2027-04-10', '校慶運動會（週六）')
    ) AS x(school, kind, s, e, note)
    JOIN public.schools sc ON sc.org_id = v_org AND sc.short_name = x.school;

  -- ==========================================================================
  -- 4. 學生 40 位、35 個家庭
  -- ==========================================================================
  -- 家庭：前 5 戶是展示帳號（kb 頁的人物），其後 23 戶依序拿 seed.sql 剩下的家長帳號，
  -- 最後 7 戶沒有帳號 —— 由 db:demo 用 admin.createUser() 建（帳號只有 28 個）。
  DROP TABLE IF EXISTS _demo_student;
  CREATE TEMP TABLE _demo_student (
    idx int PRIMARY KEY, name text, grade text, school text, fam int, id uuid
  ) ON COMMIT DROP;
  INSERT INTO _demo_student (idx, name, grade, school, fam) VALUES
    ( 1, '陳映彤', 'J1', '景美國中',  1), ( 2, '陳宥安', 'P6', '興隆國小',  1),
    ( 3, '林子晴', 'J3', '木柵國中',  2), ( 4, '林柏宇', 'J1', '木柵國中',  2),
    ( 5, '張宇軒', 'J2', '景美國中',  3), ( 6, '張語晨', 'P6', '興隆國小',  3),
    ( 7, '張允澤', 'P5', '興隆國小',  3), ( 8, '黃冠廷', 'J2', '實踐國中',  4),
    ( 9, '黃詠晴', 'P5', '萬芳國小',  4), (10, '游千惠', 'J1', '景美國中',  5),
    (11, '王柏翰', 'P5', '興隆國小',  6), (12, '李思妤', 'P5', '萬芳國小',  7),
    (13, '吳承翰', 'P5', '興隆國小',  8), (14, '劉宜蓁', 'P6', '興隆國小',  9),
    (15, '蔡孟儒', 'P6', '萬芳國小', 10), (16, '鄭涵予', 'P6', '興隆國小', 11),
    (17, '謝秉勳', 'P6', '萬芳國小', 12), (18, '許雅雯', 'J1', '景美國中', 13),
    (19, '洪家瑋', 'J1', '實踐國中', 14), (20, '曾郁婷', 'J1', '景美國中', 15),
    (21, '彭立宇', 'J1', '木柵國中', 16), (22, '廖偉誠', 'J2', '景美國中', 17),
    (23, '賴思穎', 'J2', '景美國中', 18), (24, '徐子豪', 'J2', '木柵國中', 19),
    (25, '潘俊傑', 'J2', '實踐國中', 20), (26, '盧安琪', 'J2', '景美國中', 21),
    (27, '范芷寧', 'J2', '木柵國中', 22), (28, '馬士豪', 'J2', '景美國中', 23),
    (29, '唐允中', 'J2', '實踐國中', 24), (30, '石佳穎', 'J3', '景美國中', 25),
    (31, '溫柏勛', 'J3', '木柵國中', 26), (32, '葉宸希', 'J3', '景美國中', 27),
    (33, '董語彤', 'J3', '實踐國中', 28), (34, '鍾昀達', 'J3', '景美國中', 29),
    (35, '阮柏睿', 'J3', '木柵國中', 30), (36, '龔亦萱', 'J3', '景美國中', 31),
    (37, '詹佩君', 'J3', '實踐國中', 32), (38, '章立群', 'J3', '景美國中', 33),
    (39, '顧廷瑋', 'J3', '木柵國中', 34), (40, '夏晨曦', 'J3', '景美國中', 35);

  DROP TABLE IF EXISTS _demo_family;
  CREATE TEMP TABLE _demo_family (
    fam int PRIMARY KEY, email text, parent_name text, relation text, phone text, parent_id uuid
  ) ON COMMIT DROP;
  INSERT INTO _demo_family (fam, email, parent_name, relation) VALUES
    (1, 'parent01@demo.clessia.app', '陳俊宏', '父'),
    (2, 'parent02@demo.clessia.app', '林淑惠', '母'),
    (3, 'parent03@demo.clessia.app', '張建國', '父'),
    (4, 'parent04@demo.clessia.app', '黃美玲', '母'),
    (5, 'teacher0005@demo.clessia.app', '游佩珊', '母');
  INSERT INTO _demo_family (fam, email, parent_name, relation)
  SELECT st.fam,
         (ARRAY['parent05','parent06','parent07','parent08','parent09','parent10','parent11',
                'parent12','parent13','parent14','parent15',
                'attendance-parent-01','attendance-parent-02','attendance-parent-03',
                'attendance-parent-04','attendance-parent-05','attendance-parent-06',
                'attendance-parent-07','attendance-parent-08','attendance-parent-09',
                'attendance-parent-10','attendance-parent-11','attendance-parent-12'])[st.fam - 5]
           || '@demo.clessia.app',
         left(st.name, 1) || (ARRAY['國峰','淑娟','志偉','美華','家銘','雅惠','秀琴','建宏','麗娟',
           '文彬','佩玲','正雄','怡如','明哲','惠雯','振宇','玉珍','冠霖','靜怡','承志','碧霞',
           '世豪','宜芳','耀文','素貞','信宏','欣怡','宗憲','曉君','德明'])[st.fam - 5],
         CASE WHEN st.fam % 2 = 0 THEN '母' ELSE '父' END
    FROM _demo_student st WHERE st.fam >= 6;
  UPDATE _demo_family SET email = NULL WHERE fam > 28;  -- 7 戶由 db:demo 建帳號
  UPDATE _demo_family SET phone = '09' || lpad(((fam * 7331 + 1234) * 97 % 100000000)::text, 8, '0');

  -- 固定 id：tools/a6-conformance 用網址直接開學生頁（…-001＝張宇軒）與班級頁（見下），重套也不變
  UPDATE _demo_student st
     SET id = ('61000000-0000-0000-0000-' || lpad((CASE idx WHEN 5 THEN 1 WHEN 1 THEN 5 ELSE idx END)::text, 12, '0'))::uuid;
  INSERT INTO public.students (id, org_id, name, grade, birthday, gender, phone, school_id,
                               emergency_contact_name, emergency_contact_phone, is_active,
                               meal_default, created_at)
  SELECT st.id, v_org, st.name, st.grade::public.grade_level,
         v_today - ((CASE left(st.grade, 1) WHEN 'P' THEN 6 ELSE 12 END
                     + right(st.grade, 1)::int) * 365 + st.idx * 7),
         (ARRAY['male','female','female','male'])[1 + st.idx % 4]::public.student_gender,
         CASE WHEN st.grade LIKE 'J%' THEN '09' || lpad((st.idx * 13713713 % 100000000)::text, 8, '0') END,
         sc.id, f.parent_name, f.phone,
         st.name <> '夏晨曦',                                  -- 停用的學生
         st.name IN ('王柏翰', '張允澤', '黃詠晴', '劉宜蓁'),   -- 訂午餐
         v_term_start - (st.idx * 9)
    FROM _demo_student st
    JOIN _demo_family f ON f.fam = st.fam
    JOIN public.schools sc ON sc.org_id = v_org AND sc.short_name = st.school;

  -- 家長：有帳號的 28 戶建 parents 與關聯；停用 1、封存 1
  INSERT INTO public.parents (org_id, user_id, name, status)
  SELECT v_org, u.id, f.parent_name,
         CASE f.fam WHEN 27 THEN 'inactive' WHEN 28 THEN 'archived' ELSE 'active' END::public.parent_status
    FROM _demo_family f JOIN public.ba_user u ON u.email = f.email;
  UPDATE _demo_family f SET parent_id = p.id
    FROM public.parents p JOIN public.ba_user u ON u.id = p.user_id
   WHERE p.org_id = v_org AND u.email = f.email;
  INSERT INTO public.parent_student_relations (parent_id, student_id, relation, is_primary)
  SELECT f.parent_id, st.id, f.relation, true
    FROM _demo_student st JOIN _demo_family f ON f.fam = st.fam
   WHERE f.parent_id IS NOT NULL;
  -- 游佩珊（teacher0005）兼家長：補 parent 角色
  INSERT INTO public.user_roles (user_id, role, permissions)
  VALUES ('40000000-0000-0000-0000-000000000005', 'parent', '[]'::jsonb)
  ON CONFLICT (user_id, role) DO NOTHING;

  -- 到班卡：八成有卡、一張掛失停用
  INSERT INTO public.checkin_cards (org_id, student_id, code, issued_at, issued_by, revoked_at, revoked_by, revoke_reason)
  SELECT v_org, st.id, 'CK1-' || upper(substr(md5(st.name), 1, 16)),
         (v_term_start - 20)::timestamp AT TIME ZONE 'Asia/Taipei', v_admin,
         CASE WHEN st.idx = 15 THEN now() - interval '3 days' END,
         CASE WHEN st.idx = 15 THEN v_desk END,
         CASE WHEN st.idx = 15 THEN '卡片遺失' END
    FROM _demo_student st WHERE st.idx % 5 <> 0 OR st.idx = 15;

  -- ==========================================================================
  -- 5. 收費範本、收費期間
  -- ==========================================================================
  -- 期制（billing-rules 規則 1）：同期制的期不重疊；會考衝刺制的期跟學期制重疊，示範跨期制互不影響
  INSERT INTO public.billing_calendars (org_id, name, description)
  VALUES (v_org, '國中部學期制', '照學期收，一年三期')
  RETURNING id INTO v_cal_term;
  INSERT INTO public.billing_calendars (org_id, name, description)
  VALUES (v_org, '會考衝刺制', '會考前的衝刺檔期，跟學期不同步')
  RETURNING id INTO v_cal_exam;

  INSERT INTO public.fee_templates (org_id, name, billing_mode, amount, is_active, calendar_id, session_count) VALUES
    (v_org, '國中月繳',         'monthly',      4800,  true,  NULL,       NULL),
    (v_org, '國一月繳',         'monthly',      4200,  true,  NULL,       NULL),
    (v_org, '國小月繳',         'monthly',      3600,  true,  NULL,       NULL),
    (v_org, '國二英文期繳',     'period',       18000, true,  v_cal_term, NULL),
    (v_org, '國三英文期繳',     'period',       19500, true,  v_cal_term, NULL),
    (v_org, '國三會考衝刺期繳', 'period',       15000, true,  v_cal_exam, NULL),
    (v_org, '國三數學 12 堂',   'session_pack', 6000,  true,  NULL,       12),
    (v_org, '舊版國中月繳',     'monthly',      4500,  false, NULL,       NULL);

  INSERT INTO public.billing_periods (org_id, calendar_id, name, start_date, end_date)
  -- 期名（#2924 A11）：同年「2027 年 1–5 月期」；跨年兩端都寫年「2026 年 9 月–2027 年 1 月期」
  -- （「2026 年 9–1 月期」讀起來像同一年 9 月到 1 月）
  VALUES (v_org, v_cal_term,
          CASE WHEN to_char(v_term_start, 'YYYY') = to_char(v_term_end, 'YYYY')
               THEN to_char(v_term_start, 'YYYY') || ' 年 ' || to_char(v_term_start, 'FMMM') || '–'
                    || to_char(v_term_end, 'FMMM') || ' 月期'
               ELSE to_char(v_term_start, 'YYYY') || ' 年 ' || to_char(v_term_start, 'FMMM') || ' 月–'
                    || to_char(v_term_end, 'YYYY') || ' 年 ' || to_char(v_term_end, 'FMMM') || ' 月期' END,
          v_term_start, v_term_end)
  RETURNING id INTO v_period_now;
  INSERT INTO public.billing_periods (org_id, calendar_id, name, start_date, end_date)
  SELECT v_org, v_cal_term,
         CASE WHEN to_char(s0, 'YYYY') = to_char(s0 + 111, 'YYYY')
              THEN to_char(s0, 'YYYY') || ' 年 ' || to_char(s0, 'FMMM') || '–' || to_char(s0 + 111, 'FMMM') || ' 月期'
              ELSE to_char(s0, 'YYYY') || ' 年 ' || to_char(s0, 'FMMM') || ' 月–'
                   || to_char(s0 + 111, 'YYYY') || ' 年 ' || to_char(s0 + 111, 'FMMM') || ' 月期' END,
         s0, s0 + 111
    FROM (VALUES (v_term_end + 1), (v_term_end + 113)) AS x(s0);
  -- 會考衝刺制：一期，跟學期制的下一期重疊（不同期制可以重疊）
  INSERT INTO public.billing_periods (org_id, calendar_id, name, start_date, end_date)
  VALUES (v_org, v_cal_exam, '會考衝刺 ' || to_char(v_term_end + 30, 'YYYY'), v_term_end + 30, v_term_end + 150);

  -- ==========================================================================
  -- 6. 課程、班級、時段
  -- ==========================================================================
  -- anchor:start —— 今天 5 堂的基準時刻：取整到 :00／:30，夾在 15:00–18:00
  -- （−2h 開第一堂、+2h 開最後一堂，每堂 90 分 → 全部落在營業窗 13:00–21:30）。
  -- 早上套用時基準是 15:00，五堂全在下午、都還沒開始 —— 那就是補習班早上的樣子（計畫席 12-02）。
  -- 契約測試 demo-data-anchor 讀這一行、代固定時刻驗；改寫法要保持單行。
  v_anchor := least(greatest(date_trunc('hour', v_now_local) + CASE WHEN extract(minute FROM v_now_local) >= 30 THEN interval '30 minutes' ELSE interval '0' END, v_now_local::date + time '15:00'), v_now_local::date + time '18:00');
  -- anchor:end

  DROP TABLE IF EXISTS _demo_class;
  CREATE TEMP TABLE _demo_class (
    idx int PRIMARY KEY, name text, course text, subj text, grades text[], campus text,
    teacher int, room text, fee int, mode text, contact_book bool, id uuid
  ) ON COMMIT DROP;
  INSERT INTO _demo_class VALUES
    ( 1, '國三數學 A 班',     '國中數學',     '數學', '{J3}', '文山', 1, 'A 教室', 6000,  'session_pack', true,  NULL),
    ( 2, '國二英文 B 班',     '國中英文',     '英文', '{J2}', '文山', 2, 'B 教室', 18000, 'period',       false, NULL),
    ( 3, '國三國文 A 班',     '國中國文',     '國文', '{J3}', '景美', 3, 'A 教室', 4800,  'monthly',      false, NULL),
    ( 4, '國二自然 A 班',     '國中自然',     '自然', '{J2}', '文山', 4, 'A 教室', 4800,  'monthly',      false, NULL),
    ( 5, '國小六年級數學班',  '國小數學',     '數學', '{P6}', '景美', 5, 'B 教室', 3600,  'monthly',      false, NULL),
    ( 6, '國小五年級英文班',  '國小英文',     '英文', '{P5}', '景美', 6, '小教室', 3600,  'monthly',      false, NULL),
    ( 7, '國三數學 B 班',     '國中數學',     '數學', '{J3}', '景美', 5, 'B 教室', 4800,  'monthly',      false, NULL),
    ( 8, '國一數學 A 班',     '國中數學',     '數學', '{J1}', '文山', 1, 'A 教室', 4200,  'monthly',      false, NULL),
    ( 9, '國三英文 A 班',     '國中英文',     '英文', '{J3}', '文山', 6, 'B 教室', 4800,  'monthly',      false, NULL),
    (10, '國一英文 A 班',     '國中英文',     '英文', '{J1}', '文山', 2, 'B 教室', 4200,  'monthly',      false, NULL),
    (11, '國二數學 A 班',     '國中數學',     '數學', '{J2}', '文山', 1, 'A 教室', 4800,  'monthly',      false, NULL),
    (12, '國三自然 B 班',     '國中自然',     '自然', '{J3}', '景美', 4, 'A 教室', 4800,  'monthly',      false, NULL),
    (13, '國小六年級英文班',  '國小英文',     '英文', '{P6}', '景美', 6, '小教室', 3600,  'monthly',      true,  NULL),
    (14, '國中會考衝刺班',    '國中數學',     '數學', '{J3}', '文山', 5, 'A 教室', 5200,  'monthly',      false, NULL);

  INSERT INTO public.courses (org_id, campus_id, name, description, subject_id, grade_levels, is_active)
  SELECT DISTINCT ON (c.campus, c.course) v_org,
         CASE c.campus WHEN '文山' THEN v_wenshan ELSE v_jingmei END, c.course,
         CASE c.course
           WHEN '國中數學' THEN '國一至國三數學，從代數、幾何到會考題型；每週一堂 90 分鐘，隨堂小考、錯題訂正。'
           WHEN '國中英文' THEN '國一至國三英文，文法、閱讀與聽力並重；每週一堂 90 分鐘，單字每週抽考。'
           WHEN '國中國文' THEN '國一至國三國文，字詞、閱讀理解與作文；每週一堂 90 分鐘，每兩週一篇作文批改。'
           WHEN '國中自然' THEN '國一至國三自然，理化與生物觀念整理加實驗題；每週一堂 90 分鐘，段考前加強複習。'
           WHEN '國小數學' THEN '國小五、六年級數學，銜接國中的分數、比例與應用題；每週一堂 90 分鐘。'
           ELSE '國小五、六年級英文，自然發音、常用字彙與簡單會話；每週一堂 90 分鐘，以遊戲帶動開口。'
         END,
         sj.id,
         CASE WHEN c.course LIKE '國小%' THEN ARRAY['P5','P6'] ELSE ARRAY['J1','J2','J3'] END,
         true
    FROM _demo_class c JOIN public.subjects sj ON sj.org_id = v_org AND sj.name = c.subj;

  FOR r IN SELECT * FROM _demo_class ORDER BY idx LOOP
    -- 固定 id：…-001＝國三數學 A 班（tools/a6-conformance 的班級頁網址）
    INSERT INTO public.classes (id, org_id, campus_id, course_id, name, max_students, grade_levels,
                                is_active, start_date, end_date, uses_contact_book,
                                leave_deducts_session, default_fee_template_id)
    SELECT ('62000000-0000-0000-0000-' || lpad(r.idx::text, 12, '0'))::uuid, v_org, co.campus_id, co.id, r.name,
           CASE WHEN r.idx IN (1, 5) THEN 6 ELSE 20 END,   -- 額滿 2 班：國三數學 A、國小六年級數學班（#2699）
           r.grades, true,
           CASE WHEN r.idx = 14 THEN v_term_start - 120 ELSE v_term_start END,
           CASE WHEN r.idx = 14 THEN v_today - 14 ELSE v_term_end END,   -- 會考衝刺班已歸檔
           r.contact_book, r.idx = 1,
           (SELECT id FROM public.fee_templates WHERE org_id = v_org AND name =
              CASE r.mode WHEN 'session_pack' THEN '國三數學 12 堂' WHEN 'period' THEN '國二英文期繳'
                ELSE CASE r.fee WHEN 4200 THEN '國一月繳' WHEN 3600 THEN '國小月繳' ELSE '國中月繳' END END)
      FROM public.courses co
     WHERE co.org_id = v_org AND co.name = r.course
       AND co.campus_id = CASE r.campus WHEN '文山' THEN v_wenshan ELSE v_jingmei END
    RETURNING id INTO v_id;
    UPDATE _demo_class SET id = v_id WHERE idx = r.idx;
    v_cls := array_append(v_cls, v_id);
  END LOOP;

  -- 時段：off＝相對今天的星期（0＝今天）。今天固定 5 班，其他天各 2 班左右；
  -- 今天那 5 班的時刻由 anchor 推（min＝相對 anchor 的分鐘），其餘寫死。會考衝刺班已歸檔、沒有課堂。
  DROP TABLE IF EXISTS _demo_slot;
  CREATE TEMP TABLE _demo_slot (cls int, off int, rel_min int, st time) ON COMMIT DROP;
  INSERT INTO _demo_slot VALUES
    (13, 0, -120, NULL), (12, 0, -120, NULL), (1, 0, -60, NULL), (2, 0, 60, NULL), (3, 0, 120, NULL),
    (4, 1, NULL, '19:00'), (9, 1, NULL, '17:00'),
    (5, 2, NULL, '15:00'), (11, 2, NULL, '19:00'),
    (6, 3, NULL, '15:00'), (3, 3, NULL, '19:00'),
    (7, 4, NULL, '17:00'), (12, 4, NULL, '19:00'),
    (8, 5, NULL, '15:30'), (9, 5, NULL, '19:00'),
    (10, 6, NULL, '17:00'), (6, 6, NULL, '19:00');
  UPDATE _demo_slot SET st = (v_anchor + make_interval(mins => rel_min))::time WHERE rel_min IS NOT NULL;

  FOR r IN
    SELECT sl.*, c.id AS class_id, c.teacher, c.room, c.campus, c.name AS class_name,
           1 + (v_dow - 1 + sl.off) % 7 AS weekday
      FROM _demo_slot sl JOIN _demo_class c ON c.idx = sl.cls
  LOOP
    SELECT id INTO v_room FROM public.classrooms
     WHERE campus_id = CASE r.campus WHEN '文山' THEN v_wenshan ELSE v_jingmei END AND name = r.room;
    INSERT INTO public.schedules (class_id, weekday, start_time, end_time, teacher_id, classroom_id, effective_from)
    VALUES (r.class_id, r.weekday, r.st, r.st + interval '90 minutes', v_t[r.teacher], v_room, v_term_start)
    RETURNING id INTO v_sched;

    v_d := v_term_start + ((r.weekday - extract(isodow FROM v_term_start)::int + 7) % 7);
    WHILE v_d <= v_term_end LOOP
      INSERT INTO public.sessions (org_id, class_id, schedule_id, session_date, start_time, end_time,
                                   teacher_id, status, assignment_status, created_by)
      VALUES (v_org, r.class_id, v_sched, v_d, r.st, r.st + interval '90 minutes', v_t[r.teacher],
              CASE WHEN v_d < v_today THEN 'completed' ELSE 'scheduled' END, 'assigned', v_admin);
      v_d := v_d + 7;
    END LOOP;
  END LOOP;

  -- 國二英文 B 班的下一班（#3564）：下期開課、還沒有人報名，家長續課頁才列得出「升級」
  INSERT INTO public.classes (id, org_id, campus_id, course_id, name, max_students, grade_levels, is_active,
                              start_date, end_date, default_fee_template_id)
  SELECT '62000000-0000-0000-0000-000000000015', v_org, cl.campus_id, cl.course_id, '國三英文 B 班', 20,
         ARRAY['J3'], true, v_term_end + 1, v_term_end + 112,
         (SELECT id FROM public.fee_templates WHERE org_id = v_org AND name = '國三英文期繳')
    FROM public.classes cl WHERE cl.id = v_cls[2]
  RETURNING id INTO v_id;
  UPDATE public.classes SET next_class_id = v_id WHERE id = v_cls[2];
  INSERT INTO public.schedules (class_id, weekday, start_time, end_time, teacher_id, classroom_id, effective_from)
  SELECT v_id, v_dow, '19:00', '20:30', v_t[2], cr.id, v_term_end + 1
    FROM public.classrooms cr WHERE cr.campus_id = v_wenshan AND cr.name = 'B 教室'
  RETURNING id INTO v_sched;
  INSERT INTO public.sessions (org_id, class_id, schedule_id, session_date, start_time, end_time,
                               teacher_id, status, assignment_status, created_by)
  SELECT v_org, v_id, v_sched, d::date, '19:00', '20:30', v_t[2], 'scheduled', 'assigned', v_admin
    FROM generate_series(v_term_end + 1, v_term_end + 112, interval '1 day') d
   WHERE extract(isodow FROM d) = v_dow;

  -- ==========================================================================
  -- 7. 報名
  -- ==========================================================================
  -- 依年級：P5→6；P6→5、13；J1→8、10；J2→2、11（前 6 位加 4）；J3→數學 A(1)／B(7) 各半、
  -- 英文 9（前 8 位）、國文 3（後 6 位）、自然 12（隔一位）
  DROP TABLE IF EXISTS _demo_enr;
  CREATE TEMP TABLE _demo_enr (sidx int, cls int, status text, eff date, eff_to date) ON COMMIT DROP;
  INSERT INTO _demo_enr (sidx, cls)
  SELECT st.idx, c.cls FROM (SELECT *, row_number() OVER (PARTITION BY grade ORDER BY idx) AS n FROM _demo_student) st
  CROSS JOIN LATERAL (
    SELECT unnest(CASE st.grade
      WHEN 'P5' THEN ARRAY[6]
      WHEN 'P6' THEN ARRAY[5, 13]
      WHEN 'J1' THEN ARRAY[8, 10]
      WHEN 'J2' THEN ARRAY[2, 11] || CASE WHEN st.n <= 6 THEN ARRAY[4] ELSE ARRAY[]::int[] END
      ELSE ARRAY[CASE WHEN st.n <= 6 THEN 1 ELSE 7 END]
           || CASE WHEN st.n <= 8 THEN ARRAY[9] ELSE ARRAY[]::int[] END
           || CASE WHEN st.n >= 8 THEN ARRAY[3] ELSE ARRAY[]::int[] END
           || CASE WHEN st.n % 2 = 1 THEN ARRAY[12] ELSE ARRAY[]::int[] END
    END) AS cls
  ) c;
  UPDATE _demo_enr SET status = 'active', eff = v_term_start;
  -- 張宇軒（J2，第 1 位）要在國二自然 A 班「待繳費」；張家以外的展示狀態：
  UPDATE _demo_enr SET status = 'pending_payment', eff = v_today + 7 WHERE sidx = 5 AND cls = 4;
  UPDATE _demo_enr SET status = 'suspended' WHERE sidx = 28 AND cls = 2;                   -- 馬士豪 暫停
  UPDATE _demo_enr SET status = 'withdrawal', eff_to = v_today - 14 WHERE sidx = 29 AND cls = 11; -- 唐允中 退班
  UPDATE _demo_enr SET status = 'withdrawal', eff_to = v_today - 30 WHERE sidx = 40;        -- 夏晨曦 停用
  INSERT INTO _demo_enr VALUES
    (26, 4,  'void',            v_term_start, NULL),   -- 盧安琪 建錯作廢
    (37, 12, 'pending_payment', v_today + 3,  NULL),   -- 詹佩君 待繳費（重複列已在上面，改成另一班）
    (21, 10, 'active',          v_month,      NULL),   -- 彭立宇 本月新報、還沒開單
    (27, 4,  'active',          v_month,      NULL);   -- 范芷寧 本月新報、還沒開單
  DELETE FROM _demo_enr a USING _demo_enr b
   WHERE a.sidx = b.sidx AND a.cls = b.cls AND a.ctid < b.ctid;  -- 上面 INSERT 跟規則重疊的取後者
  UPDATE _demo_enr SET status = 'pending_payment', eff = v_today + 3 WHERE sidx = 37 AND cls = 12;

  INSERT INTO public.enrollments (org_id, class_id, student_id, status, effective_from, effective_to,
                                  billing_mode, fee_template_id, agreed_amount, created_by,
                                  status_changed_at, status_reason)
  SELECT v_org, c.id, st.id, e.status::public.enrollment_status, e.eff, e.eff_to,
         c.mode::public.billing_mode, cl.default_fee_template_id, c.fee, v_desk,
         CASE e.status WHEN 'suspended' THEN v_today - 20 WHEN 'withdrawal' THEN e.eff_to
                       WHEN 'void' THEN v_term_start + 2 END,
         CASE e.status WHEN 'suspended' THEN '段考前暫停一個月' WHEN 'withdrawal' THEN
                         CASE WHEN st.name = '夏晨曦' THEN '搬家轉學' ELSE '時間跟學校社團衝突' END
                       WHEN 'void' THEN '建錯班，已改報國二數學 A 班' END
    FROM _demo_enr e
    JOIN _demo_student st ON st.idx = e.sidx
    JOIN _demo_class c ON c.idx = e.cls
    JOIN public.classes cl ON cl.id = c.id;

  -- 同名同姓驗收（#3762，計畫席 01-01）：兩組、固定 id。放在報名之後，帳單、出勤照上面的一般規則跟著產生。
  -- A 組同名不同校、不同分校：陳品睿（國三 · 景美國中，景美國三國文 A 班）／陳品睿（國一 · 實踐國中，文山國一數學 A 班）
  -- B 組同名同校同年級、都沒生日：周子芸 ×2（國二 · 景美國中），家長王國峰／吳志偉；一位在國二數學 A 班、一位沒報名
  -- 沒寫緊急聯絡電話：db:demo 只替有電話、沒有主要家長的學生建家長帳號，這四位不會被它碰到
  INSERT INTO public.students (id, org_id, name, grade, birthday, gender, school_id, is_active, created_at)
  SELECT x.id::uuid, v_org, x.name, x.grade::public.grade_level, x.birthday,
         x.gender::public.student_gender, sc.id, true, v_term_start - 5
    FROM (VALUES
      ('61000000-0000-0000-0000-000000000041', '陳品睿', 'J3', '景美國中', v_today - 15 * 365, 'male'),
      ('61000000-0000-0000-0000-000000000042', '陳品睿', 'J1', '實踐國中', v_today - 13 * 365, 'male'),
      ('61000000-0000-0000-0000-000000000043', '周子芸', 'J2', '景美國中', NULL::date,         'female'),
      ('61000000-0000-0000-0000-000000000044', '周子芸', 'J2', '景美國中', NULL::date,         'female')
    ) AS x(id, name, grade, school, birthday, gender)
    JOIN public.schools sc ON sc.org_id = v_org AND sc.short_name = x.school;
  INSERT INTO public.parent_student_relations (parent_id, student_id, relation, is_primary)
  SELECT f.parent_id, x.id::uuid, f.relation, true
    FROM (VALUES (6, '61000000-0000-0000-0000-000000000043'),
                 (8, '61000000-0000-0000-0000-000000000044')) AS x(fam, id)
    JOIN _demo_family f ON f.fam = x.fam
   WHERE f.parent_id IS NOT NULL;
  INSERT INTO public.enrollments (org_id, class_id, student_id, status, effective_from,
                                  billing_mode, fee_template_id, agreed_amount, created_by)
  SELECT v_org, c.id, x.id::uuid, 'active', v_term_start,
         c.mode::public.billing_mode, cl.default_fee_template_id, c.fee, v_desk
    FROM (VALUES ('61000000-0000-0000-0000-000000000041', 3),
                 ('61000000-0000-0000-0000-000000000042', 8),
                 ('61000000-0000-0000-0000-000000000043', 11)) AS x(id, cls)
    JOIN _demo_class c ON c.idx = x.cls
    JOIN public.classes cl ON cl.id = c.id;

  -- 堂數包：國三數學 A 班 12 堂為主，一位買 20 堂、一位只剩 0 堂
  INSERT INTO public.session_packs (org_id, enrollment_id, purchased_count, purchased_at, note, created_by)
  SELECT v_org, en.id,
         CASE row_number() OVER (ORDER BY st.name) WHEN 1 THEN 20 WHEN 2 THEN 10 ELSE 12 END,
         v_term_start, '學期初購買', v_desk
    FROM public.enrollments en JOIN public.students st ON st.id = en.student_id
   WHERE en.class_id = v_cls[1] AND en.status = 'active';

  -- ==========================================================================
  -- 8. 課務異動（今天：代課、停課＋補課；歷史與未來各一）
  -- ==========================================================================
  -- 今天國三數學 A 班：周雅琳 → 游佩珊 代課
  SELECT id INTO v_id FROM public.sessions WHERE class_id = v_cls[1] AND session_date = v_today;
  UPDATE public.sessions SET teacher_id = v_t[5] WHERE id = v_id;
  INSERT INTO public.schedule_changes (org_id, session_id, change_type, substitute_teacher_id, reason,
                                       created_by_name, original_teacher_id, original_teacher_name, created_at)
  VALUES (v_org, v_id, 'substitute', v_t[5], '周老師帶學生參加校外競賽', '王怡君', v_t[1], '周雅琳',
          now() - interval '1 day');
  -- 上週國二自然 A 班也代過一次
  SELECT id INTO v_id FROM public.sessions WHERE class_id = v_cls[4] AND session_date BETWEEN v_today - 13 AND v_today - 7;
  UPDATE public.sessions SET teacher_id = v_t[5] WHERE id = v_id;
  INSERT INTO public.schedule_changes (org_id, session_id, change_type, substitute_teacher_id, reason,
                                       created_by_name, original_teacher_id, original_teacher_name, created_at)
  VALUES (v_org, v_id, 'substitute', v_t[5], '蕭老師請病假', '王怡君', v_t[4], '蕭立恆', now() - interval '10 days');

  -- 停課＋補課：今天國三國文 A 班停，補在 +5 天；三週前國小五年級英文班颱風停課、已補
  FOR r IN SELECT * FROM (VALUES (3, 0, 5, '何老師臨時有事', 0),
                                 (2, 1, 3, '老師參加研習', 1),      -- 張宇軒的班：本週／下週看得到停課＋補課（#2699）
                                 (6, -21, 2, '颱風停課', 22),
                                 (9, -35, NULL, '教室冷氣維修', 37)) AS x(cls, from_d, mk, reason, ago) LOOP
    SELECT id INTO v_id FROM public.sessions
     WHERE class_id = v_cls[r.cls] AND session_date BETWEEN v_today + r.from_d AND v_today + r.from_d + 6
     ORDER BY session_date LIMIT 1;
    UPDATE public.sessions SET status = 'cancelled' WHERE id = v_id;
    INSERT INTO public.schedule_changes (org_id, session_id, change_type, reason, created_by_name,
                                         original_session_date, created_at)
    SELECT v_org, v_id, 'cancellation', r.reason, '王怡君', session_date,
           now() - make_interval(days => r.ago, hours => 3)
      FROM public.sessions WHERE id = v_id;
    IF r.mk IS NOT NULL THEN
      INSERT INTO public.sessions (org_id, class_id, session_date, start_time, end_time, teacher_id,
                                   status, assignment_status, created_by, makeup_for_session_id)
      SELECT v_org, class_id, session_date + r.mk, start_time, end_time, teacher_id,
             CASE WHEN session_date + r.mk < v_today THEN 'completed' ELSE 'scheduled' END,
             'assigned', v_admin, id
        FROM public.sessions WHERE id = v_id
      RETURNING id INTO v_id2;
      INSERT INTO public.schedule_changes (org_id, session_id, change_type, reason, created_by_name, created_at)
      VALUES (v_org, v_id2, 'makeup', '停課補課', '王怡君', now() - make_interval(days => r.ago, hours => 2));
    END IF;
  END LOOP;

  -- 調課（下週國三數學 B 班延一天）、改時間（國一英文 A 班 17:00→18:00）、
  -- 停課又取消停課（國二數學 A 班）、加開一堂（國三英文 A 班段考衝刺）
  SELECT id INTO v_id FROM public.sessions WHERE class_id = v_cls[7] AND session_date BETWEEN v_today + 7 AND v_today + 13;
  INSERT INTO public.schedule_changes (org_id, session_id, change_type, original_session_date, original_start_time,
         original_end_time, new_session_date, new_start_time, new_end_time, reason, created_by_name, created_at)
  SELECT v_org, id, 'reschedule', session_date, start_time, end_time, session_date + 1, start_time, end_time,
         '配合學校段考調整', '王怡君', now() - interval '2 days' FROM public.sessions WHERE id = v_id;
  UPDATE public.sessions SET session_date = session_date + 1 WHERE id = v_id;

  SELECT id INTO v_id FROM public.sessions WHERE class_id = v_cls[10] AND session_date BETWEEN v_today + 14 AND v_today + 20;
  INSERT INTO public.schedule_changes (org_id, session_id, change_type, original_session_date, original_start_time,
         original_end_time, new_start_time, new_end_time, reason, created_by_name, operation_source, created_at)
  SELECT v_org, id, 'time_change', session_date, start_time, end_time, time '18:00', time '19:30',
         '學校第八節輔導課，延後一小時', '王怡君', 'batch', now() - interval '3 days' FROM public.sessions WHERE id = v_id;
  UPDATE public.sessions SET start_time = '18:00', end_time = '19:30' WHERE id = v_id;

  SELECT id INTO v_id FROM public.sessions WHERE class_id = v_cls[11] AND session_date BETWEEN v_today + 7 AND v_today + 13;
  INSERT INTO public.schedule_changes (org_id, session_id, change_type, reason, created_by_name, original_session_date, created_at)
  SELECT v_org, id, 'cancellation', '原以為颱風假', '王怡君', session_date, now() - interval '5 days'
    FROM public.sessions WHERE id = v_id;
  INSERT INTO public.schedule_changes (org_id, session_id, change_type, reason, created_by_name, created_at)
  VALUES (v_org, v_id, 'uncancel', '颱風轉向，照常上課', '王怡君', now() - interval '4 days');

  INSERT INTO public.sessions (org_id, class_id, session_date, start_time, end_time, teacher_id,
                               status, assignment_status, created_by)
  VALUES (v_org, v_cls[9], v_today + 9, '13:30', '15:00', v_t[6], 'scheduled', 'assigned', v_admin)
  RETURNING id INTO v_id;
  INSERT INTO public.schedule_changes (org_id, session_id, change_type, reason, created_by_name, created_at)
  VALUES (v_org, v_id, 'creation', '段考前加開一堂總複習', '王怡君', now() - interval '1 day');

  -- ==========================================================================
  -- 9. 請假（今天 2、未來 2、跨日 1、連三週 1、過去 8）
  -- ==========================================================================
  DROP TABLE IF EXISTS _demo_leave;
  CREATE TEMP TABLE _demo_leave (sidx int, s date, e date, reason text, by_admin bool, ago_h int) ON COMMIT DROP;
  INSERT INTO _demo_leave VALUES
    ( 6, v_today,      v_today,      '發燒，在家休息',       false, 9),    -- 張語晨（今天國小六年級英文班）
    (22, v_today,      v_today,      '學校校隊集訓',         true,  5),    -- 廖偉誠（今天國二英文 B 班，櫃台代送）
    (24, v_today + 2,  v_today + 4,  '家族旅遊',             false, 30),
    (32, v_today + 6,  v_today + 6,  '看牙醫',               false, 20),
    (33, v_today - 1,  v_today + 2,  '流感，醫生建議休息',   false, 26);
  -- 賴思穎：國二英文 B 班連三週請假（連假提醒）
  INSERT INTO _demo_leave
  SELECT 23, se.session_date, se.session_date, '腳受傷復健', false, (v_today - se.session_date) * 24 + 20
    FROM public.sessions se
   WHERE se.class_id = v_cls[2] AND se.session_date BETWEEN v_today - 27 AND v_today - 7;
  -- 過去零星的請假
  INSERT INTO _demo_leave
  SELECT x.sidx, se.session_date, se.session_date, x.reason, x.sidx % 3 = 0,
         (v_today - se.session_date) * 24 + 30
    FROM (VALUES (2, 13, 3, '家中有事'), (11, 6, 5, '感冒'), (19, 8, 2, '參加校內比賽'),
                 (30, 1, 4, '看牙醫'), (35, 7, 6, '身體不適'), (8, 11, 3, '家族聚會'),
                 (18, 10, 5, '學校活動'), (31, 9, 2, '頭痛')) AS x(sidx, cls, wk, reason)
    JOIN public.sessions se ON se.class_id = v_cls[x.cls]
     AND se.session_date BETWEEN v_today - x.wk * 7 AND v_today - x.wk * 7 + 6
     AND se.status <> 'cancelled';

  INSERT INTO public.leave_requests (org_id, student_id, start_date, end_date, reason, submitted_by,
                                     submitted_by_role, created_at)
  SELECT v_org, st.id, l.s, l.e, l.reason,
         CASE WHEN l.by_admin THEN v_desk ELSE coalesce(u.id, v_desk) END,
         CASE WHEN l.by_admin OR u.id IS NULL THEN 'admin' ELSE 'parent' END,
         now() - make_interval(hours => l.ago_h)
    FROM _demo_leave l
    JOIN _demo_student st ON st.idx = l.sidx
    JOIN _demo_family f ON f.fam = st.fam
    LEFT JOIN public.ba_user u ON u.email = f.email;

  -- ==========================================================================
  -- 10. 點名事件與出勤
  -- ==========================================================================
  -- 今天以前與今天的每堂（停課除外）都有 event；過去的與今天第一堂（國小六年級英文班）已點名，
  -- 國三自然 B 班已上完但老師沒點名（待處理）。出勤的 on_leave 只來自上面的請假單（#916）。
  FOR r IN
    SELECT se.id, se.session_date, se.start_time, se.end_time, se.class_id, cl.campus_id, cl.name
      FROM public.sessions se JOIN public.classes cl ON cl.id = se.class_id
     WHERE se.org_id = v_org AND se.session_date <= v_today AND se.status <> 'cancelled'
  LOOP
    INSERT INTO public.events (org_id, event_type, title, campus_id, event_date, start_time, end_time, attendance_taken_at)
    VALUES (v_org, 'session', r.name, r.campus_id, r.session_date, r.start_time, r.end_time,
            CASE WHEN r.session_date < v_today OR r.class_id = v_cls[13]
                 THEN (r.session_date + r.end_time - interval '5 minutes') AT TIME ZONE 'Asia/Taipei' END)
    RETURNING id INTO v_id;
    UPDATE public.sessions SET event_id = v_id WHERE id = r.id;

    CONTINUE WHEN r.session_date = v_today AND r.class_id <> v_cls[13];
    v_k := 0;
    FOR s IN
      SELECT en.student_id FROM public.enrollments en JOIN public.students x ON x.id = en.student_id
       WHERE en.class_id = r.class_id AND en.status IN ('active', 'suspended', 'withdrawal')
         AND en.effective_from <= r.session_date
         AND (en.effective_to IS NULL OR en.effective_to >= r.session_date)
         AND NOT (en.status = 'suspended' AND r.session_date >= v_today - 20)
       ORDER BY x.name
    LOOP
      v_k := v_k + 1;
      INSERT INTO public.attendance_records (org_id, event_id, student_id, status, recorded_by, recorded_by_role, created_at)
      VALUES (v_org, v_id, s.student_id,
              CASE WHEN EXISTS (SELECT 1 FROM public.leave_requests lr
                                 WHERE lr.student_id = s.student_id AND r.session_date BETWEEN lr.start_date AND lr.end_date)
                     THEN 'on_leave'
                   WHEN (v_k * 7 + extract(doy FROM r.session_date)::int) % 17 = 0
                     OR (r.class_id = v_cls[13] AND r.session_date = v_today AND v_k = 1) THEN 'absent'
                   ELSE 'present' END::public.attendance_status,
              v_admin, 'teacher', (r.session_date + r.end_time) AT TIME ZONE 'Asia/Taipei');
    END LOOP;
  END LOOP;

  -- 綁課堂的請假（leave_request_sessions）：每張單綁它期間內該生的課
  INSERT INTO public.leave_request_sessions (leave_request_id, session_id, org_id)
  SELECT DISTINCT lr.id, se.id, v_org
    FROM public.leave_requests lr
    JOIN public.enrollments en ON en.student_id = lr.student_id AND en.status = 'active'
    JOIN public.sessions se ON se.class_id = en.class_id AND se.session_date BETWEEN lr.start_date AND lr.end_date
   WHERE lr.org_id = v_org AND se.status <> 'cancelled';

  -- ==========================================================================
  -- 11. 聯絡簿（國三數學 A 班、國小六年級英文班）與教務日誌
  -- ==========================================================================
  -- 過去全寫完；今天國小六年級英文班寫完，國三數學 A 班（上課中）欠 2 則
  INSERT INTO public.contact_book_entries (org_id, student_id, entry_date, content, last_edited_by,
                                           signed_by, signed_at, created_at)
  SELECT v_org, ar.student_id, ev.event_date,
         (ARRAY['今天複習上週進度，小考表現穩定，回家請完成講義第 3 頁。',
                '上課專心，練習題全對，繼續保持！',
                '今天比較累，作業錯了幾題，已在課堂訂正。',
                '單字抽考 18/20，回家再念一次錯的兩個字。',
                '進度：新單元第一節。作業：習作 P.12–13。'])[1 + abs(hashtext(st.name || ev.event_date)) % 5],
         v_admin,
         CASE WHEN ev.event_date < v_today - 1 THEN u.id END,
         CASE WHEN ev.event_date < v_today - 1 THEN (ev.event_date + time '21:30') AT TIME ZONE 'Asia/Taipei' END,
         (ev.event_date + ev.end_time) AT TIME ZONE 'Asia/Taipei'
    FROM public.attendance_records ar
    JOIN public.events ev ON ev.id = ar.event_id
    JOIN public.sessions se ON se.event_id = ev.id
    JOIN _demo_student st ON st.id = ar.student_id
    JOIN _demo_family f ON f.fam = st.fam
    LEFT JOIN public.ba_user u ON u.email = f.email
   WHERE se.class_id IN (v_cls[1], v_cls[13]) AND ar.status = 'present'
  ON CONFLICT (student_id, entry_date) DO NOTHING;
  INSERT INTO public.contact_book_entries (org_id, student_id, entry_date, content, last_edited_by, created_at)
  SELECT v_org, en.student_id, v_today, '今天由游老師代課，進度照常：二次函數圖形。', v_admin, now() - interval '10 minutes'
    FROM public.enrollments en
   WHERE en.class_id = v_cls[1] AND en.status = 'active'
     AND en.student_id NOT IN (SELECT ar.student_id FROM public.enrollments ar
                                JOIN public.students x ON x.id = ar.student_id
                                WHERE ar.class_id = v_cls[1] AND ar.status = 'active'
                                ORDER BY x.name LIMIT 2)
  ON CONFLICT (student_id, entry_date) DO NOTHING;

  INSERT INTO public.class_logs (org_id, class_id, log_date, teaching_record, homework, last_edited_by, published_at)
  SELECT v_org, se.class_id, se.session_date,
         (ARRAY['講解新單元觀念，搭配例題練習。', '段考範圍總複習，訂正上次小考錯題。',
                '小考＋檢討，補充課本沒有的題型。'])[1 + extract(doy FROM se.session_date)::int % 3],
         (ARRAY['講義對應章節習題。', '錯題本訂正三題。', '預習下一節。'])[1 + extract(doy FROM se.session_date)::int % 3],
         v_admin, (se.session_date + se.end_time) AT TIME ZONE 'Asia/Taipei'
    FROM public.sessions se
   WHERE se.class_id IN (v_cls[2], v_cls[3], v_cls[4], v_cls[7], v_cls[9], v_cls[11])
     AND se.session_date < v_today AND se.status = 'completed'
  ON CONFLICT (class_id, log_date) DO NOTHING;

  -- ==========================================================================
  -- 12. 到班（文山是日到班）：過去有出席的都刷過；今天每三位刷兩位，一位櫃台補登
  -- ==========================================================================
  INSERT INTO public.daily_checkins (org_id, campus_id, student_id, checkin_date, checked_in_at, source)
  SELECT DISTINCT ON (ar.student_id, ev.event_date) v_org, v_wenshan, ar.student_id, ev.event_date,
         (ev.event_date + ev.start_time - interval '12 minutes') AT TIME ZONE 'Asia/Taipei', 'scan'
    FROM public.attendance_records ar JOIN public.events ev ON ev.id = ar.event_id
   WHERE ev.campus_id = v_wenshan AND ar.status = 'present' AND ev.event_date < v_today
   ORDER BY ar.student_id, ev.event_date, ev.start_time
  ON CONFLICT (student_id, checkin_date, campus_id) DO NOTHING;

  v_k := 0;
  FOR s IN
    SELECT DISTINCT en.student_id, st.name FROM public.enrollments en
      JOIN public.students st ON st.id = en.student_id
     WHERE en.class_id IN (v_cls[1], v_cls[2]) AND en.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM public.leave_requests lr WHERE lr.student_id = en.student_id
                        AND v_today BETWEEN lr.start_date AND lr.end_date)
     ORDER BY st.name
  LOOP
    v_k := v_k + 1;
    CONTINUE WHEN v_k % 3 = 0 AND s.name <> '張宇軒';
    INSERT INTO public.daily_checkins (org_id, campus_id, student_id, checkin_date, checked_in_at,
                                       checked_in_by, source)
    -- 到班時間跟著他今天第一堂往前推（#2735 G：原本 now() − N 分，凌晨跑 seed 就是「05:04 到班」配 16:00 的課）；
    -- 但不晚於跑 seed 的當下 —— 早上跑時課還沒開始，寫成「剛剛到」（提早到班），不寫未來時刻。
    -- 今天沒有課的人 least() 拿到的是 now() 那一項；目前這兩班今天都有課，不會走到。
    VALUES (v_org, v_wenshan, s.student_id, v_today,
            least((SELECT (v_today + min(se.start_time)) AT TIME ZONE 'Asia/Taipei'
                     FROM public.sessions se JOIN public.enrollments e2 ON e2.class_id = se.class_id
                    WHERE e2.student_id = s.student_id AND e2.status = 'active'
                      AND se.session_date = v_today AND se.status <> 'cancelled')
                  - make_interval(mins => least(3 + v_k * 3, 25)),
                  now() - make_interval(mins => 2 + v_k)),
            CASE WHEN v_k = 2 THEN v_desk END,
            CASE WHEN v_k = 2 THEN 'manual' ELSE 'scan' END::public.daily_checkin_source)
    ON CONFLICT (student_id, checkin_date, campus_id) DO NOTHING;
  END LOOP;

  -- ==========================================================================
  -- 13. 帳單（月繳每月一張；堂數包與期繳學期初一張；餐費併入當月）
  -- ==========================================================================
  -- 一張帳單只屬於一間分校（#3298）：跨校學生每校各一張。便當算在 _demo_meal_campus 那校（月繳的班優先）。
  DROP TABLE IF EXISTS _demo_meal_campus;
  CREATE TEMP TABLE _demo_meal_campus AS
  SELECT DISTINCT ON (en.student_id) en.student_id, cl.campus_id
    FROM public.enrollments en JOIN public.classes cl ON cl.id = en.class_id
   WHERE en.org_id = v_org
   ORDER BY en.student_id, (en.status = 'active') DESC, (en.billing_mode = 'monthly') DESC, en.id;

  -- 分布：過去的月份繳清；本月八成已繳。例外都點名寫在下面（kb 頁帳單那一列）。
  FOR v_m IN SELECT generate_series(date_trunc('month', v_term_start)::timestamp, v_month::timestamp, interval '1 month')::date LOOP
    FOR s IN
      SELECT st.id AS student_id, st.name, cl.campus_id,
             array_agg(en.id) AS enr, sum(en.agreed_amount) AS amt
        FROM public.enrollments en JOIN public.students st ON st.id = en.student_id
        JOIN public.classes cl ON cl.id = en.class_id
       WHERE en.org_id = v_org AND en.billing_mode = 'monthly' AND en.status IN ('active', 'withdrawal', 'suspended')
         AND en.effective_from <= (v_m + interval '1 month - 1 day')::date
         AND (en.effective_to IS NULL OR en.effective_to >= v_m)
         AND NOT (v_m = v_month AND en.effective_from = v_month)       -- 本月新報的還沒開單
       GROUP BY st.id, st.name, cl.campus_id
    LOOP
      INSERT INTO public.invoices (org_id, campus_id, student_id, issued_at, due_date, note, created_by)
      VALUES (v_org, s.campus_id, s.student_id, greatest(v_m, v_term_start),
              CASE WHEN s.name = '林子晴' AND v_m = (v_month - interval '2 months')::date THEN v_today - 70
                   WHEN v_m = v_month THEN greatest(v_m + 14, v_today + 5)
                   ELSE greatest(v_m, v_term_start) + 14 END,
              NULL, v_desk)
      RETURNING id INTO v_inv;
      IF s.name = '林子晴' AND v_m = (v_month - interval '2 months')::date THEN
        UPDATE public.invoices SET issued_at = v_today - 84 WHERE id = v_inv;
      END IF;
      INSERT INTO public.invoice_items (invoice_id, type, enrollment_id, amount, period_month)
      SELECT v_inv, 'tuition', en.id, en.agreed_amount, v_m
        FROM public.enrollments en WHERE en.id = ANY(s.enr);
      v_amt := s.amt;

      -- 上個月的餐費併進本月帳單
      IF v_m = v_month AND EXISTS (SELECT 1 FROM _demo_meal_campus mc
                                    WHERE mc.student_id = s.student_id AND mc.campus_id = s.campus_id) THEN
        INSERT INTO public.invoice_items (invoice_id, type, amount, period_month, note)
        SELECT v_inv, 'meal', 75 * count(*), (v_month - interval '1 month')::date, NULL
          FROM generate_series((v_month - interval '1 month')::date, v_month - 1, interval '1 day') g(d)
         WHERE extract(isodow FROM g.d) <= 5
           AND EXISTS (SELECT 1 FROM public.students x WHERE x.id = s.student_id AND x.meal_default)
        HAVING count(*) > 0
        RETURNING id, amount INTO v_item, v_paid;
        IF v_item IS NOT NULL THEN v_amt := v_amt + v_paid; END IF;
        v_item := NULL;
      END IF;

      -- 收款：例外名單之外一律繳清
      v_paid := CASE
        WHEN s.name = '林子晴' AND v_m = (v_month - interval '2 months')::date
             AND s.campus_id = v_jingmei THEN 0                                         -- 逾期約 70 天；文山那張已繳
        WHEN s.name = '黃冠廷' AND v_m >= (v_month - interval '1 month')::date THEN 0  -- 欠兩期
        WHEN v_m = v_month AND s.name IN ('王柏翰', '許雅雯', '石佳穎') THEN 0           -- 欠一期（未到期）
        WHEN v_m = v_month AND s.name = '張宇軒' THEN 2000                              -- 部分繳
        ELSE v_amt END;
      IF v_paid > 0 THEN
        INSERT INTO public.payment_records (org_id, invoice_id, kind, amount, method, paid_at, recorded_by, note)
        VALUES (v_org, v_inv, 'payment', v_paid,
                CASE WHEN abs(hashtext(s.name)) % 3 = 0 THEN 'transfer' ELSE 'cash' END::public.payment_method,
                least(greatest(v_m, v_term_start) + 2 + abs(hashtext(s.name || v_m)) % 8, v_today), v_desk,
                CASE WHEN v_paid < v_amt THEN '先繳一部分，月底前補齊' END);
      END IF;
    END LOOP;
  END LOOP;

  -- 退費：唐允中兩週前退國二數學 A 班，本月那一筆退半個月
  SELECT ii.invoice_id INTO v_inv FROM public.invoice_items ii
    JOIN public.enrollments en ON en.id = ii.enrollment_id
    JOIN public.students st ON st.id = en.student_id
   WHERE st.name = '唐允中' AND en.class_id = v_cls[11]
   ORDER BY ii.period_month DESC LIMIT 1;
  -- 退費要配一筆負數調整，帳單才是「已繳清」而不是「部分繳」（invoice-status.ts 的推導）
  INSERT INTO public.invoice_items (invoice_id, type, amount, note)
  SELECT v_inv, 'adjustment', -2400, '退班，退半個月' WHERE v_inv IS NOT NULL;
  INSERT INTO public.payment_records (org_id, invoice_id, kind, amount, method, paid_at, recorded_by, note)
  SELECT v_org, v_inv, 'refund', 2400, 'cash', v_today - 13, v_desk, '退班退費（半個月）' WHERE v_inv IS NOT NULL;

  -- 作廢：鍾昀達上個月開錯金額，作廢後重開（重開的那張在上面迴圈已繳清）
  SELECT id INTO v_id FROM public.students WHERE org_id = v_org AND name = '鍾昀達';
  INSERT INTO public.invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
  VALUES (v_org, (SELECT campus_id FROM _demo_meal_campus WHERE student_id = v_id), v_id, (v_month - interval '1 month')::date, (v_month - interval '1 month')::date + 14, v_desk)
  RETURNING id INTO v_inv;
  INSERT INTO public.invoice_items (invoice_id, type, amount, period_month)
  VALUES (v_inv, 'tuition', 5800, (v_month - interval '1 month')::date);
  UPDATE public.invoices SET voided_at = now() - interval '25 days', voided_by = v_desk,
         void_reason = '金額開錯（多算一班），已重開'
   WHERE id = v_inv;

  -- 堂數包與期繳：學期初一張、已繳
  FOR s IN
    SELECT en.id AS enr, en.student_id, en.billing_mode, en.agreed_amount, sp.id AS pack, sp.purchased_count,
           cl.campus_id
      FROM public.enrollments en JOIN public.classes cl ON cl.id = en.class_id
      LEFT JOIN public.session_packs sp ON sp.enrollment_id = en.id
     WHERE en.org_id = v_org AND en.billing_mode IN ('session_pack', 'period') AND en.status = 'active'
  LOOP
    v_amt := CASE WHEN s.billing_mode = 'period' THEN s.agreed_amount ELSE 500 * s.purchased_count END;
    -- 期繳那張是期 run 開的：備註「〔期名〕帳務作業」—— 待開單只認這種單（手動的不算，開帳入口搬家④）
    INSERT INTO public.invoices (org_id, campus_id, student_id, issued_at, due_date, created_by, note)
    VALUES (v_org, s.campus_id, s.student_id, v_term_start, v_term_start + 14, v_desk,
            CASE WHEN s.billing_mode = 'period'
                 THEN (SELECT '〔' || bp.name || '〕帳務作業' FROM public.billing_periods bp WHERE bp.id = v_period_now) END)
    RETURNING id INTO v_inv;
    INSERT INTO public.invoice_items (invoice_id, type, enrollment_id, amount, billing_period_id, note)
    VALUES (v_inv, CASE WHEN s.billing_mode = 'period' THEN 'tuition' ELSE 'session_pack' END::public.invoice_item_type,
            s.enr, v_amt, CASE WHEN s.billing_mode = 'period' THEN v_period_now END,
            CASE WHEN s.billing_mode = 'session_pack' THEN s.purchased_count || ' 堂' END)
    RETURNING id INTO v_item;
    UPDATE public.session_packs SET invoice_item_id = v_item WHERE id = s.pack;
    INSERT INTO public.payment_records (org_id, invoice_id, kind, amount, method, paid_at, recorded_by)
    VALUES (v_org, v_inv, 'payment', v_amt, 'transfer', v_term_start + 5, v_desk);
  END LOOP;

  -- 催繳：林子晴那張逾期的聯絡過三次，上次 5 天前
  SELECT ii.invoice_id INTO v_inv FROM public.invoice_items ii
    JOIN public.invoices i ON i.id = ii.invoice_id JOIN public.students st ON st.id = i.student_id
   WHERE st.name = '林子晴' AND ii.period_month = (v_month - interval '2 months')::date
     AND i.campus_id = v_jingmei;
  INSERT INTO public.payment_reminders (invoice_id, method, note, created_by, created_at)
  SELECT v_inv, x.m::public.reminder_method, x.note, v_desk, now() - make_interval(days => x.ago)
    FROM (VALUES ('line', '傳 LINE 提醒，已讀未回', 40), ('phone', '電話沒接', 19),
                 ('phone', '媽媽說月底前會一起繳', 5)) AS x(m, note, ago)
   WHERE v_inv IS NOT NULL;
  INSERT INTO public.contact_logs (org_id, student_id, parent_id, channel, note, created_by, created_at)
  SELECT v_org, st.id, f.parent_id, x.ch::public.contact_channel, x.note, v_desk, now() - make_interval(days => x.ago)
    FROM (VALUES ('林子晴', 'line', '提醒學費逾期', 40), ('林子晴', 'phone', '媽媽說月底前會一起繳', 5),
                 ('黃冠廷', 'phone', '提醒上個月學費還沒繳', 3),
                 ('馬士豪', 'phone', '確認段考後回來上課', 18)) AS x(name, ch, note, ago)
    JOIN _demo_student st ON st.name = x.name JOIN _demo_family f ON f.fam = st.fam;

  -- ==========================================================================
  -- 14. 餐費：上個月已併入本月帳單，本月的還沒結算
  -- ==========================================================================
  INSERT INTO public.meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price,
                                   invoice_item_id, created_by)
  SELECT v_org, mc.campus_id, st.id, g.d::date,
         NOT (g.d::date = v_today AND st.name = '張語晨'), true, 75,
         CASE WHEN g.d < v_month THEN
           (SELECT ii.id FROM public.invoice_items ii JOIN public.invoices i ON i.id = ii.invoice_id
             WHERE i.student_id = st.id AND ii.type = 'meal' LIMIT 1) END,
         v_desk
    FROM public.students st JOIN _demo_meal_campus mc ON mc.student_id = st.id
    CROSS JOIN generate_series((v_month - interval '1 month')::date, v_today, interval '1 day') g(d)
   WHERE st.org_id = v_org AND st.meal_default AND extract(isodow FROM g.d) <= 5;

  -- ==========================================================================
  -- 15. 成績：校內考 12 場（1 場進行中、3 人未登）、學校段考
  -- ==========================================================================
  FOR r IN SELECT * FROM (VALUES
      (1,  '第一次小考：一元二次方程式', 'quiz',           '數學', -56, ARRAY[1, 7],       'closed'),
      (2,  '英文單字週考（一）',         'quiz',           '英文', -42, ARRAY[2],          'closed'),
      (3,  '國一數學隨堂考',             'quiz',           '數學', -35, ARRAY[8],          'closed'),
      (4,  '分數與比例小考',             'quiz',           '數學', -28, ARRAY[5],          'closed'),
      (5,  '文言文閱讀小考',             'quiz',           '國文', -21, ARRAY[3],          'closed'),
      (6,  '國三第一次模擬考',           'mock_exam',      '數學', -14, ARRAY[1, 7, 9],    'closed'),
      (7,  '國二自然模擬考',             'mock_exam',      '自然', -6,  ARRAY[4],          'active'),
      (8,  '新生分班測驗',               'placement_test', '英文', -63, ARRAY[10],         'closed'),
      (9,  '國二數學小考：乘法公式',     'quiz',           '數學', -49, ARRAY[11],         'closed'),
      (10, '國二數學小考：因式分解',     'quiz',           '數學', -20, ARRAY[11],         'closed'),
      (11, '英文單字週考（二）',         'quiz',           '英文', -28, ARRAY[2],          'closed'),
      (12, '英文文法小考',               'quiz',           '英文', -13, ARRAY[2],          'closed')
    ) AS x(n, name, kind, subj, d, cls, status) LOOP
    INSERT INTO public.academy_exams (org_id, campus_id, name, exam_type, subject_id, exam_date,
                                      total_score, pass_score, status, created_by)
    SELECT v_org, (SELECT campus_id FROM public.classes WHERE id = v_cls[r.cls[1]]), r.name,
           r.kind::public.academy_exam_type, sj.id, v_today + r.d, 100, 60,
           r.status::public.academy_exam_status, v_admin
      FROM public.subjects sj WHERE sj.org_id = v_org AND sj.name = r.subj
    RETURNING id INTO v_id;
    INSERT INTO public.academy_exam_classes (exam_id, class_id)
    SELECT v_id, v_cls[c] FROM unnest(r.cls) c;

    v_k := 0;
    FOR s IN
      SELECT DISTINCT en.student_id, x.name FROM public.enrollments en JOIN public.students x ON x.id = en.student_id
       WHERE en.class_id IN (SELECT v_cls[c] FROM unnest(r.cls) c) AND en.status = 'active'
         AND en.effective_from <= v_today + r.d
       ORDER BY x.name
    LOOP
      v_k := v_k + 1;
      CONTINUE WHEN r.status = 'active' AND v_k > 3;    -- 進行中那場：前 3 人已登，其餘未登
      -- 登錄日＝考後兩天（#2924 S8）：預設 now() 會讓兩個月前的考試在家長端也標 NEW
      INSERT INTO public.academy_scores (exam_id, student_id, score, status, notes, created_by, created_at)
      VALUES (v_id, s.student_id,
              CASE WHEN r.n IN (6, 7) AND v_k = 2 THEN NULL
                   ELSE 30 + (abs(hashtext(s.name || r.n)) % 71) END,
              CASE WHEN r.n IN (6, 7) AND v_k = 2 THEN 'absent'
                   WHEN r.n IN (2, 7) AND v_k = 3 THEN 'makeup' ELSE 'scored' END::public.score_status,
              CASE WHEN r.n IN (6, 7) AND v_k = 2 THEN '當天發燒請假' WHEN r.n IN (2, 7) AND v_k = 3 THEN '隔週補考' END,
              v_admin, (LEAST(v_today + r.d + 2, v_today) + time '09:00') AT TIME ZONE 'Asia/Taipei');
    END LOOP;
  END LOOP;

  -- 學校段考：學年與學期跟著今天走（8 月起是上學期）
  FOR r IN SELECT * FROM (VALUES
      ('景美國中', '第一次段考', -35, 'closed', ARRAY['國文','英文','數學','自然']),
      ('景美國中', '第二次段考',  20, 'active', ARRAY[]::text[]),
      ('興隆國小', '期中評量',   -30, 'closed', ARRAY['國文','英文','數學']),
      ('興隆國小', '期末評量',    40, 'active', ARRAY[]::text[])
    ) AS x(school, label, d, status, subjects) LOOP
    INSERT INTO public.school_exams (org_id, school_id, academic_year, semester, exam_type, label, exam_date, status)
    SELECT v_org, sc.id,
           CASE WHEN extract(month FROM v_today) >= 8 THEN extract(year FROM v_today) - 1911
                ELSE extract(year FROM v_today) - 1912 END,
           CASE WHEN extract(month FROM v_today) >= 8 OR extract(month FROM v_today) = 1 THEN 1 ELSE 2 END,
           'term_exam', r.label, v_today + r.d, r.status::public.school_exam_status
      FROM public.schools sc WHERE sc.org_id = v_org AND sc.short_name = r.school
    RETURNING id INTO v_id;
    INSERT INTO public.school_scores (school_exam_id, student_id, subject_id, score, status, created_by, created_at)
    SELECT v_id, st.id, sj.id,
           CASE WHEN st.name = '溫柏勛' AND sj.name = '自然' THEN NULL
                ELSE 35 + (abs(hashtext(st.name || sj.name)) % 66) END,
           CASE WHEN st.name = '溫柏勛' AND sj.name = '自然' THEN 'absent' ELSE 'scored' END::public.score_status,
           v_admin, (LEAST(v_today + r.d + 2, v_today) + time '09:00') AT TIME ZONE 'Asia/Taipei'
      FROM public.students st
      JOIN public.schools sc ON sc.id = st.school_id AND sc.short_name = r.school
      JOIN public.subjects sj ON sj.org_id = v_org AND sj.name = ANY(r.subjects)
     WHERE st.org_id = v_org AND st.is_active;
  END LOOP;

  -- ==========================================================================
  -- 16. 申請：家長端報名 7 種狀態、試聽 4 種、續課異動、公開申請 5 種
  -- ==========================================================================
  INSERT INTO public.enrollment_requests (org_id, student_id, class_id, status, preferred_start_date, note,
                                          reject_reason, enrollment_id, requested_by, created_at, updated_at)
  SELECT v_org, st.id, v_cls[x.cls], x.status::public.enrollment_request_status, v_today + 7, x.note,
         x.reject, en.id, coalesce(u.id, v_admin),
         now() - make_interval(hours => x.ago_h), now() - make_interval(hours => greatest(x.ago_h - 20, 1))
    FROM (VALUES
      ('唐允中', 4,  'pending',          '想改上自然，週一晚上可以', NULL, 20),
      ('阮柏睿', 1,  'waitlist',         '想換到 A 班',           NULL, 70),
      ('張宇軒', 4,  'awaiting_payment', NULL,                    NULL, 50),
      ('張語晨', 5,  'completed',        NULL,                    NULL, 1500),
      ('張允澤', 5,  'rejected',         NULL, '這班是小六的課，小五建議先上國小五年級英文班', 900),
      ('張宇軒', 9,  'cancelled',        '選錯班了',              NULL, 1200),
      ('黃冠廷', 4,  'expired',          NULL,                    NULL, 2000)
    ) AS x(name, cls, status, note, reject, ago_h)
    JOIN _demo_student st ON st.name = x.name
    JOIN _demo_family f ON f.fam = st.fam
    LEFT JOIN public.ba_user u ON u.email = f.email
    LEFT JOIN public.enrollments en ON en.student_id = st.id AND en.class_id = v_cls[x.cls]
     AND x.status IN ('awaiting_payment', 'completed');

  -- 已排定／已完成的試聽掛在想試聽的那班（class_id），下面再掛堂、開試聽單
  INSERT INTO public.trial_requests (org_id, student_id, course_id, class_id, status, preferred_times, note, requested_by,
                                     created_at, updated_at)
  SELECT v_org, st.id, cl.course_id,
         CASE WHEN x.status IN ('scheduled', 'completed') THEN cl.id END,
         x.status::public.trial_request_status, x.pref, NULL, coalesce(u.id, v_admin),
         now() - make_interval(hours => x.ago_h), now() - make_interval(hours => x.ago_h)
    FROM (VALUES ('張允澤', 5,  'pending',   '平日下午', 18),
                 ('潘俊傑', 3,  'scheduled', '週三晚上', 60),
                 ('盧安琪', 12, 'completed', NULL, 600),
                 ('顧廷瑋', 4,  'cancelled', NULL, 900)) AS x(name, cls, status, pref, ago_h)
    JOIN _demo_student st ON st.name = x.name
    JOIN _demo_family f ON f.fam = st.fam
    LEFT JOIN public.ba_user u ON u.email = f.email
    JOIN public.classes cl ON cl.id = v_cls[x.cls];

  -- 試聽的堂＋試聽單（12-07 提案第二段）：已排定的掛那班接下來兩堂、已完成的掛最近過去的一堂，
  -- 各開一張 0 元試聽單（一筆 trial 明細，備註「試聽 N 堂 · 班名 · M/D」）。沒有堂就跳過（不 RAISE）
  FOR v_trial IN
    SELECT tr.id, tr.student_id, tr.status::text AS status, cl.id AS class_id, cl.name AS class_name,
           cl.campus_id
      FROM public.trial_requests tr JOIN public.classes cl ON cl.id = tr.class_id
     WHERE tr.org_id = v_org AND tr.class_id IS NOT NULL
  LOOP
    SELECT array_agg(pick.id ORDER BY pick.session_date, pick.start_time),
           array_agg(pick.session_date ORDER BY pick.session_date, pick.start_time)
      INTO v_trial_ids, v_trial_d
      FROM (SELECT se.id, se.session_date, se.start_time FROM public.sessions se
             WHERE se.class_id = v_trial.class_id AND se.status <> 'cancelled'
               AND (CASE WHEN v_trial.status = 'scheduled' THEN se.session_date >= v_today
                         ELSE se.session_date < v_today END)
             ORDER BY CASE WHEN v_trial.status = 'scheduled' THEN se.session_date - v_today
                           ELSE v_today - se.session_date END, se.start_time
             LIMIT CASE WHEN v_trial.status = 'scheduled' THEN 2 ELSE 1 END) pick;
    CONTINUE WHEN v_trial_ids IS NULL;
    INSERT INTO public.invoices (org_id, campus_id, student_id, issued_at, due_date, created_by)
    VALUES (v_org, v_trial.campus_id, v_trial.student_id, least(v_today, v_trial_d[1]), least(v_today, v_trial_d[1]) + 14, v_desk)
    RETURNING id INTO v_inv;
    INSERT INTO public.invoice_items (invoice_id, type, amount, note)
    VALUES (v_inv, 'trial', 0,
            format('試聽 %s 堂 · %s · %s', cardinality(v_trial_ids), v_trial.class_name,
                   (SELECT string_agg(to_char(d, 'FMMM/FMDD'), '、' ORDER BY d) FROM unnest(v_trial_d) d)));
    INSERT INTO public.trial_sessions (trial_request_id, session_id) SELECT v_trial.id, unnest(v_trial_ids);
    UPDATE public.trial_requests SET invoice_id = v_inv WHERE id = v_trial.id;
  END LOOP;

  INSERT INTO public.renewal_requests (org_id, student_id, enrollment_id, kind, detail, status, requested_by,
                                       resolved_by, resolved_at, resolution_note, created_at, updated_at)
  SELECT v_org, st.id, en.id, x.kind::public.renewal_request_kind, x.detail, x.status::public.renewal_request_status,
         coalesce(u.id, v_admin),
         CASE WHEN x.status = 'resolved' THEN v_desk END,
         CASE WHEN x.status = 'resolved' THEN now() - interval '2 days' END,
         CASE WHEN x.status = 'resolved' THEN x.res END,
         now() - make_interval(days => x.ago), now() - make_interval(days => greatest(x.ago - 1, 0))
    FROM (VALUES ('張宇軒', 'transfer',     '下一期想換到週六的班', 'pending',   NULL, 1),
                 ('徐子豪', 'billing_mode', '下一期想改成月繳',     'resolved',  '已改月繳，下一期起生效', 6),
                 ('賴思穎', 'stop',         '下一期先停，腳傷好了再回來', 'withdrawn', NULL, 9)) AS x(name, kind, detail, status, res, ago)
    JOIN _demo_student st ON st.name = x.name
    JOIN _demo_family f ON f.fam = st.fam
    LEFT JOIN public.ba_user u ON u.email = f.email
    JOIN public.enrollments en ON en.student_id = st.id AND en.class_id = v_cls[2];

  FOR r IN SELECT * FROM (VALUES
      ('enrollment', 'new',       '江小姐', '0912-345-678', 'mother', '江品希', 'J1', '實踐國中', 8,    NULL::text, 3),
      ('trial',      'new',       '謝先生', '0921-765-432', 'father', '謝語辰', 'P6', '興隆國小', 5,    NULL, 30),
      ('trial',      'contacted', '蔡太太', '0933-222-111', 'mother', '蔡亦安', 'J3', '景美國中', 12,   '已電話聯絡，週六來試聽', 70),
      ('enrollment', 'converted', '彭國峰', '0955-888-777', 'father', '彭立宇', 'J1', '木柵國中', 10,   '已建立報名', 200),
      ('enrollment', 'rejected',  '吳小姐', '0966-101-202', 'mother', '吳品妤', 'J3', '景美國中', 1,    '名額已滿，已介紹候補', 260),
      ('trial',      'spam',      'test',   'aaa@aaa.aa',   'other', 'aaa',  'J1', 'aaa',      NULL, NULL, 400)
    -- rel 寫 API 存的英文值（father／mother／other）；寫中文的話申請卡變「江小姐（）」（#2924 A20）
    ) AS x(kind, status, pname, contact, rel, sname, grade, school, cls, staff_note, ago_h) LOOP
    INSERT INTO public.public_applications (org_id, kind, status, parent_name, parent_email, parent_phone,
                                            parent_relation, student_name, student_grade, student_school,
                                            preferred_times, consented_at, created_at, updated_at, staff_note)
    VALUES (v_org, r.kind::public.public_application_kind, r.status::public.public_application_status, r.pname,
            CASE WHEN r.contact LIKE '%@%' THEN r.contact END, CASE WHEN r.contact NOT LIKE '%@%' THEN r.contact END,
            r.rel, r.sname, r.grade::public.grade_level, r.school,
            CASE WHEN r.kind = 'trial' THEN '平日晚上' END,
            now() - make_interval(hours => r.ago_h), now() - make_interval(hours => r.ago_h),
            now() - make_interval(hours => greatest(r.ago_h - 2, 0)), r.staff_note)
    RETURNING id INTO v_id;
    IF r.cls IS NOT NULL THEN
      INSERT INTO public.public_application_targets (application_id, class_id, course_id, is_waitlist)
      SELECT v_id, CASE WHEN r.kind = 'enrollment' THEN cl.id END, CASE WHEN r.kind = 'trial' THEN cl.course_id END,
             r.cls = 1
        FROM public.classes cl WHERE cl.id = v_cls[r.cls];
    END IF;
  END LOOP;

  -- ==========================================================================
  -- 17. 收件匣：通知（主任 8、周雅琳 4、張建國 5）與公告
  -- ==========================================================================
  -- ⚠️ 這些通知是手寫的示範資料（去重鍵 seed-demo:…），不是流程產生的：收件人推導在 TS（lib/notify.ts），
  -- seed 叫不到。本機收件匣有東西不代表收件人推導對（#3232 就是這樣藏住的），見 kb demo-data.md
  SELECT id INTO v_id FROM public.students WHERE org_id = v_org AND name = '張宇軒';
  INSERT INTO public.notifications (org_id, user_id, role, kind, dedupe_key, payload, created_at, push_status, read_at)
  SELECT v_org, x.uid, x.role::public.user_role, x.kind::public.notification_kind,
         'seed-demo:' || x.kind || ':' || x.mins,
         jsonb_build_object('title', x.title, 'body', x.body,
                            'url', CASE WHEN x.role = 'parent' THEN x.url || '?child=' || v_id ELSE x.url END),
         now() - make_interval(mins => x.mins), 'skipped',
         CASE WHEN x.is_read THEN now() - make_interval(mins => x.mins - 5) END
    FROM (VALUES
      (v_admin, 'admin', 'application_received', 180,  false, '新的報名申請：江品希（國一）', '家長從報名頁送出，想上國一數學 A 班。', '/admin/applications'),
      (v_admin, 'admin', 'leave_received',       300,  false, '新的請假：廖偉誠（今天）', '櫃台幫廖偉誠登記今天的假：學校校隊集訓。', '/admin/leave'),
      (v_admin, 'admin', 'overdue_digest',       1440, false, '逾期帳單：2 個家庭', '林子晴逾期最久，上次聯絡是 5 天前。', '/admin/payments'),
      (v_admin, 'admin', 'unbilled_reminder',    2880, true,  '本月還有 2 筆報名沒開單', '彭立宇、范芷寧本月新報名，記得開帳單。', '/admin/payments'),
      (v_admin, 'admin', 'leave_streak',         4320, true,  '連續請假：賴思穎', '賴思穎國二英文 B 班連續三週請假。', '/admin/leave'),
      (v_admin, 'admin', 'application_overdue',  5760, true,  '申請放太久：謝語辰的試聽', '試聽申請超過 1 天還沒聯絡。', '/admin/applications'),
      (v_admin, 'admin', 'trial_followup',       7200, true,  '試聽後追蹤：盧安琪', '盧安琪上週試聽了國中自然，記得問家長意願。', '/admin/applications'),
      (v_admin, 'admin', 'renewal_request_received', 1500, true, '續課異動：張宇軒想換班', '下一期想換到週六的班。', '/admin/applications'),
      ('40000000-0000-0000-0000-000000000001', 'teacher', 'schedule_change',       1440, false, '代課：今天國三數學 A 班由游佩珊老師代', '你今天的國三數學 A 班改由游佩珊老師上。', '/teacher/schedule'),
      ('40000000-0000-0000-0000-000000000001', 'teacher', 'leave_for_my_class',    600,  false, '請假：國一數學 A 班 洪家瑋', '洪家瑋上週參加校內比賽請假。', '/teacher/schedule'),
      ('40000000-0000-0000-0000-000000000001', 'teacher', 'contact_book_reminder', 2900, true,  '聯絡簿還差 1 則', '上週國三數學 A 班還有 1 位學生的聯絡簿沒寫。', '/teacher/schedule'),
      ('40000000-0000-0000-0000-000000000001', 'teacher', 'schedule_change',       7300, true,  '課務異動：國二數學 A 班照常上課', '原本停課的那堂恢復上課。', '/teacher/schedule'),
      ((SELECT id FROM public.ba_user WHERE email = 'parent03@demo.clessia.app'), 'parent', 'invoice_due',  120,   false, '張宇軒本月學費還差 2,800 元', '已收 2,000 元，剩下的請在期限前繳。', '/parent/payments'),
      ((SELECT id FROM public.ba_user WHERE email = 'parent03@demo.clessia.app'), 'parent', 'enrollment_approved', 3000, false, '報名已核准：國二自然 A 班', '繳完費報名就完成了。', '/parent/enrollment'),
      ((SELECT id FROM public.ba_user WHERE email = 'parent03@demo.clessia.app'), 'parent', 'schedule_change', 31000, true, '停課補課：國小五年級英文班', '颱風停課的那堂補在兩天後，時間不變。', '/parent/schedule'),
      ((SELECT id FROM public.ba_user WHERE email = 'parent03@demo.clessia.app'), 'parent', 'enrollment_completed', 90000, true, '報名完成：國小六年級數學班', '已收到款項，下一堂課見。', '/parent/enrollment'),
      ((SELECT id FROM public.ba_user WHERE email = 'parent03@demo.clessia.app'), 'parent', 'invoice_due',  50000, true,  '上個月學費提醒', '上個月的學費 3 天後到期。', '/parent/payments')
    ) AS x(uid, role, kind, mins, is_read, title, body, url)
   WHERE x.uid IS NOT NULL;

  INSERT INTO public.announcements (org_id, audience, title, body, published_at, created_by) VALUES
    (v_org, 'all_parents',  '寒假班開始報名', '寒假班 1/21 開課，舊生在續課頁就能報，額滿為止。', now() - interval '2 hours', v_admin),
    (v_org, 'all_teachers', '本週五教學會議', '週五 13:00 在文山旗艦校開教學會議，請準時出席。', now() - interval '1 day', v_admin);
  -- ═══ 18. created_at 排出先後 ═══
  -- 整支 seed 在同一個交易裡，沒寫 created_at 的列全是同一個 now()。依自然順序從那個時間往回排、一列差一分鐘，
  -- （基準是該表現有的最晚時間：重建的表＝now()；staff 是 seed.sql 建的，留在 seed.sql 的時間 ——
  -- 改成 now() 會比別的機構晚，list-endpoints 挑「最早的管理員」就挑到別的機構；重套也不會一直往回推）
  -- 像真的一樣有先後；也讓「挑最早建立的那列」的人（list-endpoints 契約的 first()）不是隨機挑。
  -- 排序鍵只用重套不變的欄位（固定 id、名字、日期），重套結果一樣。
  FOR v_tbl, v_key IN VALUES
    -- staff 是 seed.sql 建的（同一交易、同一時間）：最早的排成 teacher0001 周雅琳（list-endpoints 的 {teacher}）
    ('staff',         'CASE WHEN user_id LIKE ''40000000-%'' THEN 0 ELSE 1 END, status, user_id'),
    ('campuses',      'name'),
    ('schools',       'name'),
    ('courses',       '(SELECT c.name FROM public.campuses c WHERE c.id = campus_id), name'),
    ('classes',       'id'),
    ('academy_exams', 'exam_date, name'),
    ('school_exams',  'exam_date, label'),
    ('events',        'event_date, start_time, title'),
    ('sessions',      'session_date, start_time, class_id'),
    ('enrollments',   'effective_from, class_id, student_id'),
    -- 已作廢的帳單有守衛不能改（guard_invoice_void）：UPDATE 用 voided_at IS NULL 直接排除（幾張都一樣），
    -- 排序把它們放最後只是讓其他帳單都早於它們
    ('invoices',      'voided_at IS NOT NULL, issued_at, student_id')
  LOOP
    EXECUTE format(
      'UPDATE public.%1$I t SET created_at = x.base - make_interval(mins => (x.n - x.rn)::int)
         FROM (SELECT id, row_number() OVER (ORDER BY %2$s, id) AS rn, count(*) OVER () AS n,
                      max(created_at) OVER () AS base
                 FROM public.%1$I WHERE org_id = $1) x
        WHERE t.id = x.id AND %3$s', v_tbl, v_key,
      CASE v_tbl WHEN 'invoices' THEN 't.voided_at IS NULL' ELSE 'true' END) USING v_org;
  END LOOP;
END $$;
