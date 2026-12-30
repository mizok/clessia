/**
 * **雙 org 的記憶體 DB 替身**（#966 B 批）—— 給「別 org 的 id 打不到」這一類測試用。
 *
 * 這一族測試要證明的是**條件真的有下**，所以替身**真的照條件過濾**：
 * `eq('org_id', A)` 會真的把 B 的列濾掉，`update` / `delete` 真的改到 / 刪掉符合的列。
 * 回固定資料的替身做不到這件事 —— 條件下對下錯，它回的都一樣。
 *
 * ⚠️ **沒實作的 builder 方法一律丟例外，不放行。** 「替身不認識所以回空」正是過去
 * 測試空轉的來源（1515 charter §三：替身少一個方法，測到的是「請求失敗所以沒稽核」）。
 * 撞到就補實作，不要改成回 `this`。
 *
 * `upsert` 的衝突比對**跨 org**（只看 `onConflict` 那幾欄）—— 跟真的 DB 一樣：衝突鍵不含
 * `org_id` 時，別 org 的同鍵列會被覆寫。那正是 B4 要抓的形狀，替身不能替它擋掉。
 *
 * 刻意不做：`select` 的欄位清單與巢狀關聯（一律回整列）。
 * `order` 可疊多鍵（先下的優先），`subjects(sort_order)`（對 to-one embed 排序）當成巢狀欄位取值。
 */

import { cardPeriodsOf } from './card-periods';

type Row = Record<string, unknown>;
type Filter = (row: Row) => boolean;

/** `classes.campus_id` 這種巢狀欄位：沿著種子資料裡的物件往下取（模擬 `classes!inner(...)` 的過濾） */
const field = (row: Row, column: string): unknown =>
  column.split('.').reduce<unknown>((value, key) => (value as Row | null)?.[key], row);

/**
 * 巢狀欄位的所有值：路徑**中途**遇到陣列（一對多的 embed，例如 `students.enrollments`）就攤平。
 * `eq`／`in` 任一個值符合即成立 —— 同 PostgREST 對 `a!inner(b!inner(c))` 下條件的語意
 * （有任一筆子列符合，父列就留著）。**最後一層的陣列不攤**：那是欄位本身（jsonb 陣列），不是 embed。
 */
const fieldValues = (row: Row, column: string): unknown[] => {
  const keys = column.split('.');
  return keys.reduce<unknown[]>(
    (values, key, i) =>
      values.flatMap((value) => {
        const next = (value as Row | null)?.[key];
        return i < keys.length - 1 && Array.isArray(next) ? next : [next];
      }),
    [row],
  );
};

/**
 * `order('x(y)')`（對 to-one embed 排序）要求 `y` 在 select 字串裡 `x(...)` 那層的欄位清單中 ——
 * 真 PostgREST 少了會回 400「column …_x_1.y does not exist」，而替身原本照樣排得出來（#1423 → #1435）。
 * 回 null = 有選到；否則回錯誤訊息。`x` 可以是表名、`表!hint` 或 alias（`x:表(`）。
 */
export function embedOrderProblem(select: string, embed: string, column: string): string | null {
  const head = new RegExp(`(?:^|[\\s,(])(?:${embed}(?:![\\w]+)?|${embed}:[\\w!]+)\\s*\\(`);
  const m = head.exec(select);
  if (!m) return `select 裡沒有 embed \`${embed}\``;
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  for (; i < select.length && depth > 0; i++) {
    if (select[i] === '(') depth++;
    else if (select[i] === ')') depth--;
  }
  const inner = select.slice(start, i - 1);
  // 只看這一層：把更深的 (...) 拿掉再切逗號
  let flat = inner;
  while (/\([^()]*\)/.test(flat)) flat = flat.replace(/\([^()]*\)/g, '');
  const columns = flat.split(',').map((c) => c.trim().split(':').pop()!.trim());
  return columns.includes(column) || columns.includes('*')
    ? null
    : `order('${embed}(${column})') 但 select 的 \`${embed}(...)\` 沒選 \`${column}\``;
}

interface Result {
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly count?: number | null;
}

export interface MultiOrgDb {
  /** 傳給路由當 `supabase` */
  readonly client: unknown;
  /** 目前那張表的內容（測試用來斷言「列沒變」） */
  rows(table: string): readonly Row[];
}

