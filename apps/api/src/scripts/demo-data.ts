/**
 * 展示資料的帳號那一半（#2673 PR③）：`npm run db:demo`，在本機套完 seed-demo.sql 之後跑，可重跑。
 *
 *   1. 人員與家長的 ba_user 補上名字、電話（seed-demo 只能寫業務表，c2）
 *   2. 沒有帳號的 7 戶家長：建帳號＋寫 parents、parent_student_relations、user_roles
 *
 *   3. 課程封面（#2695）：六張傳進 Storage（固定路徑 upsert），對得到課程名的寫 `cover_path`
 *
 * **預設只連本機**：連線字串預設 127.0.0.1:54322，可用 DEMO_DATABASE_URL 換，但主機不是
 * 127.0.0.1／localhost 就拒跑。**刻意不讀 DATABASE_URL** —— 那個名字在 ~/.zshenv 是正式站。
 * 擁有者重灌正式 demo 站：`DEMO_ALLOW_REMOTE=1` 加 DEMO_DATABASE_URL、DEMO_SUPABASE_URL、
 * DEMO_SUPABASE_SECRET_KEY 三個（缺一拒跑，#2696）。機構用 slug = 'demo' 查，不寫死 id。
 *
 * BETTER_AUTH_SECRET／URL 從 apps/api/.dev.vars 讀（跟 wrangler dev 同一份）。
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { Pool } from 'pg';
import { createAuth } from '../auth';
import {
  DEMO_COVERS,
  demoCoverPath,
  keepDemoParents,
  parseKeepParentIds,
  planDemoUsers,
  resolveDemoTarget,
  type FamilyRow,
  type StaffRow,
} from './demo-data.util';

/** 封面原圖（512px JPG，#2695）；從 tmp/images 的 512 版轉的 */
const COVER_DIR = resolve(__dirname, '../../../../supabase/demo-media/courses');

function devVars(): Record<string, string> {
  const file = resolve(__dirname, '../../.dev.vars');
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .map((l) => l.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*"?(.*?)"?\s*$/))
      .filter((m): m is RegExpMatchArray => !!m)
      .map((m) => [m[1], m[2]]),
  );
}

