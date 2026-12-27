DO $$
DECLARE
    demo_org_id UUID := '11111111-1111-1111-1111-111111111111';
    demo_admin_id UUID := '22222222-2222-2222-2222-222222222222';
    demo_admin_email TEXT := 'admin@demo.clessia.app';
    subject_names TEXT[] := ARRAY['國文', '英文', '數學', '自然', '社會', '其他', '物理', '化學'];
    teacher_last_names TEXT[] := ARRAY['王', '李', '張', '劉', '陳', '楊', '黃', '吳', '林', '蔡', '許', '鄭', '謝', '郭', '洪', '邱', '曾', '廖', '賴', '徐', '周', '葉'];
    teacher_given_names TEXT[] := ARRAY['宥廷', '語涵', '品妍', '承恩', '靖雯', '柏睿', '佳穎', '哲宇', '鈺婷', '冠廷', '怡君', '昱辰', '詠晴', '家豪', '沛蓉', '博鈞', '心妤', '睿恩', '雅筑', '泓安', '子恩', '彥廷', '欣妍', '宇翔'];
    course_themes TEXT[] := ARRAY[
        '七年級基礎先修班',
        '八年級重點進階班',
        '九年級會考總複習班',
        '高一銜接先修班',
        '高二重點強化班',
        '高三學測衝刺班',
        '段考高分實戰班',
        '閱讀素養培訓班',
        '作文表達精修班',
        '小班題型破解班',
        '寒暑期密集特訓班'
    ];
    campus_index INTEGER;
    course_index INTEGER;
    subject_index INTEGER;
    staff_index INTEGER;
    teacher_index INTEGER := 0;
    v_campus_id UUID;
    v_campus_name TEXT;
    v_course_name TEXT;
    v_subject_name TEXT;
    v_grade_levels TEXT[];
    v_teacher_display_name TEXT;
    admin_user_id TEXT;
    v_admin_staff_id UUID;
    teacher_user_id TEXT;
    v_teacher_staff_id UUID;
BEGIN
    -- 1. Insert users into Better Auth ba_user table
    -- 曾經有一個 `root` 超級帳號。**已移除**（2026-08-28）：
    --   * 它沒有密碼（密碼登入整條路已刪）
    --   * email 是 NULL，所以 `npm run login-link`（用 email 查人）對它無效
    --   * `bootstrap-org.ts` 從來不建它 —— 正式站根本沒有這一列
    -- 「超級帳號」這個概念因此**沒有任何實例**。破窗改由 login-link 提供，
    -- 而且那個設計更好：客戶換掉 DATABASE_URL 就能撤銷供應商的存取（c12）。
    INSERT INTO public.ba_user (id, name, email, "emailVerified", username, "orgId", "createdAt", "updatedAt")
    VALUES
        (demo_admin_id::text, 'Demo Admin', demo_admin_email, true, 'demo_admin', NULL, NOW(), NOW())
    ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        email = EXCLUDED.email,
        "emailVerified" = EXCLUDED."emailVerified",
        username = EXCLUDED.username,
        "updatedAt" = NOW();

    -- 2. 這裡原本插入 ba_account 的密碼憑證（scrypt hash）。已全部移除：
    --
    --    a) **這個系統沒有密碼登入了** —— scrypt 超過 Cloudflare Workers 的 10ms CPU
    --       上限，見 kb/wiki/architecture/line-oauth-login.md
    --    b) 更嚴重的是那兩個 hash 是**寫死在版控裡的**。每個從這支 seed 開的站，
    --       root 密碼都一樣 —— 一間補習班的資料庫外洩，等於所有客戶的最高權限
    --       一起外洩
    --
    -- 本機開發要登入：`LOGIN_EMAIL=admin@demo.clessia.app npm run login-link` 產生一次性連結。
    -- 跟正式環境同一條路，不必為本機另外維護一套。

    -- 3. Insert demo organization
    INSERT INTO public.organizations (id, name, slug)
    VALUES (demo_org_id, 'Demo 補習班', 'demo')
    ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        slug = EXCLUDED.slug,
        updated_at = NOW();

    -- 4. Update Better Auth users orgId after organization is created
    UPDATE public.ba_user
    SET "orgId" = demo_org_id
    WHERE id = demo_admin_id::text;

    -- 5.（原本建 profiles；#1839 已 drop 那張表 —— 顯示名稱來自 staff／parents／ba_user）

    -- 6. Insert demo user_roles
    INSERT INTO public.user_roles (user_id, role, permissions)
    VALUES
        (demo_admin_id::text, 'admin', '["*"]'::jsonb)
    ON CONFLICT (user_id, role) DO UPDATE SET
        permissions = EXCLUDED.permissions;

    -- 7. Cleanup previous generated demo data (so rerun keeps exact counts)
    DELETE FROM public.staff_subjects
    WHERE staff_id IN (
        SELECT id FROM public.staff WHERE org_id = demo_org_id AND (user_id LIKE '30000000-0000-0000-0000-%' OR user_id LIKE '40000000-0000-0000-0000-%')
    );

    DELETE FROM public.staff_campuses
    WHERE staff_id IN (
        SELECT id FROM public.staff WHERE org_id = demo_org_id AND (user_id LIKE '30000000-0000-0000-0000-%' OR user_id LIKE '40000000-0000-0000-0000-%')
    );

    DELETE FROM public.staff
    WHERE org_id = demo_org_id AND (user_id LIKE '30000000-0000-0000-0000-%' OR user_id LIKE '40000000-0000-0000-0000-%');

    DELETE FROM public.user_roles
    WHERE user_id LIKE '30000000-0000-0000-0000-%' OR user_id LIKE '40000000-0000-0000-0000-%';

    DELETE FROM public.ba_user
    WHERE id LIKE '30000000-0000-0000-0000-%' OR id LIKE '40000000-0000-0000-0000-%';

    DELETE FROM public.courses
    WHERE org_id = demo_org_id;

    DELETE FROM public.campuses
    WHERE org_id = demo_org_id;

    -- 8. Insert all subjects for demo org (defaults + extras)
    INSERT INTO public.subjects (org_id, name, sort_order)
    VALUES
        (demo_org_id, '國文', 0),
        (demo_org_id, '英文', 1),
        (demo_org_id, '數學', 2),
        (demo_org_id, '自然', 3),
        (demo_org_id, '社會', 4),
        (demo_org_id, '其他', 5),
        (demo_org_id, '物理', 6),
        (demo_org_id, '化學', 7)
    ON CONFLICT (org_id, name) DO UPDATE SET
        sort_order = EXCLUDED.sort_order;

    -- 9. Generate 11 campuses and 11 courses per campus (total 121 courses)
    FOR campus_index IN 1..11 LOOP
        v_campus_name := format('示範分校%s', lpad(campus_index::text, 2, '0'));

        INSERT INTO public.campuses (org_id, name, address, phone, is_active)
        VALUES (
            demo_org_id,
            v_campus_name,
            format('台北市示範區校園路%s號', campus_index),
            '02-28' || lpad(campus_index::text, 2, '0') || '-' || (1000 + campus_index)::text,
            true
        )
        ON CONFLICT (org_id, name) DO UPDATE SET
            address = EXCLUDED.address,
            phone = EXCLUDED.phone,
            is_active = EXCLUDED.is_active,
            updated_at = NOW()
        RETURNING id INTO v_campus_id;

        FOR course_index IN 1..11 LOOP
            v_subject_name := subject_names[((course_index - 1) % array_length(subject_names, 1)) + 1];
            v_course_name := format('%s %s', v_subject_name, course_themes[course_index]);
            v_grade_levels := CASE course_index
                WHEN 1 THEN ARRAY['J1']
                WHEN 2 THEN ARRAY['J2']
                WHEN 3 THEN ARRAY['J3']
                WHEN 4 THEN ARRAY['S1']
                WHEN 5 THEN ARRAY['S2']
                WHEN 6 THEN ARRAY['S3']
                WHEN 7 THEN ARRAY['J2', 'J3']
                WHEN 8 THEN ARRAY['P5', 'P6']
                WHEN 9 THEN ARRAY['J1', 'J2']
                WHEN 10 THEN ARRAY['J2', 'J3']
                ELSE ARRAY['S1', 'S2']
            END;

            INSERT INTO public.courses (org_id, campus_id, name, subject_id, description, is_active, grade_levels)
            VALUES (
                demo_org_id,
                v_campus_id,
                v_course_name,
                (
                    SELECT id FROM public.subjects
                    WHERE org_id = demo_org_id AND name = v_subject_name
                    LIMIT 1
                ),
                format('%s｜%s｜示範課程', v_campus_name, v_course_name),
                true,
                v_grade_levels
            )
            ON CONFLICT (campus_id, name) DO UPDATE SET
                subject_id = EXCLUDED.subject_id,
                description = EXCLUDED.description,
                grade_levels = EXCLUDED.grade_levels,
                is_active = EXCLUDED.is_active,
                updated_at = NOW();
        END LOOP;
    END LOOP;

    -- 10. Generate 11 admins
    FOR staff_index IN 1..11 LOOP
        v_campus_name := format('示範分校%s', lpad(staff_index::text, 2, '0'));
        SELECT id INTO v_campus_id
        FROM public.campuses
        WHERE org_id = demo_org_id AND name = v_campus_name
        LIMIT 1;

        v_subject_name := subject_names[((staff_index - 1) % array_length(subject_names, 1)) + 1];

        -- Admin user + profile + role + staff
        admin_user_id := format('30000000-0000-0000-0000-%s', lpad(staff_index::text, 12, '0'));

        INSERT INTO public.ba_user (id, name, email, "emailVerified", username, "orgId", "createdAt", "updatedAt")
        VALUES (
            admin_user_id,
            format('管理員%s', lpad(staff_index::text, 2, '0')),
            'admin' || lpad(staff_index::text, 2, '0') || '@demo.clessia.app',
            true,
            'demo_admin_' || lpad(staff_index::text, 2, '0'),
            demo_org_id,
            NOW(),
            NOW()
        )
        ON CONFLICT (id) DO UPDATE SET
            name = EXCLUDED.name,
            email = EXCLUDED.email,
            username = EXCLUDED.username,
            "orgId" = EXCLUDED."orgId",
            "updatedAt" = NOW();

        -- 不再插入密碼憑證（見檔案上方說明）。要登入就用 npm run login-link。

        -- 不給 `*`：一個機構只有一位擁有者（admin@，trigger user_roles_single_org_owner 守）。
        -- 真正的權限在檔尾「權限矩陣」段指派。
        INSERT INTO public.user_roles (user_id, role, permissions)
        VALUES (admin_user_id, 'admin', '[]'::jsonb)
        ON CONFLICT (user_id, role) DO UPDATE SET
            permissions = EXCLUDED.permissions;

        INSERT INTO public.staff (user_id, org_id, display_name, status)
        VALUES (
            admin_user_id,
            demo_org_id,
            format('管理員%s', lpad(staff_index::text, 2, '0')),
            'active'
        )
        ON CONFLICT (user_id, org_id) DO UPDATE SET
            display_name = EXCLUDED.display_name,
            status = EXCLUDED.status,
            updated_at = NOW()
        RETURNING id INTO v_admin_staff_id;

        INSERT INTO public.staff_campuses (staff_id, campus_id)
        VALUES (v_admin_staff_id, v_campus_id)
        ON CONFLICT DO NOTHING;
    END LOOP;

    -- 11. Generate teachers by campus x subject
    FOR campus_index IN 1..11 LOOP
        v_campus_name := format('示範分校%s', lpad(campus_index::text, 2, '0'));
        SELECT id INTO v_campus_id
        FROM public.campuses
        WHERE org_id = demo_org_id AND name = v_campus_name
        LIMIT 1;

        FOR subject_index IN 1..array_length(subject_names, 1) LOOP
            teacher_index := teacher_index + 1;
            v_subject_name := subject_names[subject_index];

            -- Teacher user + profile + role + staff + subject link
            teacher_user_id := format('40000000-0000-0000-0000-%s', lpad(teacher_index::text, 12, '0'));

            v_teacher_display_name := format(
                '%s%s',
                teacher_last_names[((teacher_index - 1) % array_length(teacher_last_names, 1)) + 1],
                teacher_given_names[((teacher_index - 1) % array_length(teacher_given_names, 1)) + 1]
            );

            INSERT INTO public.ba_user (id, name, email, "emailVerified", username, "orgId", "createdAt", "updatedAt")
            VALUES (
                teacher_user_id,
                v_teacher_display_name,
                format('teacher%s@demo.clessia.app', lpad(teacher_index::text, 4, '0')),
                true,
                format('demo_teacher_%s', lpad(teacher_index::text, 4, '0')),
                demo_org_id,
                NOW(),
                NOW()
            )
            ON CONFLICT (id) DO UPDATE SET
                name = EXCLUDED.name,
                email = EXCLUDED.email,
                username = EXCLUDED.username,
                "orgId" = EXCLUDED."orgId",
                "updatedAt" = NOW();

            -- 不再插入密碼憑證（見檔案上方說明）。要登入就用 npm run login-link。

            INSERT INTO public.user_roles (user_id, role, permissions)
            VALUES (teacher_user_id, 'teacher', '[]'::jsonb)
            ON CONFLICT (user_id, role) DO UPDATE SET
                permissions = EXCLUDED.permissions;

            INSERT INTO public.staff (user_id, org_id, display_name, status)
            VALUES (
                teacher_user_id,
                demo_org_id,
                v_teacher_display_name,
                'active'
            )
            ON CONFLICT (user_id, org_id) DO UPDATE SET
                display_name = EXCLUDED.display_name,
                status = EXCLUDED.status,
                updated_at = NOW()
            RETURNING id INTO v_teacher_staff_id;

            INSERT INTO public.staff_campuses (staff_id, campus_id)
            VALUES (v_teacher_staff_id, v_campus_id)
            ON CONFLICT DO NOTHING;

            INSERT INTO public.staff_subjects (staff_id, subject_id)
            VALUES (
                v_teacher_staff_id,
                (
                    SELECT id FROM public.subjects
                    WHERE org_id = demo_org_id AND name = v_subject_name
                    LIMIT 1
                )
            )
            ON CONFLICT DO NOTHING;
        END LOOP;
    END LOOP;

    -- teacher0001 兼一個 admin 身分 —— **這是刻意的，不是資料髒掉**。
    --
    -- 在此之前 seed 裡**沒有任何多重角色帳號**，於是 `/select-role` 的正常路徑
    -- （真的有兩個身分要選）在本機一次都跑不到。後果不是抽象的：那一頁對單角色
    -- 使用者說「這個帳號有多個身分，請選擇要進入的介面」卻只列出一個選項，
    -- 這個矛盾活到 2026-09 才被發現（#247）—— 因為**沒有人能在本機看到它正確的樣子**。
    --
    -- 補習班本來就有「兼行政的任課老師」（分校主任），所以這不是為了測試捏造的形狀。
    -- permissions 給空陣列：有 admin 角色但沒有任何細部權限，符合「老師兼行政」的最小樣子。
    INSERT INTO public.user_roles (user_id, role, permissions)
    VALUES ('40000000-0000-0000-0000-000000000001', 'admin', '[]'::jsonb)
    ON CONFLICT (user_id, role) DO UPDATE SET
        permissions = EXCLUDED.permissions;
