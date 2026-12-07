/**
 * 契約從 seed **借**現成的人或資料時，一律限定 seed 機構（#2554）。
 *
 * 「`role = 'teacher' order by user_id limit 2`」這種全庫借法，會借到**別支契約臨時建的人**：
 * Better Auth 建的 user id 是隨機字串，常排在 seed 的 `40000000-…` 前面；`staff-scope-2493`
 * 建了臨時老師，別支契約借去在自己的 org 排課，它的 afterAll 刪使用者時就撞 `sessions_teacher_id_fkey`。
 * 之前失敗沒清掉的殘留帳號也會被借走。seed 機構的 id 寫死在 `supabase/seed.sql`（demo_org_id）。
 */
export const SEED_ORG_ID = '11111111-1111-1111-1111-111111111111';

/** 接在 `user_roles` 的 where 後面：只借 seed 機構裡有教職員身分的人 */
export const SEED_STAFF_USER = `user_id in (select user_id from staff where org_id = '${SEED_ORG_ID}')`;

/** seed 那位擁有者（`*`，`supabase/seed.sql` 的 demo_admin_id） */
export const SEED_ADMIN_ID = '22222222-2222-2222-2222-222222222222';

/**
 * 借 admin 一律借 seed 擁有者（#2787）。原本的 `role = 'admin' order by user_id limit 1` 會借到別支契約
 * 臨時建的 admin（Better Auth 的隨機 id 排在 `22222222` 前面），在它身上建 staff／sessions，
 * 它的 afterAll 刪帳號就撞 `sessions_teacher_id_fkey`，或範圍斷言被污染。
 * 查詢而不是直接用常數：seed 沒套時在 beforeAll 就拿到 undefined，不會拿一個不存在的 id 往下跑。
 */
export const BORROW_SEED_ADMIN = `select user_id from user_roles where role = 'admin' and user_id = '${SEED_ADMIN_ID}'`;

/** 接在 `user_roles` 的 where 後面：只借 seed 機構的家長 */
export const SEED_PARENT_USER = `user_id in (select user_id from parents where org_id = '${SEED_ORG_ID}' and user_id is not null)`;

/**
 * 接在 `user_roles` 的 where 後面：只借 seed 的管理員（擁有者＋`30000000-…` 那批）。
 * seed 管理員不一定在 staff 表，所以不能用 {@link SEED_STAFF_USER}；臨時帳號是 Better Auth 的隨機字串，不會吻合
 */
export const SEED_ADMIN_USER = `user_id ~ '^(${SEED_ADMIN_ID}|30000000-0000-0000-0000-[0-9]{12})$'`;