async function main() {
  const vars = devVars();
  const target = resolveDemoTarget(process.env, vars);
  const dbUrl = target.databaseUrl;
  console.log(`${target.remote ? '⚠ 遠端' : '本機'}目標：${new URL(dbUrl).hostname}`);
  const auth = createAuth({
    DATABASE_URL: dbUrl,
    BETTER_AUTH_SECRET: vars['BETTER_AUTH_SECRET'] ?? '',
    BETTER_AUTH_URL: vars['BETTER_AUTH_URL'] ?? 'http://localhost:8787',
    WEB_URL: vars['WEB_URL'] ?? 'http://localhost:4200',
    ALLOWED_ORIGINS: '',
    LINE_CLIENT_ID: '',
    LINE_CLIENT_SECRET: '',
    GOOGLE_CLIENT_ID: '',
    GOOGLE_CLIENT_SECRET: '',
  });
  const pool = new Pool({ connectionString: dbUrl });

  try {
    const org = await pool.query<{ id: string }>(
      `select id from public.organizations where slug = 'demo'`,
    );
    if (!org.rowCount) {
      console.error('✖ 找不到 slug = demo 的機構。先套 supabase/seed.sql。');
      process.exit(1);
    }
    const DEMO_ORG_ID = org.rows[0].id;

    const { rowCount } = await pool.query(
      `select 1 from public.students where org_id = $1 and name = '張宇軒'`,
      [DEMO_ORG_ID],
    );
    if (!rowCount) {
      console.error('✖ 本機還沒有展示資料（找不到張宇軒）。先套 supabase/seed-demo.sql 再跑。');
      process.exit(1);
    }

    const staff = (
      await pool.query<StaffRow>(
        `select user_id as "userId", display_name as "displayName" from public.staff where org_id = $1`,
        [DEMO_ORG_ID],
      )
    ).rows;
    const families = (
      await pool.query<FamilyRow>(
        `select st.emergency_contact_name as "parentName", st.emergency_contact_phone as phone,
                array_agg(st.id order by st.name)::text[] as "studentIds",
                (array_agg(p.user_id) filter (where p.user_id is not null))[1] as "parentUserId"
           from public.students st
           left join public.parent_student_relations r on r.student_id = st.id and r.is_primary
           left join public.parents p on p.id = r.parent_id
          where st.org_id = $1 and st.emergency_contact_phone is not null
          group by 1, 2
          order by 2`,
        [DEMO_ORG_ID],
      )
    ).rows;

    const { updates, creates } = planDemoUsers(staff, families);
    const ctx = await auth.$context;

    // ba_user 的名字與電話：c2 不准應用程式碼直接寫 ba_*，要經 Better Auth。
    // 不用 auth.api.adminUpdateUser —— 它的 adminMiddleware 要一個 BA 管理員 session
    // （BA 自己的 role 欄位，我們的角色在 user_roles），腳本拿不到。改走 Better Auth
    // 自己的 internalAdapter：一樣經它的 adapter 與 schema，只動 name 與 phone。
    for (const u of updates) {
      await ctx.internalAdapter.updateUser(u.userId, { name: u.name, phone: u.phone });
    }

    let created = 0;
    for (const c of creates) {
      let userId = (await ctx.internalAdapter.findUserByEmail(c.email))?.user.id;
      if (!userId) {
        // admin plugin 的 createUser，**不給密碼**（這個系統沒有密碼登入，harness A11）
        const res = await (
          auth.api as unknown as {
            createUser: (a: unknown) => Promise<{ user: { id: string } }>;
          }
        ).createUser({
          body: { name: c.name, email: c.email, data: { phone: c.phone, orgId: DEMO_ORG_ID } },
          asResponse: false,
        });
        userId = res.user.id;
        created++;
      }
      // 業務表：可重跑（已存在就跳過）
      await pool.query(
        `insert into public.user_roles (user_id, role, permissions)
         select $1, 'parent', '[]'::jsonb
          where not exists (select 1 from public.user_roles where user_id = $1 and role = 'parent')`,
        [userId],
      );
      const parentId = (
        await pool.query<{ id: string }>(
          `with ins as (
             insert into public.parents (org_id, user_id, name)
             select $1, $2, $3
              where not exists (select 1 from public.parents where org_id = $1 and user_id = $2)
             returning id)
           select id from ins
           union all select id from public.parents where org_id = $1 and user_id = $2`,
          [DEMO_ORG_ID, userId, c.name],
        )
      ).rows[0].id;
      await pool.query(
        `insert into public.parent_student_relations (parent_id, student_id, relation, is_primary)
         select $1, s, '家長', true from unnest($2::uuid[]) s
          where not exists (select 1 from public.parent_student_relations
                             where parent_id = $1 and student_id = s)`,
        [parentId, c.studentIds],
      );
    }

    // 保留帳號（#2894）：seed-demo 清場會刪掉擁有者自己加的家長身分，這裡補回
    const keepFile = resolve(__dirname, '../../../../supabase/demo-keep-parents.json');
    const keepIds = parseKeepParentIds(
      process.env['DEMO_KEEP_PARENT_USER_IDS'],
      existsSync(keepFile) ? readFileSync(keepFile, 'utf8') : null,
    );
    if (keepIds.length) {
      await keepDemoParents(pool, DEMO_ORG_ID, keepIds, async (id) => {
        const u = await ctx.internalAdapter.findUserById(id);
        return u?.name ?? null;
      });
      console.log(`✓ 保留帳號：補回 ${keepIds.length} 個家長身分`);
    } else {
      console.log('保留帳號清單是空的，略過');
    }

    // 課程封面（#2695）
    const storage = createClient(target.supabaseUrl, target.supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    }).storage.from('media');
    let covered = 0;
    for (const { file, course } of DEMO_COVERS) {
      const path = demoCoverPath(DEMO_ORG_ID, file);
      const { error } = await storage.upload(path, readFileSync(resolve(COVER_DIR, file)), {
        contentType: 'image/jpeg',
        upsert: true,
      });
      if (error) throw new Error(`封面上傳失敗 ${file}：${error.message}`);
      if (!course) continue;
      covered +=
        (
          await pool.query(
            `update public.courses set cover_path = $3 where org_id = $1 and name = $2`,
            [DEMO_ORG_ID, course, path],
          )
        ).rowCount ?? 0;
    }

    console.log(
      `✓ 補名字／電話 ${updates.length} 個帳號；家長帳號新建 ${created}、共 ${creates.length} 戶；封面 ${DEMO_COVERS.length} 張、寫進 ${covered} 門課`,
    );
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error('✖ db:demo 失敗：', err instanceof Error ? err.message : err);
  process.exit(1);
});
