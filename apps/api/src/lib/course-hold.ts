import type { Pool } from 'pg';

import { withTx } from './pg-tx';

/**
 * 開新班之前先按住課程（#3463）：有人正在停這門課就等他做完，讀到的才是停用後的狀態；`fn` 做完才放手。
 * 沒按住的話，停用課程列完班之後會漏進一個沒有結束日的班。課程不在本機構回 null，不跑 `fn`。
 *
 * ponytail: `fn` 走 PostgREST（另一條連線），這裡只借交易按住課程；寫入改走 pg 時搬進同一個交易。
 */
export function holdCourse<T>(
  pool: Pool,
  orgId: string,
  courseId: string,
  fn: (courseActive: boolean) => Promise<T>,
): Promise<T | null> {
  return withTx(pool, async (db) => {
    const { rows } = await db.query<{ is_active: boolean }>(
      'select is_active from public.courses where org_id = $1::uuid and id = $2::uuid for share',
      [orgId, courseId],
    );
    return rows[0] ? fn(rows[0].is_active) : null;
  });
}