/** DB 自己會補的預設值（跟 migration 一致）：沒寫這欄的種子與新增列照補 */
const DB_DEFAULTS: Record<string, Row> = {
  campuses: { card_periods: cardPeriodsOf('daily_checkin') },
};

export function createMultiOrgDb(seed: Record<string, readonly Row[]>): MultiOrgDb {
  const tables = new Map<string, Row[]>(
    Object.entries(seed).map(([name, rows]) => [
      name,
      rows.map((row) => ({ ...DB_DEFAULTS[name], ...row })),
    ]),
  );
  const tableOf = (name: string) => {
    if (!tables.has(name)) tables.set(name, []);
    return tables.get(name) as Row[];
  };

  function builder(table: string) {
    let op: 'select' | 'update' | 'delete' | 'insert' | 'upsert' = 'select';
    let conflictKeys: string[] = [];
    let ignoreDuplicates = false;
    let payload: Row | Row[] | null = null;
    let returning = false;
    let countOnly = false;
    const filters: Filter[] = [];
    /**
     * 嵌入欄位的 `eq`（`rel.欄`）。平常當 `!inner` 用；`or` 裡問了 `rel.not.is.null` 的是 left embed，
     * 照 PostgREST 只篩嵌入的列、不篩父列（#3476）
     */
    const embedEq: { readonly rel: string; readonly test: Filter }[] = [];
    const nullChecked = new Set<string>();
    let rowLimit = Infinity;
    let rowOffset = 0;
    const sortBy: { column: string; ascending: boolean }[] = [];
    let selected: string | null = null;

    /**
     * like／ilike 照 Postgres 的語意：整串比對；`%`＝任意長度、`_`＝任一字元、`\` 跳脫下一個字元
     * （#1335：Email 限流比對要分得出 `a\_b` 與 `axb`）。ilike 另外不分大小寫
     */
    function likeFilter(column: string, pattern: string, flags: string) {
      let source = '';
      for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i]!;
        if (ch === '\\' && i + 1 < pattern.length) source += escapeRegExp(pattern[++i]!);
        else if (ch === '%') source += '.*';
        else if (ch === '_') source += '.';
        else source += escapeRegExp(ch);
      }
      const re = new RegExp(`^${source}$`, flags);
      filters.push((row) => re.test(String(field(row, column) ?? '')));
      return proxy;
    }

    function run(): Result {
      const all = tableOf(table);
      const inner = embedEq.filter((e) => !nullChecked.has(e.rel)).map((e) => e.test);
      const matched = all.filter((row) => [...filters, ...inner].every((f) => f(row)));

      if (op === 'insert') {
        const inserted = (Array.isArray(payload) ? payload : [payload as Row]).map((row) => ({
          ...DB_DEFAULTS[table],
          id: crypto.randomUUID(),
          ...row,
        }));
        all.push(...inserted);
        return { data: returning ? inserted : null, error: null };
      }
      if (op === 'upsert') {
        const written: Row[] = [];
        for (const incoming of Array.isArray(payload) ? payload : [payload as Row]) {
          const existing = all.find((row) => conflictKeys.every((k) => row[k] === incoming[k]));
          if (existing && ignoreDuplicates) continue;
          if (existing) Object.assign(existing, incoming);
          else all.push({ id: crypto.randomUUID(), ...incoming });
          written.push({ ...(existing ?? all[all.length - 1]) });
        }
        return { data: returning ? written : null, error: null };
      }
      if (op === 'update') {
        for (const row of matched) Object.assign(row, payload);
        return { data: returning ? matched.map((r) => ({ ...r })) : null, error: null };
      }
      if (op === 'delete') {
        tables.set(
          table,
          all.filter((row) => !matched.includes(row)),
        );
        return { data: returning ? matched : null, error: null };
      }
      if (countOnly) return { data: null, count: matched.length, error: null };
      // PostgREST 聚合 `select('欄, count()')`＝GROUP BY 欄（#1595 P3b-B）。只支援這一個形狀
      const grouped = /^\s*(\w+)\s*,\s*count\(\)\s*$/.exec(selected ?? '');
      if (grouped) {
        const counts = new Map<unknown, number>();
        for (const row of matched)
          counts.set(row[grouped[1]!], (counts.get(row[grouped[1]!]) ?? 0) + 1);
        const data = [...counts].map(([key, count]) => ({ [grouped[1]!]: key, count }));
        return { data, count: data.length, error: null };
      }
      matched.sort((x, y) => {
        for (const { column, ascending } of sortBy) {
          const a = field(x, column) ?? '';
          const b = field(y, column) ?? '';
          const cmp =
            typeof a === 'number' && typeof b === 'number'
              ? a - b
              : String(a) < String(b)
                ? -1
                : String(a) > String(b)
                  ? 1
                  : 0;
          if (cmp !== 0) return cmp * (ascending ? 1 : -1);
        }
        return 0;
      });
      return {
        data: matched.slice(rowOffset, rowOffset + rowLimit).map((r) => ({ ...r })),
        count: matched.length,
        error: null,
      };
    }

    function one(required: boolean): Result {
      const result = run();
      const list = (result.data ?? []) as Row[];
      if (list.length > 1)
        return { data: null, error: { code: 'PGRST116', message: 'multiple rows' } };
      if (list.length === 0 && required) {
        return { data: null, error: { code: 'PGRST116', message: 'no rows' } };
      }
      return { data: list[0] ?? null, error: null };
    }

    const impl: Record<string, unknown> = {
      gte(column: string, value: string) {
        // 巢狀路徑中途是陣列（一對多 embed）時任一筆符合即成立，同 eq／in。
        // ⚠️ 每個條件各自 `.some`：gte 與 lte 可以由**不同的子列**滿足（一筆太早、一筆太晚的父列在替身會過），
        // 真 PostgREST 是同一筆子列要同時符合。用替身寫窗口測試時別放這種形狀，要驗就寫契約（#1928 計畫席二讀）
        filters.push((row) =>
          fieldValues(row, column).some((v) => v != null && String(v) >= value),
        );
        return proxy;
      },
      lte(column: string, value: string) {
        filters.push((row) =>
          fieldValues(row, column).some((v) => v != null && String(v) <= value),
        );
        return proxy;
      },
      lt(column: string, value: string) {
        filters.push((row) => field(row, column) != null && String(field(row, column)) < value);
        return proxy;
      },
      gt(column: string, value: string) {
        filters.push((row) => field(row, column) != null && String(field(row, column)) > value);
        return proxy;
      },
      /** PostgREST 的 `.range(from, to)`（含頭尾） */
      range(from: number, to: number) {
        rowOffset = from;
        rowLimit = to - from + 1;
        return proxy;
      },
      order(column: string, options?: { ascending?: boolean }) {
        const embedded = /^(\w+)\((\w+)\)$/.exec(column);
        if (embedded && selected !== null) {
          const problem = embedOrderProblem(selected, embedded[1]!, embedded[2]!);
          if (problem) throw new Error(`multi-org-db：${problem}（真 PostgREST 會回 400）`);
        }
        sortBy.push({
          column: column.replace(/^(\w+)\((\w+)\)$/, '$1.$2'),
          ascending: options?.ascending !== false,
        });
        return proxy;
      },
      select(columns?: string, options?: { count?: string; head?: boolean }) {
        selected = columns ?? '*';
        if (op === 'select') countOnly = options?.head === true;
        else returning = true;
        return proxy;
      },
      insert(value: Row | Row[]) {
        op = 'insert';
        payload = value;
        return proxy;
      },
      upsert(value: Row | Row[], options?: { onConflict?: string; ignoreDuplicates?: boolean }) {
        op = 'upsert';
        payload = value;
        conflictKeys = (options?.onConflict ?? 'id').split(',').map((k) => k.trim());
        ignoreDuplicates = options?.ignoreDuplicates === true;
        return proxy;
      },
      update(value: Row) {
        op = 'update';
        payload = value;
        return proxy;
      },
      delete() {
        op = 'delete';
        return proxy;
      },
      eq(column: string, value: unknown) {
        const test: Filter = (row) => fieldValues(row, column).some((v) => v === value);
        if (column.includes('.')) embedEq.push({ rel: column.split('.')[0]!, test });
        else filters.push(test);
        return proxy;
      },
      /** 見 likeFilter */
      ilike(column: string, pattern: string) {
        return likeFilter(column, pattern, 'is');
      },
      /** like：同 ilike，但分大小寫（開帳單備註「〔期名〕帳務作業」，#2856④） */
      like(column: string, pattern: string) {
        return likeFilter(column, pattern, 's');
      },
      neq(column: string, value: unknown) {
        // 巢狀欄位同 `in`：任一筆子列不等於就留（`classes.sessions.status` 這種 `!inner` 條件，#2227）
        filters.push((row) => fieldValues(row, column).some((v) => v !== value));
        return proxy;
      },
      in(column: string, values: readonly unknown[]) {
        filters.push((row) => fieldValues(row, column).some((v) => values.includes(v)));
        return proxy;
      },
      limit(count: number) {
        rowLimit = count;
        return proxy;
      },
      not(column: string, operator: string, value: unknown) {
        if (operator !== 'is') throw new Error(`multi-org-db：not(…, '${operator}') 沒有實作`);
        filters.push((row) => (row[column] ?? null) !== value);
        return proxy;
      },
      is(column: string, value: unknown) {
        filters.push((row) => (field(row, column) ?? null) === value);
        return proxy;
      },
      single: () => Promise.resolve(one(true)),
      maybeSingle: () => Promise.resolve(one(false)),
      /** PostgREST 的 `or('a.lt.x,b.eq.y')`：只支援 eq / neq / lt / lte / gt / gte、`is.null`／`not.is.null`、陣列的 `eq.{}`／`ov.{a,b}` 與一層以上的 `and(…)`，值一律字串比較 */
      or(expression: string, options?: { referencedTable?: string }) {
        const ops: Record<string, (a: string, b: string) => boolean> = {
          eq: (a, b) => a === b,
          neq: (a, b) => a !== b,
          lt: (a, b) => a < b,
          lte: (a, b) => a <= b,
          gt: (a, b) => a > b,
          gte: (a, b) => a >= b,
        };
        // 逗號只在括號外切 —— `in.(a,b)` 裡的逗號是值的一部分
        const splitTop = (text: string) => {
          const parts: string[] = [];
          let depth = 0;
          let current = '';
          for (const ch of text) {
            if (ch === '(' || ch === '{') depth++;
            if (ch === ')' || ch === '}') depth--;
            if (ch === ',' && depth === 0) {
              parts.push(current);
              current = '';
            } else current += ch;
          }
          parts.push(current);
          return parts;
        };
        const toTest = (term: string): ((row: Row) => boolean) => {
          // `and(a,b)`：裡面每一項都要成立（#1507 的事件條件）
          const and = /^and\((.*)\)$/.exec(term);
          if (and) {
            const tests = splitTop(and[1]!).map(toTest);
            return (row: Row) => tests.every((test) => test(row));
          }
          const [column, op, ...rest] = term.split('.');
          const value = rest.join('.');
          if (op === 'is' && value === 'null') {
            return (row: Row) => (row[column as string] ?? null) === null;
          }
          if (op === 'not' && value === 'is.null') {
            const embed = embedEq.filter((e) => e.rel === column);
            if (embed.length > 0) {
              nullChecked.add(column as string);
              return (row: Row) => row[column as string] != null && embed.every((e) => e.test(row));
            }
            return (row: Row) => (row[column as string] ?? null) !== null;
          }
          // 陣列欄位（#2496 audit_logs.campus_ids）：`eq.{}` 整個相等、`ov.{a,b}` 有交集
          if ((op === 'eq' || op === 'ov') && /^\{.*\}$/.test(value)) {
            const values = value.slice(1, -1).split(',').filter(Boolean);
            return (row: Row) => {
              const cell = row[column as string];
              if (!Array.isArray(cell)) return false;
              return op === 'eq'
                ? cell.length === values.length && values.every((v) => cell.includes(v))
                : cell.some((v) => values.includes(String(v)));
            };
          }
          if (op === 'in' && /^\(.*\)$/.test(value)) {
            const values = value.slice(1, -1).split(',').filter(Boolean);
            return (row: Row) => values.includes(String(row[column as string]));
          }
          // 只認 `%x%`（包含），其他 pattern 丟 —— 同 `.ilike()`
          if (op === 'ilike') {
            const m = /^%([^%]*)%$/.exec(value);
            if (!m) throw new Error(`multi-org-db：or 的 ilike 只支援 %x%：\`${term}\``);
            const needle = m[1]!.toLowerCase();
            return (row: Row) =>
              row[column as string] != null &&
              String(row[column as string])
                .toLowerCase()
                .includes(needle);
          }
          const compare = ops[op as string];
          if (!column || !compare) throw new Error(`multi-org-db：or 不支援 \`${term}\``);
          return (row: Row) => row[column] != null && compare(String(row[column]), rest.join('.'));
        };
        const terms = splitTop(expression).map(toTest);
        // `referencedTable`：條件套在 embed 的子列上，任一筆符合即成立（同 `in` 的巢狀欄位）
        const target = options?.referencedTable;
        filters.push((row) =>
          (target ? (fieldValues(row, target).flat().filter(Boolean) as Row[]) : [row]).some((r) =>
            terms.some((test) => test(r)),
          ),
        );
        return proxy;
      },
      then(resolve: (value: Result) => unknown, reject?: (reason: unknown) => unknown) {
        return Promise.resolve().then(run).then(resolve, reject);
      },
    };

    const proxy: unknown = new Proxy(impl, {
      get(target, prop) {
        if (typeof prop === 'symbol') return undefined;
        if (prop in target) return target[prop];
        throw new Error(
          `multi-org-db：builder 沒有實作 \`${prop}\`（${table}）—— 補實作，不要放行`,
        );
      },
    });
    return proxy;
  }

  const client = new Proxy(
    { from: (table: string) => builder(table) },
    {
      get(target, prop) {
        if (typeof prop === 'symbol') return undefined;
        if (prop in target) return target[prop as 'from'];
        throw new Error(`multi-org-db：client 沒有實作 \`${prop}\` —— 補實作，不要放行`);
      },
    },
  );

  return { client, rows: (table) => tableOf(table).map((row) => ({ ...row })) };
}

