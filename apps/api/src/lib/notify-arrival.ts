import type { Context } from 'hono';
import { Pool, type PoolClient } from 'pg';

import type { AppEnv } from '../index';
import { resolveDatabaseUrl } from './database-url';
import { withTx } from './pg-tx';
import { pushNotifications } from './push-run';
import { getCurrentTaipeiDateString } from './taipei-date';
import { waitUntilFrom } from './wait-until';

/**
 * 到班通知（#3276，R14；設計見 issue 留言，計畫席 12-24 定案）。
 *
 * - **觸發**：日到班分校**當天**的一張新卡（機台／QR／櫃台代刷、老師「他到了」都走 `writeDailyCheckin`）。
 *   等 `ARRIVAL_DELAY_MS`（老師的復原時間，`arrival-roster-sheet` 的 `UNDO_SECONDS`）之後**用卡 id 重查**，
 *   卡還在才寫 —— 10 秒內復原的卡已經刪了，什麼都不發
 * - **收件人**：該生 active、有帳號、有 parent 角色的家長；學生本人不收（`specs/parent/notifications.md`）
 * - **偏好關掉＝不寫**（同 contact_book_published）：站內與推播都不收
 * - 寫完**直接推播**（`pushNotifications`），不等排程
 * - **更正**：當天取消那張卡（管理端 DELETE、老師復原），而那位家長收過這張卡的到班通知 → 補一則
 * - **去重鍵帶「第幾次」**（計畫席 12-24）：`<日期>:<分校>:<學生>:<n>`，n＝這位家長這天這分校已收到幾則更正。
 *   同一張卡重刷不重發；取消後再刷是第 n+1 次，會再發一則到班。推播 topic 同一個學生共用，
 *   裝置上的新一則蓋掉舊一則（sw.js `tag = topic`）
 *
 * 背景跑：請求的連線池在回應後就關了（`authPoolCleanup`），自己開一個小池（同 `internal-push`）。
 * **不丟例外**：打卡已成功，通知失敗只記 `[notify]` log。
 */
export const ARRIVAL_NOTICE = 'arrival_notice';
export const ARRIVAL_DELAY_MS = 10_000;

const ARRIVAL_PREFIX = `${ARRIVAL_NOTICE}:parent:`;
const CANCEL_PREFIX = `${ARRIVAL_NOTICE}_cancel:parent:`;

export interface ArrivalCard {
  readonly orgId: string;
  readonly id: string;
  readonly studentId: string;
  readonly campusId: string | null;
  readonly checkinDate: string;
}

interface PushEnv {
  readonly vapid: { publicKey: string; privateKey: string };
  readonly subject: string;
  readonly send?: (url: string, init: RequestInit) => Promise<{ status: number }>;
}

const scope = (date: string, campusId: string, studentId: string) =>
  `${date}:${campusId}:${studentId}`;

/** 一個學生共用一個 topic（32 字元內）：到班與更正在裝置上互相蓋掉 */
const topicOf = (studentId: string) => studentId.replace(/-/g, '');

export function arrivalPayload(p: {
  studentId: string;
  studentName: string;
  campusName: string;
  /** 掃碼的卡＝到班時間（台北 `HH:mm`）；人工標的卡＝`null`（#3265：不寫時刻） */
  clock: string | null;
  /** 人工標的是誰：行政代刷＝補登、老師「他到了」＝老師確認（#3265 同一套，admin 優先） */
  by: 'admin' | 'teacher';
}) {
  return {
    title: `${p.studentName} 到班了`,
    body:
      p.clock !== null
        ? `${p.clock} 到${p.campusName}`
        : `${p.campusName}：${p.by === 'admin' ? '已到班（補登）' : '老師確認到班'}`,
    url: `/parent/attendance?child=${p.studentId}`,
    topic: topicOf(p.studentId),
  };
}

export function arrivalCancelPayload(p: {
  studentId: string;
  studentName: string;
  campusName: string;
}) {
  return {
    title: `${p.studentName} 的到班取消了`,
    body: `${p.campusName}今天的到班紀錄取消了，前一則到班通知不算`,
    url: `/parent/attendance?child=${p.studentId}`,
    topic: topicOf(p.studentId),
  };
}

