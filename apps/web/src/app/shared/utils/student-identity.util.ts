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

/** 寫「是誰」要的欄位。`school` 先換成簡稱再給（比的時候也用簡稱） */
export interface WhoFields {
  readonly id: string;
  readonly name: string;
  readonly grade: GradeLevel;
  readonly school?: string | null;
  /** 主要家長排第一；只寫、只比第一位 */
  readonly parentNames?: readonly string[] | null;
  /** YYYY-MM-DD */
  readonly birthday?: string | null;
}

const nameKey = (name: string) => name.replace(/[ \t\u3000]/g, '').toLowerCase();
const primaryParent = (s: WhoFields) => s.parentNames?.[0]?.trim() || null;
/** 兩邊都有填、而且不一樣才算分得開；一位有、一位沒有不算（同第 3 張 same-name-students.ts） */
const differs = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a !== b;

/** 這兩位要寫到第幾層才分得開：0 年級學校、1 家長、2 生日、3 編號 */
function layerBetween(a: WhoFields, b: WhoFields): number {
  if (a.grade !== b.grade || differs(a.school?.trim(), b.school?.trim())) return 0;
  if (differs(primaryParent(a), primaryParent(b))) return 1;
  return differs(a.birthday, b.birthday) ? 2 : 3;
}

/**
 * 一起列出來的幾位學生，每位寫「國二 · 景美國中 · 家長 王國峰 · 生日 2012/3/4」（沒填的不寫）；
 * 跟清單裡同名的任何一位到生日都還分不開，再加「編號 3F2A」（撞碼就一起多取幾碼）。
 * 層次與判法跟 #3762 第 3 張的 `sameNameStudents` 同一套；這裡是認人用，有填的層都寫出來。
 */
export function whoTexts(list: readonly WhoFields[]): string[] {
  const groups = new Map<string, WhoFields[]>();
  for (const s of list) groups.set(nameKey(s.name), [...(groups.get(nameKey(s.name)) ?? []), s]);
  const codeLength = new Map<string, number>();
  for (const group of groups.values()) {
    let length = 4;
    // 上限 32 碼＝整個 id：同一位在清單裡出現兩次時，再多取也不會不一樣，不能一直轉下去（reviewer3）
    while (length < 32 && new Set(group.map((s) => studentCode(s.id, length))).size < group.length)
      length += 1;
    codeLength.set(nameKey(group[0].name), length);
  }
  return list.map((s) => {
    const key = nameKey(s.name);
    const needsCode = groups.get(key)!.some((o) => o !== s && layerBetween(s, o) === 3);
    const parent = primaryParent(s);
    return [
      gradeSchoolText(s.grade, s.school),
      parent && `家長 ${parent}`,
      s.birthday && `生日 ${s.birthday.split('-').map(Number).join('/')}`,
      needsCode && `編號 ${studentCode(s.id, codeLength.get(key))}`,
    ]
      .filter(Boolean)
      .join(' · ');
  });
}
