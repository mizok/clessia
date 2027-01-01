import { describe, expect, it } from 'vitest';

import { gradeSchoolText, studentCode } from './student-identity.util';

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
