/**
 * 比同名用的姓名（#3762）：半形空白、全形空白（U+3000）、Tab 全部拿掉，不只頭尾。
 * 「王 小明」「王小明　」都算「王小明」。TS 與 SQL 同一套字，兩邊才比得一樣。
 */
export const studentNameKey = (name: string): string => name.replace(/[ \t\u3000]/g, '');

/** 同上的 SQL 版，`column` 是欄位（例：`STUDENT_NAME_KEY_SQL('s.name')`） */
export const STUDENT_NAME_KEY_SQL = (column: string): string =>
  `translate(${column}, E' \\t\\u3000', '')`;
