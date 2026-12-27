import type { BusyEntry, TeacherFacts } from '@clessia/schedule-rules';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { Queryable } from './identity-sql';
import { ENROLLED_ON_SESSION_SQL, ENROLLED_STATUS_SQL } from './session-roster';

/**
 * 一位老師能不能被指到「某個分校的某個科目」的課堂上。
 *
 * ## 為什麼是一支共用函式
 *
 * 這個判準原本只寫在 `POST /sessions/{id}/substitute` 裡（代課），
 * 而**排課（`PUT /classes/{id}/schedules/{sid}`）完全不驗** —— 三處讀同一張表、一處漏（#854）。
 * 後果：行政可以把 A 校老師排進 B 校的課，**那堂課從此找不到代課老師**
 * （代課的候選讀 `staff_campuses`）—— 而畫面上那堂課看起來完全正常。
 *
 * **兩處各自推論同一件事就會分岔一次**（#815 的教訓），所以判準只有一份，住在這裡。
 *
 * ## 四項檢查，順序是刻意的
 *
 * 1. `staff` 存在且 `status = 'active'` —— 離職的人不該被排課
 * 2. 那個 user 有 `teacher` 角色 —— `staff` 也可能只是行政
 * 3. `staff_subjects` 含這門課的科目
 * 4. `staff_campuses` 含這個班的分校 ← **#849 / #854 的核心**
 *
 * 先查 1、2 是因為它們一次查一列；3、4 是集合比對，放後面讓前面的快速失敗先走。
 *
 * ## 為什麼回 reason 而不是只回 boolean
 *
 * 錯誤訊息要指路。「不符合資格」對使用者是個死結 ——
 * 他需要知道是「沒被指派到這個分校」還是「沒有這個科目」，因為那決定他去人員管理改哪一欄。
 */
export interface TeacherEligibilityInput {
  /** `staff.id`（**不是** `user_id`）—— `schedules.teacher_id` 與 `substituteTeacherId` 都是這個 */
  readonly staffId: string;
  readonly orgId: string;
  readonly campusId: string;
  readonly subjectId: string;
}

export type TeacherEligibility =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: string }
  | { readonly eligible: false; readonly dbError: string };

export async function checkTeacherEligibility(
  supabase: SupabaseClient,
  input: TeacherEligibilityInput,
): Promise<TeacherEligibility> {
  const { data: staffRow, error: staffError } = await supabase
    .from('staff')
    .select('id, user_id, status')
    .eq('org_id', input.orgId)
    .eq('id', input.staffId)
    .maybeSingle();

  if (staffError) return { eligible: false, dbError: staffError.message };
  if (!staffRow || (staffRow['status'] as string | null) !== 'active') {
    return { eligible: false, reason: '這位人員不在職' };
  }

  const userId = staffRow['user_id'] as string | null;
  if (!userId) return { eligible: false, reason: '這位人員沒有帳號' };

  const { data: roleRow, error: roleError } = await supabase
    .from('user_roles')
    .select('role')
    .eq('user_id', userId)
    .eq('role', 'teacher')
    .maybeSingle();

  if (roleError) return { eligible: false, dbError: roleError.message };
  if (!roleRow) return { eligible: false, reason: '這位人員不是任課老師' };

  const [{ data: subjectRows, error: subjectError }, { data: campusRows, error: campusError }] =
    await Promise.all([
      supabase.from('staff_subjects').select('subject_id').eq('staff_id', input.staffId),
      supabase.from('staff_campuses').select('campus_id').eq('staff_id', input.staffId),
    ]);

  if (subjectError) return { eligible: false, dbError: subjectError.message };
  if (campusError) return { eligible: false, dbError: campusError.message };

  const hasSubject = (subjectRows ?? []).some((row) => row['subject_id'] === input.subjectId);
  if (!hasSubject) {
    return { eligible: false, reason: '這位老師沒有這門課的科目，請先到人員管理指派科目' };
  }

  const hasCampus = (campusRows ?? []).some((row) => row['campus_id'] === input.campusId);
  if (!hasCampus) {
    // **這一格是 #849 的成因**：他在那個分校教課，但 `staff_campuses` 沒有該校的列。
    // 訊息要說得出「去哪裡改」——「不符合資格」本身是個死結。
    return { eligible: false, reason: '這位老師未被指派到本分校，請先到人員管理指派分校' };
  }

  return { eligible: true };
}

// ============================================================
// 老師與時段（#3472 安排補課；#3556 代課視窗用同一支的單堂用法）
// ============================================================
//
// 一次回「要排的那幾堂」那天的事實：誰可以被排、每個人那天哪些時段有課。能不能來的**判斷**不在這裡——
// 在前後端共用的 `@clessia/schedule-rules`（前端換時間即時算、存檔重驗用同一份）。
//
// 「那天有課」算三種：已產生的課堂（佔時段的狀態）、固定課表還沒產生的課（`classes.sessions_through` 之後）、
// 別的分校的課。登入者看不到的分校只回校名和時間，**不回班名、課堂 id**（反方席；契約守）。

