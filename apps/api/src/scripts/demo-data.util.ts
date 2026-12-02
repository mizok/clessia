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
): { updates: UserUpdate[]; creates: ParentCreate[] } {
  // 同一個帳號可能既是老師又是家長（游佩珊）：家長那筆後寫、蓋過，電話用家長的
  const updates = new Map<string, UserUpdate>();
  updates.set(DEMO_ADMIN_USER_ID, {
    userId: DEMO_ADMIN_USER_ID,
    name: DEMO_ADMIN_NAME,
    phone: null,
  });
  [...staff]
    .sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-Hant'))
    .forEach((s, i) =>
      updates.set(s.userId, { userId: s.userId, name: s.displayName, phone: demoStaffPhone(i) }),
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
