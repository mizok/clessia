import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import {
  dateRange,
  effectiveFromSuffix,
  mergeSlots,
  shortDate,
} from '@shared/utils/schedule-effective.util';

/**
 * 公開試聽／報名表單的純邏輯（#1665 PR-4，設計稿 `specs/public/application-forms-a6.md` §1）。
 * 驗證規則與文案照 A6（`pub-trial.html`、`pub-enrollment.html` 的 check()），跟 API 同一套
 * （`apps/api/src/routes/public/application-common.ts`）—— 前端擋住的，API 也會擋。
 */

export type FormKind = 'trial' | 'enrollment';
export type Relation = 'father' | 'mother' | 'other';

export const RELATION_OPTIONS: ReadonlyArray<{ value: Relation; label: string }> = [
  { value: 'father', label: '父親' },
  { value: 'mother', label: '母親' },
  { value: 'other', label: '其他' },
];

export interface FormValues {
  parentName: string;
  email: string;
  phone: string;
  relation: Relation | '';
  studentName: string;
  grade: GradeLevel | '';
  school: string;
  /** 選的班（classId）；試聽也選班不選課程（擁有者 12-08） */
  targets: string[];
  preferredTimes: string;
  startDate: string;
  note: string;
  consent: boolean;
  /** honeypot：真人看不到。有值時 API 回假成功、不寫 */
  website: string;
}

export const emptyValues = (): FormValues => ({
  parentName: '',
  email: '',
  phone: '',
  relation: '',
  studentName: '',
  grade: '',
  school: '',
  targets: [],
  preferredTimes: '',
  startDate: '',
  note: '',
  consent: false,
  website: '',
});

export type FieldKey =
  | 'parentName'
  | 'email'
  | 'phone'
  | 'relation'
  | 'studentName'
  | 'grade'
  | 'school'
  | 'targets'
  | 'startDate'
  | 'consent';
export type FieldErrors = Partial<Record<FieldKey, string>>;

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * 電話正規化，**跟 API 同一套**（`apps/api/src/routes/public/application-common.ts` 的 normalizePhone，擁有者 12-08）：
 * 09 手機、0X 市話（含區碼）、`+` 國際號碼；分機不收。回 null＝格式不對
 */
export function normalizePhone(raw: string): string | null {
  let v = raw.replace(/[\s\-()]/g, '');
  if (v.startsWith('+886')) v = '0' + v.slice(4).replace(/^0/, '');
  if (/^09\d{8}$/.test(v) || /^0[2-8]\d{7,8}$/.test(v) || /^\+[1-9]\d{6,14}$/.test(v)) return v;
  return null;
}

/** 所選班裡最早結束的那班（期望開始日的上限）；都沒設結束日回 null */
export function firstEnding(
  classes: PublicCatalogClass[],
  ids: string[],
): { name: string; endDate: string } | null {
  const ending = classes
    .filter((c) => ids.includes(c.classId) && c.endDate)
    .sort((a, b) => a.endDate!.localeCompare(b.endDate!))[0];
  return ending ? { name: ending.className, endDate: ending.endDate! } : null;
}

/**
 * 鍵的順序就是「還沒填好：…」的順序，也是捲過去的第一個欄位（照 A6 check()）。
 * `ending`：所選班裡最早結束的那班 —— 期望開始日不能晚於它（同 API 的 INVALID_START_DATE）
 */
export function validate(
  kind: FormKind,
  v: FormValues,
  today: string,
  ending: { name: string; endDate: string } | null = null,
): FieldErrors {
  const e: FieldErrors = {};
  const email = v.email.trim();
  const phone = v.phone.trim();
  if (!v.parentName.trim()) e.parentName = '還沒填家長姓名';
  if (!email && !phone) e.email = e.phone = 'Email 和電話至少填一個';
  if (email && !EMAIL.test(email)) e.email = 'Email 格式不對，例：name@example.com';
  if (phone && !normalizePhone(phone)) {
    e.phone = '電話格式不對：手機、市話（含區碼）或 + 開頭的國際號碼，不用填分機';
  }
  if (!v.relation) e.relation = '還沒選與學生的關係';
  if (!v.studentName.trim()) e.studentName = '還沒填學生姓名';
  if (!v.grade) e.grade = '還沒選年級';
  if (!v.school.trim()) e.school = '還沒填就讀學校';
  if (!v.targets.length) {
    e.targets = kind === 'trial' ? '至少選一個想試聽的班' : '至少選一個開課班';
  }
  if (kind === 'enrollment' && v.startDate && v.startDate < today) {
    e.startDate = '開始日期不能早於今天';
  } else if (kind === 'enrollment' && v.startDate && ending && v.startDate > ending.endDate) {
    e.startDate = `「${ending.name}」${shortDate(ending.endDate)} 就結束了，期望開始日請選在這之前`;
  }
  if (!v.consent) e.consent = '要先同意個資使用聲明，補習班才能聯絡你';
  return e;
}

