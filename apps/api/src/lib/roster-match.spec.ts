import { describe, expect, it } from 'vitest';

import { matchRoster, type RosterCandidate, type RosterItem } from './roster-match';

const S = 'school-jingmei';
const who = (id: string, over: Partial<RosterCandidate> = {}): RosterCandidate => ({
  id,
  name: '周子芸',
  grade: 'J2',
  schoolId: S,
  school: '景美國中',
  birthday: null,
  parentNames: [],
  isActive: true,
  inScope: true,
  enrolled: false,
  ...over,
});
const row = (over: Partial<RosterItem> = {}): RosterItem => ({
  name: '周子芸',
  schoolId: S,
  grade: null,
  ...over,
});

describe('matchRoster：系統不能自己認人（#3762 第 1 張）', () => {
  it('同名同校只有一位、沒疑問：配上，並帶出是誰（給畫面寫年級、家長、生日）', () => {
    const [r] = matchRoster([row()], [who('a', { parentNames: ['王淑娟'] })]);
    expect(r).toEqual({
      status: 'matched',
      student: expect.objectContaining({ id: 'a', grade: 'J2', parentNames: ['王淑娟'] }),
    });
    expect(JSON.stringify(r)).not.toContain('inScope');
  });

  it('姓名中間有空白、全形空白、英文大小寫不同：算同名', () => {
    expect(matchRoster([row({ name: '周 子\u3000芸' })], [who('a')])[0]!.status).toBe('matched');
    expect(
      matchRoster([row({ name: 'amy lin' })], [who('a', { name: 'Amy Lin' })])[0]!.status,
    ).toBe('matched');
  });

  it('一位已在班、另一位同名同校：不自動配，兩位都列出來（已在班的也能選）', () => {
    const [r] = matchRoster([row()], [who('a', { enrolled: true }), who('b')]);
    expect(r).toEqual({
      status: 'ambiguous',
      candidates: [
        expect.objectContaining({ id: 'a', enrolled: true }),
        expect.objectContaining({ id: 'b', enrolled: false }),
      ],
      reasons: ['same_name'],
      elsewhere: false,
    });
  });

  it('同名同校的另一位已停用：也要逐列選，停用的照列', () => {
    const [r] = matchRoster([row()], [who('a'), who('b', { isActive: false })]);
    expect(r).toMatchObject({ status: 'ambiguous', reasons: ['same_name', 'inactive'] });
  });

  it('只有一位、而且停用：逐列選（畫面上不能選他，要先恢復）', () => {
    const [r] = matchRoster([row()], [who('a', { isActive: false })]);
    expect(r).toMatchObject({ status: 'ambiguous', reasons: ['inactive'] });
  });

  it('檔案裡同名同校兩列：兩列都逐列選，不會配到同一位', () => {
    const rs = matchRoster([row(), row({ name: '周子芸 ' })], [who('a')]);
    expect(rs.map((r) => r.status)).toEqual(['ambiguous', 'ambiguous']);
    expect(rs[0]).toMatchObject({ reasons: ['duplicate_rows'] });
  });

  it('範圍內一位、別的分校也有同名同校：逐列選，寫別的分校有，但不給那位是誰', () => {
    const [r] = matchRoster([row()], [who('a'), who('other-campus', { inScope: false })]);
    expect(r).toMatchObject({ status: 'ambiguous', reasons: ['same_name'], elsewhere: true });
    expect(JSON.stringify(r)).not.toContain('other-campus');
    expect(r).toMatchObject({ candidates: [expect.objectContaining({ id: 'a' })] });
    expect((r as { candidates: readonly unknown[] }).candidates).toHaveLength(1);
  });

  it('同名同校的只在別的分校：out_of_scope，只有狀態', () => {
    expect(matchRoster([row()], [who('x', { inScope: false })])).toEqual([
      { status: 'out_of_scope' },
    ]);
  });

  it('年級只提示：寫了跟那位不同 → 逐列選；寫了一樣 → 照常配', () => {
    expect(matchRoster([row({ grade: 'J1' })], [who('a')])[0]).toMatchObject({
      status: 'ambiguous',
      reasons: ['grade_mismatch'],
    });
    expect(matchRoster([row({ grade: 'J2' })], [who('a')])[0]!.status).toBe('matched');
  });

  it('只有一位、已在班、沒疑問：already_enrolled', () => {
    expect(matchRoster([row()], [who('a', { enrolled: true })])[0]).toMatchObject({
      status: 'already_enrolled',
      student: expect.objectContaining({ id: 'a' }),
    });
  });

  it('學校對不到、或查無此人：not_found', () => {
    expect(matchRoster([row({ schoolId: null })], [who('a')])).toEqual([{ status: 'not_found' }]);
    expect(matchRoster([row({ name: '別人' })], [who('a')])).toEqual([{ status: 'not_found' }]);
  });

  it('同名不同校：各配各的', () => {
    const rs = matchRoster(
      [row(), row({ schoolId: 'school-shijian' })],
      [who('a'), who('b', { schoolId: 'school-shijian', school: '實踐國中' })],
    );
    expect(rs).toEqual([
      expect.objectContaining({ status: 'matched', student: expect.objectContaining({ id: 'a' }) }),
      expect.objectContaining({ status: 'matched', student: expect.objectContaining({ id: 'b' }) }),
    ]);
  });
});
