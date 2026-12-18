import type { Queryable } from './identity-sql';

/**
 * `GET /api/classes` 的列表改走 SQL（Hyperdrive），一次往返（#1595 P2，計畫席 12-18：classes 列表改 TS 內 SQL、不加 migration）。
 *
 * **為什麼**：原本列表是一支帶四層 embed 的 PostgREST（`courses→subjects`、`campuses`、`schedules→staff／classrooms`、
 * `ba_user`），正式站每支 REST 的成本幾乎全在 PostgREST 那一層，而且請求裡第一支 REST 還要付一次 TLS。
 * 統計與最新考試早已走 pg（#2226、#2240），列表改完整支請求就不碰 REST。
 *
 * **授權不在這裡算**：分校範圍由呼叫端用 `campusFilterIds(scope, query.campusId)` 算好當參數傳進來
 * （`lib/campus-scope.ts` 仍是唯一一份判準）。`null`＝不篩、空陣列＝零筆（fail-closed），
 * SQL 用 `($n is null or campus_id = any($n))` 保留這個差別。`classes` 帶 `org_id = $1`（c1）；
 * embed 跟 PostgREST 一樣只沿 FK 走、不另加 org 條件（行為照舊）。
 *
 * **形狀跟原本的 select 一樣**：`to_jsonb(c)` 就是 `*`，embed 名稱與欄位照抄（`courses`、`campuses`、`schedules`、
 * `ba_user`），`mapClass` 一行都不用動。時間欄位由 Postgres 轉 JSON，格式跟 PostgREST 回的相同。
 *
 * **不退回**：失敗或形狀不對丟例外（路由回 500，同 #2230 (c)）。沒有 pool 時路由本來就回 500（統計要它）。
 */

export interface ClassListParams {
  readonly orgId: string;
  /** `campusFilterIds(scope, query.campusId)` */
  readonly campusIds: readonly string[] | null;
  /** 沒有就 null（空字串也算沒有，同原本的 `if (query.search)`） */
  readonly search: string | null;
  readonly courseId: string | null;
  readonly isActive: boolean | null;
  /** false＝排除已結束的班（`end_date < today`） */
  readonly includeHistorical: boolean;
  /** 台北今天（`YYYY-MM-DD`） */
  readonly today: string;
  /** 不分頁時 null */
  readonly limit: number | null;
  readonly offset: number;
}

export interface ClassListResult {
  readonly rows: Record<string, unknown>[];
  readonly total: number;
}

/**
 * `$1` org、`$2` 分校、`$3` search、`$4` courseId、`$5` isActive、`$6` includeHistorical、`$7` 今天、
 * `$8` limit（null＝不分頁）、`$9` offset。
 *
 * - search 照 PostgREST 的 `ilike`：`*` 也是萬用字元（`%`／`_` 一樣沒跳脫，行為不變）
 * - 排序照原本的 `created_at desc`，加 `id desc` 當同分的次序：原本同一刻建的班先後不定，分頁會漏或重複
 * - `schedules` 不排序，同 PostgREST 的 embed（`mapClass` 與前端各自處理）
 */
export const CLASS_LIST_SQL = `
with filtered as (
  select c.*
  from public.classes c
  where c.org_id = $1::uuid
    and ($2::uuid[] is null or c.campus_id = any($2::uuid[]))
    and ($3::text is null or c.name ilike '%' || replace($3::text, '*', '%') || '%')
    and ($4::uuid is null or c.course_id = $4::uuid)
    and ($5::boolean is null or c.is_active = $5::boolean)
    and ($6::boolean or c.end_date is null or c.end_date >= $7::date)
),
page as (
  select f.*, row_number() over (order by f.created_at desc, f.id desc) as rn
  from filtered f
  order by rn
  limit $8::int offset $9::int
)
select json_build_object(
  'rows', coalesce((
    select json_agg(
      (to_jsonb(p) - 'rn') || jsonb_build_object(
        'courses', (
          select jsonb_build_object(
            'name', co.name, 'grade_levels', co.grade_levels, 'is_active', co.is_active,
            'subjects', (select jsonb_build_object('id', s.id, 'name', s.name)
                         from public.subjects s where s.id = co.subject_id))
          from public.courses co where co.id = p.course_id),
        'campuses', (select jsonb_build_object('name', cp.name)
                     from public.campuses cp where cp.id = p.campus_id),
        'schedules', coalesce((
          select jsonb_agg(to_jsonb(sc) || jsonb_build_object(
            'staff', (select jsonb_build_object('display_name', st.display_name)
                      from public.staff st where st.id = sc.teacher_id),
            'classrooms', (select jsonb_build_object('name', cr.name)
                           from public.classrooms cr where cr.id = sc.classroom_id)))
          from public.schedules sc where sc.class_id = p.id), '[]'::jsonb),
        'ba_user', (select jsonb_build_object('name', u.name)
                    from public.ba_user u where u.id = p.updated_by)
      ) order by p.rn)
    from page p
  ), '[]'::json),
  'total', (select count(*) from filtered)
) as result
`;

const isCount = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** 一次往返拿完列表與總數。失敗或形狀不對**丟例外**（→ 500），不退回 REST */
export async function loadClassListViaSql(
  db: Queryable,
  p: ClassListParams,
): Promise<ClassListResult> {
  try {
    const { rows } = await db.query(CLASS_LIST_SQL, [
      p.orgId,
      p.campusIds,
      p.search,
      p.courseId,
      p.isActive,
      p.includeHistorical,
      p.today,
      p.limit,
      p.offset,
    ]);
    const result = (rows[0] as { result?: unknown } | undefined)?.result as
      Record<string, unknown> | undefined;
    const ok =
      rows.length === 1 &&
      result !== undefined &&
      Array.isArray(result['rows']) &&
      (result['rows'] as unknown[]).every(
        (r) =>
          typeof (r as Record<string, unknown>)?.['id'] === 'string' &&
          Array.isArray((r as Record<string, unknown>)['schedules']),
      ) &&
      isCount(result['total']);
    if (!ok) throw new Error('[classes-sql] /api/classes 結果形狀不對');
    return result as unknown as ClassListResult;
  } catch (err) {
    console.error(
      `[classes-sql] /api/classes 查詢失敗：${(err as { code?: string })?.code ?? 'unknown'}`,
    );
    throw err;
  }
}
