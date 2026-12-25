import { addDaysToDateString } from '@core/system-clock.service';
import type { ParentCatalogClass } from '@core/parent-applications.service';
import type { ParentInvoiceListResponse } from '@core/parent-billing.service';
import type { ParentScoreRecord } from '@core/parent-grades.service';
import type {
  ParentClassLog,
  ParentContactBookEntry,
  ParentSession,
} from '@core/parent-sessions.service';
import { arrivalText } from '../attendance/attendance.util';
import type { ChildDue, TodayArrival } from '@core/family-due.service';
import { isFailingScore, PASSING_RATIO } from '@shared/utils/score-threshold.util';
import { sessionPhase, sortSessions } from '../schedule/schedule.util';
import { effectiveFromSuffix } from '@shared/utils/schedule-effective.util';
import {
  daysBetween,
  dayLabel,
  dueState,
  isSoon,
  monthDay,
  overdueLabel,
  siblingBill as sharedSiblingBill,
  soonLabel,
  weekdayChar,
} from '../../shared/pay-due.util';

// 日期小工具搬到 shared/pay-due.util（繳費頁重做 Q7），這裡轉出去，呼叫端不用改
export { daysBetween, dayLabel, monthDay, weekdayChar };

/**
 * 家長首頁的狀態判斷（規格 `kb/wiki/specs/parent/dashboard.md` ③）。全部是純函式：
 * 輸入課表、到班紀錄、帳單 meta、現在 → 輸出畫面上的字。「今天」是台北日期、「現在」是台北的分鐘數，
 * 都由呼叫端從 `SystemClockService` 算好傳進來 —— 這裡不碰 `new Date()`。
 */

/** A6 `.tag` 的五種（色相只編碼嚴重度） */
export type TagTone = 'quiet' | 'warn' | 'error' | 'ok' | 'live';

export interface Tag {
  readonly tone: TagTone;
  readonly label: string;
}

const hm = (t: string | null) => t?.slice(0, 5) ?? '';
const toMin = (t: string | null) => (t ? +t.slice(0, 2) * 60 + +t.slice(3, 5) : null);

// ── A 色面：今天的結論 ────────────────────────────────────────────────────────

/** 副行尾巴的「打給分校」：`{lead}{campus} {phone}`，phone 畫成 tel 連結 */
export interface Call {
  readonly lead: string;
  readonly campus: string;
  readonly phone: string;
}

export interface TodayStatus {
  /** h1 第二行；null＝只寫名字（讀不到、還在讀） */
  readonly title: string | null;
  readonly sub: string;
  readonly call: Call | null;
}

const callOf = (lead: string, s: ParentSession | undefined): Call | null =>
  s?.campusPhone ? { lead, campus: s.campusName ?? '', phone: s.campusPhone } : null;

/** 今天的堂分成：停課以外的、其中沒請假的（要上的課）、請假的 */
function splitToday(todays: readonly ParentSession[], today: string, nowMin: number) {
  // 停課判準沿用課表頁的 sessionPhase（計畫席 12-03；#2749 起以最後一筆停課／恢復為準）
  const live = todays.filter((s) => sessionPhase(s, today, nowMin) !== 'off');
  const attending = live.filter((s) => s.attendance?.status !== 'on_leave');
  const onLeave = live.filter((s) => s.attendance?.status === 'on_leave');
  return { live, attending, onLeave };
}

/** 那堂：現在正在上的，沒有就是最近一堂已經開始的；都還沒開始 → 第一堂 */
function currentOf(attending: readonly ParentSession[], nowMin: number): ParentSession {
  const started = attending.filter((s) => (toMin(s.startTime) ?? 0) <= nowMin);
  return started.at(-1) ?? attending[0];
}

const endOf = (attending: readonly ParentSession[]) =>
  attending
    .map((s) => hm(s.endTime))
    .sort()
    .at(-1) ?? '';

/**
 * ③A：h1 第二行與副行。
 * @param sessions 今天起兩週的課（`/api/me/sessions`）；`null`＝讀不到
 * @param arrival 今天的到班紀錄（`/api/me/attendance/checkins`）；`null`＝讀不到
 */