const LABELS: Record<FieldKey, string> = {
  parentName: '家長姓名',
  email: 'Email 或電話',
  phone: 'Email 或電話',
  relation: '與學生的關係',
  studentName: '學生姓名',
  grade: '年級',
  school: '就讀學校',
  targets: '班',
  startDate: '開始日期',
  consent: '同意聲明',
};

/** 按鈕旁那句「還沒填好：…」；沒有錯回空字串 */
export function missingSummary(kind: FormKind, errors: FieldErrors): string {
  const labels = (Object.keys(errors) as FieldKey[]).map((k) =>
    k === 'targets' && kind === 'enrollment' ? '開課班' : LABELS[k],
  );
  return labels.length ? `還沒填好：${[...new Set(labels)].join('、')}` : '';
}

export function toPayload(kind: FormKind, v: FormValues, captchaToken: string | null) {
  const optional = (s: string) => s.trim() || undefined;
  const base = {
    parent: {
      name: v.parentName.trim(),
      email: optional(v.email),
      phone: v.phone.trim() ? (normalizePhone(v.phone.trim()) ?? v.phone.trim()) : undefined,
      relation: v.relation,
    },
    student: { name: v.studentName.trim(), grade: v.grade, school: v.school.trim() },
    note: optional(v.note),
    consent: true as const,
    website: optional(v.website),
    captchaToken: captchaToken ?? undefined,
  };
  return kind === 'trial'
    ? { ...base, classIds: v.targets, preferredTimes: optional(v.preferredTimes) }
    : { ...base, classIds: v.targets, preferredStartDate: optional(v.startDate) };
}

/** 429 的 `Retry-After`（秒）換成分鐘、無條件進位；讀不到回 null（文案改寫「請稍後再試」） */
export function retryMinutes(header: string | null): number | null {
  const seconds = Number(header);
  return header && Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : null;
}

// ─── 目錄 → 畫面上的選項 ───

export interface PublicCatalogClass {
  classId: string;
  className: string;
  gradeLevels: string[];
  courseId: string | null;
  courseName: string | null;
  subject: string | null;
  campusName: string | null;
  /** 班的起訖日（擁有者 12-08）；沒設 → null */
  startDate: string | null;
  endDate: string | null;
  /** 開放試聽；試聽頁只列 true 的班 */
  trialOpen: boolean;
  slots: Array<{
    weekday: number;
    startTime: string;
    endTime: string;
    /** 還沒生效的未來時段＝哪天起；已生效＝null（#1100 #22） */
    effectiveFrom?: string | null;
  }>;
  remainingSeats: number;
  fee: {
    amount: number;
    billingMode: 'monthly' | 'period' | 'session_pack';
    /** 堂數包幾堂（#2945）；其他模式 null */
    sessionCount: number | null;
  } | null;
  /** 只有暱稱；沒設暱稱的老師不在這裡（#1665 Q6） */
  teacherNicknames: string[];
}

export interface CampusContact {
  name: string;
  phone: string | null;
  address: string | null;
  /** 營業時間（櫃台時間，#2677）；null = 沒填 */
  businessHours: string | null;
}

export interface PublicCatalog {
  data: PublicCatalogClass[];
  campuses: CampusContact[];
}

const WEEKDAY = ['', '一', '二', '三', '四', '五', '六', '日'];
export const gradeLabel = (g: string) => GRADE_LEVEL_LABELS[g as GradeLevel] ?? g;
type Slot = PublicCatalogClass['slots'][number];
const slotStart = (s: Slot) => `週${WEEKDAY[s.weekday]} ${s.startTime}`;
const slotRange = (s: Slot) =>
  `${slotStart(s)}–${s.endTime}${effectiveFromSuffix(s.effectiveFrom)}`;

