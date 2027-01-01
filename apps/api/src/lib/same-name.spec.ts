import { describe, expect, it } from 'vitest';

import { STUDENT_NAME_KEY_SQL, studentNameKey } from './same-name';

describe('studentNameKey：比同名時去掉所有空白（#3762）', () => {
  it('半形、全形空白、Tab，中間與頭尾都拿掉', () => {
    expect(studentNameKey(' 王 小明')).toBe('王小明');
    expect(studentNameKey('王\u3000小明\u3000')).toBe('王小明');
    expect(studentNameKey('王\t小明')).toBe('王小明');
  });

  it('其他字不動（英文大小寫照舊）', () => {
    expect(studentNameKey('Amy Lin')).toBe('AmyLin');
  });

  it('SQL 版拿掉同一組字', () => {
    expect(STUDENT_NAME_KEY_SQL('s.name')).toBe("translate(s.name, E' \\t\\u3000', '')");
  });
});
