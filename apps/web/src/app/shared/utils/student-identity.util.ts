import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';

/**
 * 認人用的「國二 · 景美國中」（#3762）。後端一律回年級代碼（J2），中文在這裡轉。
 * 學校沒填只寫「國二」，不寫空括號或多餘的點。
 */
export function gradeSchoolText(grade: GradeLevel, schoolName: string | null | undefined): string {
  return [GRADE_LEVEL_LABELS[grade] ?? grade, schoolName?.trim()].filter(Boolean).join(' · ');
}

/** 學生編號：id 去掉連字號後的最後 `length` 碼、大寫（同名到最後一層才用） */
export const studentCode = (id: string, length = 4): string =>
  id.replace(/-/g, '').slice(-length).toUpperCase();
