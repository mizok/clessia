import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import {
  cancelScheduledModeInTx,
  countRemainingToday,
  fillAfterSwitch,
  loadAttendanceModeState,
  switchAttendanceModeInTx,
  type AttendanceModeState,
  type SwitchError,
  type SwitchResult,
} from '../lib/attendance-mode-switch';
import { getCampusScope } from '../lib/campus-scope';
import { resourceCampusAllowed } from '../lib/campus-write-guard';
import { hasPermission } from '../lib/permissions';
import { withTx } from '../lib/pg-tx';
import { loadStudentListViaSql } from '../lib/student-list-sql';
import { DbUuidSchema } from '../lib/validation';
import { waitUntilFrom } from '../lib/wait-until';
import { logAudit } from '../utils/audit';

/**
 * 分校切換點名方式（#3492、#3493，擁有者定案⑬）：現況、切換或預約、取消預約。
 * 跟「編輯分校」分開：那張表單每次存都會帶所有欄位，混在一起的話改個電話就會取消預約。
 */

const ModeSchema = z.enum(['per_session', 'daily_checkin']);
const ErrorSchema = z
  .object({ error: z.string(), code: z.string() })
  .openapi('CampusAttendanceModeError');
const StateSchema = z
  .object({
    mode: ModeSchema,
    scheduled: z.object({ mode: ModeSchema, from: z.string() }).nullable(),
    /** 這個月已有出勤或到班卡：不能選「現在」 */
    locked: z.boolean(),
    /** 下個月 1 號，預約時原樣送回來 */
    nextMonth: z.string(),
  })
  .openapi('CampusAttendanceMode');

const json = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  description,
  content: { 'application/json': { schema } },
});
const errors = {
  403: json(ErrorSchema, '沒有權限'),
  404: json(ErrorSchema, '分校不存在'),
  500: json(ErrorSchema, '失敗，沒有寫入'),
};
const params = z.object({ id: DbUuidSchema });
const pathOf = '/{id}/attendance-mode' as const;

const toState = ({ mode, scheduled, locked, nextMonth }: AttendanceModeState) => ({
  mode,
  scheduled,
  locked,
  nextMonth,
});

const poolOf = (c: Context<AppEnv>) =>
  (c.get('auth') as unknown as { pool?: import('pg').Pool } | undefined)?.pool;

const allowed = (c: Context<AppEnv>, id: string) =>
  hasPermission(c.get('permissions') ?? [], 'manage_org_settings') &&
  resourceCampusAllowed(getCampusScope(c), id);
const FORBIDDEN = { error: '沒有權限修改這個分校的點名方式', code: 'FORBIDDEN' };
const NO_CAMPUS = { error: '分校不存在', code: 'NOT_FOUND' };

const CONFLICT: Record<Exclude<SwitchError, 'NOT_FOUND'>, { error: string; code: string }> = {
  LOCKED: {
    error: '這個月已有出勤紀錄，下個月 1 日起才能切換點名方式',
    code: 'ATTENDANCE_MODE_LOCKED',
  },
  STALE: {
    error: '點名方式或日期跟畫面上的不一樣了，請重新確認',
    code: 'ATTENDANCE_MODE_STALE',
  },
  ALREADY_STARTED: {
    error: '已經開始了，不能取消預約',
    code: 'ATTENDANCE_MODE_STARTED',
  },
};

/** 稽核記現在與預約各是什麼；重複按沒改到東西就不記 */
function audit(c: Context<AppEnv>, id: string, r: Extract<SwitchResult, { error: null }>): void {
  if (!r.changed) return;
  const of = (s: AttendanceModeState) => ({
    attendance_mode: s.mode,
    scheduled_attendance_mode: s.scheduled,
  });
  logAudit(
    c.get('supabase'),
    {
      orgId: c.get('orgId'),
      userId: c.get('userId'),
      resourceType: 'campus',
      resourceId: id,
      resourceName: r.after.name,
      action: 'update',
      details: {
        fields: ['attendance_mode', 'scheduled_attendance_mode'],
        from: of(r.before),
        to: of(r.after),
      },
    },
    waitUntilFrom(c),
  );
}

const app = new OpenAPIHono<AppEnv>();

