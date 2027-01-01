import { describe, expect, it } from 'vitest';

import { gradeSchoolText, studentCode, whoTexts, type WhoFields } from './student-identity.util';

describe('gradeSchoolText（#3762）', () => {
  it('年級 · 學校', () => {
    expect(gradeSchoolText('J2', '景美國中')).toBe('國二 · 景美國中');
  });

  it('學校沒填或只有空白：只寫年級', () => {
    expect(gradeSchoolText('J2', null)).toBe('國二');
    expect(gradeSchoolText('J2', '  ')).toBe('國二');
  });
});

describe('studentCode（#3762）', () => {
  it('去掉連字號取最後 4 碼、大寫', () => {
    expect(studentCode('61000000-0000-0000-0000-00000000ab42')).toBe('AB42');
  });

  it('可以多取幾碼', () => {
    expect(studentCode('61000000-0000-0000-0000-0000000cab42', 6)).toBe('0CAB42');
  });
});

describe('whoTexts：寫到分得開為止（#3762，跟第 3 張同一套）', () => {
  const s = (id: string, more: Partial<WhoFields> = {}): WhoFields => ({
    id: `61000000-0000-0000-0000-00000000${id}`,
    name: '周子芸',
    grade: 'J2',
    school: '景美國中',
    ...more,
  });

  it('有填的層都寫：年級學校、主要家長、生日（2012/3/4）', () => {
    expect(
      whoTexts([s('0001', { parentNames: ['王國峰', '林美'], birthday: '2012-03-04' })]),
    ).toEqual(['國二 · 景美國中 · 家長 王國峰 · 生日 2012/3/4']);
  });

  it('同校同年級、都沒家長沒生日：兩行不一樣（加編號）', () => {
    const [a, b] = whoTexts([s('00a1'), s('00b2')]);
    expect(a).toBe('國二 · 景美國中 · 編號 00A1');
    expect(b).toBe('國二 · 景美國中 · 編號 00B2');
  });

  it('一位有家長、一位沒有不算分開，還是加編號；兩位家長不同就不用', () => {
    expect(whoTexts([s('00a1', { parentNames: ['王國峰'] }), s('00b2')])).toEqual([
      '國二 · 景美國中 · 家長 王國峰 · 編號 00A1',
      '國二 · 景美國中 · 編號 00B2',
    ]);
    expect(
      whoTexts([s('00a1', { parentNames: ['王國峰'] }), s('00b2', { parentNames: ['吳志偉'] })]),
    ).toEqual(['國二 · 景美國中 · 家長 王國峰', '國二 · 景美國中 · 家長 吳志偉']);
  });

  it('不同名的不比；名字去空白、不分大小寫算同名', () => {
    expect(whoTexts([s('00a1'), s('00b2', { name: '陳品睿' })])).toEqual([
      '國二 · 景美國中',
      '國二 · 景美國中',
    ]);
    expect(whoTexts([s('00a1', { name: 'Amy Lin' }), s('00b2', { name: 'amylin' })])[0]).toContain(
      '編號',
    );
  });

  it('同一位在清單裡出現兩次：不會卡住，取到整個編號就停（reviewer3）', () => {
    const [a, b] = whoTexts([s('00a1'), s('00a1')]);
    expect(a).toBe(b);
    expect(a).toBe('國二 · 景美國中 · 編號 61000000000000000000000000000' + '0A1');
  });

  it('年級不同就分得開；末 4 碼撞了一起多取', () => {
    expect(whoTexts([s('00a1'), s('00b2', { grade: 'J3' })])).toEqual([
      '國二 · 景美國中',
      '國三 · 景美國中',
    ]);
    const [a, b] = whoTexts([
      s('1234'),
      { ...s('0000'), id: '61000000-0000-0000-0000-000000021234' },
    ]);
    expect(a).toBe('國二 · 景美國中 · 編號 01234');
    expect(b).toBe('國二 · 景美國中 · 編號 21234');
  });
});
