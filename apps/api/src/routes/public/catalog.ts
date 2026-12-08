import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';

import type { AppEnv } from '../../index';
import {
  CatalogClassSchema,
  byCourseThenClass,
  catalogClassSelect,
  isEnrollableClass,
  liveSchedules,
  one,
  orgTakenSeats,
  toCatalogClass,
  type Row,
} from '../../lib/catalog-class';
import { mediaUrl, supabaseUrlOf } from '../../lib/media';
import { getCurrentTaipeiDateString } from '../../lib/taipei-date';

/**
 * 公開課程目錄（#1125，免登入）—— 公開報名／試聽表單選班用（`specs/public/enrollment.md`：
 * 班名、上課時間、學費、剩餘名額，以課程分類）。org 由 `publicOrgMiddleware` 從部署設定解析。
 *
 * 跟家長目錄共用 `lib/catalog-class.ts` 的映射；名額只算 active＋pending_payment ——
 * `public_applications`（公開申請）是審核前，不佔名額。
 *
 * #1665（#1637 Q5、Q6）：
 * - 只列「可報名班」（`isEnrollableClass`，擁有者 12-08：含開放線上報名、有今天以後的時段）；
 *   每班帶 `trialOpen`，試聽頁只拿開放試聽的班組課程
 * - 老師**有暱稱用暱稱，沒填（或只有空白）就顯示本名**（使用者 11-05 改判 #1637 Q6，#1665 最新留言；
 *   原本的「沒設就不露、絕不退回本名」作廢）。家長目錄本來就顯示本名，不受影響
 * - `campuses`：有開放班的分校的對外聯絡資訊，成功畫面與失敗訊息要用
 */

const CLASS_SELECT = catalogClassSelect(', teacher:staff!teacher_id(nickname, display_name)');

const PublicCatalogClassSchema = CatalogClassSchema.extend({
  /**
   * 目前有效時段的任課老師（去重）：有暱稱用暱稱，沒填就是本名（11-05 改判）。
   * 欄位名沿用（web 已在讀）；只有時段沒排老師時才是空陣列
   */
  teacherNicknames: z.array(z.string()),
}).openapi('PublicCatalogClass');

const CampusContactSchema = z
  .object({
    name: z.string(),
    phone: z.string().nullable(),
    address: z.string().nullable(),
    /** 營業時間（櫃台時間，#2677）；null = 沒填 */
    businessHours: z.string().nullable(),
    /** 分校門口照（#2695）：成功畫面「到 X 找櫃台」幫家長認門口；null = 沒圖 */
    photoUrl: z.string().nullable(),
  })
  .openapi('PublicCatalogCampus');

const ListResponseSchema = z
  .object({ data: z.array(PublicCatalogClassSchema), campuses: z.array(CampusContactSchema) })
  .openapi('PublicCatalogResponse');
const ErrorSchema = z.object({ error: z.string(), code: z.string() }).openapi('PublicCatalogError');

const app = new OpenAPIHono<AppEnv>();

// GET /api/public/catalog
app.openapi(
  createRoute({
    method: 'get',
    path: '/',
    tags: ['Public'],
    summary: '公開課程目錄（免登入；報名／試聽表單選班用）',
    responses: {
      200: { description: '成功', content: { 'application/json': { schema: ListResponseSchema } } },
      404: {
        description: '這個部署沒有開放公開頁（PUBLIC_ORG_SLUG 未設定）',
        content: { 'application/json': { schema: ErrorSchema } },
      },
      500: { description: '伺服器錯誤', content: { 'application/json': { schema: ErrorSchema } } },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const today = getCurrentTaipeiDateString();
    const failed = () => c.json({ error: '讀取課程目錄失敗', code: 'FETCH_CATALOG_FAILED' }, 500);

    const { data, error } = await supabase
      .from('classes')
      .select(CLASS_SELECT)
      .eq('org_id', orgId)
      .eq('is_active', true)
      .eq('is_public_enrollment', true);
    if (error) return failed();

    // ponytail: 結束日、課程停用、時段在記憶體濾 —— 一間補習班的開課班是幾十到幾百班
    const classes = ((data ?? []) as Row[]).filter((row) => isEnrollableClass(row, today, true));

    const { taken, error: countError } = await orgTakenSeats(supabase, orgId);
    if (countError) return failed();

    // 不快取（擁有者 12-08）：表單每次打開都要看到現在的名額與開放狀態
    c.header('Cache-Control', 'no-store');
    const campuses = new Map<
      string,
      {
        name: string;
        phone: string | null;
        address: string | null;
        businessHours: string | null;
        photoUrl: string | null;
      }
    >();
    for (const row of classes) {
      const campus = one(row['campuses']);
      if (campus?.['name'] && !campuses.has(campus['name'])) {
        campuses.set(campus['name'], {
          name: campus['name'],
          phone: campus['phone'] ?? null,
          address: campus['address'] ?? null,
          businessHours: campus['business_hours']?.trim() || null,
          photoUrl: mediaUrl(supabaseUrlOf(c), campus['photo_path']),
        });
      }
    }

    return c.json(
      {
        data: classes
          .map((row) => ({
            ...toCatalogClass(row, taken.get(row['id']) ?? 0, today, supabaseUrlOf(c)),
            teacherNicknames: [
              ...new Set(
                liveSchedules(row, today)
                  // 暱稱優先；空白暱稱當沒填，退回本名（11-05 改判）
                  .map((s) => {
                    const t = one(s['teacher']);
                    const nick = (t?.['nickname'] as string | null | undefined)?.trim();
                    return nick || (t?.['display_name'] as string | null | undefined)?.trim();
                  })
                  .filter((n): n is string => !!n),
              ),
            ],
          }))
          .sort(byCourseThenClass),
        campuses: [...campuses.values()].sort((a, b) => a.name.localeCompare(b.name)),
      },
      200,
    );
  },
);

export default app;
