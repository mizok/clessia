import type { CampusScope } from './campus-scope';
import type { Queryable } from './identity-sql';
import { STUDENT_NAME_KEY_SQL } from './same-name';

/**
 * 新增前先問（#3762 第 2 張）：同機構（含停用）姓名去空白後相同的學生。
 *
 * - 受限分校只列看得到的（任一報名的班在範圍內，同 `studentInScope`）；看不到的只回
 *   `hiddenElsewhere`，不說是誰。
 * - 三個新增入口共用：沒帶選擇 → 409 `SAME_NAME_STUDENTS`＋這份名單；帶了「就是這位」
 *   要在這份名單裡（＝同機構、看得到、同名，一次驗完）。
 */
export interface SameNameCandidate {
  readonly studentId: string;
  readonly name: string;
  readonly grade: string;
  readonly schoolName: string | null;
  readonly parentNames: readonly string[];
  readonly birthday: string | null;
  readonly isActive: boolean;
}

export interface SameNameResult {
  readonly students: readonly SameNameCandidate[];
  readonly hiddenElsewhere: boolean;
}

/** 前端帶回來的選擇：照樣新增，或就是名單裡的這位 */
export type SameNameChoice = 'new' | { readonly studentId: string };

export async function findSameNameStudents(
  db: Queryable,
  orgId: string,
  name: string,
  scope: CampusScope,
): Promise<SameNameResult> {
  const { rows } = await db.query(
    `select s.id, s.name, s.grade::text as grade,
            coalesce(nullif(sc.short_name, ''), sc.name) as school_name,
            s.birthday::text as birthday, s.is_active,
            coalesce((select array_agg(p.name order by r.is_primary desc, p.name)
                        from public.parent_student_relations r
                        join public.parents p on p.id = r.parent_id
                       where r.student_id = s.id), '{}') as parent_names,
            ($3::uuid[] is null or exists (
               select 1 from public.enrollments e
                 join public.classes c on c.id = e.class_id
                where e.student_id = s.id and c.campus_id = any($3::uuid[]))) as visible -- 同 studentInScope（lib/invoice-campus-scope.ts）
       from public.students s
       left join public.schools sc on sc.id = s.school_id
      where s.org_id = $1::uuid
        and ${STUDENT_NAME_KEY_SQL('s.name')} = ${STUDENT_NAME_KEY_SQL('$2::text')}
      order by s.is_active desc, s.created_at`,
    [orgId, name, scope === null ? null : [...scope]],
  );
  const all = rows as Array<{
    id: string;
    name: string;
    grade: string;
    school_name: string | null;
    birthday: string | null;
    is_active: boolean;
    parent_names: string[];
    visible: boolean;
  }>;
  return {
    students: all
      .filter((r) => r.visible)
      .map((r) => ({
        studentId: r.id,
        name: r.name,
        grade: r.grade,
        schoolName: r.school_name,
        parentNames: r.parent_names,
        birthday: r.birthday,
        isActive: r.is_active,
      })),
    hiddenElsewhere: all.some((r) => !r.visible),
  };
}

/** 有同名（看得到或看不到）而且還沒選 → 要問 */
export const needsAsk = (found: SameNameResult, choice: SameNameChoice | undefined): boolean =>
  choice === undefined && (found.students.length > 0 || found.hiddenElsewhere);

/** 「就是這位」那位在名單裡才算數；不在就回 null（呼叫端回 400） */
export function chosenStudent(
  found: SameNameResult,
  choice: SameNameChoice | undefined,
): SameNameCandidate | null {
  if (choice === undefined || choice === 'new') return null;
  return found.students.find((s) => s.studentId === choice.studentId) ?? null;
}

/** 409 的回應本體 */
export const sameNameConflict = (found: SameNameResult) => ({
  error: '已經有同名的學生，請確認是不是同一位。',
  code: 'SAME_NAME_STUDENTS' as const,
  students: found.students,
  hiddenElsewhere: found.hiddenElsewhere,
});

/** 後端的選擇欄位（三支 API 共用） */
export const SAME_NAME_CHOICE_DOC =
  '有同名的學生時要帶：`"new"`＝是另一位、照樣新增；`{ studentId }`＝就是名單裡這位（#3762）';