/** 寫入 pending（之後由 `pushNotifications` 直送），回新寫進去的 id；重複鍵略過 */
async function insert(
  db: PoolClient,
  rows: ReadonlyArray<{ orgId: string; userId: string; key: string; payload: object }>,
): Promise<string[]> {
  if (rows.length === 0) return [];
  const { rows: out } = await db.query<{ id: string }>(
    `INSERT INTO notifications (org_id, user_id, role, kind, dedupe_key, payload)
     SELECT x.org_id, x.user_id, 'parent', '${ARRIVAL_NOTICE}', x.dedupe_key, x.payload
     FROM unnest($1::uuid[], $2::text[], $3::text[], $4::jsonb[]) AS x(org_id, user_id, dedupe_key, payload)
     ON CONFLICT (user_id, dedupe_key) DO NOTHING
     RETURNING id`,
    [
      rows.map((r) => r.orgId),
      rows.map((r) => r.userId),
      rows.map((r) => r.key),
      rows.map((r) => JSON.stringify(r.payload)),
    ],
  );
  return out.map((r) => r.id);
}

/**
 * 卡還在、而且是日到班分校今天的卡 → 每位家長一則到班。回新寫的 id（重刷＝空）。
 * `today` 由呼叫端給（台北今天）：補登前幾天的卡不發。
 */
export async function writeArrivalNotices(
  db: PoolClient,
  card: ArrivalCard,
  today: string,
): Promise<string[]> {
  if (card.campusId === null || card.checkinDate !== today) return [];
  const k = scope(card.checkinDate, card.campusId, card.studentId);
  const { rows } = await db.query<{
    user_id: string;
    n: string;
    student_name: string;
    campus_name: string;
    clock: string | null;
    by: 'admin' | 'teacher';
  }>(
    `SELECT p.user_id, s.name AS student_name, c.name AS campus_name, CASE WHEN dc.source = 'scan' THEN to_char(dc.checked_in_at AT TIME ZONE 'Asia/Taipei', 'HH24:MI') END AS clock,
            CASE WHEN EXISTS (SELECT 1 FROM user_roles a WHERE a.user_id = dc.checked_in_by AND a.role = 'admin')
                 THEN 'admin' ELSE 'teacher' END AS by,
            (SELECT count(*) FROM notifications n
              WHERE n.user_id = p.user_id AND starts_with(n.dedupe_key, $4)) AS n
     FROM daily_checkins dc
     JOIN campuses c ON c.id = dc.campus_id AND c.org_id = dc.org_id AND c.attendance_mode = 'daily_checkin'
     JOIN students s ON s.id = dc.student_id AND s.org_id = dc.org_id
     JOIN parent_student_relations r ON r.student_id = dc.student_id
     JOIN parents p ON p.id = r.parent_id AND p.org_id = dc.org_id AND p.status = 'active' AND p.user_id IS NOT NULL
     WHERE dc.id = $1 AND dc.org_id = $2 AND dc.checkin_date = $3::date
       AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = p.user_id AND ur.role = 'parent')
       AND NOT EXISTS (SELECT 1 FROM notification_preferences np
                       WHERE np.user_id = p.user_id AND np.org_id = dc.org_id AND np.role = 'parent'
                         AND np.kind = '${ARRIVAL_NOTICE}' AND NOT np.enabled)`,
    [card.id, card.orgId, today, `${CANCEL_PREFIX}${k}:`],
  );
  return insert(
    db,
    rows.map((r) => ({
      orgId: card.orgId,
      userId: r.user_id,
      key: `${ARRIVAL_PREFIX}${k}:${r.n}`,
      payload: arrivalPayload({
        studentId: card.studentId,
        studentName: r.student_name,
        campusName: r.campus_name,
        clock: r.clock,
        by: r.by,
      }),
    })),
  );
}

/**
 * 今天的卡被取消了：收過到班、還沒收過對應更正的家長各補一則（第 n 則到班配第 n 則更正）。
 * 不看分校模式、不看偏好 —— 收過到班的才收得到，跟著那一則走。
 */
