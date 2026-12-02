// scope-contract: PUT /api/campuses/:id/photo
// scope-contract: DELETE /api/campuses/:id/photo
// scope-contract: PUT /api/courses/:id/cover
// scope-contract: DELETE /api/courses/:id/cover
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createChildDb } from '../lib/child-db';
import { MEDIA_BUCKET } from '../lib/media';
import { PERMISSIONS } from '../lib/permissions';
import { createServiceClientFromEnv } from '../lib/supabase';

/**
 * **#2695 分校照片與課程封面**，對真的本機 PostgREST＋Postgres＋Storage 跑。
 *
 * - 分校範圍：受限 C1 對 C2 的分校照 → 403、對 C2 的課程封面 → 404（同課程其他寫入，#2493 W2），都沒動到
 * - 真上傳：欄位寫上、public 網址讀得到、換圖後舊檔被刪、DELETE 清欄位
 * - **bucket 層自己擋**（migration 設的 file_size_limit／allowed_mime_types）：繞過 API 直接傳
 *   gif 與 6 MB 都被 Storage 拒 —— API 的檢查不是唯一防線
 */

const URL = process.env['SUPABASE_URL'];
const KEY = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const DB = process.env['DATABASE_URL'];
if ((!URL || !KEY || !DB) && process.env['CONTRACT_REQUIRED']) {
  throw new Error(
    '[contract] CONTRACT_REQUIRED 但沒有 SUPABASE_URL／SUPABASE_SERVICE_ROLE_KEY／DATABASE_URL',
  );
}
const run = URL && KEY && DB ? describe : describe.skip;

const pool = DB ? new Pool({ connectionString: DB }) : null;
afterAll(() => pool?.end());

const ctx = { orgId: '', userId: '', campusScope: null as string[] | null };

vi.mock('../middleware/auth', async (importOriginal) => {
  const original = await importOriginal<typeof import('../middleware/auth')>();
  const { createMiddleware } = await import('hono/factory');
  return {
    ...original,
    authMiddleware: createMiddleware(async (c, next) => {
      const supabase = createServiceClientFromEnv({
        SUPABASE_URL: URL!,
        SUPABASE_SECRET_KEY: KEY!,
      } as never);
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', supabase);
      set('orgId', ctx.orgId);
      set('userId', ctx.userId);
      set('roles', ['admin']);
      set('permissions', [...PERMISSIONS]);
      set('activeRole', 'admin');
      set('studentScope', null);
      set('childDb', createChildDb(supabase as never, null, ctx.orgId));
      set('campusScope', ctx.campusScope);
      set('auth', {
        pool: {
          query: pool!.query.bind(pool),
          connect: pool!.connect.bind(pool),
          end: async () => {},
        },
      });
      set('selfRows', { staff: null, parent: null, assignedCampusIds: [] });
      await next();
    }),
  };
});

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

