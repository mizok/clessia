/**
 * 帳務作業（`routes/billing-runs.ts` POST）單元測試用的 pg pool 替身（#1943）。
 *
 * 開帳的寫入改成每位學生一筆經 pool 的交易，SQL 不經 supabase-js。這個替身**依語句辨認**
 * 帳務作業會下的那幾句，讀的時候從同一份 supabase 替身的列算（`rows`），寫的時候也寫回那份替身
 * （`client`）—— 所以原本斷言「哪些學生被開、哪些餐被蓋章」的測試照樣有意義。
 *
 * **SQL 語意（org 條件、FOR UPDATE、unnest、CTE）這裡驗不出來**，那些由
 * `contract/billing-run-scale.contract.ts` 對真 Postgres 驗。這裡只驗路由的接線與分支。
 * 認不得的語句直接丟錯，免得新加的 SQL 被靜靜吞掉。
 */

type Row = Record<string, unknown>;

/** fixture 的餐沒寫分校時算這間；多校的測試要自己寫 `campus_id` */
export const FAKE_CAMPUS = 'fake-campus';
const campusOf = (row: Row) => (row['campus_id'] as string | undefined) ?? FAKE_CAMPUS;
const unbilledMeal = (m: Row, through: string, scope: string[] | null) =>
  (m['meal_date'] as string) <= through &&
  Boolean(m['ordered'] && m['chargeable']) &&
  m['invoice_item_id'] === null &&
  (scope === null || scope.includes(campusOf(m)));

interface SupabaseLike {
  from(table: string): Record<string, (...args: unknown[]) => unknown>;
}

export interface FakeBillingPool {
  readonly query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
  readonly connect: () => Promise<{
    query: FakeBillingPool['query'];
    release: (err?: unknown) => void;
  }>;
  readonly end: () => Promise<void>;
  /** 每一句經過 pool 的 SQL（含 BEGIN／COMMIT／ROLLBACK） */
  readonly statements: string[];
}

