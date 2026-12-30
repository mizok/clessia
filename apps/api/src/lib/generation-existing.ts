import type { Queryable } from './identity-sql';

/**
 * 產生課堂時「這天這個時段已經有課」（#3625）：產生課堂的預覽與建立共用。
 *
 * 只看課堂現在的日期與時間會多排一堂：調到別天（3/5 → 3/7）、批次改時間（19:00 → 18:30）、
 * 直接編輯固定時段的時間之後，原本那格空了，產生器就當成還沒排。所以多算一格：
 * **同一個固定時段、原本日期就是那天的課**，用那個時段現在的開始時間也算已經有課。
 *
 * - 原本日期：最早那筆調課（`reschedule`）的 `original_session_date`，沒調過就是現在的日期
 *   （同 `period-sessions.ts` 歸期）。撈範圍也看原本日期：3/26 調到 4/2，產生三月時也要算到。
 * - 沒有固定時段的課（加開、補課）只算現在那一格。
 *
 * `keys`：`日期|HH:MM:SS`，直接給 `buildSessionGenerationPlan` 的 `existingKeys`。
 * `movedTo`：原本那格 → 現在的日期（只有調到別天的），預覽寫「已經調到哪天」。
 */
export interface GenerationExisting {
  readonly keys: ReadonlySet<string>;
  readonly movedTo: ReadonlyMap<string, string>;
  /** 這班刪過課的日子 → 刪的那堂幾點（#3481），給產生器的 `skippedDates` */
  readonly skipped: ReadonlyMap<string, string>;
}

/**
 * 這班在這段期間刪過課的日子（`session_skips`，#3481）：日期 → 刪的那堂幾點（`HH:MM`）。
 * 產生課堂的每個入口都要讀，產生器的 `skippedDates` 必傳
 */
export async function sessionSkips(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly from: string;
    readonly to: string;
  },
): Promise<Map<string, string>> {
  const { rows } = await db.query(
    `select session_date::text as d, to_char(start_time, 'HH24:MI') as t from public.session_skips
      where org_id = $1::uuid and class_id = $2::uuid and session_date between $3::date and $4::date`,
    [input.orgId, input.classId, input.from, input.to],
  );
  return new Map((rows as { d: string; t: string }[]).map((r) => [r.d, r.t]));
}

export async function generationExisting(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly from: string;
    readonly to: string;
  },
): Promise<GenerationExisting> {
  const { rows } = await db.query(
    `with s as (
       select s.session_date, s.start_time, s.schedule_id,
              coalesce((select sc.original_session_date from public.schedule_changes sc
                         where sc.session_id = s.id and sc.change_type = 'reschedule'
                           and sc.original_session_date is not null
                         order by sc.created_at, sc.id limit 1), s.session_date) as original
         from public.sessions s
        where s.org_id = $1::uuid and s.class_id = $2::uuid)
     select s.session_date::text as session_date, to_char(s.start_time, 'HH24:MI:SS') as start_time,
            s.original::text as original, to_char(slot.start_time, 'HH24:MI:SS') as slot_start
       from s left join public.schedules slot on slot.id = s.schedule_id
      where s.session_date between $3::date and $4::date or s.original between $3::date and $4::date`,
    [input.orgId, input.classId, input.from, input.to],
  );
  const keys = new Set<string>();
  const movedTo = new Map<string, string>();
  for (const r of rows as {
    session_date: string;
    start_time: string;
    original: string;
    slot_start: string | null;
  }[]) {
    keys.add(`${r.session_date}|${r.start_time}`);
    if (!r.slot_start) continue;
    const slot = `${r.original}|${r.slot_start}`;
    keys.add(slot);
    if (r.original !== r.session_date) movedTo.set(slot, r.session_date);
  }
  return { keys, movedTo, skipped: await sessionSkips(db, input) };
}
