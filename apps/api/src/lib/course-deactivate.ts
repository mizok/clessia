import type { Pool } from 'pg';

import { endEach, runClassEnds, type ClassEndDone } from './class-end';
import { CLASS_END_MAX } from './class-end-announce';

/** 這門課開班中（啟用、沒結束）的班 */
export interface OpenClass {
  readonly classId: string;
  readonly className: string;
  readonly endDate: string | null;
  /** 沒有結束日的：最後一堂沒取消的課；沒有課、或那堂已經過了是 null */
  readonly suggestedEndDate: string | null;
}

export type CourseDeactivateChoice =
  /** 班也一起停用。`classIds`＝視窗看到的那幾班 */
  | { readonly mode: 'end_classes'; readonly classIds?: readonly string[] | undefined }
  /** 只是不再開新班：沒有結束日的班各填一天 */
  | {
      readonly mode: 'keep_classes';
      readonly endDates: readonly { readonly classId: string; readonly endDate: string }[];
    };

export type CourseDeactivateResult =
  | {
      readonly status: 'done';
      readonly courseName: string;
      readonly campusName: string;
      readonly openClasses: readonly OpenClass[];
      readonly classes: readonly ClassEndDone[];
    }
  | { readonly status: 'too-many'; readonly count: number }
  | { readonly status: 'end-date-required'; readonly classes: readonly OpenClass[] }
  | {
      readonly status: 'not-found' | 'forbidden' | 'inactive' | 'changed' | 'bad-end-date' | 'busy';
    };

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/**
 * 停用課程（#3463，擁有者 12-26），一個交易：先鎖課程、再照 id 鎖開班中的班，班結束後課程一起關，一班失敗課程也不停。
 *
 * - `end_classes`：底下開班中的班照批次停用（#3454）一起結束。跟視窗看到的不一樣就不做，不停沒看過的班
 * - `keep_classes`：現有的班上到各自結束日。沒有結束日的要填，填了就照提前結束收（課、報名、餐）；
 *   預覽可以先不填，送出時還有沒填的就擋
 *
 * 不在分校範圍的課程當作不存在。同時有人在這門課開新班：見 `holdCourse`。
 */
export function deactivateCourse(
  pool: Pool,
  input: {
    readonly orgId: string;
    readonly courseId: string;
    readonly choice: CourseDeactivateChoice;
    readonly campusScope: readonly string[] | null;
    readonly today: string;
    readonly now: string;
    readonly userId: string;
    readonly batchId: string;
    readonly actorName: string | null;
    readonly cancelMealIds?: readonly string[];
  },
  { preview }: { readonly preview: boolean },
): Promise<CourseDeactivateResult> {
  const { courseId, choice, campusScope: scope, ...ctx } = input;
  const { orgId, today } = input;
  const outside = (campusId: string | null) =>
    scope !== null && (!campusId || !scope.includes(campusId));
  return runClassEnds<CourseDeactivateResult>(pool, preview, async (db) => {
    const { rows: courses } = await db.query(
      `select co.name, co.is_active, co.campus_id, cp.name as campus_name
         from public.courses co join public.campuses cp on cp.id = co.campus_id
        where co.org_id = $1::uuid and co.id = $2::uuid for update of co`,
      [orgId, courseId],
    );
    const course = courses[0] as
      { name: string; is_active: boolean; campus_id: string; campus_name: string } | undefined;
    if (!course || outside(course.campus_id)) return { status: 'not-found' };
    if (!course.is_active) return { status: 'inactive' };

    const { rows } = await db.query(
      `select c.id, c.name, c.campus_id, c.end_date::text as end_date,
              (select max(s.session_date)::text from public.sessions s
                where s.org_id = c.org_id and s.class_id = c.id and s.status <> 'cancelled') as last_session
         from public.classes c
        where c.org_id = $1::uuid and c.course_id = $2::uuid and c.is_active
          and (c.end_date is null or c.end_date >= $3::date)
        order by c.id for update of c`,
      [orgId, courseId, today],
    );
    const found = rows as Array<{
      id: string;
      name: string;
      campus_id: string | null;
      end_date: string | null;
      last_session: string | null;
    }>;
    if (found.some((r) => outside(r.campus_id))) return { status: 'forbidden' };
    const openClasses = found.map((r) => ({
      classId: r.id,
      className: r.name,
      endDate: r.end_date,
      suggestedEndDate:
        !r.end_date && r.last_session && r.last_session >= today ? r.last_session : null,
    }));

    const endAll = choice.mode === 'end_classes';
    const targets = endAll ? openClasses : openClasses.filter((x) => !x.endDate);
    if (targets.length > CLASS_END_MAX) return { status: 'too-many', count: targets.length };

    let items;
    if (endAll) {
      const seen = new Set(choice.classIds);
      if (!preview && (seen.size !== targets.length || targets.some((x) => !seen.has(x.classId)))) {
        return { status: 'changed' };
      }
      items = targets.map((x) => ({
        classId: x.classId,
        endDate: today,
        deactivate: true,
        reason: '課程停用',
      }));
    } else {
      const picked = new Map(choice.endDates.map((x) => [x.classId, x.endDate]));
      const known = new Set(targets.map((x) => x.classId));
      if ([...picked].some(([id, date]) => !known.has(id) || date < today)) {
        return { status: 'bad-end-date' };
      }
      const missing = targets.filter((x) => !picked.has(x.classId));
      if (!preview && missing.length > 0) return { status: 'end-date-required', classes: missing };
      items = [...picked].map(([classId, endDate]) => ({
        classId,
        endDate,
        deactivate: false,
        reason: `班級提前在 ${md(endDate)} 結束`,
      }));
    }

    const classes = await endEach(db, ctx, items);
    await db.query(
      'update public.courses set is_active = false where org_id = $1::uuid and id = $2::uuid',
      [orgId, courseId],
    );
    return {
      status: 'done',
      courseName: course.name,
      campusName: course.campus_name,
      openClasses,
      classes,
    };
  });
}
