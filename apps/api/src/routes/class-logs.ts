import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AppEnv } from '../index';
import { DbUuidSchema } from '../lib/validation';
import {
  loadTeachingScope,
  loadTenure,
  taughtClassIds,
  tenureOrFilter,
} from '../lib/teacher-scope';
import { campusFilterIds, getCampusScope } from '../lib/campus-scope';
import { classWriteScope } from '../lib/campus-write-guard';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';
import { CLASS_LOG_SELECT, toClassLogResponse } from '../lib/class-log-query';
import { sendContactBookPublished } from '../lib/notify-contact-book';

/**
 * 教務日誌（國中模式）：班級 × 日期，一班一天一篇 —— 教學紀錄 + 作業安排。
 *
 * 跟個人聯絡簿（學生 × 日期）是**兩個不同的東西**，也跟既有的 `teaching-log-dialog`
 * 無關（那是授課時數統計）。設計真相：kb/wiki/rules/teaching-log-rules.md
 *
 * `published_at` 是廣播扳機：NULL = 草稿，有值 = 已發布。發布之後家長端可見、
 * LINE 推播與群組組稿都掛在這個時間點上 —— 但**那些都是 P4**，這支只到設定
 * published_at 為止。
 */
const app = new OpenAPIHono<AppEnv>();

/**
 * 這位老師**實際上課**（`sessions.teacher_id`，含代課）、沒停課的「班 × 日」（老師課表重做 Q1，計畫席 12-04 准）。
 * 固定任課（任期）管整班；這裡只多給「我上課那一天」—— 代課老師課表上那堂的「寫日誌」要讀得到、寫得進去，
 * **別天、別班不行**。同 #2772 聯絡簿的 `studentsOnTaughtDays`。查失敗回 null（呼叫端回 500，不當成「沒有」）。
 * ponytail: 不帶區間時撈這位老師全部上課堂（扣掉現任班後通常很少）；多到撞 URL 長度再改走 pg
 */
async function taughtClassDays(
  supabase: SupabaseClient,
  orgId: string,
  teacherStaffId: string,
  opts: { classId?: string; from?: string; to?: string; exceptClassIds?: readonly string[] },
): Promise<Array<{ classId: string; date: string }> | null> {
  let query = supabase
    .from('sessions')
    .select('class_id, session_date')
    .eq('org_id', orgId)
    .eq('teacher_id', teacherStaffId)
    .neq('status', 'cancelled');
  if (opts.classId) query = query.eq('class_id', opts.classId);
  if (opts.from) query = query.gte('session_date', opts.from);
  if (opts.to) query = query.lte('session_date', opts.to);
  if (opts.exceptClassIds?.length) {
    query = query.not('class_id', 'in', `(${opts.exceptClassIds.join(',')})`);
  }
  const { data, error } = await query;
  if (error) return null;
  const seen = new Set<string>();
  const out: Array<{ classId: string; date: string }> = [];
  for (const row of data ?? []) {
    const classId = row['class_id'] as string;
    const date = row['session_date'] as string;
    if (seen.has(`${classId}|${date}`)) continue;
    seen.add(`${classId}|${date}`);
    out.push({ classId, date });
  }
  return out;
}

/** 老師能不能寫這班這天的日誌：固定任課（現任或將任）整班可寫；另加那天那班有一堂由他上（代課） */
async function canTeacherWriteLog(
  supabase: SupabaseClient,
  orgId: string,
  teacherStaffId: string,
  classId: string,
  logDate: string,
): Promise<boolean | null> {
  if ((await taughtClassIds(supabase, orgId, teacherStaffId)).includes(classId)) return true;
  const days = await taughtClassDays(supabase, orgId, teacherStaffId, {
    classId,
    from: logDate,
    to: logDate,
  });
  return days === null ? null : days.length > 0;
}

const ClassLogSchema = z
  .object({
    id: DbUuidSchema,
    classId: DbUuidSchema,
    className: z.string().nullable(),
    logDate: z.string(),
    teachingRecord: z.string(),
    homework: z.string(),
    lastEditedByName: z.string().nullable(),
    publishedAt: z.string().nullable(),
    isPublished: z.boolean(),
    /** 第一次發布時通知到幾位（家長＋學生本人）；null＝未發布或通知失敗（#2924 T1） */
    notifiedCount: z.number().int().nullable(),
  })
  .openapi('ClassLog');

const ErrorSchema = z
  .object({ error: z.string(), code: z.string().optional() })
  .openapi('ClassLogError');

const ListResponseSchema = z
  .object({
    data: z.array(ClassLogSchema),
    meta: z.object({ total: z.number().int().min(0) }),
  })
  .openapi('ClassLogListResponse');

const DateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式必須是 YYYY-MM-DD');