export function todayStatus(args: {
  sessions: readonly ParentSession[] | null;
  arrival: TodayArrival | null;
  notEnrolled: boolean;
  today: string;
  nowMin: number;
}): TodayStatus {
  const { sessions, arrival, today, nowMin } = args;
  if (!sessions) return { title: null, sub: '今天的課沒有讀到。', call: null }; // A10
  if (args.notEnrolled) return { title: '目前沒有報名的課。', sub: '', call: null }; // A9

  const sorted = sortSessions(sessions);
  const todays = sorted.filter((s) => s.date === today);
  const nowHm = `${String(Math.floor(nowMin / 60)).padStart(2, '0')}:${String(nowMin % 60).padStart(2, '0')}`;
  const next = sorted.find(
    (s) =>
      (s.date > today || (s.date === today && hm(s.startTime) > nowHm)) &&
      sessionPhase(s, today, nowMin) !== 'off',
  );
  const nextText = next ? `下一堂 ${dayLabel(next.date)}${hm(next.startTime)}` : '';

  if (todays.length === 0) {
    // A6／A6'：今天沒有堂；有一堂是從今天改走的就說改到哪
    const moved = sorted.find(
      (s) =>
        s.date !== today &&
        s.changes.some((c) => c.changeType === 'reschedule' && c.originalDate === today),
    );
    const movedFrom = moved?.changes.find((c) => c.originalDate === today);
    return {
      title:
        arrival?.time === undefined
          ? '今天沒有課。'
          : `今天沒有課 · ${arrivalText({ time: arrival.time, recordedByRole: arrival.recordedByRole })}。`,
      sub: moved
        ? `${hm(movedFrom?.originalStartTime ?? null)} 的${moved.className ?? ''}改到 ${dayLabel(moved.date)}${hm(moved.startTime)}。`
        : next
          ? `${nextText} ${next.className ?? ''}`.trim()
          : '',
      call: null,
    };
  }

  const { live, attending, onLeave } = splitToday(todays, today, nowMin);
  if (live.length === 0) {
    // A7：全停
    const reason = todays.flatMap((s) => s.changes).find((c) => c.reason)?.reason;
    const names = [...new Set(todays.map((s) => s.className ?? ''))].join('、');
    return {
      title: '今天的課停了。',
      sub: `${names}停課${reason ? `：${reason}` : ''}。${nextText}`,
      call: null,
    };
  }
  const leaveList = onLeave.map((s) => `${hm(s.startTime)} ${s.className ?? ''}`).join('、');
  if (attending.length === 0)
    return { title: '今天請假。', sub: `已請假：${leaveList}`, call: null }; // A5
  const leaveTail = leaveList ? `${leaveList}已請假。` : ''; // A5'

  const start = hm(attending[0].startTime);
  const end = endOf(attending);
  const ended = nowHm >= end;
  const endSub = ended ? `${end} 已經下課。` : `今天 ${end} 下課。`;
  const that = currentOf(attending, nowMin);
  const done = (title: string, sub: string, call: Call | null = null): TodayStatus => ({
    title,
    sub: sub + leaveTail,
    call,
  });

  // A11：到班讀不到 —— 不說還沒到、不說沒有紀錄
  if (!arrival) return done(`${start} 有課。`, '沒有讀到到班紀錄，可能是連線問題。');

  const daily = attending.some(
    (s) => s.campusId !== null && arrival.dailyCampusIds.has(s.campusId),
  );
  if (daily) {
    const arrived =
      arrival.time !== undefined
        ? arrivalText({ time: arrival.time, recordedByRole: arrival.recordedByRole })
        : null;
    // 今天的課全被記缺席：以紀錄為準，卡只說怎麼到班的（#3227）
    if (attending.every((s) => s.attendance?.status === 'absent'))
      return done(
        `${hm(attending.at(-1)!.startTime)} 的課點名：沒到。`,
        arrived ? `${arrived}。` : '',
        callOf('有疑問打給', attending.at(-1)!),
      );
    if (arrived) return done(`${arrived}了。`, endSub); // A4
    if (attending.some((s) => s.attendance?.status === 'present'))
      return done('今天有到。', endSub); // 沒有卡、紀錄寫出席（#3227）
    if (nowHm < start) return done(`還沒到，${start} 有課。`, `今天 ${end} 下課。`); // A1
    if (!ended)
      return done(
        '還沒到班。',
        `${hm(that.startTime)} 的課已經開始，還沒有到班紀錄。`,
        callOf('打給', that),
      ); // A2
    return done('今天沒有到班紀錄。', `今天的課 ${end} 已經下課。`, callOf('有疑問打給', that)); // A3
  }

  // A8：逐堂點名 —— 看老師點的最後一堂
  const recorded = attending.filter((s) => s.attendance && s.attendance.status !== 'on_leave');
  const last = recorded.at(-1);
  if (last?.attendance?.status === 'present')
    return done(`${hm(last.startTime)} 的課點名：有到。`, endSub); // A8c
  if (last?.attendance?.status === 'absent')
    return done(`${hm(last.startTime)} 的課點名：沒到。`, '', callOf('有疑問打給', last)); // A8d
  if (nowHm < start) return done(`${start} 有課。`, `今天 ${end} 下課。`); // A8a
  return ended
    ? done(`${start} 的課還沒點名。`, '老師還沒點名，', callOf('有疑問打給', that))
    : done(`${start} 的課還沒點名。`, `今天 ${end} 下課。`); // A8b
}

