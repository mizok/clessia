/**
 * `npm run db:demo` 的純函式（#2673 PR③）。腳本本身是 top-level `main()`，抽出來才測得到。
 */

/** 主任（seed.sql 的 Demo Admin）沒有 staff 列，名字寫死在這裡。 */
export const DEMO_ADMIN_USER_ID = '22222222-2222-2222-2222-222222222222';
export const DEMO_ADMIN_NAME = '林文哲';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost']);

/**
 * 只准連本機。~/.zshenv 有正式站的 DATABASE_URL —— 這支腳本會改名字、建帳號，
 * 連錯庫就是改到真人。所以白名單只有兩個字，其他（0.0.0.0、IP、supabase.co）一律拒。
 */
export function assertLocalDatabaseUrl(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error('連線字串解析不了，拒跑');
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`db:demo 只連本機（127.0.0.1／localhost），這個連線字串的主機是 ${host}，拒跑`);
  }
  return url;
}

/** 本機預設連線字串（supabase start 的 54322） */
export const LOCAL_DATABASE_URL = 'postgresql://postgres:postgres@127.0.0.1:54322/postgres';

const filled = (v: string | undefined): v is string => !!v && v.trim() !== '';

export interface DemoTarget {
  databaseUrl: string;
  remote: boolean;
}

/**
 * db:demo 連哪裡（#2696）。**刻意不讀 DATABASE_URL** —— 那個名字在 ~/.zshenv 是正式站。
 *
 * - 沒有 `DEMO_ALLOW_REMOTE=1`：只准本機，`DEMO_DATABASE_URL`（預設 54322）的主機要是本機
 * - 有 `DEMO_ALLOW_REMOTE=1`（擁有者重灌正式 demo 站用）：`DEMO_DATABASE_URL` 要給（含空白算沒給）
 *
 * 12-08 課程封面拆掉後 db:demo 不碰 Storage，原本「三個都要給」的 Storage 兩個一起拿掉。
 */
export function resolveDemoTarget(env: Record<string, string | undefined>): DemoTarget {
  if (env['DEMO_ALLOW_REMOTE'] === '1') {
    const db = env['DEMO_DATABASE_URL'];
    if (!filled(db)) throw new Error('DEMO_ALLOW_REMOTE=1 但缺 DEMO_DATABASE_URL，拒跑');
    try {
      new URL(db);
    } catch {
      throw new Error('連線字串解析不了，拒跑');
    }
    return { databaseUrl: db, remote: true };
  }
  return {
    databaseUrl: assertLocalDatabaseUrl(env['DEMO_DATABASE_URL'] ?? LOCAL_DATABASE_URL),
    remote: false,
  };
}

export interface StaffRow {
  userId: string;
  displayName: string;
}

/** 一戶 = 學生的 emergency_contact（姓名＋電話），seed-demo 把主要家長寫在那裡。 */
export interface FamilyRow {
  parentName: string;
  phone: string;
  /** 依姓名排序 */
  studentIds: string[];
  /** 已有 parents 列的帳號；沒有就是 db:demo 要建的那 7 戶 */
  parentUserId: string | null;
}

export interface UserUpdate {
  userId: string;
  name: string;
  phone: string | null;
}

export interface ParentCreate {
  email: string;
  name: string;
  phone: string;
  studentIds: string[];
}

/** 人員電話：依姓名排序給號，重跑結果一樣。 */
export function demoStaffPhone(i: number): string {
  return `0911${String(200001 + i * 37).padStart(6, '0')}`;
}