const UpsertSchema = z
  .object({
    classId: DbUuidSchema,
    logDate: DateSchema,
    // 兩欄都可以留白：老師可能先寫作業、下課後再補教學紀錄
    teachingRecord: z.string().max(5000).optional(),
    homework: z.string().max(5000).optional(),
  })
  .openapi('UpsertClassLog');

// ── GET /api/class-logs ────────────────────────────────────────────────────
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['ClassLogs'],
    summary: '教務日誌列表',
    request: {
      query: z.object({
        classId: DbUuidSchema.optional(),
        from: DateSchema.optional(),
        to: DateSchema.optional(),
        /** 只看草稿或只看已發布；省略＝兩者都要 */
        published: z.enum(['true', 'false']).optional(),
      }),
    },
    responses: {
      200: { description: 'OK', content: { 'application/json': { schema: ListResponseSchema } } },
      403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
      404: {
        description: '指名的班不存在或不在分校範圍（#2493）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { classId, from, to, published } = c.req.valid('query');

    const scope = await loadTeachingScope(supabase, {
      orgId,
      userId: c.get('userId'),
      roles: c.get('roles') ?? [],
    });
    if ('forbidden' in scope) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    // #2493 R7：受限管理員只看範圍內分校的班（原本不帶參數就拿到全機構的教務日誌，
    // 帶別校 classId 也照給）。指名範圍外的班＝不存在 404；列表用 classes!inner 收在 DB 端
    const campusIds = campusFilterIds(getCampusScope(c), undefined);
    if (classId && campusIds !== null) {
      const scoped = await classWriteScope(supabase, orgId, getCampusScope(c), classId);
      if (scoped !== 'ok') return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }
    if (campusIds !== null && campusIds.length === 0) {
      return c.json({ data: [], meta: { total: 0 } }, 200);
    }
    const select: string = campusIds
      ? CLASS_LOG_SELECT.replace('classes(name)', 'classes!inner(name, campus_id)')
      : CLASS_LOG_SELECT;
    let query = supabase
      .from('class_logs')
      .select(select, { count: 'exact' })
      .eq('org_id', orgId)
      .order('log_date', { ascending: false });
    if (campusIds) query = query.in('classes.campus_id', [...campusIds]);

    if (classId) query = query.eq('class_id', classId);
    if (from) query = query.gte('log_date', from);
    if (to) query = query.lte('log_date', to);
    if (published === 'true') query = query.not('published_at', 'is', null);
    if (published === 'false') query = query.is('published_at', null);

    // 現任＝整班全期；前任＝只看自己任期內的日誌（#2049 R2）；
    // 另加自己實際上課（代課）那天那班、只限那一天（老師課表重做 Q1）
    if (scope.teacherStaffId) {
      const tenure = await loadTenure(supabase, orgId, scope.teacherStaffId);
      const days = await taughtClassDays(supabase, orgId, scope.teacherStaffId, {
        classId,
        from,
        to,
        exceptClassIds: tenure.current,
      });
      if (days === null) return c.json({ error: '讀取教務日誌失敗' }, 500);
      const visible = [
        tenureOrFilter('class_id', 'log_date', tenure.current, tenure.past),
        ...days.map((d) => `and(class_id.eq.${d.classId},log_date.eq.${d.date})`),
      ]
        .filter(Boolean)
        .join(',');
      if (!visible) {
        return c.json({ data: [], meta: { total: 0 } }, 200);
      }
      query = query.or(visible);
    }

    const { data, count, error } = await query;
    if (error) return c.json({ error: '讀取教務日誌失敗', code: error.code }, 500);

    return c.json(
      {
        data: (data ?? []).map((row) =>
          toClassLogResponse(row as unknown as Record<string, unknown>),
        ),
        meta: { total: count ?? 0 },
      },
      200,
    );
  },
);