export interface DayTarget {
  readonly sessionId: string;
  readonly classId: string;
  readonly className: string;
  readonly campusId: string;
  readonly campusName: string;
  readonly subjectId: string;
  readonly subjectName: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly teacherId: string | null;
}

export interface TeacherDay {
  readonly targets: readonly DayTarget[];
  /** 每個分校平常開課的時間（那天星期幾的固定課表；那天沒有就用全部星期） */
  readonly slotTimes: ReadonlyArray<{
    readonly campusId: string;
    readonly times: readonly string[];
  }>;
  /** 在職的任課老師，加上這幾堂原本的老師（不管在不在職） */
  readonly teachers: readonly TeacherFacts[];
  readonly teacherBusy: ReadonlyArray<BusyEntry & { readonly teacherId: string }>;
  readonly studentBusy: ReadonlyArray<BusyEntry & { readonly studentId: string }>;
  /** 要排的那幾班那天的其他堂（停課的也在：「這班這時間有一堂停課」） */
  readonly classBusy: ReadonlyArray<{
    readonly classId: string;
    readonly start: string;
    readonly end: string;
    readonly status: string;
  }>;
}

export interface TeacherDayInput {
  readonly orgId: string;
  /** 'YYYY-MM-DD'：要排在哪天 */
  readonly date: string;
  readonly sessionIds: readonly string[];
  /** 登入者的分校範圍（null＝全部） */
  readonly campusIds: readonly string[] | null;
}

const HM = (col: string) => `to_char(${col}, 'HH24:MI')`;
/** 看不到的分校：欄位回 null */
const SEEN = (campusCol: string, col: string) =>
  `case when $3::uuid[] is null or ${campusCol} = any($3::uuid[]) then ${col} end`;

/**
 * 固定課表（`sc`，班 `c`）在 $2 那天該有、但還沒產生成課堂的課：課已經排到 `sessions_through`，
 * 那天以前沒有的＝刻意不上，不算
 */
const UNGENERATED = `c.org_id = $1 and c.is_active and sc.weekday = extract(isodow from $2::date)
  and (sc.effective_from is null or sc.effective_from <= $2::date)
  and (sc.effective_to is null or sc.effective_to >= $2::date)
  and (c.start_date is null or c.start_date <= $2::date)
  and (c.end_date is null or c.end_date >= $2::date)
  and (c.sessions_through is null or c.sessions_through < $2::date)
  and not exists (select 1 from public.sessions s2
  where s2.class_id = sc.class_id and s2.session_date = $2::date
  and s2.start_time = sc.start_time)`;

