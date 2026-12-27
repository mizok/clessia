import { describe, expect, it } from 'vitest';

import { classEndingNotifications, isEndingSoon, type EndingCandidate } from './class-ending';
import type { Recipient } from './staff-digests';

describe('isEndingSoon（#3362：結束日在今天～今天＋14 天）', () => {
  const today = '2026-12-25';
  it.each([
    ['2026-12-25', true], // 結束當天還算
    ['2027-01-08', true], // 第 14 天
    ['2027-01-09', false], // 第 15 天
    ['2026-12-24', false], // 已結束
  ])('%s → %s', (end, expected) => {
    expect(isEndingSoon(end, today)).toBe(expected);
  });
  it('沒有結束日不算', () => {
    expect(isEndingSoon(null, today)).toBe(false);
  });
});

describe('classEndingNotifications（#3362：收件人＝manage_courses＋分校範圍）', () => {
  const candidate: EndingCandidate = {
    class_id: 'k1',
    org_id: 'o1',
    course_id: 'co1',
    campus_id: 'c1',
    name: 'A 班',
    end_date: '2027-01-08',
    students: 3,
  };
  const admin = (
    user_id: string,
    permissions: string[],
    campus_ids: string[] = [],
    org_id = 'o1',
  ) => ({ org_id, user_id, roles: ['admin'], permissions, campus_ids }) satisfies Recipient;

  it('有 manage_courses、範圍包含班的分校（或全分校、*）才收；別 org、別分校、沒權限的不收', () => {
    const rows = classEndingNotifications(
      [candidate],
      [
        admin('owner', ['*']),
        admin('c1', ['manage_courses'], ['c1']),
        admin('c2', ['manage_courses'], ['c2']),
        admin('all', ['manage_courses', 'all_campuses']),
        admin('noPerm', ['manage_students'], ['c1']),
        admin('otherOrg', ['*'], [], 'o2'),
      ],
    );
    expect(rows.map((r) => r.user_id).sort()).toEqual(['all', 'c1', 'owner']);
  });

  it('內容：班名＋M/D 結束、在班人數、連到班級頁；去重鍵帶班與結束日', () => {
    const [row] = classEndingNotifications([candidate], [admin('owner', ['*'])]);
    expect(row).toEqual({
      org_id: 'o1',
      user_id: 'owner',
      dedupe_key: 'class_ending:k1:2027-01-08',
      payload: {
        title: 'A 班 1/8 結束',
        body: '還有 3 位在班。要延長結束日或通知家長，到班級頁處理',
        url: '/admin/courses/co1/classes/k1',
      },
    });
  });
});
