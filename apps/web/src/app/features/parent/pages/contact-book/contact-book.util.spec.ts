import { describe, expect, it } from 'vitest';

import type { ParentClassLog, ParentContactBookEntry } from '@core/parent-sessions.service';
import { contactBookDays } from './contact-book.util';

const log = (id: string, date: string, className: string, homework: string): ParentClassLog => ({
  id,
  classId: `k-${className}`,
  className,
  logDate: date,
  homework,
});
const entry = (id: string, date: string, signedAt: string | null): ParentContactBookEntry => ({
  id,
  entryDate: date,
  content: `聯絡簿 ${id}`,
  lastEditedByName: null,
  updatedAt: date,
  signedAt,
  signedByName: null,
  editedAfterSign: false,
});

describe('contactBookDays', () => {
  it('依日期新到舊分組；同一天作業依班名在前、聯絡簿在後', () => {
    const days = contactBookDays(
      [
        log('a', '2026-12-01', '國一 B 班', '背單字'),
        log('b', '2026-12-03', '數學', '第三章'),
        log('c', '2026-12-01', '國一 A 班', '默寫'),
      ],
      [entry('e1', '2026-12-01', null)],
    );
    expect(days.map((d) => [d.date, d.rows.map((r) => r.title)])).toEqual([
      ['2026-12-03', ['數學']],
      ['2026-12-01', ['國一 A 班', '國一 B 班', '個人聯絡簿']],
    ]);
  });

  it('作業帶班（點進去開那堂）；聯絡簿不帶班、標還沒簽收', () => {
    const [day] = contactBookDays(
      [log('a', '2026-12-01', '英文', '背單字')],
      [entry('e1', '2026-12-01', null), entry('e2', '2026-11-30', '2026-11-30T10:00:00Z')],
    );
    expect(day!.rows).toEqual([
      { key: 'log:a', title: '英文', text: '背單字', classId: 'k-英文', unsigned: false },
      { key: 'book:e1', title: '個人聯絡簿', text: '聯絡簿 e1', classId: null, unsigned: true },
    ]);
  });

  it('都沒有 → 空陣列', () => {
    expect(contactBookDays([], [])).toEqual([]);
  });
});
