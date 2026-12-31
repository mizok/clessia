/**
 * 課堂批次寫入（`lib/session-batch-write.ts`，#2232）單元測試用的 pg pool 替身。
 *
 * 寫入改成經 pool 的一筆交易（`update … where org_id = $1 and id = any($2)`＋`insert into schedule_changes`）。
 * 這個替身把那兩種語句**翻成同一個 supabase 替身上等價的 REST 呼叫**（`.update(set).eq('org_id').in('id')`、
 * `.insert(rows)`），所以既有 spec 對更新內容、流水內容的斷言照樣有意義；替身回的 error 會變成丟例外（帶 `code`）。
 *
 * **SQL 本身的語意（org 條件、交易回滾、唯一鍵）這裡驗不出來**，由 `contract/session-batch-chunks-2232.contract.ts`
 * 對真 Postgres 驗。認不得的語句直接丟錯，免得新加的 SQL 被靜靜吞掉。
 *
 * 寫入記著、`COMMIT` 才送到 supabase 替身，`ROLLBACK` 就丟掉：預覽是真的改了再退回（#3479），替身上不能留下更新。
 */

interface SupabaseLike {
  from(table: string): unknown;
}

interface Chain extends PromiseLike<{ error: { message?: string; code?: string } | null }> {
  update(values: unknown): Chain;
  insert(rows: unknown): Chain;
  eq(column: string, value: unknown): Chain;
  in(column: string, values: unknown): Chain;
}

export interface RestBackedSessionBatchPool {
  readonly query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  readonly connect: () => Promise<{
    query: RestBackedSessionBatchPool['query'];
    release: (err?: unknown) => void;
  }>;
  readonly end: () => Promise<void>;
  /** 每一句經過 pool 的 SQL 第一行（含 BEGIN／COMMIT／ROLLBACK） */
  readonly statements: string[];
}

const UPDATE =
  /^update public\.sessions set (.+) where org_id = \$1::uuid and id = any\(\$2::uuid\[\]\)$/s;

export function restBackedSessionBatchPool(supabase: SupabaseLike): RestBackedSessionBatchPool {
  const statements: string[] = [];
  const fail = (error: { message?: string; code?: string }) =>
    Object.assign(new Error(error.message ?? 'db error'), { code: error.code });
  let pending: Array<() => PromiseLike<{ error: { message?: string; code?: string } | null }>> = [];
  const query = async (sql: string, params: unknown[] = []) => {
    const text = sql.trim();
    const seen = () => statements.push(text.split('\n')[0]!);
    if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(text)) {
      const writes = /^COMMIT$/i.test(text) ? pending : [];
      pending = [];
      for (const write of writes) {
        const { error } = await write();
        // 真的 DB 在那一句就失敗、走不到 COMMIT，所以失敗時不記 COMMIT
        if (error) throw fail(error);
      }
      seen();
      return { rows: [] };
    }
    seen();
    const update = UPDATE.exec(text);
    if (update) {
      const cols = update[1]!.split(', ').map((part) => part.split(' = ')[0]!);
      const set = Object.fromEntries(cols.map((col, i) => [col, params[i + 2]]));
      pending.push(() =>
        (supabase.from('sessions') as Chain)
          .update(set)
          .eq('org_id', params[0])
          .in('id', params[1]),
      );
      return { rows: [] };
    }
    if (text.startsWith('insert into public.schedule_changes')) {
      pending.push(() =>
        (supabase.from('schedule_changes') as Chain).insert(JSON.parse(params[0] as string)),
      );
      return { rows: [] };
    }
    // 復課先鎖課（#3469）：替身沒有鎖，語意由契約守
    if (text.startsWith('select 1 from public.sessions') && text.endsWith('for no key update')) {
      return { rows: [] };
    }
    // 請假重算（#3238）：替身裡沒有請假；語意由 `contract/session-move-attendance-3238.contract.ts` 守
    if (text.startsWith('select s.id as session_id, s.event_id')) return { rows: [] };
    // 復課清收班留下的紀錄與停課的「不退」（#3469）：替身裡沒有；語意由 `contract/uncancel-class-end-3469.contract.ts` 守
    if (
      text.startsWith('with hit as (') ||
      text.startsWith('delete from public.session_waivers w')
    ) {
      return { rows: [] };
    }
    // 排回時查開帳時沒算到的（#3697、#3743）：替身裡沒有收班停掉的課；語意由 `contract/missed-bill-3697.contract.ts` 守
    if (
      text.startsWith('select s.id, s.class_id, to_char(s.start_time') ||
      text.startsWith('select s.id as "sessionId", s.attendee_ids') ||
      text.startsWith('select id, makeup_for_session_id as origin')
    ) {
      return { rows: [] };
    }
    // 那天的餐（#3479）：替身裡沒有餐；語意由 `contract/session-meals-3479.contract.ts` 守
    if (/^with\s+slots as \(/.test(text)) return { rows: [] };
    // 班的起訖日（lib/class-days.ts）：沒設＝沒有要改期的學費（#3529），由契約 period-moves-3529 守
    if (text.includes('as original_end')) return { rows: [] };
    throw new Error(`rest-backed session batch pool 認不得這句：${text.split('\n')[0]}`);
  };
  return {
    query,
    connect: async () => ({ query, release: () => undefined }),
    end: async () => undefined,
    statements,
  };
}
