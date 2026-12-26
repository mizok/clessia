import { DAILY_SESSION_SQL } from './attendance-mode';

/**
 * 「這堂課發生過」的判準（#2544）—— **班級刪除保護與列表的 `hasPastSessions` 共用這一份**。
 *
 * - 點名制分校：只有點過名（`completed`，#2546 起點名提交就寫）才算發生。過期但沒點名、停課的都不算
 * - 日到班分校：沒有點名這個動作（#2546 的 `completeTakenSessions` 刻意不動日到班），維持日期判斷：
 *   台北今天以前、且沒停課
 * - 刷卡還是隨堂看這堂課的下課時刻（`DAILY_SESSION_SQL`，#3493）。`campuses.card_periods` 與 `classes.campus_id`
 *   都 NOT NULL，`coalesce(…, true)` 與 left join 是防呆：哪天放寬了，也不會變成 NULL → 條件不成立 → 班被當沒發生而可刪
 *   （這裡寧可多保護，所以跟 `pickAttendanceMode` 讀不到分校時的「當隨堂」方向相反，是刻意的）
 *
 * 計畫席 11-18 裁（#2544）：停課的堂無論哪種模式都沒發生。
 *
 * 用法：`from sessions s where … and ${pastSessionSql('$3::date')}` —— 模式用相關子查詢自己帶，
 * 呼叫端的 from 不用跟著 join。
 */
export function pastSessionSql(today: string): string {
  return `(
    s.status = 'completed'
    or (s.session_date < ${today} and s.status <> 'cancelled'
        and coalesce((select ${DAILY_SESSION_SQL}
               from classes c
               left join campuses ca on ca.id = c.campus_id
              where c.id = s.class_id), true))
  )`;
}
