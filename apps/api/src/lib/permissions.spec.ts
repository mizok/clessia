import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ADVANCED_PERMISSIONS, BASIC_PERMISSIONS } from './permissions';

describe('普通與高級兩組權限（#3705）', () => {
  it('普通只有日常操作；高級多六大塊與發公告，不含指定管理員、看全部分校', () => {
    expect(BASIC_PERMISSIONS).toEqual(['basic_operations']);
    expect(ADVANCED_PERMISSIONS).toEqual([
      'basic_operations',
      'manage_courses',
      'manage_students',
      'manage_finance',
      'manage_staff',
      'manage_org_settings',
      'view_reports',
      'send_announcements',
    ]);
  });

  // SQL 讀不到 TS，只能抄；抄的要有人比（c11）
  it('seed-demo 的標準普通、高級各一位跟這兩組一致（高級另有看全部分校）', () => {
    const sql = readFileSync(
      fileURLToPath(new URL('../../../../supabase/seed-demo.sql', import.meta.url)),
      'utf8',
    );
    const of = (user: string) =>
      JSON.parse(
        sql.match(new RegExp(`'40000000-0000-0000-0000-00000000000${user}', '(\\[.*\\])'`))![1]!,
      );
    expect(of('8')).toEqual([...BASIC_PERMISSIONS]);
    expect(of('9')).toEqual([...ADVANCED_PERMISSIONS, 'all_campuses']);
  });
});