END $$;


-- ===== Students & Parents seed =====
DO $$
DECLARE
  demo_org_id UUID := '11111111-1111-1111-1111-111111111111';
  student_names TEXT[] := ARRAY[
    '林子璿', '陳宇翔', '張品妍', '王柏睿', '李語涵',
    '黃承恩', '劉靖雯', '吳宥廷', '鄭詠晴', '謝家豪',
    '楊欣妍', '蔡昱辰', '許怡君', '邱冠廷', '曾沛蓉'
  ];
  student_grades TEXT[] := ARRAY['J1','J2','J3','J1','P6','J3','S1','J2','P5','S2','J1','J3','P6','J2','S1'];
  student_schools TEXT[] := ARRAY[
    '台北市立文山國中', '新北市立景美國中', '台北市立木柵國中',
    '台北市立信義國中', '台北市立大安國小', '新北市立永和國中',
    '台北市立中正高中', '台北市立萬芳國中', '台北市立興隆國小',
    '台北市立南港高中', '台北市立內湖國中', '新北市立土城國中',
    '台北市立大直國小', '台北市立松山國中', '台北市立南港高中'
  ];
  parent_last_names TEXT[] := ARRAY['林', '陳', '張', '王', '李', '黃', '劉', '吳'];
  parent_given_names TEXT[] := ARRAY['志明', '淑芬', '建國', '美玲', '宗翰', '雅雯', '俊賢', '秀蘭'];
  v_student_id UUID;
  v_parent_id UUID;
  v_parent_user_id TEXT;
  student_index INTEGER;
