import { describe, expect, it } from 'vitest';

import { trialStudentsOfSession } from './trial-roster';

/** 只回固定列的替身：DB 條件由 `trial-display.contract.ts` 對真 DB 驗，這裡只驗回來之後的去重 */
function fake(rows: unknown[]) {
  const q: Record<string, unknown> = {
    then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(ok),
  };
  for (const m of ['select', 'eq', 'in']) q[m] = () => q;
  return { from: () => q } as never;
}

const row = (studentId: string, grade: string) => ({
  trial_requests: { student_id: studentId, students: { name: '試聽生', grade, schools: null } },
});

describe('trialStudentsOfSession', () => {
  // 審核席 #2882 D6：同一位學生兩張申請掛同一堂（例如完成的那張和新排的那張）→ 名單只一列，取先到的那列
  it('同一位學生兩張申請掛同一堂：只一列，取先到的那列', async () => {
    const { data, error } = await trialStudentsOfSession(
      fake([row('stu-1', 'J1'), row('stu-2', 'J2'), row('stu-1', 'J3')]),
      'org-1',
      'sess-1',
    );
    expect(error).toBeNull();
    expect(data.map((s) => [s.studentId, s.grade])).toEqual([
      ['stu-1', 'J1'],
      ['stu-2', 'J2'],
    ]);
  });
});