// ── PUT /api/class-logs —— 一班一天一篇的 upsert ────────────────────────────
app.openapi(
  createRoute({
    method: 'put',
    path: '/',
    tags: ['ClassLogs'],
    summary: '寫入教務日誌（一班一天一篇，重複寫入視為共同編輯）',
    request: { body: { content: { 'application/json': { schema: UpsertSchema } } } },
    responses: {
      200: { description: 'OK', content: { 'application/json': { schema: ClassLogSchema } } },
      403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '班級不存在', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { classId, logDate, teachingRecord, homework } = c.req.valid('json');

    const scope = await loadTeachingScope(supabase, {
      orgId,
      userId,
      roles: c.get('roles') ?? [],
    });
    if ('forbidden' in scope) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    if (scope.teacherStaffId) {
      const allowed = await canTeacherWriteLog(
        supabase,
        orgId,
        scope.teacherStaffId,
        classId,
        logDate,
      );
      if (allowed === null) return c.json({ error: '寫入教務日誌失敗' }, 500);
      if (!allowed) {
        return c.json({ error: '這個班不在你的任課範圍', code: 'FORBIDDEN' }, 403);
      }
    }
    // 老師由任課範圍把關（上面）；受限的管理員由分校（#966）
    const scoped = await classWriteScope(supabase, orgId, getCampusScope(c), classId);
    if (scoped === 'not-found') {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }
    if (scoped === 'out-of-scope') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    const { data, error } = await supabase
      .from('class_logs')
      .upsert(
        {
          org_id: orgId,
          class_id: classId,
          log_date: logDate,
          teaching_record: teachingRecord ?? '',
          homework: homework ?? '',
          last_edited_by: userId,
        },
        { onConflict: 'class_id,log_date' },
      )
      .select(CLASS_LOG_SELECT)
      .single();

    if (error || !data) {
      return c.json({ error: '寫入教務日誌失敗', code: error?.code }, 500);
    }

    const response = toClassLogResponse(data as unknown as Record<string, unknown>);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class_log',
        resourceId: response.id,
        resourceName: `${response.className ?? response.classId} / ${logDate}`,
        action: 'upsert',
      },
      waitUntilFrom(c),
    );

    return c.json(response, 200);
  },
);

// ── POST /api/class-logs/{id}/publish —— 廣播扳機 ──────────────────────────
app.openapi(
  createRoute({
    method: 'post',
    path: '/{id}/publish',
    tags: ['ClassLogs'],
    summary: '發布教務日誌（設定 published_at）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: { description: 'OK', content: { 'application/json': { schema: ClassLogSchema } } },
      403: { description: '權限不足', content: { 'application/json': { schema: ErrorSchema } } },
      404: { description: '找不到', content: { 'application/json': { schema: ErrorSchema } } },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { id } = c.req.valid('param');

    const scope = await loadTeachingScope(supabase, {
      orgId,
      userId,
      roles: c.get('roles') ?? [],
    });
    if ('forbidden' in scope) {
      return c.json({ error: '權限不足', code: 'FORBIDDEN' }, 403);
    }

    const { data: existing } = await supabase
      .from('class_logs')
      .select('id, class_id, log_date, published_at')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!existing) {
      return c.json({ error: '找不到這篇教務日誌', code: 'NOT_FOUND' }, 404);
    }

    if (scope.teacherStaffId) {
      const allowed = await canTeacherWriteLog(
        supabase,
        orgId,
        scope.teacherStaffId,
        existing['class_id'] as string,
        existing['log_date'] as string,
      );
      if (allowed === null) return c.json({ error: '發布失敗' }, 500);
      if (!allowed) {
        return c.json({ error: '這個班不在你的任課範圍', code: 'FORBIDDEN' }, 403);
      }
    }
    // 發布＝家長看得到（#966）：受限的管理員只能發自己分校的班
    const scoped = await classWriteScope(
      supabase,
      orgId,
      getCampusScope(c),
      existing['class_id'] as string,
    );
    if (scoped === 'not-found') {
      return c.json({ error: '班級不存在', code: 'NOT_FOUND' }, 404);
    }
    if (scoped === 'out-of-scope') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    // 已經發布過就不重設時間 —— published_at 是「第一次公開」的時間點，
    // 之後 P4 的推播要靠它判斷有沒有送過。
    const publishedAt = (existing['published_at'] as string | null) ?? new Date().toISOString();

    const { data, error } = await supabase
      .from('class_logs')
      .update({ published_at: publishedAt, last_edited_by: userId })
      .eq('id', id)
      .eq('org_id', orgId)
      .select(CLASS_LOG_SELECT)
      .single();

    if (error || !data) {
      return c.json({ error: '發布失敗', code: error?.code }, 500);
    }

    const response = toClassLogResponse(data as unknown as Record<string, unknown>);

    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'class_log',
        resourceId: response.id,
        resourceName: `${response.className ?? response.classId} / ${response.logDate}`,
        action: 'publish',
      },
      waitUntilFrom(c),
    );

    // #2862：第一次發布才通知家長與學生（重按發布不再發；去重鍵也擋）。
    // #2924 第五輪 T1：等它寫完，把通知了幾位寫回 notified_count（卡片「已發布・通知了 N 位」）
    if (!existing['published_at']) {
      const notifiedCount = await sendContactBookPublished(c, {
        classId: response.classId,
        className: response.className ?? '',
        date: response.logDate,
        homework: response.homework,
      });
      if (notifiedCount !== null) {
        const { error: countError } = await supabase
          .from('class_logs')
          .update({ notified_count: notifiedCount })
          .eq('id', id)
          .eq('org_id', orgId);
        if (countError) console.error('[notify] 寫回 notified_count 失敗:', countError.message);
        else return c.json({ ...response, notifiedCount }, 200);
      }
    }

    return c.json(response, 200);
  },
);

export default app;
