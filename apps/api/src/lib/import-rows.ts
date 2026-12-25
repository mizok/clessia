/**
 * 匯入檔**列跟列之間**的比對（#3301），不碰 DB。預檢（batch-check）與匯入（batch-import）共用，
 * 所以預覽看到的跟真的匯入時擋的是同一套。
 *
 * - 同家長＝電話或 Email 一樣（連得起來的都算：甲列有電話、乙列有電話＋Email、丙列只有 Email → 同一位）。
 * - 同家長、同孩子姓名、資料都一樣 → 重複列，跟第一列同一位學生，不另建、不另開帳單。
 * - 同家長、同孩子姓名、資料不同 → 不知道哪一列才對，**兩列都是錯誤列**，請行政改檔（計畫席 12-25 裁）。
 * - 同電話／Email 但家長姓名不同 → 錯誤列，不把孩子掛到別人名下。
 */
export interface ImportRow {
  /** 畫面上的序號；沒帶就用送來的第幾列 */
  rowNumber?: number;
  parentName: string;
  parentPhone?: string;
  parentEmail?: string;
  studentName?: string;
  studentGrade?: string;
  studentSchool?: string;
  studentBirthday?: string;
  studentGender?: string;
}

export interface ImportRowError {
  rowIndex: number;
  type: 'contact_belongs_to_another_parent' | 'student_data_conflict';
  message: string;
}

export const normalizeName = (name: string) => name.trim().toLowerCase();

export const rowNumberOf = (rows: readonly ImportRow[], i: number) => rows[i]!.rowNumber ?? i + 1;

export const sameStudentData = (a: ImportRow, b: ImportRow) =>
  (['studentGrade', 'studentSchool', 'studentBirthday', 'studentGender'] as const).every(
    (k) => (a[k] ?? '').trim() === (b[k] ?? '').trim(),
  );

export const studentConflictMessage = (otherRowNumber: number) =>
  `跟第 ${otherRowNumber} 列是同一位學生，但資料不同`;

export function checkRowsInFile(rows: readonly ImportRow[]): {
  /** 重複列 → 它重複的那一列（都是 0-based 索引） */
  duplicateOf: Map<number, number>;
  errors: ImportRowError[];
} {
  // 併查集：每列先自成一組，電話或 Email 一樣就併到較前面那組
  const root = rows.map((_, i) => i);
  const find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i]!)));
  const firstByContact = new Map<string, number>();
  rows.forEach((row, i) => {
    for (const contact of [row.parentPhone, row.parentEmail]) {
      const key = contact?.trim().toLowerCase();
      if (!key) continue;
      const seen = firstByContact.get(key);
      if (seen === undefined) {
        firstByContact.set(key, i);
        continue;
      }
      const [a, b] = [find(seen), find(i)];
      root[Math.max(a, b)] = Math.min(a, b);
    }
  });

  const duplicateOf = new Map<number, number>();
  const errors = new Map<number, ImportRowError>();
  const conflict = (i: number, other: number) => {
    if (errors.has(i)) return;
    errors.set(i, {
      rowIndex: i,
      type: 'student_data_conflict',
      message: studentConflictMessage(rowNumberOf(rows, other)),
    });
  };
  const firstOfStudent = new Map<string, number>();
  rows.forEach((row, i) => {
    const parent = find(i);
    if (normalizeName(row.parentName) !== normalizeName(rows[parent]!.parentName)) {
      errors.set(i, {
        rowIndex: i,
        type: 'contact_belongs_to_another_parent',
        message: `電話／Email 跟第 ${rowNumberOf(rows, parent)} 列一樣，但家長姓名不同`,
      });
      return;
    }
    const student = normalizeName(row.studentName ?? '');
    if (!student) return;
    const key = `${parent}|${student}`;
    const first = firstOfStudent.get(key);
    if (first === undefined) {
      firstOfStudent.set(key, i);
    } else if (sameStudentData(rows[first]!, row)) {
      duplicateOf.set(i, first);
    } else {
      conflict(first, i);
      conflict(i, first);
    }
  });
  return { duplicateOf, errors: [...errors.values()].sort((a, b) => a.rowIndex - b.rowIndex) };
}