app.openapi(
  createRoute({
    method: 'get',
    path: pathOf,
    tags: ['Campuses'],
    summary: '分校的點名方式：現況、預約、能不能當天切',
    request: { params },
    responses: {
      200: json(
        z.object({
          data: StateSchema.extend({
            /** 這間分校在籍、沒有有效到班卡的學生；跟名冊「沒有卡」篩選同一份名單 */
            withoutCard: z.number(),
            /** 今天還沒下課的堂數 */
            remainingToday: z.number(),
          }),
        }),
        '現況',
      ),
      ...errors,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const orgId = c.get('orgId');
    if (!allowed(c, id)) return c.json(FORBIDDEN, 403);
    const pool = poolOf(c);
    if (!pool) return c.json({ error: '讀取失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    try {
      const state = await loadAttendanceModeState(pool, orgId, id);
      if (!state) return c.json(NO_CAMPUS, 404);
      const [cards, remainingToday] = await Promise.all([
        // 直接用名冊那支查詢：畫面上的數字按下去就是那份名單，兩邊不會差
        loadStudentListViaSql(pool, {
          orgId,
          campusIds: [id],
          unassigned: false,
          classIds: null,
          grade: null,
          isActive: true,
          schoolMismatch: false,
          withoutCard: true,
          cardIssuedToday: false,
          cardDayStart: `${state.today}T00:00:00+08:00`,
          cardDayEnd: `${state.today}T00:00:00+08:00`,
          limit: 0,
          offset: 0,
          withPhone: false,
          search: null,
          searchRelated: false,
          searchPhone: false,
          todayIds: null,
        }),
        countRemainingToday(pool, orgId, id),
      ]);
      return c.json({ data: { ...toState(state), withoutCard: cards.total, remainingToday } }, 200);
    } catch (err) {
      console.error('[attendance-mode] 讀取失敗:', err);
      return c.json({ error: '讀取點名方式失敗，請稍後再試', code: 'DB_ERROR' }, 500);
    }
  },
);

app.openapi(
  createRoute({
    method: 'post',
    path: pathOf,
    tags: ['Campuses'],
    summary: '切換點名方式：現在，或預約下個月 1 號',
    request: {
      params,
      body: {
        content: {
          'application/json': {
            schema: z.object({
              mode: ModeSchema,
              from: z.union([z.literal('now'), z.string().regex(/^\d{4}-\d{2}-01$/)]),
            }),
          },
        },
      },
    },
    responses: {
      200: json(
        z.object({
          data: StateSchema,
          /** 切換那一刻的刷卡沒補成出席：請行政看今天的名單 */
          checkToday: z.boolean(),
        }),
        '切換後的現況',
      ),
      409: json(ErrorSchema, '這個月已有出勤，或畫面過期'),
      ...errors,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const { mode, from } = c.req.valid('json');
    const orgId = c.get('orgId');
    if (!allowed(c, id)) return c.json(FORBIDDEN, 403);
    const pool = poolOf(c);
    if (!pool) return c.json({ error: '切換失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let r: SwitchResult;
    try {
      r = await withTx(pool, (db) =>
        switchAttendanceModeInTx(db, { orgId, campusId: id, mode, from }),
      );
    } catch (err) {
      console.error('[attendance-mode] 切換失敗:', err);
      return c.json({ error: '沒有切換成功，請再試一次', code: 'DB_ERROR' }, 500);
    }
    if (r.error === 'NOT_FOUND') return c.json(NO_CAMPUS, 404);
    if (r.error) return c.json(CONFLICT[r.error], 409);
    audit(c, id, r);
    const filled =
      !r.changed || from !== 'now' || mode !== 'daily_checkin'
        ? true
        : await fillAfterSwitch(pool, c.get('supabase'), orgId, id);
    return c.json({ data: toState(r.after), checkToday: !filled }, 200);
  },
);

app.openapi(
  createRoute({
    method: 'delete',
    path: `${pathOf}/scheduled`,
    tags: ['Campuses'],
    summary: '取消預約的切換',
    request: {
      params,
      /** 畫面上寫「之後改成」的那一種：用來分辨是不是已經開始了 */
      query: z.object({ mode: ModeSchema }),
    },
    responses: {
      200: json(z.object({ data: StateSchema }), '取消後的現況'),
      409: json(ErrorSchema, '已經開始了'),
      ...errors,
    },
  }),
  async (c) => {
    const { id } = c.req.valid('param');
    const orgId = c.get('orgId');
    if (!allowed(c, id)) return c.json(FORBIDDEN, 403);
    const pool = poolOf(c);
    if (!pool) return c.json({ error: '取消失敗', code: 'DB_POOL_UNAVAILABLE' }, 500);
    let r: SwitchResult;
    try {
      r = await withTx(pool, (db) =>
        cancelScheduledModeInTx(db, { orgId, campusId: id, mode: c.req.valid('query').mode }),
      );
    } catch (err) {
      console.error('[attendance-mode] 取消預約失敗:', err);
      return c.json({ error: '沒有取消成功，請再試一次', code: 'DB_ERROR' }, 500);
    }
    if (r.error === 'NOT_FOUND') return c.json(NO_CAMPUS, 404);
    if (r.error) return c.json(CONFLICT[r.error], 409);
    audit(c, id, r);
    return c.json({ data: toState(r.after) }, 200);
  },
);

export default app;
