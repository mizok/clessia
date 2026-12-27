/**
 * 批次啟用（`lib/class-batch-active.ts`）與按住課程（`lib/course-hold.ts`）單元測試用替身。
 *
 * 同 `rest-backed-leave-pool.ts`：把那幾句 SQL **翻成同一個 supabase 替身上等價的 REST 呼叫**，既有 spec
 * 對範圍（403／404、什麼都沒動）與流水內容的斷言照樣有意義。
 *
 * **SQL 本身的語意（org 條件、同一句的原子性、FOR UPDATE）這裡驗不出來**，由
 * `contract/course-deactivate-batch-active-2230.contract.ts` 對真 Postgres 驗。認不得的語句直接丟錯。
 */

type Chain = Record<string, (...args: unknown[]) => Chain> &
  PromiseLike<{ data: unknown; error: unknown }>;

interface SupabaseLike {
  from(table: string): unknown;
}

export function restBackedClassWritePool(client: SupabaseLike) {
  const from = (table: string) => client.from(table) as Chain;
  const settle = async (q: PromiseLike<{ data: unknown; error: unknown }>) => {
    const { data, error } = await q;
    if (error) throw Object.assign(new Error('fake pool：REST 替身回錯'), { cause: error });
    return (data ?? []) as Array<Record<string, unknown>>;
  };

  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };

    // 按住課程（#3463，`course-hold.ts`、`class-batch-active.ts`）：班 → 課程 → 課程狀態
    if (sql.includes('from public.courses')) {
      const [orgId, target] = params as [string, string | string[]];
      let ids = [target].flat();
      if (sql.includes('select course_id from public.classes')) {
        const classes = await settle(
          from('classes')['select']!('course_id, is_active')['eq']!('org_id', orgId)['in']!(
            'id',
            ids,
          ),
        );
        ids = classes
          .filter((r) => !sql.includes('not is_active') || !r['is_active'])
          .map((r) => r['course_id'] as string);
      }
      const rows = await settle(
        from('courses')['select']!('id, is_active')['eq']!('org_id', orgId)['in']!('id', ids),
      );
      return { rows };
    }
    if (sql.includes('select is_active, end_date::text')) {
      const [orgId, id] = params as [string, string];
      const rows = await settle(
        from('classes')['select']!('is_active, end_date')['eq']!('org_id', orgId)['eq']!('id', id),
      );
      return { rows };
    }
    if (sql.includes('select id, campus_id from public.classes')) {
      const [orgId, ids] = params as [string, string[]];
      const rows = await settle(
        from('classes')['select']!('id, campus_id')['eq']!('org_id', orgId)['in']!('id', ids),
      );
      return { rows };
    }
    if (sql.includes('update public.classes set is_active')) {
      const [orgId, ids, userId] = params as [string, string[], string];
      const rows = await settle(
        from('classes')['update']!({ is_active: true, updated_by: userId })['eq']!('org_id', orgId)[
          'in'
        ]!('id', ids)['select']!('id'),
      );
      return { rows };
    }
    throw new Error(`fake pool：認不得的 SQL：${sql.trim().split('\n')[0]}`);
  };

  return {
    query,
    connect: async () => ({ query, release: () => undefined }),
    end: async () => undefined,
  };
}
