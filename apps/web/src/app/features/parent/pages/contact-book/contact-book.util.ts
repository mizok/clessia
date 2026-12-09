import type { ParentClassLog, ParentContactBookEntry } from '@core/parent-sessions.service';

/** 作業／聯絡簿頁看多久（計畫席 12-08：最近 30 天） */
export const CONTACT_BOOK_DAYS = 30;

export interface ContactBookRow {
  readonly key: string;
  /** 班名；個人聯絡簿一個孩子一本、不分班，寫「個人聯絡簿」（#2924 S7：只寫「聯絡簿」跟班名並排看不出差在哪） */
  readonly title: string;
  readonly text: string;
  /** 點列去課表那天：作業帶班（直接開那堂），聯絡簿只帶日期 */
  readonly classId: string | null;
  /** 個人聯絡簿還沒簽收（簽收是家長的事，學生身分不標） */
  readonly unsigned: boolean;
}

export interface ContactBookDay {
  readonly date: string;
  readonly rows: readonly ContactBookRow[];
}

/** 教務日誌的作業＋個人聯絡簿，依日期分組、新到舊；同一天作業在前（依班名），聯絡簿在後 */
export function contactBookDays(
  logs: readonly ParentClassLog[],
  book: readonly ParentContactBookEntry[],
): ContactBookDay[] {
  const byDate = new Map<string, ContactBookRow[]>();
  const add = (date: string, row: ContactBookRow) =>
    byDate.set(date, [...(byDate.get(date) ?? []), row]);
  for (const log of [...logs].sort((a, b) =>
    (a.className ?? '').localeCompare(b.className ?? '', 'zh-Hant'),
  )) {
    add(log.logDate, {
      key: `log:${log.id}`,
      title: log.className ?? '作業',
      text: log.homework,
      classId: log.classId,
      unsigned: false,
    });
  }
  for (const entry of book) {
    add(entry.entryDate, {
      key: `book:${entry.id}`,
      title: '個人聯絡簿',
      text: entry.content,
      classId: null,
      unsigned: !entry.signedAt,
    });
  }
  return [...byDate].sort(([a], [b]) => (a < b ? 1 : -1)).map(([date, rows]) => ({ date, rows }));
}
