import { z } from '@hono/zod-openapi';

/**
 * **這是驗證 id 的唯一定義，`z.uuid()` 不要再直接用在 params/body 上。**
 *
 * `z.uuid()` 檢查 RFC4122 的 version（第三段第一碼要 `1-8`）與 variant
 * （第四段第一碼要 `8/9/a/b`）nibble，而 Postgres 的 `uuid` 型別**不檢查**
 * 這兩件事——32 個 hex 字元照標準分組就合法。這支 schema 跟 Postgres 的認定
 * 一致，`z.uuid()` 比我們自己的資料庫還嚴格。
 *
 * 2026-09-06 P0-1：`supabase/seed.sql` 的示範資料用可讀 id（例如
 * `61000000-0000-0000-0000-000000000001`，方便 debug 時一眼看出是第幾個
 * 學生），version/variant nibble 都是 `0`——DB 收，但 30 支 route 檔案直接
 * 寫 `z.uuid()` 的地方會整批拒絕，餐費管理在 demo 上因此 100% 不能用（`POST
 * /api/meals/batch` 一律 400）。改 seed 用真正的 v4 UUID 治標不治本：demo
 * 上已經存在的資料改不動（要 `db:reset`，會清掉使用者自己建的資料），而且
 * 那個嚴格檢查本來就沒有任何安全意義——格式合法但不存在的 id 本來就會在
 * 查詢時 404，version/variant nibble 擋不住任何真的有害的輸入，只會擋自己
 * 的資料。所以收斂成這一支，不是把 32 處各自的 regex 對齊。
 */
const DB_UUID_PATTERN =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export const DbUuidSchema = z.string().regex(DB_UUID_PATTERN, 'Invalid UUID').openapi({
  format: 'uuid',
});

export const NullableDbUuidSchema = DbUuidSchema.nullable();

/**
 * query string 的布林（#2313）。**不要用 `z.coerce.boolean()`**：它是 `Boolean(value)`，字串 `"false"`
 * 是 truthy → 讀成 true（`?isActive=false` 篩成在籍）。只收 `true／false／1／0`，其他值 400。
 * 用法：`isActive: QueryBooleanSchema.optional()`
 */
export const QueryBooleanSchema = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')
  .openapi({ type: 'boolean' });

/**
 * query string 的 id 清單：逗號分隔（同 `sessions` 的 `campusIds`）。每個都要是 uuid，不然 400 ——
 * 壞值進 SQL 的 `::uuid[]` 會是 500。用法：`campusIds: UuidListQuerySchema.optional()`
 */
export const UuidListQuerySchema = z
  .string()
  .transform((v) => v.split(',').filter(Boolean))
  .pipe(z.array(DbUuidSchema))
  .openapi({ type: 'string', description: '逗號分隔的 id' });

/** 人的頁面分校 chip 的人數（`lib/campus-scope.ts` 的 `CampusCounts`） */
export const CampusCountsSchema = z
  .object({
    total: z.number().int(),
    unassigned: z.number().int().nullable(),
    byCampus: z.record(z.string(), z.number().int()),
  })
  .openapi({
    description:
      '分校 chip 的人數：範圍內、不含封存、不受搜尋與其他篩選影響。unassigned＝沒有任何分校（受限者為 null，沒有那顆 chip）；byCampus 只有範圍內的分校，跨校的人兩邊各算',
  });

/**
 * 對外暱稱（#1665 Q6）：頭尾空白去掉；空字串＝清掉（存 null）。長度同 DB 的 `staff_nickname_len`（1–20）。
 * 人員管理（管理員改別人）與帳號設定（本人改自己）共用這一條，不另設審核。
 */
export const NicknameSchema = z
  .string()
  .trim()
  .max(20, '暱稱最多 20 字')
  .transform((v) => v || null)
  .nullable()
  .openapi({ description: '對外暱稱；公開頁只顯示暱稱，沒設就不顯示這個人' });

/** 開帳、試算的月份：只收 `YYYY-MM`（#3366），月份 01–12 */
export const YearMonthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, '月份格式要是 YYYY-MM')
  .openapi({ example: '2026-03' });