// ── B 今天／接下來的課 ────────────────────────────────────────────────────────

/** 今天有課顯示今天；否則接下來 3 天有課的日子；再沒有就接下來的 3 堂（規格「最近 3 天」） */
export function shownSessions(
  sessions: readonly ParentSession[],
  today: string,
): { today: boolean; rows: ParentSession[] } {
  const sorted = sortSessions(sessions);
  const todays = sorted.filter((s) => s.date === today);
  if (todays.length) return { today: true, rows: todays };
  const soon = sorted.filter((s) => s.date > today && s.date <= addDaysToDateString(today, 3));
  return {
    today: false,
    rows: soon.length ? soon : sorted.filter((s) => s.date > today).slice(0, 3),
  };
}

/** 「今天的課 N 堂」：全停或全請假時不寫 N（色面說停了／請假，標題就不能說有 2 堂） */
export function lessonCount(rows: readonly ParentSession[], today: string, nowMin: number) {
  const { live, attending } = splitToday(rows, today, nowMin);
  return live.length === 0 || attending.length === 0 ? null : rows.length;
}

/**
 * B8：沒停課、沒請假、還沒下課 → 列外「請假」。今天與「接下來的課」都給（R5-4，擁有者 12-04：
 * 家長最常在前一晚請明天的假）。日期不另外判斷：sessionPhase 對之後的日子回 future、停課回 off。
 * 已開始而且出席的不給（#3271）：伺服器照 #3239 會回 ALL_ATTENDED，按了一定被擋。
 * 還沒開始的出席（下午刷卡、晚上的課）照給；已開始但缺席或沒紀錄照給（可以補請）
 */
export function canAskLeave(s: ParentSession, today: string, nowMin: number): boolean {
  const phase = sessionPhase(s, today, nowMin);
  const status = s.attendance?.status;
  // 試聽不能請假（④，計畫席 12-08 裁定 2）：要改走補習班
  if (s.trial || status === 'on_leave') return false;
  return phase === 'future' || (phase === 'live' && status !== 'present');
}

/** 列外「請假」的網址參數：出缺席頁開表單並預填那一堂的日期與時段（#2735 T2） */
export function leaveQuery(s: ParentSession) {
  return { leave: 1, date: s.date, start: hm(s.startTime), end: hm(s.endTime) };
}

// ── C 待繳條 ──────────────────────────────────────────────────────────────────

export type PayLevel = 'later' | 'soon' | 'overdue';

export interface PayStrip {
  readonly amount: number;
  /** 到期日；逾期時不寫（D4） */
  readonly due: string | null;
  readonly tag: Tag | null;
  readonly level: PayLevel;
}

/**
 * C1–C4：只讀 meta（`totalDue`、`overdueSince`、`nextDue`、`counts.pending`），不從帳單列自己挑；沒待繳 → null。
 * 逾期判準與字跟繳費頁同一支（`pay-due.util` `dueState`／`overdueLabel`／`soonLabel`）
 */
export function payStrip(meta: ParentInvoiceListResponse['meta'], today: string): PayStrip | null {
  if (meta.totalDue <= 0) return null;
  const st = dueState(meta, today);
  if (st.overdueDays !== null) {
    return {
      amount: meta.totalDue,
      due: null,
      tag: { tone: 'error', label: overdueLabel(st.overdueDays, meta.counts.pending) },
      level: 'overdue',
    };
  }
  const soon = isSoon(st.nextDays);
  return {
    amount: meta.totalDue,
    due: st.next,
    tag: soon ? { tone: 'warn', label: soonLabel(st.nextDays!) } : null,
    level: soon ? 'soon' : 'later',
  };
}

// ── D 其他孩子 ────────────────────────────────────────────────────────────────

