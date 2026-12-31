/**
 * 按住課程（`lib/course-hold.ts`）單元測試用替身。
 *
 * 同 `rest-backed-leave-pool.ts`：把那幾句 SQL **翻成同一個 supabase 替身上等價的 REST 呼叫**，既有 spec
 * 對範圍（403／404、什麼都沒動）與流水內容的斷言照樣有意義。
 *
 * **SQL 本身的語意（org 條件、同一句的原子性、FOR UPDATE）這裡驗不出來**，由
 * `contract/course-deactivate-3463.contract.ts` 對真 Postgres 驗。認不得的語句直接丟錯。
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

    if (sql.includes('from public.courses')) {
      const [orgId, id] = params as [string, string];
      const rows = await settle(
        from('courses')['select']!('id, is_active')['eq']!('org_id', orgId)['eq']!('id', id),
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
