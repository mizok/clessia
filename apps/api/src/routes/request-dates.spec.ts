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
  'POST /api/class-settlements/{enrollmentId} settledAt':
    '表單給的處理時間原樣帶回，只拿來比對（不同就 409），不是使用者填的日期',
};

const DATE_NAME = /(^from|^to|[dD]ates?|[bB]irthday|[dD]ay|From|To|At)$/;

type Def = {
  type: string;
  innerType?: Schema;
  in?: Schema;
  element?: Schema;
  options?: Schema[];
  shape?: Record<string, Schema>;
  values?: string[];
};
type Schema = {
  _zod: { def: Def };
  safeParse(v: unknown): {
    success: boolean;
    error?: { issues: Array<{ path: PropertyKey[] }> };
  };
};
type Path = Array<string | 0>;
/** 一個文字欄位：路徑，與「只有這一欄有值」的輸入怎麼組 */
type Field = { path: Path; inputWith: (value: string) => unknown };

/** 所有文字欄位（陣列用 0 代表第一個元素） */
function stringFields(schema: Schema): Field[] {
  const def = schema._zod.def;
  if (def.type === 'string') return [{ path: [], inputWith: (v) => v }];
  if (def.type === 'object') {
    const shape = Object.entries(def.shape!);
    // 固定值的欄位（`kind: 'reopen'`）一起帶：少了它，依它分支的那幾種都對不上，驗不到日期那一欄
    const fixed = Object.fromEntries(
      shape.flatMap(([k, v]) =>
        v._zod.def.type === 'literal' ? [[k, v._zod.def.values![0]]] : [],
      ),
    );
    return shape.flatMap(([k, v]) =>
      stringFields(v).map((f) => ({
        path: [k, ...f.path],
        inputWith: (value: string) => ({ ...fixed, [k]: f.inputWith(value) }),
      })),
    );
  }
  if (def.type === 'array') {
    return stringFields(def.element!).map((f) => ({
      path: [0 as const, ...f.path],
      inputWith: (value: string) => [f.inputWith(value)],
    }));
  }
  if (def.type === 'union') return def.options!.flatMap(stringFields);
  const inner = def.innerType ?? def.in;
  return inner ? stringFields(inner) : [];
}

/** 其他必填欄會各自報錯，不影響這一欄的判斷 */
const rejects = (schema: Schema, { path, inputWith }: Field, value: string) =>
  (schema.safeParse(inputWith(value)).error?.issues ?? []).some(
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
      stringFields(schema)
        .filter((f) => DATE_NAME.test(String(f.path.filter((k) => k !== 0).at(-1) ?? '')))
        .map((f) => ({
          name: `${method.toUpperCase()} ${path} ${f.path.join('.')}`,
          schema,
          field: f,
        })),
    );
});

describe('請求的日期欄位擋掉不存在的日子（#3356）', () => {
  it('真的有掃到路由', () => {
    expect(fields.length).toBeGreaterThan(80);
  });

  it('例外清單裡的欄位都還在（改名或刪掉就要跟著拿掉）', () => {
    const names = new Set(fields.map((f) => f.name));
    expect(Object.keys(NOT_A_DATE).filter((n) => !names.has(n))).toEqual([]);
  });

  it.each(fields.filter((f) => !(f.name in NOT_A_DATE)).map((f) => [f.name, f] as const))(
    '%s',
    (_name, { schema, field }) => {
      expect(rejects(schema, field, '2026-02-28')).toBe(false);
      expect(rejects(schema, field, '2026-02-30')).toBe(true);
    },
  );
});
