/**
 * 排課的時間判斷：老師或學生在某個時段有沒有課、為什麼不能來（#3472 安排補課、#3556 代課）。
 *
 * **前後端共用同一份**：前端在對話框裡換時間時即時算（定稿第 5、6 點：換時間馬上重算、
 * 這次一起排的幾堂互相算），後端存檔時拿同一套重驗。抄兩份就會分岔——畫面說可以、存檔說不行。
 *
 * 只有純函式，資料由 `GET /api/sessions/teacher-availability` 給（`apps/api/src/lib/teacher-eligibility.ts`）。
 * 字一律寫「沒課」、不寫「有空」：系統不知道老師的上班時間（定稿第 9 點）。
 */

/** 'HH:mm'（或 'HH:mm:ss'）起訖 */
export interface TimeWindow {
  readonly start: string;
  readonly end: string;
}

/** 某人那天的一段課。看不到的分校 `className`、`sessionId` 是 null（不露班名） */
export interface BusyEntry extends TimeWindow {
  readonly campusId: string;
  readonly campusName: string;
  readonly className: string | null;
  readonly sessionId: string | null;
}

export interface TeacherFacts {
  readonly id: string;
  readonly name: string;
  readonly status: 'active' | 'inactive' | 'archived';
  /** 有 teacher 角色 */
  readonly isTeacher: boolean;
  readonly campusIds: readonly string[];
  readonly subjectIds: readonly string[];
}

/** 要排的那堂：在哪個分校、什麼科目、原本是誰教 */
export interface SlotTarget {
  readonly campusId: string;
  readonly subjectId: string;
  readonly subjectName: string;
  readonly originalTeacherId: string | null;
}

export const toMinutes = (t: string): number => {
  const [h, m] = t.split(':').map(Number);
  return h! * 60 + m!;
};

export const addMinutes = (t: string, minutes: number): string => {
  const x = toMinutes(t) + minutes;
  return `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
};

/** 頭尾相接不算撞（19:00 下課、19:00 上課可以） */
export const overlaps = (a: TimeWindow, b: TimeWindow): boolean =>
  toMinutes(a.start) < toMinutes(b.end) && toMinutes(b.start) < toMinutes(a.end);

const hhmm = (t: string) => t.slice(0, 5);

/** 這段課怎麼說：同分校看得到班名「19:00 有高一英文 B 班」；別的分校「19:00 在新店校有課」；看不到班名「19:00 有課」 */
export function busyText(entry: BusyEntry, homeCampusId: string): string {
  const at = hhmm(entry.start);
  if (entry.campusId !== homeCampusId) return `${at} 在${entry.campusName}有課`;
  return entry.className ? `${at} 有${entry.className}` : `${at} 有課`;
}

/** 第一段跟這個時段撞的課 */
export const firstClash = (busy: readonly BusyEntry[], w: TimeWindow): BusyEntry | null =>
  busy.find((b) => overlaps(w, b)) ?? null;

/**
 * 不看時間的原因：原本的老師只看在不在職；換成別人才驗全套（定稿補充）。
 * 原因要指路——「不符合資格」是死結，使用者要知道去人員管理改哪一欄（同 `checkTeacherEligibility`）。
 */
export function staticReason(t: TeacherFacts, target: SlotTarget): string | null {
  if (t.status !== 'active') return `${t.name}已停用`;
  if (t.id === target.originalTeacherId) return null;
  if (!t.isTeacher) return '不是任課老師，請到人員管理加';
  if (!t.subjectIds.includes(target.subjectId))
    return `沒有設定${target.subjectName}，請到人員管理加`;
  if (!t.campusIds.includes(target.campusId)) return '沒有設定這間分校，請到人員管理加';
  return null;
}

/** 前後堂在別的分校、中間不到 60 分鐘：可以選，只提醒（「17:30 才在新店校下課」） */
export function nearNote(
  busy: readonly BusyEntry[],
  w: TimeWindow,
  homeCampusId: string,
): string | null {
  for (const b of busy) {
    if (b.campusId === homeCampusId || overlaps(w, b)) continue;
    const before = toMinutes(w.start) - toMinutes(b.end);
    if (before >= 0 && before < 60) return `${hhmm(b.end)} 才在${b.campusName}下課`;
    const after = toMinutes(b.start) - toMinutes(w.end);
    if (after >= 0 && after < 60) return `${hhmm(b.start)} 要到${b.campusName}上課`;
  }
  return null;
}

export interface Availability {
  /** 能不能選 */
  readonly ok: boolean;
  /** 不能選的原因（ok 時是 null） */
  readonly reason: string | null;
  /** 可以選但要提醒的（前後堂在別校） */
  readonly near: string | null;
}

/**
 * 這位老師在這個時段能不能來教這堂。`busy` 是他那天的課（已產生的課堂、固定課表還沒產生的、
 * 這次一起排的其他堂都要放進來；被排的那堂自己不要放）。
 */
export function availability(
  t: TeacherFacts,
  target: SlotTarget,
  w: TimeWindow,
  busy: readonly BusyEntry[],
): Availability {
  const r = staticReason(t, target);
  if (r) return { ok: false, reason: r, near: null };
  const clash = firstClash(busy, w);
  if (clash) return { ok: false, reason: busyText(clash, target.campusId), near: null };
  return { ok: true, reason: null, near: nearNote(busy, w, target.campusId) };
}
