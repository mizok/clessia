import type { Pool } from 'pg';

import { withTx } from './pg-tx';

/**
 * 開新班、恢復開班、清空結束日之前先按住課程（#3463）：有人正在停這門課就等他做完，讀到的才是停用後的狀態；
 * `fn` 做完才放手。沒按住的話，停用課程列完班之後會漏進一個沒有結束日的班。課程不在本機構回 null，不跑 `fn`。
 *
 * ponytail: `fn` 走 PostgREST（另一條連線），這裡只借交易按住課程；寫入改走 pg 時搬進同一個交易。
 */
export function holdCourse<T>(
  pool: Pool,
  orgId: string,
  target: { readonly courseId: string } | { readonly classId: string },
  fn: (now: {
    readonly courseActive: boolean;
    /** 班的現況；開新班時是 null */
    readonly cls: { readonly isActive: boolean; readonly endDate: string | null } | null;
  }) => Promise<T>,
): Promise<T | null> {
  return withTx(pool, async (db) => {
    const byClass = 'classId' in target;
    const { rows } = await db.query(
      `select is_active from public.courses
        where org_id = $1::uuid and id = ${
          byClass
            ? '(select course_id from public.classes where org_id = $1::uuid and id = $2::uuid)'
            : '$2::uuid'
        } for share`,
      [orgId, byClass ? target.classId : target.courseId],
    );
    const course = rows[0] as { is_active: boolean } | undefined;
    if (!course) return null;
    // 按住之後才讀班：等的時候班可能剛被填了結束日
    const { rows: classes } = byClass
      ? await db.query(
          `select is_active, end_date::text as end_date from public.classes
            where org_id = $1::uuid and id = $2::uuid`,
          [orgId, target.classId],
        )
      : { rows: [] };
    const cls = classes[0] as { is_active: boolean; end_date: string | null } | undefined;
    return fn({
      courseActive: course.is_active,
      cls: cls ? { isActive: cls.is_active, endDate: cls.end_date } : null,
    });
  });
}