/**
 * ③D「今天」那一段。判準同 A（同一套停課、請假、日到班／逐堂點名）。
 * @returns null＝還在讀（畫骨架，不先寫結論）
 */
export function siblingToday(
  todays: readonly ParentSession[] | null | undefined,
  arrival: TodayArrival | null | undefined,
  today: string,
  nowMin: number,
): string | null {
  if (todays === undefined) return null;
  if (todays === null) return '課表沒讀到';
  if (todays.length === 0) return '沒有課';
  const { live, attending } = splitToday(todays, today, nowMin);
  if (live.length === 0) return '停課';
  if (attending.length === 0) return '請假';
  const sorted = sortSessions(attending);
  const start = hm(sorted[0].startTime);
  const nowHm = `${String(Math.floor(nowMin / 60)).padStart(2, '0')}:${String(nowMin % 60).padStart(2, '0')}`;
  if (arrival === undefined) return nowHm < start ? `${start} 有課` : null;
  if (arrival === null) return nowHm < start ? `${start} 有課` : '到班沒讀到';
  const daily = sorted.some((s) => s.campusId !== null && arrival.dailyCampusIds.has(s.campusId));
  if (daily) {
    if (sorted.every((s) => s.attendance?.status === 'absent'))
      return `${hm(sorted.at(-1)!.startTime)} 點名沒到`;
    if (arrival.time !== undefined)
      return arrivalText({ time: arrival.time, recordedByRole: arrival.recordedByRole });
    if (sorted.some((s) => s.attendance?.status === 'present')) return '有到';
    if (nowHm < start) return `${start} 有課`;
    return nowHm < endOf(sorted) ? '還沒到班' : '沒有到班紀錄';
  }
  const last = sorted.filter((s) => s.attendance).at(-1);
  if (last?.attendance?.status === 'present') return `${hm(last.startTime)} 有到`;
  if (last?.attendance?.status === 'absent') return `${hm(last.startTime)} 點名沒到`;
  return nowHm < start ? `${start} 有課` : `${start} 還沒點名`;
}

/** ③D「帳單」那一段；`overdue` 給紅字＋圖示。字與判準跟繳費頁同一支（`pay-due.util`） */
export function siblingBill(due: ChildDue, today: string): { text: string; overdue: boolean } {
  const { text, overdue } = sharedSiblingBill(due, today);
  return { text, overdue };
}

// ── E 聯絡簿 ──────────────────────────────────────────────────────────────────

export type LogCard =
  | { readonly kind: 'log'; readonly date: string; readonly log: ParentClassLog }
  | { readonly kind: 'book'; readonly date: string; readonly entry: ParentContactBookEntry };

/** 每班最新一篇作業＋個人聯絡簿最新一則（一個孩子一本，不分班），日期新到舊 */
export function latestLogs(
  logs: readonly ParentClassLog[],
  book: readonly ParentContactBookEntry[],
): LogCard[] {
  const byClass = new Map<string, ParentClassLog>();
  for (const log of [...logs].sort((a, b) => (a.logDate < b.logDate ? 1 : -1))) {
    if (!byClass.has(log.classId)) byClass.set(log.classId, log);
  }
  const cards: LogCard[] = [...byClass.values()].map((log) => ({
    kind: 'log',
    date: log.logDate,
    log,
  }));
  const entry = [...book].sort((a, b) => (a.entryDate < b.entryDate ? 1 : -1))[0];
  if (entry) cards.push({ kind: 'book', date: entry.entryDate, entry });
  return cards.sort((a, b) => (a.date < b.date ? 1 : -1));
}

/** 個人聯絡簿卡的標籤：還沒簽收 ＞ 簽收後又改過 */
export function bookTag(e: ParentContactBookEntry): Tag | null {
  if (!e.signedAt) return { tone: 'warn', label: '還沒簽收' };
  return e.editedAfterSign ? { tone: 'quiet', label: '有更新' } : null;
}

// ── F 考試與成績 ──────────────────────────────────────────────────────────────

export interface ExamRow {
  readonly key: string;
  readonly date: string;
  readonly title: string;
  readonly score: number | null;
  /** 只有不及格時有：「及格 N 分」 */
  readonly passLine: string | null;
  readonly tags: readonly Tag[];
}

const MAX_EXAMS = 3;

/**
 * ③F：今天起 7 天內要考的＋過去 7 天有分數或缺考的，最多 3 列。
 * 順序：要考的 → 不及格與缺考 → 滿分 → 其他；有不及格或缺考時至少留 1 列給它。
 */