/**
 * 模擬 PostgREST 的 `max_rows`（`supabase/config.toml` 是 1000）：撈列的查詢**靜默**只回前 1000 列，
 * head count 不受影響。實作若改回「撈列回來在記憶體數」，超過一千筆時數字會偷偷變少。
 */
export function withMaxRows(client: any, maxRows: number): any {
  const wrap = (b: any): any =>
    new Proxy(b, {
      get(target, prop) {
        if (prop === 'then')
          return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
            target.then(
              (r: any) =>
                resolve(Array.isArray(r?.data) ? { ...r, data: r.data.slice(0, maxRows) } : r),
              reject,
            );
        const v = Reflect.get(target, prop);
        return typeof v === 'function' ? (...args: unknown[]) => wrap(v.apply(target, args)) : v;
      },
    });
  return new Proxy(client, {
    get(target, prop) {
      if (prop !== 'from') return Reflect.get(target, prop);
      return (table: string) => wrap(target.from(table));
    },
  });
}

export type Hook = (table: string, ops: string[]) => Promise<unknown> | unknown;

/**
 * 在替身外面包一層：每支查詢 resolve 前問 `hook(表, 呼叫過的方法)`。
 * 回傳物件＝改回這個結果（模擬讀取失敗、23505）；回傳 undefined＝照常跑（hook 裡可以先改資料，模擬插隊）。
 */
export function hooked(client: any, hook: Hook): any {
  return {
    from(table: string) {
      const ops: string[] = [];
      const wrap = (b: any): any =>
        new Proxy(b, {
          get(target, prop) {
            if (prop === 'then')
              return (resolve: (v: unknown) => void, reject: (e: unknown) => void) =>
                Promise.resolve(hook(table, ops)).then((r) =>
                  r === undefined ? target.then(resolve, reject) : resolve(r),
                );
            const v = Reflect.get(target, prop);
            if (typeof v !== 'function') return v;
            return (...args: unknown[]) => {
              ops.push(String(prop));
              return wrap(v.apply(target, args));
            };
          },
        });
      return wrap(client.from(table));
    },
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