/** 找不到（或在範圍外）任一堂＝null，路由回 404 */
export async function teacherDay(
  db: Queryable,
  input: TeacherDayInput,
): Promise<TeacherDay | null> {
  const ids = [...new Set(input.sessionIds)];
  const base = [input.orgId, input.date, input.campusIds, ids];
  const targets = (
    await db.query(
      `select s.id as "sessionId", s.class_id as "classId", c.name as "className", c.campus_id as "campusId",
              cp.name as "campusName", co.subject_id as "subjectId", coalesce(sj.name, '') as "subjectName",
              s.session_date::text as "sessionDate", ${HM('s.start_time')} as "startTime",
              ${HM('s.end_time')} as "endTime", s.teacher_id as "teacherId"
         from public.sessions s
         join public.classes c on c.id = s.class_id
         join public.campuses cp on cp.id = c.campus_id
         join public.courses co on co.id = c.course_id
         left join public.subjects sj on sj.id = co.subject_id
        where s.org_id = $1 and s.id = any($3::uuid[])
          and ($2::uuid[] is null or c.campus_id = any($2::uuid[]))
        order by s.session_date, s.start_time`,
      [input.orgId, input.campusIds, ids],
    )
  ).rows as DayTarget[];
  if (targets.length !== ids.length) return null;

  const classIds = [...new Set(targets.map((t) => t.classId))];
  const campusIds = [...new Set(targets.map((t) => t.campusId))];
  const original = targets.flatMap((t) => (t.teacherId ? [t.teacherId] : []));

  const [teachers, teacherBusy, studentBusy, classBusy, slots] = await Promise.all([
    db.query(
      `select st.id, st.display_name as name, st.status::text as status,
              exists (select 1 from public.user_roles ur
                       where ur.user_id = st.user_id and ur.role = 'teacher') as "isTeacher",
              coalesce((select array_agg(sc.campus_id::text) from public.staff_campuses sc where sc.staff_id = st.id), '{}') as "campusIds",
              coalesce((select array_agg(ss.subject_id::text) from public.staff_subjects ss where ss.staff_id = st.id), '{}') as "subjectIds"
         from public.staff st
        where st.org_id = $1
          and ((st.status = 'active' and exists (select 1 from public.user_roles ur
                                                  where ur.user_id = st.user_id and ur.role = 'teacher'))
               or st.id = any($2::uuid[]))
        order by st.display_name`,
      [input.orgId, original],
    ),
    db.query(
      `select x.who as "teacherId", x.st as start, x.en as "end", x.campus_id as "campusId", cp.name as "campusName",
              ${SEEN('x.campus_id', 'x.class_name')} as "className", ${SEEN('x.campus_id', 'x.session_id')} as "sessionId"
         from (
           select s.teacher_id as who, ${HM('s.start_time')} as st, ${HM('s.end_time')} as en,
                  c.campus_id, c.name as class_name, s.id::text as session_id
             from public.sessions s join public.classes c on c.id = s.class_id
            where s.org_id = $1 and s.session_date = $2::date and s.teacher_id is not null
              and s.status in ('scheduled', 'completed') and not (s.id = any($4::uuid[]))
           union all
           -- 固定課表還沒產生成課堂的那天（課已經排到 sessions_through；那天以前沒有＝刻意不上）
           select sc.teacher_id, ${HM('sc.start_time')}, ${HM('sc.end_time')}, c.campus_id, c.name, null
             from public.schedules sc join public.classes c on c.id = sc.class_id
            -- schedules.teacher_id 可以是空的（還沒排老師）：不屬於任何人
            where ${UNGENERATED} and sc.teacher_id is not null
         ) x join public.campuses cp on cp.id = x.campus_id
        order by 2`,
      base,
    ),
    db.query(
      `with kids as (
         select distinct e.student_id from public.enrollments e
          where e.org_id = $1 and e.class_id = any($5::uuid[]) and ${ENROLLED_STATUS_SQL})
       select distinct x.student_id as "studentId", x.st as start, x.en as "end", x.campus_id as "campusId",
              cp.name as "campusName", ${SEEN('x.campus_id', 'x.class_name')} as "className",
              ${SEEN('x.campus_id', 'x.session_id')} as "sessionId"
         from (
           select e.student_id, ${HM('s.start_time')} as st, ${HM('s.end_time')} as en, c.campus_id,
                  c.name as class_name, s.id::text as session_id
             from public.sessions s
             join public.classes c on c.id = s.class_id
             join public.enrollments e on e.class_id = s.class_id and ${ENROLLED_ON_SESSION_SQL}
            where s.org_id = $1 and s.session_date = $2::date and s.status in ('scheduled', 'completed')
              and not (s.id = any($4::uuid[])) and e.student_id in (select student_id from kids)
           union all
           select e.student_id, ${HM('sc.start_time')}, ${HM('sc.end_time')}, c.campus_id, c.name, null
             from public.schedules sc
             join public.classes c on c.id = sc.class_id
             join public.enrollments e on e.class_id = c.id and ${ENROLLED_STATUS_SQL}
              and e.effective_from <= $2::date and (e.effective_to is null or e.effective_to >= $2::date)
            where ${UNGENERATED} and e.student_id in (select student_id from kids)
         ) x join public.campuses cp on cp.id = x.campus_id
        order by 2`,
      [...base, classIds],
    ),
    db.query(
      `select s.class_id as "classId", ${HM('s.start_time')} as start, ${HM('s.end_time')} as "end", s.status::text as status
         from public.sessions s
        where s.org_id = $1 and s.session_date = $2::date and s.class_id = any($4::uuid[])
          and not (s.id = any($3::uuid[]))
        order by 2`,
      [input.orgId, input.date, ids, classIds],
    ),
    db.query(
      `select distinct c.campus_id::text as "campusId", sc.weekday::int as weekday, ${HM('sc.start_time')} as t
         from public.schedules sc join public.classes c on c.id = sc.class_id
        where c.org_id = $1 and c.is_active and c.campus_id = any($2::uuid[])
          and (sc.effective_to is null or sc.effective_to >= current_date)`,
      [input.orgId, campusIds],
    ),
  ]);

  const dow = ((new Date(`${input.date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
  const slotRows = slots.rows as Array<{ campusId: string; weekday: number; t: string }>;
  const slotTimes = campusIds.map((campusId) => {
    const mine = slotRows.filter((r) => r.campusId === campusId);
    const pick = mine.some((r) => r.weekday === dow) ? mine.filter((r) => r.weekday === dow) : mine;
    return { campusId, times: [...new Set(pick.map((r) => r.t))].sort() };
  });

  return {
    targets,
    slotTimes,
    teachers: teachers.rows as TeacherFacts[],
    teacherBusy: teacherBusy.rows as TeacherDay['teacherBusy'],
    studentBusy: studentBusy.rows as TeacherDay['studentBusy'],
    classBusy: classBusy.rows as TeacherDay['classBusy'],
  };
}
