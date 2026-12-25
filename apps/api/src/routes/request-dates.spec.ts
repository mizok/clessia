import { describe, expect, it } from 'vitest';

import app from '../index';

/**
 * #3356：請求裡的日期欄位都要擋掉不存在的日子（2/30）。只驗 `YYYY-MM-DD` 的形狀會一路進 DB 才失敗、回 500。
 *
 * 走過**每一支路由**的 query 與 JSON body schema，把名字像日期的文字欄位全列出來，一欄一條：
 * 新加的日期欄忘了用 `z.string().date()`，這裡就會紅。
 */

/** 名字像日期、但不是 `YYYY-MM-DD` 的欄位。鍵是「方法 路徑 欄位」，值寫為什麼 */
const NOT_A_DATE: Record<string, string> = {
  'PATCH /api/org/settings gradePromotionMonthDay': 'MM-DD，沒有年',
  'GET /api/classes/{id}/sessions/preview excludeDates': '逗號分隔的多個日期，只拿來比對、不進 DB',
};

/** 收費類（保留類）另外一張改；改好就從這裡拿掉 */
const BILLING_LATER = new Set([
  'POST /api/billing-periods startDate',
  'POST /api/billing-periods endDate',
  'PUT /api/billing-periods/{id} startDate',
  'PUT /api/billing-periods/{id} endDate',
  'POST /api/billing-runs dueDate',
  'POST /api/billing-runs/preview dueDate',
  'POST /api/invoices/{id}/payments paidAt',
  'POST /api/invoices/payments/batch paidAt',
  'POST /api/session-packs purchasedAt',
  'POST /api/session-packs expiresAt',
]);

const DATE_NAME = /(^from|^to|[dD]ates?|[bB]irthday|[dD]ay|From|To|At)$/;

type Def = {
  type: string;
  innerType?: Schema;
  in?: Schema;
  element?: Schema;
  options?: Schema[];
  shape?: Record<string, Schema>;
};
type Schema = {
  _zod: { def: Def };
  safeParse(v: unknown): {
    success: boolean;
    error?: { issues: Array<{ path: PropertyKey[] }> };
  };
};
type Path = Array<string | 0>;

/** 文字欄位的路徑（陣列用 0 代表第一個元素） */
function stringPaths(schema: Schema, path: Path = []): Path[] {
  const def = schema._zod.def;
  if (def.type === 'string') return [path];
  if (def.type === 'object')
    return Object.entries(def.shape!).flatMap(([k, v]) => stringPaths(v, [...path, k]));
  if (def.type === 'array') return stringPaths(def.element!, [...path, 0]);
  if (def.type === 'union') return def.options!.flatMap((o) => stringPaths(o, path));
  const inner = def.innerType ?? def.in;
  return inner ? stringPaths(inner, path) : [];
}

/** 只有這一欄有值的輸入；其他必填欄會各自報錯，不影響這一欄的判斷 */
const inputWith = (path: Path, value: string): unknown =>
  path.reduceRight<unknown>((v, key) => (key === 0 ? [v] : { [key]: v }), value);
const rejects = (schema: Schema, path: Path, value: string) =>
  (schema.safeParse(inputWith(path, value)).error?.issues ?? []).some(
    (i) => i.path.join('.') === path.join('.'),
  );

const fields = app.openAPIRegistry.definitions.flatMap((d) => {
  if (d.type !== 'route') return [];
  const { method, path, request } = d.route;
  const body = request?.body?.content?.['application/json']?.schema;
  return [request?.query, body]
    .filter((s) => s !== undefined)
    .map((s) => s as unknown as Schema)
    .flatMap((schema) =>
      stringPaths(schema)
        .filter((p) => DATE_NAME.test(String(p.filter((k) => k !== 0).at(-1) ?? '')))
        .map((p) => ({ name: `${method.toUpperCase()} ${path} ${p.join('.')}`, schema, path: p })),
    );
});

describe('請求的日期欄位擋掉不存在的日子（#3356）', () => {
  it('真的有掃到路由', () => {
    expect(fields.length).toBeGreaterThan(80);
  });

  it('例外清單裡的欄位都還在（改名或刪掉就要跟著拿掉）', () => {
    const names = new Set(fields.map((f) => f.name));
    expect([...Object.keys(NOT_A_DATE), ...BILLING_LATER].filter((n) => !names.has(n))).toEqual([]);
  });

  it.each(
    fields
      .filter((f) => !(f.name in NOT_A_DATE) && !BILLING_LATER.has(f.name))
      .map((f) => [f.name, f] as const),
  )('%s', (_name, { schema, path }) => {
    expect(rejects(schema, path, '2026-02-28')).toBe(false);
    expect(rejects(schema, path, '2026-02-30')).toBe(true);
  });
});