run('#2695 分校照片與課程封面', () => {
  let app: { request: (path: string, init?: RequestInit, env?: unknown) => Promise<Response> };
  const env = {
    ENVIRONMENT: 'contract',
    WEB_URL: 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    SUPABASE_URL: URL,
  };
  const q = async <T>(text: string, values: unknown[] = []) =>
    (await pool!.query(text, values)).rows as T[];
  const one = async (sql: string, values: unknown[]) =>
    (await q<{ id: string }>(`${sql} returning id`, values))[0]!.id;
  const storage = () => createClient(URL!, KEY!).storage.from(MEDIA_BUCKET);
  const fx = { c1: '', c2: '', course2: '' };

  beforeAll(async () => {
    const [admin] = await q<{ user_id: string }>(
      "select user_id from user_roles where role = 'admin' order by user_id limit 1",
    );
    ctx.userId = admin!.user_id;
    ctx.orgId = await one("insert into organizations (name) values ('#2695 契約：照片')", []);
    fx.c1 = await one("insert into campuses (org_id, name) values ($1, 'C1')", [ctx.orgId]);
    fx.c2 = await one("insert into campuses (org_id, name) values ($1, 'C2')", [ctx.orgId]);
    const subject = await one("insert into subjects (org_id, name) values ($1, '數學')", [
      ctx.orgId,
    ]);
    fx.course2 = await one(
      "insert into courses (org_id, campus_id, name, subject_id) values ($1, $2, '國中數學', $3)",
      [ctx.orgId, fx.c2, subject],
    );
    app = (await import('../index')).default as never;
  }, 120_000);

  afterAll(async () => {
    if (!ctx.orgId) return;
    const paths = await q<{ p: string }>(
      `select name as p from storage.objects where bucket_id = $1 and name like $2`,
      [MEDIA_BUCKET, `${ctx.orgId}/%`],
    );
    if (paths.length) await storage().remove(paths.map((r) => r.p));
    for (const sql of [
      'delete from courses where org_id = $1',
      'delete from subjects where org_id = $1',
      'delete from campuses where org_id = $1',
      'delete from audit_logs where org_id = $1',
      'delete from organizations where id = $1',
    ]) {
      await q(sql, [ctx.orgId]);
    }
  }, 120_000);

  const call = async (
    scope: 'all' | 'c1',
    method: 'PUT' | 'DELETE',
    path: string,
    bytes?: Uint8Array,
  ) => {
    ctx.campusScope = scope === 'all' ? null : [fx.c1];
    const form = new FormData();
    if (bytes) form.append('file', new File([bytes], 'x', { type: 'image/png' }));
    try {
      return await app.request(path, { method, body: bytes ? form : undefined }, env);
    } finally {
      ctx.campusScope = null;
    }
  };
  const col = async (table: 'campuses' | 'courses', column: string, id: string) =>
    (await q<{ v: string | null }>(`select ${column} as v from ${table} where id = $1`, [id]))[0]!
      .v;
  const exists = async (path: string) =>
    (
      await q(`select 1 from storage.objects where bucket_id = $1 and name = $2`, [
        MEDIA_BUCKET,
        path,
      ])
    ).length > 0;

  it('受限 C1：C2 分校照 PUT／DELETE → 403、C2 課程封面 → 404，欄位沒動、沒有物件', async () => {
    expect((await call('c1', 'PUT', `/api/campuses/${fx.c2}/photo`, PNG)).status).toBe(403);
    expect((await call('c1', 'DELETE', `/api/campuses/${fx.c2}/photo`)).status).toBe(403);
    expect((await call('c1', 'PUT', `/api/courses/${fx.course2}/cover`, PNG)).status).toBe(404);
    expect((await call('c1', 'DELETE', `/api/courses/${fx.course2}/cover`)).status).toBe(404);
    expect(await col('campuses', 'photo_path', fx.c2)).toBeNull();
    expect(await col('courses', 'cover_path', fx.course2)).toBeNull();
    const [n] = await q<{ n: number }>(
      'select count(*)::int n from storage.objects where bucket_id = $1 and name like $2',
      [MEDIA_BUCKET, `${ctx.orgId}/%`],
    );
    expect(n!.n).toBe(0);
  });

  it('不受限：上傳 → 欄位寫上、public 網址 200；換圖刪舊檔；DELETE 清欄位與檔', async () => {
    const first = await call('all', 'PUT', `/api/campuses/${fx.c2}/photo`, PNG);
    expect(first.status).toBe(200);
    const firstPath = (await col('campuses', 'photo_path', fx.c2))!;
    const { data } = (await first.json()) as { data: { url: string } };
    expect(data.url.endsWith(firstPath)).toBe(true);
    expect((await fetch(data.url)).status).toBe(200);

    expect((await call('all', 'PUT', `/api/campuses/${fx.c2}/photo`, JPG)).status).toBe(200);
    const second = (await col('campuses', 'photo_path', fx.c2))!;
    expect(second).not.toBe(firstPath);
    expect(await exists(firstPath)).toBe(false);
    expect(await exists(second)).toBe(true);

    expect((await call('all', 'DELETE', `/api/campuses/${fx.c2}/photo`)).status).toBe(200);
    expect(await col('campuses', 'photo_path', fx.c2)).toBeNull();
    expect(await exists(second)).toBe(false);

    expect((await call('all', 'PUT', `/api/courses/${fx.course2}/cover`, PNG)).status).toBe(200);
    expect(await col('courses', 'cover_path', fx.course2)).toMatch(/\.png$/);
    expect((await call('all', 'DELETE', `/api/courses/${fx.course2}/cover`)).status).toBe(200);
    expect(await col('courses', 'cover_path', fx.course2)).toBeNull();
  });

  it('bucket 層自己擋：繞過 API 直接傳 gif、6 MB png 都被 Storage 拒', async () => {
    const gif = await storage().upload(`${ctx.orgId}/x.gif`, new Uint8Array([0x47, 0x49, 0x46]), {
      contentType: 'image/gif',
    });
    expect(gif.error).not.toBeNull();
    const big = await storage().upload(`${ctx.orgId}/big.png`, new Uint8Array(6 * 1024 * 1024), {
      contentType: 'image/png',
    });
    expect(big.error).not.toBeNull();
  });
});