export function feeLabel(fee: PublicCatalogClass['fee']): string | null {
  if (!fee) return null;
  const amount = `${fee.amount.toLocaleString('zh-TW')} 元`;
  // 堂數包寫幾堂（#2945：範本帶堂數）
  if (fee.billingMode === 'session_pack') return `${amount}／${fee.sessionCount} 堂`;
  return `${amount}／${{ monthly: '月', period: '期' }[fee.billingMode]}`;
}

export interface ClassOption {
  id: string;
  name: string;
  gradeLevels: string[];
  fee: string | null;
  /** 「週三 18:30–20:30 · 信義校 · 大文老師」（分校只在多分校時、老師只在有暱稱時） */
  detail: string;
  /** 班的起訖「9/1–1/31」；沒設是空字串 */
  dates: string;
  full: boolean;
  seats: number;
  /** 結果畫面用：「週三 18:30」 */
  start: string;
}

export interface Group<T> {
  subject: string;
  options: T[];
}

function bySubject<T>(items: Array<{ subject: string | null; option: T }>): Group<T>[] {
  const groups: Group<T>[] = [];
  for (const { subject, option } of items) {
    const name = subject ?? '其他';
    let group = groups.find((g) => g.subject === name);
    if (!group) groups.push((group = { subject: name, options: [] }));
    group.options.push(option);
  }
  return groups;
}

const multiCampus = (classes: PublicCatalogClass[]) =>
  new Set(classes.map((c) => c.campusName).filter(Boolean)).size > 1;

const GRADE_ORDER = Object.keys(GRADE_LEVEL_LABELS);
/** 班的年級排序鍵：最低的那個年級；沒標年級的排最後 */
const gradeRank = (levels: readonly string[]) =>
  Math.min(...levels.map((g) => GRADE_ORDER.indexOf(g)).filter((i) => i >= 0), GRADE_ORDER.length);

/**
 * 每個開課班一列、依科目分組。試聽只列開放試聽的班（擁有者 12-08：試聽選班不選課程）。
 * 科目內照年級排（小→高），同年級照班名（#2924 U3：原本是「國一、國三 A、國三 B、國二、國小六」）。
 */
export function classGroups(kind: FormKind, all: PublicCatalogClass[]): Group<ClassOption>[] {
  const classes = (kind === 'trial' ? all.filter((c) => c.trialOpen) : all)
    .map((c) => ({ c, rank: gradeRank(c.gradeLevels) }))
    .sort((a, b) => a.rank - b.rank || a.c.className.localeCompare(b.c.className, 'zh-Hant'))
    .map(({ c }) => c);
  const showCampus = multiCampus(classes);
  return bySubject(
    classes.map((c) => ({
      subject: c.subject,
      option: {
        id: c.classId,
        name: c.className,
        gradeLevels: c.gradeLevels,
        fee: feeLabel(c.fee),
        dates: dateRange(c.startDate, c.endDate),
        detail: [
          mergeSlots(c.slots).map(slotRange).join('、'),
          showCampus ? c.campusName : '',
          c.teacherNicknames.join('、'),
        ]
          .filter(Boolean)
          .join(' · '),
        full: c.remainingSeats <= 0,
        seats: c.remainingSeats,
        start: mergeSlots(c.slots).map(slotStart).join('、'),
      },
    })),
  );
}

/**
 * 選了年級之後只列適合那個年級的班（#2924 U3）；已勾的班照樣列（不然勾了看不到）。
 * 一個都不適合就全列（不給一張空清單）。回傳藏起來幾班，給「看其他年級的班」那顆鈕用。
 */
export function gradeFiltered(
  groups: Group<ClassOption>[],
  grade: string | null | undefined,
  checked: readonly string[],
): { groups: Group<ClassOption>[]; hidden: number } {
  if (!grade) return { groups, hidden: 0 };
  const keep = (o: ClassOption) => o.gradeLevels.includes(grade) || checked.includes(o.id);
  if (!groups.some((g) => g.options.some((o) => o.gradeLevels.includes(grade)))) {
    return { groups, hidden: 0 };
  }
  const shown = groups
    .map((g) => ({ ...g, options: g.options.filter(keep) }))
    .filter((g) => g.options.length > 0);
  const total = groups.reduce((n, g) => n + g.options.length, 0);
  return { groups: shown, hidden: total - shown.reduce((n, g) => n + g.options.length, 0) };
}
