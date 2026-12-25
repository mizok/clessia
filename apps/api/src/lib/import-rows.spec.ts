import { describe, expect, it } from 'vitest';

import { checkRowsInFile, type ImportRow } from './import-rows';

const row = (over: Partial<ImportRow> = {}): ImportRow => ({
  parentName: '王美華',
  parentPhone: '0912345678',
  studentName: '王小明',
  studentGrade: 'J1',
  studentSchool: '中正國中',
  ...over,
});
const check = (rows: ImportRow[]) => {
  const { duplicateOf, errors } = checkRowsInFile(rows);
  return { dup: [...duplicateOf], errors: errors.map((e) => [e.rowIndex, e.message]) };
};

describe('匯入檔列跟列的比對（#3301）', () => {
  it('同家長同孩子、資料一樣（姓名大小寫、前後空白不算）→ 後面那列是重複', () => {
    expect(check([row(), row({ studentName: ' 王小明 ' }), row()])).toEqual({
      dup: [
        [1, 0],
        [2, 0],
      ],
      errors: [],
    });
  });

  it('同家長兩個孩子、不同家長的同名孩子：都不是重複', () => {
    expect(
      check([row(), row({ studentName: '王小華' }), row({ parentPhone: '0987654321' })]),
    ).toEqual({ dup: [], errors: [] });
  });

  it.each([
    ['年級', { studentGrade: 'J2' }],
    ['學校', { studentSchool: '大安國中' }],
    ['生日（一列有寫、一列空白也算不同）', { studentBirthday: '2012-03-15' }],
    ['性別', { studentGender: 'male' }],
  ])('同一位學生但%s不同 → 兩列都是錯誤列，互指對方', (_name, over) => {
    expect(check([row(), row(over)])).toEqual({
      dup: [],
      errors: [
        [0, '跟第 2 列是同一位學生，但資料不同'],
        [1, '跟第 1 列是同一位學生，但資料不同'],
      ],
    });
  });

  it('電話、Email 串得起來的算同一位家長', () => {
    const email = 'wang@example.com';
    expect(
      check([
        row(),
        row({ parentEmail: email, studentName: '王小華' }),
        row({ parentPhone: undefined, parentEmail: email.toUpperCase() }),
      ]),
    ).toEqual({ dup: [[2, 0]], errors: [] });
  });

  it('把電話和 Email 串起來的那列放最後，前面兩列也要併成同一位（不能只併到其中一列）', () => {
    const parentEmail = 'wang@example.com';
    expect(
      check([row(), row({ parentPhone: undefined, parentEmail }), row({ parentEmail })]),
    ).toEqual({
      dup: [
        [1, 0],
        [2, 0],
      ],
      errors: [],
    });
  });

  it('同電話但家長姓名不同 → 後面那列是錯誤列；帶了序號就用序號說', () => {
    expect(check([row({ rowNumber: 4 }), row({ rowNumber: 9, parentName: '李大華' })])).toEqual({
      dup: [],
      errors: [[1, '電話／Email 跟第 4 列一樣，但家長姓名不同']],
    });
  });
});
