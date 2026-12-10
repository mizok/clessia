import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { AppEnv } from '../index';
import { logAudit } from '../utils/audit';
import { waitUntilFrom } from '../lib/wait-until';

/**
 * 建置進度（易用性策略第 1 線）：新機構從零建到第一筆報名的八步。
 *
 * **數的是整個機構，不是你看得到的分校。** 各頁的 list API 對受限管理員是分校範圍，
 * 拿它們數會把已建好的機構判成「未完成」（計畫席 12-10 裁乙）。
 * 完成＝該表在本機構有任何一列；「班與時段」要有時段，只建班不排時段還開不了課。
 */
export const SETUP_STEPS = [
  'campuses',
  'courses',
  'classes',
  'feeTemplates',
  'schools',
  'staff',
  'students',
  'enrollments',
] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/** 可以略過的步驟 —— 跟 DB 的 CHECK（organizations_setup_skipped_check）同一組 */
export const SKIPPABLE_STEPS = ['schools', 'staff'] as const;
type SkippableStep = (typeof SKIPPABLE_STEPS)[number];

const StepSchema = z
  .object({
    key: z.enum(SETUP_STEPS),
    done: z.boolean(),
    skipped: z.boolean(),
  })
  .openapi('SetupStep');

const ProgressSchema = z
  .object({
    steps: z.array(StepSchema),
    /** 每一步不是完成就是略過 */
    complete: z.boolean(),
  })
  .openapi('SetupProgress');

const SkipSchema = z
  .object({ key: z.enum(SKIPPABLE_STEPS), skipped: z.boolean() })
  .strict()
  .openapi('SetupSkip');

export function toProgress(
  done: Record<SetupStep, boolean>,
  skipped: readonly string[],
): z.infer<typeof ProgressSchema> {
  const steps = SETUP_STEPS.map((key) => ({
    key,
    done: done[key],
    // 已經建了就不算略過，畫面只顯示一種狀態
    skipped: !done[key] && skipped.includes(key),
  }));
  return { steps, complete: steps.every((s) => s.done || s.skipped) };
}

const app = new OpenAPIHono<AppEnv>();

async function readProgress(c: Parameters<Parameters<typeof app.openapi>[1]>[0]) {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const head = (table: string, columns = 'id') =>
    supabase.from(table).select(columns, { count: 'exact', head: true });

  const [org, ...counts] = await Promise.all([
    supabase.from('organizations').select('setup_skipped').eq('id', orgId).single(),
    head('campuses').eq('org_id', orgId),
    head('courses').eq('org_id', orgId),
    head('schedules', 'id, classes!inner(org_id)').eq('classes.org_id', orgId),
    head('fee_templates').eq('org_id', orgId),
    head('schools').eq('org_id', orgId),
    // 自己以外的人員：建機構的人自己就是一筆
    head('staff').eq('org_id', orgId).neq('user_id', userId),
    head('students').eq('org_id', orgId),
    head('enrollments').eq('org_id', orgId),
  ]);
  // 數不出來就不回「未完成」—— 那會把人導去建置頁
  if (org.error || counts.some((r) => r.error)) return null;

  const done = Object.fromEntries(
    SETUP_STEPS.map((key, i) => [key, (counts[i]!.count ?? 0) > 0]),
  ) as Record<SetupStep, boolean>;
  return toProgress(done, (org.data['setup_skipped'] as string[] | null) ?? []);
}

// GET /api/setup-progress
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Org'],
    summary: '建置進度',
    responses: {
      200: {
        description: '各步完成與略過',
        content: { 'application/json': { schema: ProgressSchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const progress = await readProgress(c);
    if (!progress) return c.json({ error: '讀取建置進度失敗' }, 500);
    return c.json(progress, 200);
  },
);

// PUT /api/setup-progress/skipped
app.openapi(
  createRoute({
    method: 'put',
    path: '/skipped',
    tags: ['Org'],
    summary: '略過或取消略過一步',
    request: { body: { content: { 'application/json': { schema: SkipSchema } } } },
    responses: {
      200: {
        description: '更新後的建置進度',
        content: { 'application/json': { schema: ProgressSchema } },
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { key, skipped } = c.req.valid('json');

    const { data, error } = await supabase
      .from('organizations')
      .select('setup_skipped')
      .eq('id', orgId)
      .single();
    if (error || !data) return c.json({ error: '更新建置進度失敗' }, 500);

    // ponytail: 讀改寫，兩人同時按略過最後一個贏；只有兩個值、按的人少，不值得上 RPC
    const current = new Set((data['setup_skipped'] as SkippableStep[] | null) ?? []);
    if (skipped) current.add(key);
    else current.delete(key);
    const next = SKIPPABLE_STEPS.filter((k) => current.has(k));

    const { error: updateError } = await supabase
      .from('organizations')
      .update({ setup_skipped: next })
      .eq('id', orgId);
    if (updateError) return c.json({ error: '更新建置進度失敗' }, 500);

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'organization',
        resourceId: orgId,
        resourceName: null,
        action: 'update',
        details: { fields: ['setup_skipped'], values: { setup_skipped: next } },
      },
      waitUntilFrom(c),
    );

    const progress = await readProgress(c);
    if (!progress) return c.json({ error: '讀取建置進度失敗' }, 500);
    return c.json(progress, 200);
  },
);

export default app;
