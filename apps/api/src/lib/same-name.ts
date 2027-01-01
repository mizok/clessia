/**
 * 比同名用的姓名（#3762）：半形空白、全形空白（U+3000）、Tab 全部拿掉，不只頭尾；英文不分大小寫。
 * 「王 小明」「王小明　」都算「王小明」，「Amy」「amy」算同名。TS 與 SQL 同一套，兩邊才比得一樣——
 * 呼叫端不要再自己包 lower／toLowerCase。
 */
export const studentNameKey = (name: string): string =>
  name.replace(/[ \t\u3000]/g, '').toLowerCase();

/** 同上的 SQL 版，`column` 是欄位（例：`STUDENT_NAME_KEY_SQL('s.name')`） */
export const STUDENT_NAME_KEY_SQL = (column: string): string =>
  `lower(translate(${column}, E' \\t\\u3000', ''))`;
