import type { Queryable } from './identity-sql';
import { ENROLLED_STATUS_SQL } from './session-roster';

/**
 * 「那天那間分校有沒有刷卡資料」（擁有者 2026-12-24 裁 R8 補充，#3281）。
 *
 * 日到班的課沒有紀錄＝沒到，前提是**那天真的有人刷過卡**。整間分校一張卡都沒有，是機台壞了或沒人刷，
 * 不是全班都沒來：寫「沒有刷卡資料」，不算缺席、不扣堂，提醒行政補登。
 * **只認掃碼的卡**（`source = 'scan'`，計畫席 12-25 裁）：人工標的（行政補登、老師「他到了」）不算 ——
 * 否則整間漏刷那天補一張，其餘的人全翻成缺席、扣堂。
 * 不限分校（NULL）的卡蓋到每一間分校，同 `checkinCoversSession`。
 */

/** `s` 這堂（分校 `ca`）那天有卡。SQL 版只寫這一份 */
export const CARD_ON_DAY_SQL = `exists (
  select 1 from public.daily_checkins k
   where k.org_id = s.org_id and k.checkin_date = s.session_date and k.source = 'scan'
     and (k.campus_id is null or k.campus_id = ca.id))`;

/** `s` 這堂上完了（台北牆上時鐘）；沒有下課時間的當天不算上完 */
export const SESSION_ENDED_SQL = `(s.session_date + coalesce(s.end_time, time '24:00'))
  <= (now() at time zone 'Asia/Taipei')`;

export type HasCards = (campusId: string, date: string) => boolean;

/** 這幾間分校、這幾天有沒有卡。讀失敗丟例外（呼叫端回 500，不猜）；沒有要問的就不查 */
export async function loadCardDays(
  db: Queryable | undefined,
  orgId: string,
  asked: ReadonlyArray<{ campusId: string; date: string }>,
): Promise<HasCards> {
  if (asked.length === 0) return () => false;
  if (!db) throw new Error('沒有 pg pool，讀不到刷卡資料');
  const { rows } = await db.query(
    `select distinct campus_id, checkin_date::text as date
       from public.daily_checkins
      where org_id = $1::uuid
        and checkin_date = any($2::date[])
        and source = 'scan'
        and (campus_id is null or campus_id = any($3::uuid[]))`,
    [orgId, [...new Set(asked.map((a) => a.date))], [...new Set(asked.map((a) => a.campusId))]],
  );
  const days = new Set(
    (rows as Array<{ campus_id: string | null; date: string }>).map(
      (r) => `${r.campus_id ?? '*'}|${r.date}`,
    ),
  );
  return (campusId, date) => days.has(`${campusId}|${date}`) || days.has(`*|${date}`);
}

export interface NoCardDay {
  date: string;
  campusId: string;
  campusName: string;
}

/**
 * 要提醒行政補登的日子：日到班分校那天有課上完、沒有人掃碼，而且還有在籍的人沒有出勤紀錄。
 * 逐堂補完（每個人都有紀錄）就不再提醒。`campusIds` null＝不限分校。
 * ponytail: 請假只比日期、不比時段（只請半天的人那天不算漏）；要更準再換 `leaveCoversSession`
 */
export async function loadNoCardDays(
  db: Queryable,
  p: { orgId: string; campusIds: readonly string[] | null; from: string; to: string },
): Promise<NoCardDay[]> {
  const { rows } = await db.query(
    `select distinct s.session_date::text as date, ca.id as "campusId", ca.name as "campusName"
       from public.sessions s
       join public.classes c on c.id = s.class_id
       join public.campuses ca on ca.id = c.campus_id and ca.attendance_mode = 'daily_checkin'
      where s.org_id = $1::uuid
        and s.session_date between $2::date and $3::date
        and ($4::uuid[] is null or ca.id = any($4::uuid[]))
        and s.status <> 'cancelled'
        and ${SESSION_ENDED_SQL}
        and not ${CARD_ON_DAY_SQL}
        and exists (
          select 1 from public.enrollments e
           where e.class_id = s.class_id
             and ${ENROLLED_STATUS_SQL}
             and e.effective_from <= s.session_date
             and (e.effective_to is null or e.effective_to >= s.session_date)
             and not exists (select 1 from public.attendance_records ar
                              where ar.event_id = s.event_id and ar.student_id = e.student_id)
             and not exists (select 1 from public.leave_requests l
                              where l.student_id = e.student_id
                                and s.session_date between l.start_date and l.end_date))
      order by date desc, "campusName"`,
    [p.orgId, p.from, p.to, p.campusIds],
  );
  return rows as NoCardDay[];
}