export function planDemoUsers(
  staff: StaffRow[],
  families: FamilyRow[],
  accounts: readonly { id: string; phone?: string | null }[] = [],
): { updates: UserUpdate[]; creates: ParentCreate[] } {
  // 同一個帳號可能既是老師又是家長（游佩珊）：家長那筆後寫、蓋過，電話用家長的
  const updates = new Map<string, UserUpdate>();
  updates.set(DEMO_ADMIN_USER_ID, {
    userId: DEMO_ADMIN_USER_ID,
    name: DEMO_ADMIN_NAME,
    phone: null,
  });
  // 不在這次名單裡的帳號（保留帳號、走查留下的）手上的號碼不會被清空，給號要跳過
  const listed = new Set([
    DEMO_ADMIN_USER_ID,
    ...staff.map((s) => s.userId),
    ...families.map((f) => f.parentUserId),
  ]);
  const taken = new Set(accounts.filter((a) => !listed.has(a.id)).map((a) => a.phone));
  let slot = 0;
  const nextPhone = () => {
    while (taken.has(demoStaffPhone(slot))) slot++;
    return demoStaffPhone(slot++);
  };
  [...staff]
    .sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-Hant'))
    .forEach((s) =>
      updates.set(s.userId, { userId: s.userId, name: s.displayName, phone: nextPhone() }),
    );

  const creates: ParentCreate[] = [];
  for (const f of families) {
    if (f.parentUserId) {
      updates.set(f.parentUserId, { userId: f.parentUserId, name: f.parentName, phone: f.phone });
    } else {
      // email 由電話推出來：重跑找得到同一個帳號
      creates.push({
        email: `demo-parent-${f.phone}@demo.clessia.app`,
        name: f.parentName,
        phone: f.phone,
        studentIds: f.studentIds,
      });
    }
  }
  return { updates: [...updates.values()], creates };
}

/**
 * 寫回名字與電話。電話照排序給號，多一位人員後面整排會往後移，而電話不能重複，
 * 所以先全部清空再填；中途失敗重跑就好。
 */
export async function applyDemoUserUpdates(
  updates: readonly UserUpdate[],
  updateUser: (userId: string, data: { name?: string; phone: string | null }) => Promise<unknown>,
): Promise<void> {
  for (const u of updates) await updateUser(u.userId, { phone: null });
  for (const u of updates) await updateUser(u.userId, { name: u.name, phone: u.phone });
}

/** 保留帳號掛的 demo 孩子（seed-demo 的固定 id 前兩位，#2894） */
export const KEEP_PARENT_STUDENT_IDS = [
  '61000000-0000-0000-0000-000000000001',
  '61000000-0000-0000-0000-000000000002',
];

/**
 * 重置後要補回身分的帳號清單（#2894、#2909）：env `DEMO_KEEP_USER_IDS`（逗號分隔）優先，
 * 沒設才讀 gitignored 的 supabase/demo-keep-parents.json（user id 的 JSON 陣列）。
 */
export function parseKeepUserIds(envValue: string | undefined, fileText: string | null): string[] {
  const raw = filled(envValue)
    ? envValue.split(',')
    : fileText
      ? (JSON.parse(fileText) as string[])
      : [];
  return [...new Set(raw.map((s) => s.trim()).filter(Boolean))];
}

export interface Queryable {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ id: string }> }>;
}

/**
 * 對每個帳號：parents 沒列就補、掛上 demo 孩子（已掛跳過）、user_roles 沒 parent 就補；
 * **staff 沒列也補**（#2909：seed-demo 清場只留 seed 固定 id 的人員，擁有者會從人員頁消失）。可重跑。
 */
export async function keepDemoUsers(
  db: Queryable,
  orgId: string,
  userIds: string[],
  nameOf: (userId: string) => Promise<string | null>,
): Promise<number> {
  for (const userId of userIds) {
    const name = await nameOf(userId);
    if (!name) throw new Error(`保留帳號 ${userId} 找不到使用者`);
    const found = await db.query(
      `select id from public.parents where org_id = $1 and user_id = $2`,
      [orgId, userId],
    );
    const parentId =
      found.rows[0]?.id ??
      (
        await db.query(
          `insert into public.parents (org_id, user_id, name, status) values ($1, $2, $3, 'active') returning id`,
          [orgId, userId, name],
        )
      ).rows[0].id;
    await db.query(
      `insert into public.parent_student_relations (parent_id, student_id, relation, is_primary)
       select $1, s, '家長', false from unnest($2::uuid[]) s
        where exists (select 1 from public.students where id = s and org_id = $3)
       on conflict (parent_id, student_id) do nothing`,
      [parentId, KEEP_PARENT_STUDENT_IDS, orgId],
    );
    await db.query(
      `insert into public.user_roles (user_id, role, permissions)
       select $1, 'parent', '[]'::jsonb
        where not exists (select 1 from public.user_roles where user_id = $1 and role = 'parent')`,
      [userId],
    );
    await db.query(
      `insert into public.staff (org_id, user_id, display_name, status)
       values ($1, $2, $3, 'active')
       on conflict (user_id, org_id) do nothing`,
      [orgId, userId, name],
    );
  }
  return userIds.length;
}