export function examRows(
  scores: readonly ParentScoreRecord[],
  sessions: readonly ParentSession[],
  today: string,
  nowMin: number,
): { rows: ExamRow[]; more: number } {
  const until = addDaysToDateString(today, 7);
  // 今天考、已經有成績的，以成績那列為準
  const doneToday = new Set(
    scores.filter((r) => r.examDate === today && r.status !== 'makeup').map((r) => r.examName),
  );
  const upcoming = sortSessions(sessions)
    .filter((s) => s.date >= today && s.date <= until && sessionPhase(s, today, nowMin) !== 'off')
    .flatMap((s) =>
      s.examNames
        .filter((name) => !(s.date === today && doneToday.has(name)))
        .map((name, i): ExamRow => {
          const left = daysBetween(today, s.date);
          return {
            key: `up-${s.sessionId}-${i}`,
            date: s.date,
            title: `${s.className ?? ''} · ${name}`,
            score: null,
            passLine: null,
            tags: [{ tone: 'quiet', label: left === 0 ? '今天考' : `${left} 天後考` }],
          };
        }),
    );

  const graded = [...scores]
    .filter((r) => r.status === 'absent' || (r.status === 'scored' && r.score !== null))
    .sort((a, b) => (a.examDate < b.examDate ? 1 : -1))
    .map((r) => {
      const total = r.totalScore ?? 100;
      const threshold = { passScore: r.passScore, totalScore: r.totalScore };
      const fail = r.status === 'scored' && isFailingScore(r.score, threshold);
      const full = r.status === 'scored' && r.score === total;
      const tags: Tag[] = [];
      if (r.status === 'absent') tags.push({ tone: 'warn', label: '缺考' });
      if (full) tags.push({ tone: 'ok', label: '滿分' });
      if (fail) tags.push({ tone: 'error', label: '不及格' });
      const row: ExamRow = {
        key: r.id,
        date: r.examDate,
        title: [r.className ?? r.subjectName, r.examName].filter(Boolean).join(' · '),
        score: r.status === 'scored' ? r.score : null,
        passLine: fail ? `及格 ${r.passScore ?? Math.ceil(total * PASSING_RATIO)} 分` : null,
        tags,
      };
      return { row, rank: fail || r.status === 'absent' ? 0 : full ? 1 : 2 };
    });
  const attention = graded.filter((g) => g.rank === 0).map((g) => g.row);
  const ordered = [
    ...upcoming,
    ...attention,
    ...graded.filter((g) => g.rank === 1).map((g) => g.row),
    ...graded.filter((g) => g.rank === 2).map((g) => g.row),
  ];
  const rows = ordered.slice(0, MAX_EXAMS);
  if (attention.length > 0 && !rows.some((r) => attention.includes(r))) {
    rows[MAX_EXAMS - 1] = attention[0];
  }
  return { rows, more: ordered.length - rows.length };
}

// ── G 推薦加選 ────────────────────────────────────────────────────────────────

/**
 * 只推同年級、還沒報、有上課時段、還有名額的，最多 3 個（#2621 C-42）。
 * **同年級沒有就不推**（不改拿別的年級：標題寫「國二適合」底下卻是國三的班，critique r3 P2）
 */
export function recommendations(catalog: readonly ParentCatalogClass[]): ParentCatalogClass[] {
  return catalog
    .filter((c) => !c.enrolled && c.matchesGrade && c.slots.length > 0 && c.remainingSeats > 0)
    .slice(0, 3);
}

const WEEKDAY = ['', '週一', '週二', '週三', '週四', '週五', '週六', '週日'];

/** `週三 18:00–20:00` —— 多個時段用「、」接 */
export function slotsLabel(c: ParentCatalogClass): string {
  return c.slots
    .map(
      (s) =>
        `${WEEKDAY[s.weekday]} ${s.startTime.slice(0, 5)}–${s.endTime.slice(0, 5)}${effectiveFromSuffix(s.effectiveFrom)}`,
    )
    .join('、');
}

/** 費用單位：「4,800 元／月」「15,000 元／期」「6,000 元／12 堂」（#2945：堂數包寫幾堂，同公開頁）。家長端三頁共用 */
export function feeUnit(fee: {
  billingMode: 'monthly' | 'period' | 'session_pack';
  sessionCount: number | null;
}): string {
  if (fee.billingMode === 'monthly') return '月';
  if (fee.billingMode === 'period') return '期';
  return `${fee.sessionCount} 堂`;
}