BEGIN
  -- Cleanup（確保冪等）——順序很重要
  DELETE FROM public.parent_student_relations
    WHERE student_id IN (SELECT id FROM public.students WHERE org_id = demo_org_id);
  DELETE FROM public.parents WHERE org_id = demo_org_id;
  -- 清理對應的 ba_user（UUID 前綴 50000000-...）
  DELETE FROM public.ba_account
    WHERE "userId" LIKE '50000000-0000-0000-%';
  DELETE FROM public.ba_user
    WHERE id LIKE '50000000-0000-0000-%';
  DELETE FROM public.students WHERE org_id = demo_org_id;

  -- 先 seed 這批學生會用到的 schools（去重，冪等）
  INSERT INTO public.schools (org_id, name)
  SELECT DISTINCT demo_org_id, school_name
  FROM UNNEST(student_schools) AS school_name
  ON CONFLICT (org_id, name) DO NOTHING;

  -- 插入 students & parents
  FOR student_index IN 1..array_length(student_names, 1) LOOP
    -- 建立學生
    INSERT INTO public.students (org_id, name, grade, school_id, is_active)
    VALUES (
      demo_org_id,
      student_names[student_index],
      student_grades[student_index]::public.grade_level,
      (SELECT id FROM public.schools
        WHERE org_id = demo_org_id
          AND name = student_schools[student_index]
        LIMIT 1),
      TRUE
    )
    RETURNING id INTO v_student_id;

    -- 建立家長 ba_user（固定 UUID 前綴）
    v_parent_user_id := format('50000000-0000-0000-%s-%s',
      lpad(student_index::text, 4, '0'),
      lpad(student_index::text, 12, '0')
    );

    INSERT INTO public.ba_user (id, name, email, "emailVerified", username, "orgId", "createdAt", "updatedAt")
    VALUES (
      v_parent_user_id,
      parent_last_names[((student_index - 1) % 8) + 1] || parent_given_names[((student_index - 1) % 8) + 1],
      'parent' || lpad(student_index::text, 2, '0') || '@demo.clessia.app',
      true,
      '09' || LPAD((student_index * 12345678 % 100000000)::TEXT, 8, '0'),
      demo_org_id,
      NOW(),
      NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      email = EXCLUDED.email,
      "orgId" = EXCLUDED."orgId",
      "updatedAt" = NOW();

    -- 不再插入密碼憑證（見檔案上方說明）。要登入就用 npm run login-link。

-- **家長角色** —— 沒有這一行，roleGuard('parent') 會擋掉所有 /parent/**，
    -- 於是家長端在本機**連一次都打不開**（2026-09-06 #518：user_roles 的分佈
    -- 是 teacher 88 / admin 12 / parent 0，而 parents 表有 15 筆、關聯也齊）。
    -- 寫法照 admin / teacher 的既有先例：user_roles 是業務表不是 ba_*，
    -- 直寫不違反 c2；AGENTS.md 的 admin.createUser() 講的是**建使用者**，
    -- 這裡是替既有使用者補角色。
    INSERT INTO public.user_roles (user_id, role, permissions)
    VALUES (v_parent_user_id, 'parent', '[]'::jsonb)
    ON CONFLICT (user_id, role) DO NOTHING;

    -- 建立家長資料
    INSERT INTO public.parents (org_id, user_id, name, status)
    VALUES (
      demo_org_id,
      v_parent_user_id,
      parent_last_names[((student_index - 1) % 8) + 1] || parent_given_names[((student_index - 1) % 8) + 1],
      'active'
    )
    RETURNING id INTO v_parent_id;

    INSERT INTO public.parent_student_relations (parent_id, student_id, relation, is_primary)
    VALUES (v_parent_id, v_student_id, 'parent', TRUE);
  END LOOP;
END $$;

-- ===== Attendance test seed =====
DO $$
DECLARE
  demo_org_id UUID := '11111111-1111-1111-1111-111111111111';
  demo_campus_name TEXT := '示範分校01';
  demo_campus_id UUID;
  math_teacher_user_id TEXT := '40000000-0000-0000-0000-000000000003';
  english_teacher_user_id TEXT := '40000000-0000-0000-0000-000000000002';
  science_teacher_user_id TEXT := '40000000-0000-0000-0000-000000000004';
  math_teacher_id UUID;
  english_teacher_id UUID;
  science_teacher_id UUID;
  math_course_id UUID;
  english_course_id UUID;
  science_course_id UUID;
  math_class_id UUID := '62000000-0000-0000-0000-000000000001';
  english_class_id UUID := '62000000-0000-0000-0000-000000000002';
  science_class_id UUID := '62000000-0000-0000-0000-000000000003';
  student_names TEXT[] := ARRAY[
    '出勤測試學生01', '出勤測試學生02', '出勤測試學生03', '出勤測試學生04',
    '出勤測試學生05', '出勤測試學生06', '出勤測試學生07', '出勤測試學生08',
    '出勤測試學生09', '出勤測試學生10', '出勤測試學生11', '出勤測試學生12'
  ];
  student_grades TEXT[] := ARRAY['J1', 'J1', 'J2', 'J2', 'J3', 'J3', 'S1', 'S1', 'J1', 'J2', 'S2', 'S3'];
  student_schools TEXT[] := ARRAY[
    '台北市立測試國中', '台北市立測試國中', '新北市立測試國中', '新北市立測試國中',
    '桃園市立測試國中', '桃園市立測試國中', '台中市立測試高中', '台中市立測試高中',
    '新竹市立測試國中', '新竹市立測試國中', '台南市立測試高中', '高雄市立測試高中'
  ];
  student_index INTEGER;
  -- **一律 v_ 前綴。** 裸名的 plpgsql 變數會跟同名欄位在 SQL 裡撞成 42702
  -- （column reference is ambiguous），而且只在特定語句形狀發作 ——
  -- ON CONFLICT 的目標欄位、裸 WHERE。這一個曾經叫 student_id，
  -- 直到 meal_records 的 ON CONFLICT (student_id, meal_date) 把它撞出來。
  v_student_id UUID;
  -- 這批出勤測試學生的家長（見下方迴圈內的說明）
  v_parent_id UUID;
  v_parent_user_id TEXT;
  parent_last_names TEXT[] := ARRAY['林', '陳', '張', '王', '李', '黃', '劉', '吳'];
  parent_given_names TEXT[] := ARRAY['志明', '淑芬', '建國', '美玲', '宗翰', '雅雯', '俊賢', '秀蘭'];
BEGIN
  SELECT id
  INTO demo_campus_id
  FROM public.campuses
  WHERE org_id = demo_org_id
    AND name = demo_campus_name
  LIMIT 1;

  IF demo_campus_id IS NULL THEN
    RAISE EXCEPTION 'Attendance seed campus not found: %', demo_campus_name;
  END IF;

  SELECT id INTO math_teacher_id FROM public.staff
    WHERE org_id = demo_org_id AND user_id = math_teacher_user_id LIMIT 1;
  SELECT id INTO english_teacher_id FROM public.staff
    WHERE org_id = demo_org_id AND user_id = english_teacher_user_id LIMIT 1;
  SELECT id INTO science_teacher_id FROM public.staff
    WHERE org_id = demo_org_id AND user_id = science_teacher_user_id LIMIT 1;

  SELECT id
  INTO math_course_id
  FROM public.courses
  WHERE org_id = demo_org_id
    AND campus_id = demo_campus_id
    AND name = '數學 九年級會考總複習班'
  LIMIT 1;

  SELECT id
  INTO english_course_id
  FROM public.courses
  WHERE org_id = demo_org_id
    AND campus_id = demo_campus_id
    AND name = '英文 八年級重點進階班'
  LIMIT 1;

  SELECT id
  INTO science_course_id
  FROM public.courses
  WHERE org_id = demo_org_id
    AND campus_id = demo_campus_id
    AND name = '自然 高一銜接先修班'
  LIMIT 1;

  IF math_course_id IS NULL OR english_course_id IS NULL OR science_course_id IS NULL THEN
    RAISE EXCEPTION 'Attendance seed courses not found for campus %', demo_campus_name;
  END IF;

  -- 先 seed 這批出勤測試學生會用到的 schools（去重，冪等）
  INSERT INTO public.schools (org_id, name)
  SELECT DISTINCT demo_org_id, school_name
  FROM UNNEST(student_schools) AS school_name
  ON CONFLICT (org_id, name) DO NOTHING;

  FOR student_index IN 1..12 LOOP
    v_student_id := format('61000000-0000-0000-0000-%s', lpad(student_index::text, 12, '0'))::uuid;

    INSERT INTO public.students (id, org_id, name, grade, school_id, email, is_active)
    VALUES (
      v_student_id,
      demo_org_id,
      student_names[student_index],
      student_grades[student_index]::public.grade_level,
      (SELECT id FROM public.schools
        WHERE org_id = demo_org_id
          AND name = student_schools[student_index]
        LIMIT 1),
      format('attendance-student-%s@demo.clessia.app', lpad(student_index::text, 2, '0')),
      TRUE
    )
    ON CONFLICT DO NOTHING;

    -- 家長帳號與親子關聯
    --
    -- **這批學生原本一個家長都沒有。** 上面那個 block 建的 15 位學生各有一位家長，
    -- 但**在籍到三個示範班的是這裡的 12 位**，而他們沒有 —— 結果是整條家長端流程
    -- （家長登入、看孩子的出缺席、請假）對示範班的學生完全跑不動，
    -- 而症狀只是「查不到資料」，看起來像功能沒做。
    --
    -- UUID 前綴用 `51000000-`，跟上面那批（`50000000-`）分開，兩邊的清理互不干擾。
    v_parent_user_id := format('51000000-0000-0000-%s-%s',
      lpad(student_index::text, 4, '0'),
      lpad(student_index::text, 12, '0')
    );

    INSERT INTO public.ba_user (id, name, email, "emailVerified", username, "orgId", "createdAt", "updatedAt")
    VALUES (
      v_parent_user_id,
      parent_last_names[((student_index - 1) % 8) + 1] || parent_given_names[((student_index - 1) % 8) + 1],
      format('attendance-parent-%s@demo.clessia.app', lpad(student_index::text, 2, '0')),
      true,
      -- 電話當帳號；乘一個跟上面那批不同的係數，避免撞號（username 是 UNIQUE）
      '09' || LPAD((student_index * 87654321 % 100000000)::TEXT, 8, '0'),
      demo_org_id,
      NOW(),
      NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      email = EXCLUDED.email,
      "orgId" = EXCLUDED."orgId",
      "updatedAt" = NOW();

-- **家長角色** —— 沒有這一行，roleGuard('parent') 會擋掉所有 /parent/**，
    -- 於是家長端在本機**連一次都打不開**（2026-09-06 #518：user_roles 的分佈
    -- 是 teacher 88 / admin 12 / parent 0，而 parents 表有 15 筆、關聯也齊）。
    -- 寫法照 admin / teacher 的既有先例：user_roles 是業務表不是 ba_*，
    -- 直寫不違反 c2；AGENTS.md 的 admin.createUser() 講的是**建使用者**，
    -- 這裡是替既有使用者補角色。
    INSERT INTO public.user_roles (user_id, role, permissions)
    VALUES (v_parent_user_id, 'parent', '[]'::jsonb)
    ON CONFLICT (user_id, role) DO NOTHING;

    -- `parents` 沒有唯一鍵，只能自己比 user_id
    SELECT id INTO v_parent_id FROM public.parents WHERE user_id = v_parent_user_id;
    IF v_parent_id IS NULL THEN
      INSERT INTO public.parents (org_id, user_id, name, status)
      VALUES (
        demo_org_id,
        v_parent_user_id,
        parent_last_names[((student_index - 1) % 8) + 1] || parent_given_names[((student_index - 1) % 8) + 1],
        'active'
      )
      RETURNING id INTO v_parent_id;
    END IF;

    INSERT INTO public.parent_student_relations (parent_id, student_id, relation, is_primary)
    VALUES (v_parent_id, v_student_id, 'parent', TRUE)
    ON CONFLICT (parent_id, student_id) DO NOTHING;
  END LOOP;

  INSERT INTO public.classes (
    id,
    org_id,
    campus_id,
    course_id,
    name,
    max_students,
    grade_levels,
    is_active,
    start_date,
    updated_by
  )
  VALUES
    (
      math_class_id,
      demo_org_id,
      demo_campus_id,
      math_course_id,
      '數學班 A',
      20,
      ARRAY['J1', 'J2', 'J3'],
      TRUE,
      CURRENT_DATE - 30,
      math_teacher_user_id
    ),
    (
      english_class_id,
      demo_org_id,
      demo_campus_id,
      english_course_id,
      '英文班 B',
      20,
      ARRAY['J2', 'J3', 'S1'],
      TRUE,
      CURRENT_DATE - 30,
      english_teacher_user_id
    ),
    (
      science_class_id,
      demo_org_id,
      demo_campus_id,
      science_course_id,
      '自然班 C',
      20,
      ARRAY['J1', 'J2', 'S1', 'S2'],
      TRUE,
      CURRENT_DATE - 30,
      science_teacher_user_id
    )
  ON CONFLICT DO NOTHING;

  INSERT INTO public.enrollments (
    org_id,
    class_id,
    student_id,
    status,
    effective_from,
    created_by
  )
  SELECT
    demo_org_id,
    math_class_id,
    format('61000000-0000-0000-0000-%s', lpad(student_no::text, 12, '0'))::uuid,
    'active'::public.enrollment_status,
    CURRENT_DATE - 30,
    math_teacher_user_id
  FROM generate_series(1, 8) AS student_no
  ON CONFLICT DO NOTHING;

  INSERT INTO public.enrollments (
    org_id,
    class_id,
    student_id,
    status,
    effective_from,
    created_by
  )
  SELECT
    demo_org_id,
    english_class_id,
    format('61000000-0000-0000-0000-%s', lpad(student_no::text, 12, '0'))::uuid,
    'active'::public.enrollment_status,
    CURRENT_DATE - 30,
    english_teacher_user_id
  FROM generate_series(5, 12) AS student_no
  ON CONFLICT DO NOTHING;

  INSERT INTO public.enrollments (
    org_id,
    class_id,
    student_id,
    status,
    effective_from,
    created_by
  )
  SELECT
    demo_org_id,
    science_class_id,
    science_students.s_id,
    'active'::public.enrollment_status,
    CURRENT_DATE - 30,
    science_teacher_user_id
  FROM (
    SELECT format('61000000-0000-0000-0000-%s', lpad(student_no::text, 12, '0'))::uuid AS s_id
    FROM generate_series(1, 4) AS student_no
    UNION ALL
    SELECT format('61000000-0000-0000-0000-%s', lpad(student_no::text, 12, '0'))::uuid AS s_id
    FROM generate_series(9, 12) AS student_no
  ) AS science_students
  ON CONFLICT DO NOTHING;

  -- ===== 計費地基（P1）=====
  -- 「期」是機構自建的具名日期區間，不是 enum —— 見 kb/wiki/rules/billing-rules.md
  -- 期屬於期制（billing-rules 規則 1）：同期制的期不重疊，不同期制可以重疊。
  -- 兩個期制：學期制收國中主科；會考衝刺制的期跟學期制重疊 —— 示範「跨期制互不影響」
  INSERT INTO public.billing_calendars (org_id, name, description)
  VALUES
    (demo_org_id, '國中部學期制', '上學期＋暑假、下學期＋寒假，一年兩期'),
    (demo_org_id, '會考衝刺制', '會考前的衝刺檔期，跟學期不同步')
  ON CONFLICT (org_id, name) DO NOTHING;

  INSERT INTO public.billing_periods (org_id, calendar_id, name, start_date, end_date)
  SELECT demo_org_id, bc.id, p.name, p.start_date, p.end_date
    FROM (VALUES
      ('國中部學期制', '2026 上學期 + 暑假', DATE '2026-02-01', DATE '2026-08-31'),
      ('國中部學期制', '2026 下學期 + 寒假', DATE '2026-09-01', DATE '2027-01-31'),
      ('會考衝刺制', '2027 會考衝刺', DATE '2027-01-15', DATE '2027-05-20')
    ) AS p(calendar_name, name, start_date, end_date)
    JOIN public.billing_calendars bc ON bc.org_id = demo_org_id AND bc.name = p.calendar_name
  ON CONFLICT (org_id, name) DO NOTHING;

  -- 價目表只給定價。實際談定的金額在 enrollments.agreed_amount（議價是常態）。
  -- 期繳方案一定指一個期制（fee_templates_calendar_mode_check），其他模式一定不指；
  -- 堂數包一定有堂數（fee_templates_session_count_mode_check），其他模式一定沒有
  INSERT INTO public.fee_templates (org_id, name, billing_mode, amount, calendar_id, session_count)
  VALUES
    (demo_org_id, '國中主科月繳', 'monthly'::public.billing_mode, 4500, NULL, NULL),
    (demo_org_id, '國中主科期繳', 'period'::public.billing_mode, 24000,
      (SELECT id FROM public.billing_calendars WHERE org_id = demo_org_id AND name = '國中部學期制'), NULL),
    (demo_org_id, '才藝班 10 堂', 'session_pack'::public.billing_mode, 6000, NULL, 10)
  ON CONFLICT (org_id, name) DO NOTHING;

  -- 讓 demo 報名帶上計費資料：數學班月繳、英文班期繳（同一批學生兩種模式並存，
  -- 正是「計費模式掛在報名上而不是班級上」要示範的情境）。自然班刻意留白 ——
  -- 「還沒決定計費方式」是真實狀態，nullable 不是偷懶。
  UPDATE public.enrollments e
     SET billing_mode = 'monthly'::public.billing_mode,
         fee_template_id = (SELECT id FROM public.fee_templates
                             WHERE org_id = demo_org_id AND name = '國中主科月繳'),
         agreed_amount = 4500
   WHERE e.class_id = math_class_id AND e.billing_mode IS NULL;

  UPDATE public.enrollments e
     SET billing_mode = 'period'::public.billing_mode,
         fee_template_id = (SELECT id FROM public.fee_templates
                             WHERE org_id = demo_org_id AND name = '國中主科期繳'),
         -- 議價示範：定價 24000，這班談成 22000
         agreed_amount = 22000,
         adjustment_note = '舊生續讀，老闆同意折 2000'
   WHERE e.class_id = english_class_id AND e.billing_mode IS NULL;

  -- ===== 帳單與收款（P1 A2）=====
  -- 一張部分繳的帳單：規則 6 的「定金」就長這樣 —— 報名時開全額，定金是第一筆部分收款，
  -- 帳單自動變「部分繳」，系統不需要「定金」這個概念。
  INSERT INTO public.invoices (id, org_id, campus_id, student_id, issued_at, due_date, note)
  SELECT
    '71000000-0000-0000-0000-000000000001',
    demo_org_id,
    (SELECT campus_id FROM public.classes WHERE id = math_class_id),
    e.student_id,
    CURRENT_DATE - 20,
    CURRENT_DATE - 6,
    '三月學費（示範：定金已收、尾款未繳）'
  FROM public.enrollments e
  WHERE e.class_id = math_class_id
  ORDER BY e.created_at
  LIMIT 1
  ON CONFLICT DO NOTHING;

  INSERT INTO public.invoice_items (invoice_id, type, enrollment_id, amount, period_month, note)
  SELECT
    '71000000-0000-0000-0000-000000000001',
    'tuition'::public.invoice_item_type,
    e.id,
    4500,
    date_trunc('month', CURRENT_DATE)::date,
    NULL
  FROM public.enrollments e
  WHERE e.class_id = math_class_id
  ORDER BY e.created_at
  LIMIT 1
  ON CONFLICT DO NOTHING;

  -- receipt_no 由 trigger 指派，這裡不給
  INSERT INTO public.payment_records (org_id, invoice_id, kind, amount, method, paid_at, note)
  VALUES
    (demo_org_id, '71000000-0000-0000-0000-000000000001', 'payment'::public.payment_kind,
     1000, 'cash'::public.payment_method, CURRENT_DATE - 20, '定金'),
    -- 退費記為 kind='refund'、金額恆正 —— 正負由 kind 決定不靠符號
    (demo_org_id, '71000000-0000-0000-0000-000000000001', 'refund'::public.payment_kind,
     200, 'transfer'::public.payment_method, CURRENT_DATE - 3, '多收，退回');

  INSERT INTO public.payment_reminders (invoice_id, method, note)
  VALUES ('71000000-0000-0000-0000-000000000001', 'line'::public.reminder_method, '已用 LINE 提醒一次');

  -- 堂數制：自然班示範。請假扣堂打開，好讓 leave_deducts_session 兩種值都有 demo
  UPDATE public.classes SET leave_deducts_session = true WHERE id = science_class_id;

  INSERT INTO public.session_packs (org_id, enrollment_id, purchased_count, purchased_at, note)
  SELECT demo_org_id, e.id, 10, CURRENT_DATE - 40, '示範：買 10 堂'
  FROM public.enrollments e
  WHERE e.class_id = science_class_id
  ORDER BY e.created_at
  LIMIT 1
  ON CONFLICT DO NOTHING;

  -- ===== 餐務（P1 A3）=====
  -- 餐費預設單價 + 一部分學生預設訂餐（opt-in，meal-rules 規則 1：有上課 ≠ 有訂餐）
  UPDATE public.organizations SET meal_default_price = 65 WHERE id = demo_org_id;

  UPDATE public.students SET meal_default = true
   WHERE id IN (
     SELECT format('61000000-0000-0000-0000-%s', lpad(student_no::text, 12, '0'))::uuid
     FROM generate_series(1, 6) AS student_no
   );

  -- 上個月的餐記錄：大部分要收費，一筆刻意 chargeable = false
  -- （規則 3：「便當已經送到了」那種狀況是人工裁量，不是自動規則）
  INSERT INTO public.meal_records (org_id, campus_id, student_id, meal_date, ordered, chargeable, unit_price)
  SELECT
    demo_org_id,
    (SELECT campus_id FROM public.classes WHERE id = math_class_id),
    s.id,
    d::date,
    true,
    -- 每個學生的第一天示範一筆「訂了但不收費」
    NOT (d::date = (CURRENT_DATE - 10)),
    65
  FROM public.students s
  CROSS JOIN generate_series(CURRENT_DATE - 10, CURRENT_DATE - 8, INTERVAL '1 day') AS d
  WHERE s.meal_default
  ON CONFLICT (student_id, meal_date) DO NOTHING;

  -- 時段從班級開課日起生效（#1100 #22）。唯一鍵換成排除約束後 ON CONFLICT 不能指定欄位做 DO UPDATE，
  -- 改成 DO NOTHING（seed 只在 db:reset 的空庫上跑，本來就不會撞）
  INSERT INTO public.schedules (
    class_id,
    weekday,
    start_time,
    end_time,
    teacher_id,
    effective_from,
    effective_to
  )
  SELECT v.class_id, v.weekday, v.start_time, v.end_time, v.teacher_id, c.start_date, NULL
  FROM (
    VALUES
      (math_class_id, 1, '10:00'::time, '12:00'::time, math_teacher_id),
      (math_class_id, 3, '10:00'::time, '12:00'::time, math_teacher_id),
      (math_class_id, 5, '10:00'::time, '12:00'::time, math_teacher_id),
      (english_class_id, 2, '14:00'::time, '16:00'::time, english_teacher_id),
      (english_class_id, 4, '14:00'::time, '16:00'::time, english_teacher_id),
      (science_class_id, 6, '09:00'::time, '11:00'::time, science_teacher_id)
  ) AS v(class_id, weekday, start_time, end_time, teacher_id)
  JOIN public.classes c ON c.id = v.class_id
  ON CONFLICT DO NOTHING;

  INSERT INTO public.events (
    id,
    org_id,
    event_type,
    title,
    campus_id,
    event_date,
    start_time,
    end_time
  )
  SELECT
    (
      substr(event_hash, 1, 8) || '-' ||
      substr(event_hash, 9, 4) || '-' ||
      substr(event_hash, 13, 4) || '-' ||
      substr(event_hash, 17, 4) || '-' ||
      substr(event_hash, 21, 12)
    )::uuid,
    demo_org_id,
    'session'::public.event_type,
    '數學班 A',
    demo_campus_id,
    event_date,
    '10:00'::time,
    '12:00'::time
  FROM (
    SELECT session_day::date AS event_date, md5('attendance-math-' || session_day::date::text) AS event_hash
    FROM generate_series(CURRENT_DATE - 14, CURRENT_DATE + 7, '1 day'::interval) AS session_day
    WHERE EXTRACT(DOW FROM session_day) IN (1, 3, 5)
  ) AS math_events
  ON CONFLICT DO NOTHING;

  INSERT INTO public.events (
    id,
    org_id,
    event_type,
    title,
    campus_id,
    event_date,
    start_time,
    end_time
  )
  SELECT
    (
      substr(event_hash, 1, 8) || '-' ||
      substr(event_hash, 9, 4) || '-' ||
      substr(event_hash, 13, 4) || '-' ||
      substr(event_hash, 17, 4) || '-' ||
      substr(event_hash, 21, 12)
    )::uuid,
    demo_org_id,
    'session'::public.event_type,
    '英文班 B',
    demo_campus_id,
    event_date,
    '14:00'::time,
    '16:00'::time
  FROM (
    SELECT session_day::date AS event_date, md5('attendance-english-' || session_day::date::text) AS event_hash
    FROM generate_series(CURRENT_DATE - 14, CURRENT_DATE + 7, '1 day'::interval) AS session_day
    WHERE EXTRACT(DOW FROM session_day) IN (2, 4)
  ) AS english_events
  ON CONFLICT DO NOTHING;

  INSERT INTO public.events (
    id,
    org_id,
    event_type,
    title,
    campus_id,
    event_date,
    start_time,
    end_time
  )
  SELECT
    (
      substr(event_hash, 1, 8) || '-' ||
      substr(event_hash, 9, 4) || '-' ||
      substr(event_hash, 13, 4) || '-' ||
      substr(event_hash, 17, 4) || '-' ||
      substr(event_hash, 21, 12)
    )::uuid,
    demo_org_id,
    'session'::public.event_type,
    '自然班 C',
    demo_campus_id,
    event_date,
    '09:00'::time,
    '11:00'::time
  FROM (
    SELECT session_day::date AS event_date, md5('attendance-science-' || session_day::date::text) AS event_hash
    FROM generate_series(CURRENT_DATE - 14, CURRENT_DATE + 7, '1 day'::interval) AS session_day
    WHERE EXTRACT(DOW FROM session_day) = 6
  ) AS science_events
  ON CONFLICT DO NOTHING;

  -- sessions rows（讓 events JOIN sessions 能取得 class_id）
  INSERT INTO public.sessions (
    org_id, class_id, schedule_id, session_date, start_time, end_time, teacher_id, assignment_status, event_id
  )
  SELECT
    demo_org_id,
    math_class_id,
    (
      SELECT sch.id
      FROM public.schedules sch
      WHERE sch.class_id = math_class_id
        AND sch.weekday = EXTRACT(ISODOW FROM event_date)::smallint
        AND sch.start_time = '10:00'::time
      LIMIT 1
    ),
    event_date,
    '10:00'::time,
    '12:00'::time,
    math_teacher_id::uuid,
    'assigned'::public.session_assignment_status,
    (
      substr(event_hash, 1, 8) || '-' ||
      substr(event_hash, 9, 4) || '-' ||
      substr(event_hash, 13, 4) || '-' ||
      substr(event_hash, 17, 4) || '-' ||
      substr(event_hash, 21, 12)
    )::uuid
  FROM (
    SELECT session_day::date AS event_date, md5('attendance-math-' || session_day::date::text) AS event_hash
    FROM generate_series(CURRENT_DATE - 14, CURRENT_DATE + 7, '1 day'::interval) AS session_day
    WHERE EXTRACT(DOW FROM session_day) IN (1, 3, 5)
  ) AS math_ev
  ON CONFLICT (class_id, session_date, start_time) DO NOTHING;

  INSERT INTO public.sessions (
    org_id, class_id, schedule_id, session_date, start_time, end_time, teacher_id, assignment_status, event_id
  )
  SELECT
    demo_org_id,
    english_class_id,
    (
      SELECT sch.id
      FROM public.schedules sch
      WHERE sch.class_id = english_class_id
        AND sch.weekday = EXTRACT(ISODOW FROM event_date)::smallint
        AND sch.start_time = '14:00'::time
      LIMIT 1
    ),
    event_date,
    '14:00'::time,
    '16:00'::time,
    english_teacher_id::uuid,
    'assigned'::public.session_assignment_status,
    (
      substr(event_hash, 1, 8) || '-' ||
      substr(event_hash, 9, 4) || '-' ||
      substr(event_hash, 13, 4) || '-' ||
      substr(event_hash, 17, 4) || '-' ||
      substr(event_hash, 21, 12)
    )::uuid
  FROM (
    SELECT session_day::date AS event_date, md5('attendance-english-' || session_day::date::text) AS event_hash
    FROM generate_series(CURRENT_DATE - 14, CURRENT_DATE + 7, '1 day'::interval) AS session_day
    WHERE EXTRACT(DOW FROM session_day) IN (2, 4)
  ) AS english_ev
  ON CONFLICT (class_id, session_date, start_time) DO NOTHING;

  INSERT INTO public.sessions (
    org_id, class_id, schedule_id, session_date, start_time, end_time, teacher_id, assignment_status, event_id
  )
  SELECT
    demo_org_id,
    science_class_id,
    (
      SELECT sch.id
      FROM public.schedules sch
      WHERE sch.class_id = science_class_id
        AND sch.weekday = EXTRACT(ISODOW FROM event_date)::smallint
        AND sch.start_time = '09:00'::time
      LIMIT 1
    ),
    event_date,
    '09:00'::time,
    '11:00'::time,
    science_teacher_id::uuid,
    'assigned'::public.session_assignment_status,
    (
      substr(event_hash, 1, 8) || '-' ||
      substr(event_hash, 9, 4) || '-' ||
      substr(event_hash, 13, 4) || '-' ||
      substr(event_hash, 17, 4) || '-' ||
      substr(event_hash, 21, 12)
    )::uuid
  FROM (
    SELECT session_day::date AS event_date, md5('attendance-science-' || session_day::date::text) AS event_hash
    FROM generate_series(CURRENT_DATE - 14, CURRENT_DATE + 7, '1 day'::interval) AS session_day
    WHERE EXTRACT(DOW FROM session_day) = 6
  ) AS science_ev
  ON CONFLICT (class_id, session_date, start_time) DO NOTHING;

  INSERT INTO public.attendance_records (
    org_id,
    event_id,
    student_id,
    status,
    note,
    recorded_by,
    recorded_by_role
  )
  WITH past_events AS (
    SELECT
      e.id,
      e.org_id,
      e.title,
      row_number() OVER (PARTITION BY e.title ORDER BY e.event_date, e.start_time, e.id) AS event_rank
    FROM public.events e
    WHERE e.org_id = demo_org_id
      AND e.title IN ('數學班 A', '英文班 B', '自然班 C')
      AND (e.event_date + e.start_time) < NOW()
  ),
  active_enrollments AS (
    SELECT enr.class_id, enr.student_id
    FROM public.enrollments enr
    WHERE enr.org_id = demo_org_id
      AND class_id IN (math_class_id, english_class_id, science_class_id)
      AND status = 'active'
      AND effective_from <= CURRENT_DATE
      AND (effective_to IS NULL OR effective_to >= CURRENT_DATE)
  )
  SELECT
    demo_org_id,
    past_events.id,
    active_enrollments.student_id,
    CASE
      WHEN past_events.title = '數學班 A'
        AND past_events.event_rank = 1
        AND active_enrollments.student_id = '61000000-0000-0000-0000-000000000001'::uuid
        THEN 'absent'::public.attendance_status
      WHEN past_events.title = '英文班 B'
        AND past_events.event_rank = 1
        AND active_enrollments.student_id = '61000000-0000-0000-0000-000000000005'::uuid
        THEN 'absent'::public.attendance_status
      WHEN past_events.title = '自然班 C'
        AND past_events.event_rank = 1
        AND active_enrollments.student_id = '61000000-0000-0000-0000-000000000009'::uuid
        THEN 'absent'::public.attendance_status
      ELSE 'present'::public.attendance_status
    END,
    CASE
      WHEN past_events.title = '數學班 A'
        AND past_events.event_rank = 1
        AND active_enrollments.student_id = '61000000-0000-0000-0000-000000000001'::uuid
        THEN '固定測試缺席'
      WHEN past_events.title = '英文班 B'
        AND past_events.event_rank = 1
        AND active_enrollments.student_id = '61000000-0000-0000-0000-000000000005'::uuid
        THEN '固定測試缺席'
      WHEN past_events.title = '自然班 C'
        AND past_events.event_rank = 1
        AND active_enrollments.student_id = '61000000-0000-0000-0000-000000000009'::uuid
        THEN '固定測試缺席'
      ELSE NULL
    END,
    CASE past_events.title
      WHEN '數學班 A' THEN math_teacher_user_id
      WHEN '英文班 B' THEN english_teacher_user_id
      ELSE science_teacher_user_id
    END,
    'teacher'
  FROM past_events
  JOIN active_enrollments
    ON active_enrollments.class_id = CASE past_events.title
      WHEN '數學班 A' THEN math_class_id
      WHEN '英文班 B' THEN english_class_id
      ELSE science_class_id
    END
  ON CONFLICT DO NOTHING;

  UPDATE public.events
  SET attendance_taken_at = NOW()
  WHERE org_id = demo_org_id
    AND title = '數學班 A'
    AND event_date = CURRENT_DATE;
END $$;

-- ============================================================
-- EXAM & SCORE SEED DATA
-- ============================================================
DO $$
DECLARE
  demo_org_id UUID := '11111111-1111-1111-1111-111111111111';
  demo_campus_id UUID;
  demo_admin_id TEXT := '22222222-2222-2222-2222-222222222222';
  -- class ids (from attendance seed)
  math_class_id UUID := '62000000-0000-0000-0000-000000000001';
  english_class_id UUID := '62000000-0000-0000-0000-000000000002';
  science_class_id UUID := '62000000-0000-0000-0000-000000000003';
  -- subject ids (looked up)
  math_subject_id UUID;
  english_subject_id UUID;
  science_subject_id UUID;
  chinese_subject_id UUID;
  social_subject_id UUID;
  -- academy exam ids
  ae_math_quiz_1 UUID := '70000000-0000-0000-0000-000000000001';
  ae_math_quiz_2 UUID := '70000000-0000-0000-0000-000000000002';
  ae_english_mock UUID := '70000000-0000-0000-0000-000000000003';
  ae_science_quiz UUID := '70000000-0000-0000-0000-000000000004';
  ae_math_placement UUID := '70000000-0000-0000-0000-000000000005';
  ae_closed_exam UUID := '70000000-0000-0000-0000-000000000006';
  -- term exam ids
  te_114_1_mid UUID := '71000000-0000-0000-0000-000000000001';
  te_114_1_fin UUID := '71000000-0000-0000-0000-000000000002';
  te_113_2_fin UUID := '71000000-0000-0000-0000-000000000003';
  -- student base
  s_id UUID;
  i INTEGER;
  v_score NUMERIC(6,2);
BEGIN
  -- Look up campus
  SELECT id INTO demo_campus_id
  FROM public.campuses
  WHERE org_id = demo_org_id AND name = '示範分校01'
  LIMIT 1;

  -- Look up subjects
  SELECT id INTO math_subject_id FROM public.subjects WHERE org_id = demo_org_id AND name = '數學';
  SELECT id INTO english_subject_id FROM public.subjects WHERE org_id = demo_org_id AND name = '英文';
  SELECT id INTO science_subject_id FROM public.subjects WHERE org_id = demo_org_id AND name = '自然';
  SELECT id INTO chinese_subject_id FROM public.subjects WHERE org_id = demo_org_id AND name = '國文';
  SELECT id INTO social_subject_id FROM public.subjects WHERE org_id = demo_org_id AND name = '社會';

  -- Cleanup previous exam seed data
  DELETE FROM public.academy_scores WHERE exam_id IN (
    ae_math_quiz_1, ae_math_quiz_2, ae_english_mock, ae_science_quiz, ae_math_placement, ae_closed_exam
  );
  DELETE FROM public.academy_exam_classes WHERE exam_id IN (
    ae_math_quiz_1, ae_math_quiz_2, ae_english_mock, ae_science_quiz, ae_math_placement, ae_closed_exam
  );
  DELETE FROM public.academy_exams WHERE id IN (
    ae_math_quiz_1, ae_math_quiz_2, ae_english_mock, ae_science_quiz, ae_math_placement, ae_closed_exam
  );
  DELETE FROM public.school_scores WHERE school_exam_id IN (te_114_1_mid, te_114_1_fin, te_113_2_fin);
  DELETE FROM public.school_exams WHERE id IN (te_114_1_mid, te_114_1_fin, te_113_2_fin);

  -- ========================================
  -- ACADEMY EXAMS (6 exams)
  -- ========================================

  -- 1. 數學小考 第1回 (active, has scores)
  INSERT INTO public.academy_exams (id, org_id, campus_id, name, exam_type, subject_id, exam_date, total_score, scope_note, status, created_by)
  VALUES (ae_math_quiz_1, demo_org_id, demo_campus_id, '數學小考 第1回', 'quiz', math_subject_id, CURRENT_DATE - INTERVAL '14 days', 100, '第一章 整數與分數', 'active', demo_admin_id);

  INSERT INTO public.academy_exam_classes (exam_id, class_id) VALUES
    (ae_math_quiz_1, math_class_id);

  -- 2. 數學小考 第2回 (active, no scores yet)
  INSERT INTO public.academy_exams (id, org_id, campus_id, name, exam_type, subject_id, exam_date, total_score, scope_note, status, created_by)
  VALUES (ae_math_quiz_2, demo_org_id, demo_campus_id, '數學小考 第2回', 'quiz', math_subject_id, CURRENT_DATE - INTERVAL '3 days', 100, '第二章 一元一次方程式', 'active', demo_admin_id);

  INSERT INTO public.academy_exam_classes (exam_id, class_id) VALUES
    (ae_math_quiz_2, math_class_id);

  -- 3. 英文模擬考 (active, has scores)
  INSERT INTO public.academy_exams (id, org_id, campus_id, name, exam_type, subject_id, exam_date, total_score, scope_note, status, created_by)
  VALUES (ae_english_mock, demo_org_id, demo_campus_id, '英文模擬考 April', 'mock_exam', english_subject_id, CURRENT_DATE - INTERVAL '7 days', 100, 'Units 1-4', 'active', demo_admin_id);

  INSERT INTO public.academy_exam_classes (exam_id, class_id) VALUES
    (ae_english_mock, english_class_id);

  -- 4. 自然隨堂測驗 (active, has scores)
  INSERT INTO public.academy_exams (id, org_id, campus_id, name, exam_type, subject_id, exam_date, total_score, scope_note, status, created_by)
  VALUES (ae_science_quiz, demo_org_id, demo_campus_id, '自然隨堂測驗', 'quiz', science_subject_id, CURRENT_DATE - INTERVAL '5 days', 50, '力學與運動', 'active', demo_admin_id);

  INSERT INTO public.academy_exam_classes (exam_id, class_id) VALUES
    (ae_science_quiz, science_class_id);

  -- 5. 數學分級測驗 (active, multi-class, has scores)
  INSERT INTO public.academy_exams (id, org_id, campus_id, name, exam_type, subject_id, exam_date, total_score, scope_note, status, created_by)
  VALUES (ae_math_placement, demo_org_id, demo_campus_id, '數學分級測驗', 'placement_test', math_subject_id, CURRENT_DATE - INTERVAL '21 days', 100, '國中數學綜合評量', 'active', demo_admin_id);

  INSERT INTO public.academy_exam_classes (exam_id, class_id) VALUES
    (ae_math_placement, math_class_id),
    (ae_math_placement, science_class_id);

  -- 6. 已結案的考試 (closed)
  INSERT INTO public.academy_exams (id, org_id, campus_id, name, exam_type, subject_id, exam_date, total_score, scope_note, status, created_by)
  VALUES (ae_closed_exam, demo_org_id, demo_campus_id, '英文期末總複習考', 'mock_exam', english_subject_id, CURRENT_DATE - INTERVAL '60 days', 100, 'Final review', 'closed', demo_admin_id);

  INSERT INTO public.academy_exam_classes (exam_id, class_id) VALUES
    (ae_closed_exam, english_class_id);

  -- ========================================
  -- ACADEMY SCORES
  -- ========================================

  -- Exam 1: 數學小考 第1回 — 12 students from math_class (students 1-8 enrolled)
  FOR i IN 1..8 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;
    v_score := CASE
      WHEN i = 3 THEN NULL  -- student 3 is absent
      ELSE (55 + random() * 45)::numeric(6,2)
    END;
    INSERT INTO public.academy_scores (exam_id, student_id, score, status, notes, created_by)
    VALUES (
      ae_math_quiz_1,
      s_id,
      v_score,
      CASE WHEN i = 3 THEN 'absent'::public.score_status ELSE 'scored'::public.score_status END,
      CASE WHEN i = 3 THEN '當天請病假' ELSE NULL END,
      demo_admin_id
    ) ON CONFLICT DO NOTHING;
  END LOOP;

  -- Exam 3: 英文模擬考 — students 1-8 (english_class)
  FOR i IN 1..8 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;
    v_score := CASE
      WHEN i = 5 THEN NULL  -- student 5 absent
      WHEN i = 7 THEN NULL  -- student 7 makeup pending
      ELSE (40 + random() * 60)::numeric(6,2)
    END;
    INSERT INTO public.academy_scores (exam_id, student_id, score, status, notes, created_by)
    VALUES (
      ae_english_mock,
      s_id,
      v_score,
      CASE
        WHEN i = 5 THEN 'absent'::public.score_status
        WHEN i = 7 THEN 'makeup'::public.score_status
        ELSE 'scored'::public.score_status
      END,
      CASE
        WHEN i = 5 THEN '出國'
        WHEN i = 7 THEN '等待補考'
        ELSE NULL
      END,
      demo_admin_id
    ) ON CONFLICT DO NOTHING;
  END LOOP;

  -- Exam 4: 自然隨堂測驗 — students 5-12 (science_class, total=50)
  FOR i IN 5..12 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;
    v_score := (20 + random() * 30)::numeric(6,2);
    INSERT INTO public.academy_scores (exam_id, student_id, score, status, notes, created_by)
    VALUES (ae_science_quiz, s_id, v_score, 'scored'::public.score_status, NULL, demo_admin_id)
    ON CONFLICT DO NOTHING;
  END LOOP;

  -- Exam 5: 數學分級測驗 — students 1-12 (multi-class)
  FOR i IN 1..12 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;
    v_score := (30 + random() * 70)::numeric(6,2);
    INSERT INTO public.academy_scores (exam_id, student_id, score, status, notes, created_by)
    VALUES (ae_math_placement, s_id, v_score, 'scored'::public.score_status, NULL, demo_admin_id)
    ON CONFLICT DO NOTHING;
  END LOOP;

  -- Exam 6: 已結案英文考 — students 1-8
  FOR i IN 1..8 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;
    v_score := (50 + random() * 50)::numeric(6,2);
    INSERT INTO public.academy_scores (exam_id, student_id, score, status, notes, created_by)
    VALUES (ae_closed_exam, s_id, v_score, 'scored'::public.score_status, NULL, demo_admin_id)
    ON CONFLICT DO NOTHING;
  END LOOP;

  -- ========================================
  -- TERM EXAMS (3 exams — 綁到第一所 demo school)
  -- ========================================

  DECLARE
    demo_school_id uuid;
  BEGIN
    SELECT id INTO demo_school_id
      FROM public.schools
      WHERE org_id = demo_org_id
      ORDER BY name
      LIMIT 1;

    IF demo_school_id IS NULL THEN
      RAISE EXCEPTION 'No school found for demo_org; cannot seed school_exams';
    END IF;

    -- 1. 114學年 第1學期 段考
    INSERT INTO public.school_exams (id, org_id, school_id, academic_year, semester, exam_type, subject_id, name, label, exam_date, status)
    VALUES (te_114_1_mid, demo_org_id, demo_school_id, 114, 1, 'term_exam', NULL, NULL, '114-1 段考', CURRENT_DATE - INTERVAL '30 days', 'active');

    -- 2. 114學年 第1學期 段考（第二次）
    INSERT INTO public.school_exams (id, org_id, school_id, academic_year, semester, exam_type, subject_id, name, label, exam_date, status)
    VALUES (te_114_1_fin, demo_org_id, demo_school_id, 114, 1, 'term_exam', NULL, '第二次', '114-1 段考 · 第二次', CURRENT_DATE - INTERVAL '7 days', 'active');

    -- 3. 113學年 第2學期 段考 (closed)
    INSERT INTO public.school_exams (id, org_id, school_id, academic_year, semester, exam_type, subject_id, name, label, exam_date, status)
    VALUES (te_113_2_fin, demo_org_id, demo_school_id, 113, 2, 'term_exam', NULL, NULL, '113-2 段考', CURRENT_DATE - INTERVAL '180 days', 'closed');
  END;

  -- ========================================
  -- TERM SCORES
  -- ========================================

  -- 114-1 段考: 學生 1-8, 各 5 科 (國英數自社)
  FOR i IN 1..8 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;

    INSERT INTO public.school_scores (school_exam_id, student_id, subject_id, score, status, notes, created_by)
    VALUES
      (te_114_1_mid, s_id, chinese_subject_id, (50 + random() * 50)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_mid, s_id, english_subject_id, (40 + random() * 60)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_mid, s_id, math_subject_id,    (35 + random() * 65)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_mid, s_id, science_subject_id,  (45 + random() * 55)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_mid, s_id, social_subject_id,   (55 + random() * 45)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id)
    ON CONFLICT DO NOTHING;
  END LOOP;

  -- 114-1 段考（第二次）: 學生 1-6 已登錄, 7-8 尚未登錄（模擬部分登錄狀態）
  FOR i IN 1..6 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;

    INSERT INTO public.school_scores (school_exam_id, student_id, subject_id, score, status, notes, created_by)
    VALUES
      (te_114_1_fin, s_id, chinese_subject_id, (50 + random() * 50)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_fin, s_id, english_subject_id, (45 + random() * 55)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_fin, s_id, math_subject_id,    (30 + random() * 70)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_fin, s_id, science_subject_id,  (40 + random() * 60)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_114_1_fin, s_id, social_subject_id,   (50 + random() * 50)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id)
    ON CONFLICT DO NOTHING;
  END LOOP;

  -- 113-2 段考 (closed): 學生 1-12 全部登錄
  FOR i IN 1..12 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;

    INSERT INTO public.school_scores (school_exam_id, student_id, subject_id, score, status, notes, created_by)
    VALUES
      (te_113_2_fin, s_id, chinese_subject_id, (45 + random() * 55)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_113_2_fin, s_id, english_subject_id, (40 + random() * 60)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_113_2_fin, s_id, math_subject_id,    (30 + random() * 70)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_113_2_fin, s_id, science_subject_id,  (35 + random() * 65)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id),
      (te_113_2_fin, s_id, social_subject_id,   (50 + random() * 50)::numeric(6,2), 'scored'::public.score_status, NULL, demo_admin_id)
    ON CONFLICT DO NOTHING;
  END LOOP;

  RAISE NOTICE 'Exam seed data inserted successfully';
END $$;

-- ===== 聯絡簿與教務日誌 seed =====
-- 數學班 A 開聯絡簿（國小模式），英文班 B 不開（國中模式，只寫教務日誌）——
-- 這樣 demo 環境裡兩種模式同時看得到。
DO $$
DECLARE
  demo_org_id UUID := '11111111-1111-1111-1111-111111111111';
  demo_admin_id UUID := '22222222-2222-2222-2222-222222222222';
  math_teacher_user_id TEXT := '40000000-0000-0000-0000-000000000003';
  english_teacher_user_id TEXT := '40000000-0000-0000-0000-000000000002';
  math_class_id UUID := '62000000-0000-0000-0000-000000000001';
  english_class_id UUID := '62000000-0000-0000-0000-000000000002';
  s_id UUID;
  i INT;
  published_log_id UUID;
BEGIN
  -- 只有數學班用個人聯絡簿
  UPDATE public.classes
  SET uses_contact_book = TRUE
  WHERE id = math_class_id AND org_id = demo_org_id;

  -- 聯絡簿：學生 1-3，昨天與今天各一則。第 1 位學生的昨天那則已被家長簽收，
  -- 好讓老師端的「已簽收」欄位有東西可顯示。
  FOR i IN 1..3 LOOP
    s_id := format('61000000-0000-0000-0000-%s', lpad(i::text, 12, '0'))::uuid;

    INSERT INTO public.contact_book_entries
      (org_id, student_id, entry_date, content, last_edited_by, signed_by, signed_at,
       teacher_edited_at)
    VALUES
      (
        demo_org_id, s_id, CURRENT_DATE - 1,
        format('今天上課專心，數學小考 %s 分。回家記得複習第三章。', 70 + i * 5),
        math_teacher_user_id,
        CASE WHEN i = 1 THEN demo_admin_id::text ELSE NULL END,
        CASE WHEN i = 1 THEN NOW() - INTERVAL '6 hours' ELSE NULL END,
        NOW() - INTERVAL '1 day'
      ),
      (
        demo_org_id, s_id, CURRENT_DATE,
        '上課狀況良好，作業都有完成。',
        math_teacher_user_id, NULL, NULL, NOW() - INTERVAL '1 hour'
      )
    ON CONFLICT (student_id, entry_date) DO NOTHING;
  END LOOP;

  -- 教務日誌：數學班已發布（家長端看得到）、英文班還是草稿
  INSERT INTO public.class_logs
    (org_id, class_id, log_date, teaching_record, homework, last_edited_by, published_at)
  VALUES
    (
      demo_org_id, math_class_id, CURRENT_DATE - 1,
      '第三章 一元二次方程式：配方法與公式解。班上普遍卡在判別式。',
      '習作 p.42-45，週四小考範圍到 3-2。',
      math_teacher_user_id, NOW() - INTERVAL '1 day'
    ),
    (
      demo_org_id, english_class_id, CURRENT_DATE,
      '第五課單字與現在完成式。',
      '單字表抄兩遍，課本 p.88 練習題。',
      english_teacher_user_id, NULL
    )
  ON CONFLICT (class_id, log_date) DO NOTHING;

  -- 已發布那篇的「已閱」：學生 1 的家長按過（org 開關預設關，
  -- 但資料先有，開了就看得到）
  SELECT id INTO published_log_id
  FROM public.class_logs
  WHERE org_id = demo_org_id AND class_id = math_class_id AND log_date = CURRENT_DATE - 1;

  IF published_log_id IS NOT NULL THEN
    INSERT INTO public.log_acknowledgements (class_log_id, student_id, acknowledged_by)
    VALUES (
      published_log_id,
      '61000000-0000-0000-0000-000000000001'::uuid,
      demo_admin_id::text
    )
    ON CONFLICT (class_log_id, student_id) DO NOTHING;
  END IF;

  RAISE NOTICE 'Contact book / class log seed data inserted successfully';
END $$;

-- ===== 家長端本機驗證用：把家長也掛到「有資料」的學生上 =====
-- 2026-09-06 #518。補完 parent 角色之後發現**頁面仍然是空的**：
-- seed 造出兩群**不相交**的學生 —— 27 個學生裡 12 個有報名，15 個掛了家長，
-- 而交集是 **0**。家長端的三頁（出缺席／成績／繳費）全部讀不到東西。
--
-- 那正是 kb/wiki/lessons/local-manual-verification.md 第六節警告的形狀：
-- **空的畫面驗不到東西，而空的原因可能只是這個帳號沒資料**。
-- 補角色是必要條件不是充分條件。
--
-- 這裡不動既有的兩群，改用加法：讓前幾個家長**額外**成為有報名學生的家長。
-- 現實上一個家長本來就可能有多個孩子，所以這不是為了測試而扭曲資料。
DO $$
DECLARE
  v_parent RECORD;
  v_student_id UUID;
  v_i INT := 0;
BEGIN
  FOR v_parent IN
    SELECT p.id FROM public.parents p
    JOIN public.user_roles ur ON ur.user_id = p.user_id AND ur.role = 'parent'
    ORDER BY p.id LIMIT 3
  LOOP
    v_i := v_i + 1;
    SELECT e.student_id INTO v_student_id
    FROM public.enrollments e
    GROUP BY e.student_id
    ORDER BY count(*) DESC, e.student_id
    OFFSET (v_i - 1) LIMIT 1;

    IF v_student_id IS NOT NULL THEN
      INSERT INTO public.parent_student_relations (parent_id, student_id, relation, is_primary)
      VALUES (v_parent.id, v_student_id, 'parent', FALSE)
      ON CONFLICT (parent_id, student_id) DO NOTHING;
    END IF;
  END LOOP;
END $$;

-- =============================================================================
-- ===== 「展示狀態補齊」（#685）已搬到 `seed-demo.sql`（#838）=====
-- =============================================================================
--
-- 它指名依賴的四樣（`張宇軒` / `范芷寧` / `文山旗艦校` / `國三數學 A 班`）
-- **是 `seed-demo.sql` 造的**，而 `db:reset` 只跑本檔 —— 所以它在這裡必定 RAISE
-- EXCEPTION 並讓整批 rollback（#838，本機因此變成空庫一次）。
--
-- `config.toml` 的 `sql_paths` 現在是 `["./seed.sql", "./seed-demo.sql"]`，
-- 兩支都會被 `db:reset` 套上，順序是本檔先（`seed-demo.sql` 依賴本檔的帳號）。
--
-- **下一個要加「依賴展示資料」的段落請加在 `seed-demo.sql`，不要加在這裡。**
-- 本檔是冒煙測試用的（每張表 1–6 筆），而 `test-baseline.json` 的基線依賴它。
-- =============================================================================


-- =============================================================================
-- ===== 權限矩陣的固定帳號 —— 9 個權限各一個管理員（#759 Phase 2-C）=====
-- =============================================================================
--
-- admin 這個角色靠 `user_roles.permissions` 分職責，而本機**每一個 `adminNN`
-- 帳號都是 `["*"]`** —— 於是「只有 manage_courses 的人看得到哪些選單、進得去哪些頁」
-- 在畫面上一次都摸不到。#759 要量的那張矩陣，沒有這一段就只有 `*` 一欄。
--
-- ⚠️ **零 `ba_*` 寫入（c2）：這一段不建任何新帳號。**
--   seed 對 c2 的 9 筆豁免**是上限不是額度**（見上一節）。這裡只改 `user_roles`
--   這張業務表，把既有的 `admin01`～`admin10` 從 `["*"]` 改成單一權限。
--
-- ⚠️ **為什麼挑 `adminNN` 而不是「給沒帶課的老師加 admin 角色」**：
--   後者會做出 10 個**多重角色**帳號，每次登入都要先被 `/select-role` 攔一次，
--   而且會改變老師端的登入行為 —— 那是別人正在量的東西。
--   `adminNN` 是單一角色、有 `staff` 列、彼此對稱，改它們不牽動任何其他頁面。
--
-- ⚠️ **`["*"]` 只剩一個：`admin@demo.clessia.app`＝機構擁有者**（12-05：每個機構只有一位，
--   trigger `user_roles_single_org_owner` 守，寫第二個會整批 rollback）。所有人登入用的那一個，不要動它。
--   `admin11` 是對照組「**明列全部權限、但不是擁有者**」：看得到的跟擁有者一樣，差在他的角色權限可以被改。
--
-- ⚠️ **`all_campuses` 會污染其他八欄的讀法，量矩陣的人必須知道**：
--   沒有 `all_campuses` 的管理員**只看得到 `staff_campuses` 指派給他的分校**
--   （`lib/campus-scope.ts` 在 middleware 裡讀它）。所以 `admin01`～`admin08`
--   看到的清單都是**分校窄化過**的 —— **那是 `all_campuses` 缺席造成的，
--   不是它們各自那個權限造成的**。要分辨就對照 `admin09`（只有 `all_campuses`）。
--
-- ⚠️ **`[]` 那個案例原本掛在 `teacher0001` 上，而它已經被覆蓋掉了**：
--   上面「teacher0001 兼一個 admin 身分」那一段給的是 `'[]'`，但更後面的
--   「展示狀態補齊」段又把同一列改成 `["view_reports"]` ——
--   **同一支 seed 裡兩個區塊寫同一列，後面那個贏**，於是本機自 2026-09 起
--   **沒有任何 `[]` 的管理員**（實測 `select ... where permissions = '[]'` 回 0 列）。
--   這裡把它還給 `admin10`，兩個展示狀態不再共用同一列。
--
-- **清單的家是 `apps/api/src/lib/permissions.ts`**，不是這裡。
-- 下面這份是抄的，由 `npm run harness` 的 A7b 盯著：**新增一個權限而沒有在這裡
-- 給它一個帳號，gate 會紅**（c11 —— 手抄的清單必須有機制守）。

DO $$
DECLARE
  -- 順序要跟 emails 對齊；權威清單見 apps/api/src/lib/permissions.ts
  v_perms TEXT[] := ARRAY[
    'basic_operations', 'manage_courses', 'manage_students', 'manage_finance',
    'manage_staff', 'manage_roles', 'manage_org_settings', 'view_reports', 'all_campuses'
  ];
  v_emails TEXT[] := ARRAY[
    'admin01@demo.clessia.app', 'admin02@demo.clessia.app', 'admin03@demo.clessia.app',
    'admin04@demo.clessia.app', 'admin05@demo.clessia.app', 'admin06@demo.clessia.app',
    'admin07@demo.clessia.app', 'admin08@demo.clessia.app', 'admin09@demo.clessia.app'
  ];
  v_empty_email TEXT := 'admin10@demo.clessia.app';
  v_keep_wildcard TEXT[] := ARRAY['admin@demo.clessia.app', 'admin11@demo.clessia.app'];
  -- admin11：明列全部（v_perms 加上不佔 adminNN 的 send_announcements，見下一段）
  v_all_explicit TEXT[] := v_perms || ARRAY['send_announcements'];
  v_missing TEXT := '';
  v_uid TEXT;
  i INT;
BEGIN
  -- ── 先確認依賴的帳號都還在（照這支 seed 既有的 v_missing 慣例）────────────
  -- 上游改名或減少 adminNN 的數量時，這一段要**大聲失敗**而不是靜靜少做幾個。
  FOR i IN 1 .. array_length(v_emails, 1) LOOP
    IF NOT EXISTS (SELECT 1 FROM public.ba_user WHERE email = v_emails[i]) THEN
      v_missing := v_missing || v_emails[i] || ' ';
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM public.ba_user WHERE email = v_empty_email) THEN
    v_missing := v_missing || v_empty_email || ' ';
  END IF;
  FOR i IN 1 .. array_length(v_keep_wildcard, 1) LOOP
    IF NOT EXISTS (SELECT 1 FROM public.ba_user WHERE email = v_keep_wildcard[i]) THEN
      v_missing := v_missing || v_keep_wildcard[i] || ' ';
    END IF;
  END LOOP;
  IF v_missing <> '' THEN
    RAISE EXCEPTION '權限矩陣段找不到它依賴的既有帳號：%。上游 seed 改過名字或數量，這一段會靜默失效 —— 請更新這裡的指名。', v_missing;
  END IF;

  IF array_length(v_perms, 1) <> array_length(v_emails, 1) THEN
    RAISE EXCEPTION '權限矩陣段：權限有 % 個、帳號有 % 個，兩份清單沒對齊。',
      array_length(v_perms, 1), array_length(v_emails, 1);
  END IF;

  -- ── 指派：一個帳號一個權限 ────────────────────────────────────────────────
  FOR i IN 1 .. array_length(v_perms, 1) LOOP
    SELECT id INTO v_uid FROM public.ba_user WHERE email = v_emails[i];
    UPDATE public.user_roles
       SET permissions = to_jsonb(ARRAY[v_perms[i]])
     WHERE user_id = v_uid AND role = 'admin';
  END LOOP;

  -- ── 有 admin 角色但沒有任何細部權限 ───────────────────────────────────────
  SELECT id INTO v_uid FROM public.ba_user WHERE email = v_empty_email;
  UPDATE public.user_roles SET permissions = '[]'::jsonb
   WHERE user_id = v_uid AND role = 'admin';

  -- ── 明列全部權限、但不是擁有者 ────────────────────────────────────────────
  SELECT id INTO v_uid FROM public.ba_user WHERE email = 'admin11@demo.clessia.app';
  UPDATE public.user_roles SET permissions = to_jsonb(v_all_explicit)
   WHERE user_id = v_uid AND role = 'admin';

  -- ── 產出點名：每一種都要真的存在 ──────────────────────────────────────────
  FOR i IN 1 .. array_length(v_perms, 1) LOOP
    IF NOT EXISTS (
      SELECT 1 FROM public.user_roles
       WHERE role = 'admin' AND permissions = to_jsonb(ARRAY[v_perms[i]])
    ) THEN
      RAISE EXCEPTION '權限矩陣段：沒有造出只有 % 的管理員', v_perms[i];
    END IF;
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM public.user_roles WHERE role = 'admin' AND permissions = '[]'::jsonb)
    THEN RAISE EXCEPTION '權限矩陣段：沒有造出「有 admin 角色但零細部權限」的管理員'; END IF;

  IF (SELECT count(*) FROM public.user_roles WHERE role = 'admin' AND permissions = '["*"]'::jsonb) <> 1
    THEN RAISE EXCEPTION '權限矩陣段：`*` 的管理員（機構擁有者）不是剛好 1 個'; END IF;

  RAISE NOTICE '權限矩陣帳號完成（#759）：% 個單一權限 + 1 個空權限', array_length(v_perms, 1);
END $$;

-- ── send_announcements（#1686）：給 teacher0001 的 admin 身分，不佔 adminNN ─────────────
-- adminNN 已經用完了：01～09 各一個權限，10 是 `[]`，11 是 `*` 那一欄的對照
-- （permission-matrix.md）。新建帳號會撞到 c2 的豁免上限。所以這個權限掛在既有的
-- 多重角色帳號上：admin＋teacher，`["view_reports","send_announcements"]`。
-- 它剛好也是 #1686 那個回歸的現場：**沒有這個權限、兼任老師的管理員要照樣能標已讀**，
-- 反過來的情況（有這個權限、以老師身分登入）由這個帳號來驗。
--
-- ⚠️ **seed-demo.sql 第 4 段會再寫一次同一列**（後跑的贏，見上面那條 `[]` 的教訓），
-- 那邊的值要跟這裡一致。只改這裡的話，`db:reset` 之後這個權限會被靜靜蓋掉。
DO $$
DECLARE
  v_uid TEXT;
BEGIN
  SELECT id INTO v_uid FROM public.ba_user WHERE email = 'teacher0001@demo.clessia.app';
  IF v_uid IS NULL THEN
    RAISE EXCEPTION '權限矩陣段：找不到 teacher0001，send_announcements 沒有帳號可掛';
  END IF;
  INSERT INTO public.user_roles (user_id, role, permissions)
  VALUES (v_uid, 'admin', to_jsonb(ARRAY['view_reports', 'send_announcements']))
  ON CONFLICT (user_id, role) DO UPDATE SET permissions = EXCLUDED.permissions;
END $$;