export async function writeArrivalCancels(
  db: PoolClient,
  card: Omit<ArrivalCard, 'id'>,
  today: string,
): Promise<string[]> {
  if (card.campusId === null || card.checkinDate !== today) return [];
  const k = scope(card.checkinDate, card.campusId, card.studentId);
  const { rows } = await db.query<{
    user_id: string;
    arrivals: string;
    cancels: string;
    student_name: string;
    campus_name: string;
  }>(
    `SELECT n.user_id,
            count(*) FILTER (WHERE starts_with(n.dedupe_key, $3)) AS arrivals,
            count(*) FILTER (WHERE starts_with(n.dedupe_key, $4)) AS cancels,
            (SELECT name FROM students WHERE id = $5 AND org_id = $1) AS student_name,
            (SELECT name FROM campuses WHERE id = $2 AND org_id = $1) AS campus_name
     FROM notifications n
     WHERE n.org_id = $1 AND n.kind = '${ARRIVAL_NOTICE}' AND n.role = 'parent'
       AND (starts_with(n.dedupe_key, $3) OR starts_with(n.dedupe_key, $4))
     GROUP BY n.user_id`,
    [card.orgId, card.campusId, `${ARRIVAL_PREFIX}${k}:`, `${CANCEL_PREFIX}${k}:`, card.studentId],
  );
  return insert(
    db,
    rows
      .filter((r) => Number(r.arrivals) > Number(r.cancels))
      .map((r) => ({
        orgId: card.orgId,
        userId: r.user_id,
        key: `${CANCEL_PREFIX}${k}:${r.cancels}`,
        payload: arrivalCancelPayload({
          studentId: card.studentId,
          studentName: r.student_name,
          campusName: r.campus_name,
        }),
      })),
  );
}

/** 背景跑一個工作：自己的小池、寫完直送；env 沒有資料庫來源（單元測試）就不跑 */
function runInBackground(
  c: Context<AppEnv>,
  delayMs: number,
  label: string,
  write: (db: PoolClient, today: string) => Promise<string[]>,
): void {
  const env = c.env;
  let url: string;
  try {
    url = resolveDatabaseUrl(env ?? {});
  } catch {
    return;
  }
  const push: PushEnv | null =
    env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT
      ? {
          vapid: { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY },
          subject: env.VAPID_SUBJECT,
        }
      : null;
  const job = (async () => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const pool = new Pool({ connectionString: url, max: 1 });
    try {
      const ids = await withTx(pool, (db) => write(db, getCurrentTaipeiDateString()));
      // 沒設 VAPID＝這份部署沒開推播：通知照樣在通知中心
      if (push && ids.length > 0) await pushNotifications(pool, ids, push);
    } finally {
      await pool.end().catch(() => undefined);
    }
  })().catch((err: unknown) => {
    console.error(`[notify] ${label}失敗（打卡已成功）:`, err instanceof Error ? err.message : err);
  });
  // 沒有 ExecutionContext（自架 Node）時 promise 照樣在跑，只是沒人延長壽命 —— 那裡本來就不會凍結
  waitUntilFrom(c)?.(job);
}

/** 路由用：一張新卡寫成功之後呼叫（`alreadyCheckedIn === false`）。不擋回應 */
export function queueArrivalNotice(c: Context<AppEnv>, card: Omit<ArrivalCard, 'orgId'>): void {
  // 先擋掉一定不發的，不必開計時器
  if (card.campusId === null || card.checkinDate !== getCurrentTaipeiDateString()) return;
  const full = { ...card, orgId: c.get('orgId') };
  runInBackground(c, ARRIVAL_DELAY_MS, '到班通知', (db, today) =>
    writeArrivalNotices(db, full, today),
  );
}

/** 路由用：取消一張卡（`removeDailyCheckin`）之後呼叫。不擋回應 */
export function queueArrivalCancel(
  c: Context<AppEnv>,
  card: Omit<ArrivalCard, 'orgId' | 'id'>,
): void {
  if (card.campusId === null || card.checkinDate !== getCurrentTaipeiDateString()) return;
  const full = { ...card, orgId: c.get('orgId') };
  runInBackground(c, 0, '到班更正', (db, today) => writeArrivalCancels(db, full, today));
}