export function fakeBillingPool(opts: {
  readonly rows: (table: string) => readonly Row[];
  readonly client: SupabaseLike;
  /** 讓某一句失敗（測讀取／寫入失敗） */
  readonly fail?: (sql: string, params: unknown[]) => boolean;
}): FakeBillingPool {
  const statements: string[] = [];
  let seq = 0;
  const run = async (q: unknown) => (await (q as PromiseLike<{ data: unknown }>)).data;

  const query = async (sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> => {
    statements.push(sql.trim().split('\n')[0]!);
    if (opts.fail?.(sql, params)) {
      throw Object.assign(new Error('fake pool：注入的錯誤'), { code: 'XX000' });
    }
    if (/^\s*(BEGIN|COMMIT|ROLLBACK)/.test(sql)) return { rows: [] };

    if (sql.includes('select distinct ii.enrollment_id')) {
      // 學費冪等：這些報名在這個週期開在有效帳單上的
      const [, enrollmentIds, periodMonth, billingPeriodId] = params as [
        string,
        string[],
        string | null,
        string | null,
      ];
      const voided = new Set(
        opts
          .rows('invoices')
          .filter((i) => i['voided_at'])
          .map((i) => i['id']),
      );
      const billed = opts
        .rows('invoice_items')
        .filter(
          (ii) =>
            ii['type'] === 'tuition' &&
            enrollmentIds.includes(ii['enrollment_id'] as string) &&
            !voided.has(ii['invoice_id']) &&
            !((ii['invoices'] as Row | undefined)?.['voided_at'] ?? null) &&
            (periodMonth
              ? ii['period_month'] === periodMonth
              : ii['billing_period_id'] === billingPeriodId),
        );
      return {
        rows: [...new Set(billed.map((ii) => ii['enrollment_id']))].map((id) => ({
          enrollment_id: id,
        })),
      };
    }
    if (sql.includes('select distinct m.student_id, m.campus_id')) {
      const [, through, scope] = params as [string, string, string[] | null];
      const groups = new Map(
        opts
          .rows('meal_records')
          .filter((m) => unbilledMeal(m, through, scope))
          .map((m) => [
            `${m['student_id']}|${campusOf(m)}`,
            { student_id: m['student_id'], campus_id: campusOf(m) },
          ]),
      );
      return { rows: [...groups.values()] };
    }
    if (sql.includes('select m.invoice_item_id, sum(m.unit_price)')) {
      const [, itemIds] = params as [string, string[]];
      const totals = new Map<string, number>();
      for (const m of opts.rows('meal_records')) {
        const id = m['invoice_item_id'] as string | null;
        if (id && itemIds.includes(id))
          totals.set(id, (totals.get(id) ?? 0) + Number(m['unit_price']));
      }
      return {
        rows: [...totals].map(([id, total]) => ({ invoice_item_id: id, total: String(total) })),
      };
    }
    if (sql.includes('from public.payment_records pr')) {
      // repair 跳過已收款的帳單（#1936）：淨收款 ≠ 0 的帳單底下、在這批 id 裡的明細
      const [, itemIds] = params as [string, string[]];
      const net = new Map<unknown, number>();
      for (const p of opts.rows('payment_records')) {
        const sign = p['kind'] === 'refund' ? -1 : 1;
        net.set(p['invoice_id'], (net.get(p['invoice_id']) ?? 0) + sign * Number(p['amount']));
      }
      return {
        rows: opts
          .rows('invoice_items')
          .filter(
            (ii) => itemIds.includes(ii['id'] as string) && (net.get(ii['invoice_id']) ?? 0) !== 0,
          )
          .map((ii) => ({ id: ii['id'] })),
      };
    }
    if (sql.includes('for update')) return { rows: [] };
    if (sql.includes('insert into public.invoices')) {
      const [orgId, studentId, issuedAt, dueDate, note, userId, campusId] = params;
      const id = `fake-invoice-${++seq}`;
      await run(
        opts.client.from('invoices')['insert']!({
          id,
          org_id: orgId,
          student_id: studentId,
          issued_at: issuedAt,
          due_date: dueDate,
          note,
          created_by: userId,
          campus_id: campusId,
        }),
      );
      return { rows: [{ id }] };
    }
    if (sql.includes("'tuition', t.enrollment_id")) {
      const [
        invoiceId,
        enrollmentIds,
        amounts,
        billingPeriodId,
        periodMonth,
        notes,
        sessions,
        suspended,
        totals,
      ] = params as [
        string,
        string[],
        number[],
        string | null,
        string | null,
        Array<string | null>,
        Array<number | null>,
        Array<string | null>,
        Array<number | null>,
      ];
      await run(
        opts.client.from('invoice_items')['insert']!(
          enrollmentIds.map((enrollmentId, i) => ({
            id: `fake-tuition-${++seq}`,
            invoice_id: invoiceId,
            type: 'tuition',
            enrollment_id: enrollmentId,
            amount: amounts[i],
            billing_period_id: billingPeriodId,
            period_month: periodMonth,
            note: notes[i],
            suspended_session_ids: suspended[i],
            billed_sessions: sessions[i],
            billed_total_sessions: totals[i],
          })),
        ),
      );
      return { rows: [] };
    }
    if (sql.includes("values ($1::uuid, 'meal', 0")) {
      const [invoiceId, periodMonth] = params;
      const id = `fake-meal-${++seq}`;
      await run(
        opts.client.from('invoice_items')['insert']!({
          id,
          invoice_id: invoiceId,
          type: 'meal',
          amount: 0,
          period_month: periodMonth,
        }),
      );
      return { rows: [{ id }] };
    }
    if (sql.includes('with stamped as')) {
      const [itemId, orgId, studentId, through, campusId] = params as string[];
      const q = opts.client.from('meal_records')['update']!({ invoice_item_id: itemId }) as Record<
        string,
        (...a: unknown[]) => unknown
      >;
      let chain = q;
      for (const [method, args] of [
        ['eq', ['org_id', orgId]],
        ['eq', ['student_id', studentId]],
        // 沒寫分校的 fixture 當成 {@link FAKE_CAMPUS}，那時不能下這個條件
        ...(opts.rows('meal_records').some((m) => m['campus_id'])
          ? [['eq', ['campus_id', campusId]] as const]
          : []),
        ['lte', ['meal_date', through]],
        ['eq', ['ordered', true]],
        ['eq', ['chargeable', true]],
        ['is', ['invoice_item_id', null]],
      ] as const) {
        chain = chain[method]!(...args) as typeof chain;
      }
      const stamped = ((await run(chain['select']!('unit_price'))) ?? []) as Row[];
      const total = stamped.reduce((s, r) => s + Number(r['unit_price']), 0);
      await run(
        (
          opts.client.from('invoice_items')['update']!({ amount: total }) as Record<
            string,
            (...a: unknown[]) => unknown
          >
        )['eq']!('id', itemId),
      );
      return { rows: [{ n: stamped.length, total: String(total) }] };
    }
    if (sql.includes('delete from public.invoice_items')) {
      await run(
        (
          opts.client.from('invoice_items')['delete']!() as Record<
            string,
            (...a: unknown[]) => unknown
          >
        )['eq']!('id', params[0]),
      );
      return { rows: [] };
    }
    // 預覽（POST /preview）：待開餐費的份數與合計、已蓋章的學生、有處理中續課異動的學生
    if (sql.includes('count(*)::int as records')) {
      const [, through, scope] = params as [string, string, string[] | null];
      const rows = opts.rows('meal_records').filter((m) => unbilledMeal(m, through, scope));
      const total = rows.reduce((s, m) => s + Number(m['unit_price']), 0);
      return { rows: [{ records: rows.length, total: String(total) }] };
    }
    if (sql.includes('m.invoice_item_id is not null')) {
      const [, start, end, scope] = params as [string, string, string, string[] | null];
      const students = opts
        .rows('meal_records')
        .filter(
          (m) =>
            (m['meal_date'] as string) >= start &&
            (m['meal_date'] as string) <= end &&
            m['invoice_item_id'] !== null &&
            (scope === null || scope.includes(campusOf(m))),
        )
        .map((m) => m['student_id']);
      return { rows: [...new Set(students)].map((id) => ({ student_id: id })) };
    }
    // 待繳費報名的首期單（#2924 A10）：單元測試的 fixture 沒有這種人，語意由契約釘
    if (sql.includes("e.status = 'pending_payment'")) return { rows: [] };
    if (sql.includes('select distinct r.student_id')) {
      const [orgId, studentIds] = params as [string, string[]];
      const students = opts
        .rows('renewal_requests')
        .filter(
          (r) =>
            r['org_id'] === orgId &&
            studentIds.includes(r['student_id'] as string) &&
            r['status'] === 'pending',
        )
        .map((r) => r['student_id']);
      return { rows: [...new Set(students)].map((id) => ({ student_id: id })) };
    }
    // #1122：期 run 在交易裡查這位學生有沒有處理中的續課異動
    if (sql.includes('from public.renewal_requests')) {
      const [orgId, studentId] = params as string[];
      return {
        rows: opts
          .rows('renewal_requests')
          .filter(
            // 只套 SQL 裡真的寫了的條件：拿掉某個條件的突變才會被 spec 抓到
            (r) =>
              (!sql.includes('org_id = $1') || r['org_id'] === orgId) &&
              (!sql.includes('student_id = $2') || r['student_id'] === studentId) &&
              (!sql.includes("status = 'pending'") || r['status'] === 'pending'),
          )
          .slice(0, 1)
          .map(() => ({ '?column?': 1 })),
      };
    }
    if (sql.includes('select id, name from public.students')) return { rows: [] };
    // 班的起訖日（lib/class-days.ts，#3501）：由契約驗，這裡一律當沒設＝整期
    if (sql.includes('as original_end')) return { rows: [] };
    // 還沒產生的課（`billableSessions` 補的，#3501）：由契約驗，這裡一律沒有
    if (sql.includes('join public.schedules slot')) return { rows: [] };
    // 哪幾天有人試聽（`trialDaysOf`，#3489）：由契約驗，這裡一律沒有
    if (sql.includes('tr.student_id as "studentId"')) return { rows: [] };
    // 這期的堂（lib/period-sessions.ts，#3480）：照 REST fixture 的 sessions 排；沒有調課、補課紀錄
    if (sql.includes('from public.sessions s') && sql.includes('makeup_for_session_id is null')) {
      const [, classIds, start, end] = params as [string, string[], string, string];
      return {
        rows: opts
          .rows('sessions')
          .filter(
            (x) =>
              classIds.includes(x['class_id'] as string) &&
              (x['session_date'] as string) >= start &&
              (x['session_date'] as string) <= end &&
              !x['makeup_for_session_id'],
          )
          .map((x, i) => ({
            id: (x['id'] as string | undefined) ?? `fake-session-${i}`,
            class_id: x['class_id'],
            session_date: x['session_date'],
            start_time: '18:00',
            status: (x['status'] as string | undefined) ?? 'scheduled',
            first_original: null,
            cancelled_at: null,
            class_end_date: null,
            class_end_cancelled: null,
            makeup_id: null,
            makeup_date: null,
            makeup_start: null,
          })),
      };
    }
    // 延長或重開過的班（#3469）：由契約驗，這裡一律沒有
    if (sql.includes('from public.class_end_runs')) return { rows: [] };
    // 停權過的報名（#3455）：這裡的替身都沒停過；扣停權的堂由 resume-suspension-3455 契約對真 Postgres 驗
    if (sql.includes('from public.enrollment_pauses')) return { rows: [] };
    throw new Error(`fake pool：認不得的語句：${sql.trim().slice(0, 80)}`);
  };

  return {
    query,
    connect: async () => ({ query, release: () => undefined }),
    end: async () => undefined,
    statements,
  };
}
