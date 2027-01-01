import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import type { BusyEntry, TeacherFacts } from '@clessia/schedule-rules';
import { environment } from '@env/environment';

export interface Session {
  id: string;
  sessionDate: string; // YYYY-MM-DD
  startTime: string; // HH:mm
  endTime: string; // HH:mm
  status: 'scheduled' | 'completed' | 'cancelled';
  assignmentStatus: 'assigned' | 'unassigned';
  classId: string;
  className: string;
  courseId: string;
  courseName: string;
  campusId: string;
  campusName: string;
  teacherId: string | null;
  teacherName: string | null;
  hasChanges: boolean;
  /** 最新一筆異動摘要（#1194）；`null` = 沒有異動。`hasChanges` 等於它不是 null */
  latestChange?: SessionLatestChange | null;
  /** 收班時補建、本來還沒排的課（#3404）：標「收班時還沒排」，不寫停課 */
  unscheduledAtClassEnd?: boolean;
  /** 這堂課補的是哪一堂停課；`null` = 一般課堂 */
  makeupFor?: SessionMakeupLink | null;
  /** 這堂停課被哪一堂**有效的**補課補了；`null` = 還沒被補 */
  madeUpBy?: SessionMakeupLink | null;
  /**
   * 這堂課的出勤事件（點名入口要用）。`null` = 停課 —— 後端刻意不補建 event（#123），
   * 其餘狀態在 `/api/sessions` 查詢前已補齊（#950）。
   */
  eventId?: string | null;
  attendanceTakenAt?: string | null;
  /** 課堂**當天**在籍的人數（#950，依課堂日期，跟點名名單同一份規則） */
  attendanceEnrolledCount?: number;
  attendancePresentCount?: number;
  attendanceOnLeaveCount?: number;
  attendanceAbsentCount?: number;
}

export interface SessionLatestChange {
  type: ScheduleChangeType;
  reason: string | null;
  originalTeacherName: string | null;
  originalDate: string | null; // YYYY-MM-DD
  originalStartTime: string | null; // HH:mm
  originalEndTime: string | null; // HH:mm
  createdAt: string;
}

export interface SessionHistoryEntry {
  id: string;
  changeType: 'creation' | 'reschedule' | 'substitute' | 'cancellation' | 'uncancel';
  originalSessionDate: string | null;
  originalStartTime: string | null;
  originalEndTime: string | null;
  newSessionDate: string | null;
  newStartTime: string | null;
  newEndTime: string | null;
  originalTeacherId: string | null;
  originalTeacherName: string | null;
  substituteTeacherId: string | null;
  substituteTeacherName: string | null;
  operationSource: 'single' | 'batch' | null;
  reason: string | null;
  createdByName: string | null;
  createdAt: string;
}

export interface SessionQueryParams {
  from?: string;
  to?: string;
  campusIds?: string[];
  courseIds?: string[];
  teacherIds?: string[];
  classIds?: string[];
  classId?: string;
  statuses?: string[];
  assignmentStatus?: 'assigned' | 'unassigned';
  /**
   * 有沒有點名過。語意對齊 `attendanceService.sessions()` 的同名參數
   * （`apps/api/src/routes/sessions.ts`、`apps/api/src/routes/attendance.ts`
   * 共用同一份判定）。
   */
  attendanceTaken?: boolean;
  /**
   * 只回「已經上完」的課堂——跟 `attendanceTaken=false` 一起用，一次表達
   * 「沒點名而且已經上完」，儀表板未點名卡連過來的篩選才不會含進今天還在
   * 進行中、還沒到點名時間的課。
   */
  endedOnly?: boolean;
  page?: number;
  pageSize?: number;
}

/**
 * `schedule_change_type`（DB enum）＋ `creation`（後端合成的「建立課堂」那筆，
 * 不是 enum 值）。
 */
export type ScheduleChangeType =
  'reschedule' | 'substitute' | 'cancellation' | 'uncancel' | 'time_change' | 'makeup' | 'creation';

/**
 * 補課連結的一端。`madeUpBy` 只會是**有效的**補課 —— 後端已經把
 * 「補課那堂又被停掉」排除掉了（`mapSessionMakeup`），**前端不要再判斷一次**。
 */
export interface SessionMakeupLink {
  id: string;
  sessionDate: string;
  status: 'scheduled' | 'completed' | 'cancelled';
}

/** 這堂補課可以排的學生（`GET /api/sessions/{停課那堂}/makeup-attendees`，#3471）；誰預設排由後端判 */
export interface MakeupAttendee {
  studentId: string;
  name: string;
  /** 預設排不排 */
  checked: boolean;
}

/** 拿已經加開的那堂來補，或新加一堂的時間 */
export type MakeupAttendeesQuery =
  | { sessionId: string; date?: never; startTime?: never; endTime?: never }
  | { sessionId?: never; date: string; startTime: string; endTime: string };

/**
 * 可補的停課課堂（`GET /api/sessions/{id}/makeup-candidates`）。
 *
 * **清單已經隱藏「已經被補過的」** —— 排除條件跟 DB 那道 partial unique index
 * 是同一份（後端重用 `mapSessionMakeup`）。**前端再寫一份就會漂移**：
 * migration `20260906083827_add_session_makeup.sql:44` 對這件事留了明文警告。
 *
 * 刻意沒有 `className`（候選依定義全同一個班）、沒有 `weekday`（前端有
 * `getDayLabel()`）、也沒有任何計數。
 */
/** 刪除一堂被擋的原因（#3481，API `DeleteBlock`） */
export type SessionDeleteBlock =
  | 'started'
  | 'taken'
  | 'attendance'
  | 'leave'
  | 'checkin'
  | 'trial'
  | 'makeup'
  | 'waiver'
  | 'notified'
  | 'class_end'
  | 'class_log'
  | 'undecided';

/** 照堂數折算、刪了要當場少收的人（擁有者 12-30）：系統算的，財務只能改多（suggested ～ left），少收後不能收回 */
export interface SessionFixRow {
  enrollmentId: string;
  studentId: string;
  studentName: string;
  invoiceId: string;
  /** 期繳（寫「這期」） */
  term: boolean;
  /** 為什麼照堂數算（後端用開帳當時的起訖判）：中途加入、開帳時已排好上到哪天、其他；null＝開帳時上滿 */
  reason: { kind: 'joined' } | { kind: 'leaving'; until: string } | { kind: 'other' } | null;
  before: number;
  after: number;
  suggested: number;
  left: number;
  expected: { total: number; netPaid: number };
}

/** 那天有訂餐、沒有別的課的孩子：取消或保留 */
export interface SessionFixMeal {
  studentId: string;
  name: string;
  /** 已開進帳單：取消會改帳單金額 */
  invoiced: boolean;
  price: number;
  invoiceId: string | null;
}

export interface SessionDeleteDecision {
  rows: { enrollmentId: string; amount: number; expected: { total: number; netPaid: number } }[];
  meals: { studentId: string; cancel: boolean }[];
}

export interface SessionDeleteCheck {
  sessionId: string;
  className: string;
  sessionDate: string;
  startTime: string;
  endTime: string;
  cancelled: boolean;
  blocks: SessionDeleteBlock[];
  undecided: number;
  /** manual：那期學費系統算不出少收的學生（手動開、或同一期兩筆以上），請自己看 */
  fix: {
    rows: SessionFixRow[];
    meals: SessionFixMeal[];
    manual: { studentId: string; name: string; invoiceId: string }[];
    /** 機構照堂數還是照天數折算（「其他同學的學費不用改」〔為什麼？〕照這個寫） */
    basis: 'sessions' | 'days';
    /** 這班的計費（月繳、期繳、不是免收的報名）：全月繳、全期繳、混著 */
    billing: 'monthly' | 'period' | 'mixed';
  };
  /** 會通知家長與學生本人（課表更正）；已停課的不發 */
  notifies: boolean;
}

export interface MakeupCandidate {
  id: string;
  sessionDate: string;
  startTime: string;
  endTime: string;
}

/**
 * 老師端課務異動（`/api/teacher/session-changes`，老師課表重做 ⑥）：管理端那份＋老師才要的欄位。
 * 代誰、交給誰、原時段都讀欄位，**不解析 `summary`**。
 */
export interface TeacherSessionChange extends ChangeLogEntry {
  readonly sessionEndTime: string | null;
  /** 代課列：in＝我代別人、out＝我交給別人；同班別位老師之間 null */
  readonly substituteDirection: 'in' | 'out' | null;
  /** out 且是這堂最新那筆代課：這堂現在的上課老師 */
  readonly handedTo: string | null;
  /** 代課列：這堂原本的老師 */
  readonly originalTeacherName: string | null;
  /** 調課（日期＋時間）、改時間（只有時間）的原值 */
  readonly fromDate: string | null;
  readonly fromStartTime: string | null;
  readonly fromEndTime: string | null;
  /** 補課：被補的那堂的日期 */
  readonly makeupForDate: string | null;
}

export interface ChangeLogEntry {
  id: string;
  sessionId: string;
  /**
   * 對齊 DB 的 `schedule_change_type` enum，外加後端合成的 `creation`。
   * **加 enum 值時這裡要跟著加** —— `changes.component.ts` 的標籤表用
   * `Record<ScheduleChangeType, string>` 綁著它，漏了會編不過（那是刻意的：
   * 漏標籤本身不拋錯，只會在畫面上顯示原始英文字）。
   */
  changeType: ScheduleChangeType;
  /** 後端組好的一句話，例如「代課：王小明 → 李老師」 */
  summary: string;
  sessionDate: string | null;
  /** 該堂現在的開始時間 `HH:mm`；API 還沒帶／教師端查詢沒帶時為 null 或缺（缺值就不畫） */
  sessionStartTime?: string | null;
  className: string | null;
  reason: string | null;
  createdByName: string | null;
  createdAt: string;
  /** 批次操作會產生多筆，標記出來才不會看起來像有人重複操作 */
  isBatch: boolean;
  /** 同一次批次共用（#1195）；單堂與 #1195 之前的舊資料為 null。分組優先用它 */
  batchId: string | null;
  /** 該堂的班；一批跨班時依班加總通知數（#2759） */
  classId?: string | null;
  /** 通知到幾位家長（該堂所屬班）；null／缺＝還沒寫回，不寫任何話（#2759） */
  notifiedCount?: number | null;
  /** 其中已讀幾位 */
  readCount?: number | null;
  /** 最後一次發家長通知失敗；有值時寫「通知沒發出去」＋〔重發〕 */
  notifyError?: string | null;
}

export interface ChangeLogParams {
  from: string;
  to: string;
  changeType?: string;
  campusId?: string;
  /** 老師或班級（#1412），後端比對班名、原老師、代課老師；上限 50 字 */
  q?: string;
  page?: number;
  pageSize?: number;
}

export interface SubstitutedAwayEntry {
  changeId: string;
  sessionId: string;
  sessionDate: string | null;
  startTime: string | null;
  endTime: string | null;
  className: string | null;
  substituteTeacherName: string | null;
  reason: string | null;
  changedAt: string;
}

// ── Batch operation types ──────────────────────────────────────

/** 老師與時段（#3472 安排補課）：判斷在 `@clessia/schedule-rules`，這裡只有事實 */
export interface TeacherAvailability {
  targets: Array<{
    sessionId: string;
    classId: string;
    className: string;
    campusId: string;
    campusName: string;
    subjectId: string;
    subjectName: string;
    sessionDate: string;
    startTime: string;
    endTime: string;
    teacherId: string | null;
  }>;
  slotTimes: Array<{ campusId: string; times: string[] }>;
  teachers: TeacherFacts[];
  teacherBusy: Array<BusyEntry & { teacherId: string }>;
  studentBusy: Array<BusyEntry & { studentId: string }>;
  classBusy: Array<{ classId: string; start: string; end: string; status: string }>;
}

export interface BatchAssignInput {
  readonly sessionIds: string[];
  readonly teacherId: string;
  readonly includeAssigned?: boolean;
  readonly dryRun?: boolean;
}

export interface BatchAssignConflict {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly startTime: string;
  readonly endTime: string;
  readonly conflictWithSessionId: string;
}

export interface BatchAssignResult {
  readonly updated: number;
  readonly skippedConflicts: number;
  readonly skippedNotEligible: number;
  readonly conflicts: readonly BatchAssignConflict[];
  readonly dryRun: boolean;
}

export interface BatchTimeInput {
  readonly sessionIds: string[];
  readonly startTime: string;
  readonly endTime: string;
  readonly dryRun?: boolean;
}

export interface BatchCancelInput {
  readonly sessionIds: string[];
  readonly reason?: string;
  readonly dryRun?: boolean;
}

/** `PATCH /sessions/batch-substitute`（#1110）：逐堂留代課紀錄；dryRun 預設 true */
export interface BatchSubstituteInput {
  readonly sessionIds: string[];
  readonly substituteTeacherId: string;
  readonly reason?: string;
  readonly dryRun?: boolean;
}

/** `PATCH /sessions/batch-reschedule`：`dayOffset` 或 `targetWeekday`（1=週一…7=週日，同一週）二擇一 */
export interface BatchRescheduleInput {
  readonly sessionIds: string[];
  readonly dayOffset?: number;
  readonly targetWeekday?: number;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly reason?: string;
  readonly dryRun?: boolean;
}

export interface BatchSessionConflict {
  readonly sessionId: string;
  readonly sessionDate: string;
  readonly reason: string;
  readonly detail: string;
  readonly conflictingSessionId?: string;
}

export interface BatchActionResult {
  readonly updated: number;
  readonly skipped: number;
  readonly processableIds: readonly string[];
  readonly conflicts: readonly BatchSessionConflict[];
  /** 只有批次改到別天會回：其中幾堂已點名、改了會清掉（#3238） */
  readonly attendanceClearedCount?: number;
  readonly dryRun: boolean;
  /** 恢復上課才有：刷過卡的學生出勤沒補到幾位（#3229）。沒帶＝都補好；null＝有失敗但不知道幾位 */
  readonly attendanceBackfillFailed?: number | null;
}

@Injectable({ providedIn: 'root' })
export class SessionsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/sessions`;

  /** 重發這筆課務異動的家長通知，只補沒收到的人（#2759；一批會整批重發） */
  retryChangeNotice(changeId: string) {
    return this.http.post<{
      data: { notifiedCount: number | null; sentCount: number; notifyError: string | null };
    }>(`${this.endpoint}/changes/${changeId}/notify-retry`, {});
  }

  list(params: SessionQueryParams): Observable<{
    data: Session[];
    meta: {
      total: number;
      page: number;
      pageSize: number;
      totalPages: number;
      monthUnassignedCount: number;
      todayPendingAttendanceCount: number;
      /** 狀態篩選藏起來的停課數（同一組其他條件）；沒藏就是 0 */
      hiddenCancelledCount: number;
    };
  }> {
    const query: Record<string, string> = {};

    if (params.from) query['from'] = params.from;
    if (params.to) query['to'] = params.to;
    if (params.campusIds && params.campusIds.length > 0) {
      query['campusIds'] = params.campusIds.join(',');
    }
    if (params.courseIds && params.courseIds.length > 0) {
      query['courseIds'] = params.courseIds.join(',');
    }
    if (params.teacherIds && params.teacherIds.length > 0) {
      query['teacherIds'] = params.teacherIds.join(',');
    }
    if (params.classIds && params.classIds.length > 0) {
      query['classIds'] = params.classIds.join(',');
    }
    if (params.classId) query['classId'] = params.classId;
    if (params.statuses && params.statuses.length > 0)
      query['statuses'] = params.statuses.join(',');
    if (params.assignmentStatus) query['assignmentStatus'] = params.assignmentStatus;
    // `!== undefined` 不是 truthy —— `false` 是有意義的值（要篩「沒點名」）
    if (params.attendanceTaken !== undefined) {
      query['attendanceTaken'] = String(params.attendanceTaken);
    }
    // `endedOnly` 的 schema 只吃字面值 `'true'`（`z.enum(['true'])`）——
    // 沒有 false 分支，false 就是不帶這個參數，不能像 attendanceTaken 那樣
    // 一律轉字串送出去
    if (params.endedOnly) query['endedOnly'] = 'true';
    if (params.page) query['page'] = params.page.toString();
    if (params.pageSize) query['pageSize'] = params.pageSize.toString();

    return this.http.get<{
      data: Session[];
      meta: {
        total: number;
        page: number;
        pageSize: number;
        totalPages: number;
        monthUnassignedCount: number;
        todayPendingAttendanceCount: number;
        hiddenCancelledCount: number;
      };
    }>(this.endpoint, { params: query });
  }

  /**
   * 某位老師原本排到、但後來被換掉的課堂。
   *
   * 代課時 sessions.teacher_id 已被改寫成代課老師，所以這些課堂用 list() 查不到 ——
   * 原老師保存在 schedule_changes.original_teacher_id。這些不計入時數，只是讓紀錄完整。
   */
  substitutedAway(params: {
    teacherId: string;
    from: string;
    to: string;
  }): Observable<{ data: SubstitutedAwayEntry[] }> {
    return this.http.get<{ data: SubstitutedAwayEntry[] }>(`${this.endpoint}/substituted-away`, {
      params: { teacherId: params.teacherId, from: params.from, to: params.to },
    });
  }

  /** 要排的幾堂在 `date` 那天：誰可以排、誰哪些時段有課（#3472） */
  teacherAvailability(
    date: string,
    sessionIds: readonly string[],
  ): Observable<TeacherAvailability> {
    return this.http.get<TeacherAvailability>(`${this.endpoint}/teacher-availability`, {
      params: { date, sessionIds: sessionIds.join(',') },
    });
  }

  /** 跨課堂的課務異動紀錄。依 created_at 由新到舊 —— 這是 log，關心「最近發生什麼」。 */
  listChanges(params: ChangeLogParams): Observable<{
    data: ChangeLogEntry[];
    meta: {
      /** 則數（一批或一筆，#1314 S3）；分頁也是以則計 */
      total: number;
      /** 列數（＝堂次）：「停課 N 堂」用它 */
      rowTotal: number;
      page: number;
      pageSize: number;
      /** 同一日期窗＋分校、不看類型與搜尋的則數／停課堂數（開場用，跟清單同一次回應） */
      monthTotal: number;
      monthCancelledSessions: number;
      /** 依類型的列數（堂次），跟清單同一組篩選、不數當頁；加總＝rowTotal */
      typeRows: Record<string, number>;
    };
  }> {
    const query: Record<string, string> = { from: params.from, to: params.to };
    if (params.changeType) query['changeType'] = params.changeType;
    if (params.campusId) query['campusId'] = params.campusId;
    if (params.q?.trim()) query['q'] = params.q.trim();
    if (params.page !== undefined) query['page'] = String(params.page);
    if (params.pageSize !== undefined) query['pageSize'] = String(params.pageSize);

    return this.http.get<{
      data: ChangeLogEntry[];
      meta: {
        /** 則數（一批或一筆，#1314 S3）；分頁也是以則計 */
        total: number;
        /** 列數（＝堂次）：「停課 N 堂」用它 */
        rowTotal: number;
        page: number;
        pageSize: number;
        monthTotal: number;
        monthCancelledSessions: number;
        typeRows: Record<string, number>;
      };
    }>(`${this.endpoint}/changes`, { params: query });
  }

  /**
   * 老師自己的課務異動（#1488）。範圍由後端依本人身分決定，不傳 teacherId；
   * 掛在 `/api/teacher`，不是 `/api/sessions`（那邊是 ADMIN_ONLY）。
   */
  listMyChanges(from: string, to: string): Observable<{ data: TeacherSessionChange[] }> {
    return this.http.get<{ data: TeacherSessionChange[] }>(
      `${environment.apiUrl}/api/teacher/session-changes`,
      { params: { from, to, pageSize: 100 } },
    );
  }

  getChanges(sessionId: string): Observable<{ data: SessionHistoryEntry[] }> {
    return this.http.get<{ data: SessionHistoryEntry[] }>(`${this.endpoint}/${sessionId}/changes`);
  }

  cancel(sessionId: string, reason?: string): Observable<{ success: boolean }> {
    return this.http.post<{ success: boolean }>(`${this.endpoint}/${sessionId}/cancel`, { reason });
  }

  /** 刪除一堂之前先看（#3481）：能不能刪、為什麼不能、開帳幾位、那天訂餐的人 */
  deleteCheck(sessionId: string): Observable<SessionDeleteCheck> {
    return this.http.get<SessionDeleteCheck>(`${this.endpoint}/${sessionId}/delete-check`);
  }

  /**
   * 刪除一堂（排錯了，#3481）：通知課表更正、照堂數折算的少收、餐取消或保留。
   * 擋的回 409 帶 `blocks`；名單或帳單變了 409 `FIX_STALE`；沒有課程管理＋財務管理 403 `DELETE_PERMISSION_REQUIRED`
   */
  deleteSession(
    sessionId: string,
    decision: SessionDeleteDecision,
  ): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(`${this.endpoint}/${sessionId}`, {
      body: decision,
    });
  }

  /** 這堂課可以補哪幾堂停課（同班、尚未被補過）。**不分頁** —— 消費端是下拉 */
  listMakeupCandidates(sessionId: string): Observable<{ data: MakeupCandidate[] }> {
    return this.http.get<{ data: MakeupCandidate[] }>(
      `${this.endpoint}/${sessionId}/makeup-candidates`,
    );
  }

  /** `cancelledId` 這堂停課要補，可以排哪些學生、預設排誰（#3471） */
  listMakeupAttendees(
    cancelledId: string,
    query: MakeupAttendeesQuery,
  ): Observable<{ data: MakeupAttendee[] }> {
    let params = new HttpParams();
    if (query.sessionId !== undefined) {
      params = params.set('sessionId', query.sessionId);
    } else {
      params = params.set('date', query.date);
      params = params.set('startTime', query.startTime);
      params = params.set('endTime', query.endTime);
    }
    return this.http.get<{ data: MakeupAttendee[] }>(
      `${this.endpoint}/${cancelledId}/makeup-attendees`,
      { params },
    );
  }

  /**
   * 加開單堂（`POST /api/sessions`，#1109）：回列表形狀。409 `CLASS_CONFLICT`＝同班同時段已有課。
   * 帶 `makeupForSessionId`＝補那堂停課，課、連結、名單一次寫完（#3471）。
   */
  create(body: {
    classId: string;
    sessionDate: string;
    startTime: string;
    endTime: string;
    teacherId?: string | null;
    reason?: string;
    makeupForSessionId?: string;
    attendeeIds?: string[];
  }): Observable<{ data: Session }> {
    return this.http.post<{ data: Session }>(this.endpoint, body);
  }

  /**
   * 設定「這堂課補的是哪一堂停課」與補課名單。
   *
   * **409 `MAKEUP_TARGET_ALREADY_COVERED` 是正常回應之一，不是意外** ——
   * 1:1 由 DB 的 partial unique index 強制，而清單是「取的那一刻」的快照。
   * 兩個人同時對同一堂停課指定補課時，後送出的那個會拿到它。
   *
   * `notified: false`＝名單存了，但沒排到的學生沒收到「不用來」。
   */
  setMakeup(
    sessionId: string,
    makeupForSessionId: string,
    attendeeIds: string[],
  ): Observable<{ notified?: boolean }> {
    return this.http.patch<{ notified?: boolean }>(`${this.endpoint}/${sessionId}/makeup`, {
      makeupForSessionId,
      attendeeIds,
    });
  }

  /** 解除補課連結，名單留著 */
  clearMakeup(sessionId: string): Observable<unknown> {
    return this.http.patch(`${this.endpoint}/${sessionId}/makeup`, { makeupForSessionId: null });
  }

  substitute(
    sessionId: string,
    substituteTeacherId: string,
    reason?: string,
  ): Observable<{ success: boolean }> {
    return this.http.post<{ success: boolean }>(`${this.endpoint}/${sessionId}/substitute`, {
      substituteTeacherId,
      reason,
    });
  }

  reschedule(
    sessionId: string,
    newSessionDate: string,
    newStartTime: string,
    newEndTime: string,
    reason?: string,
  ): Observable<{ success: boolean }> {
    return this.http.post<{ success: boolean }>(`${this.endpoint}/${sessionId}/reschedule`, {
      newSessionDate,
      newStartTime,
      newEndTime,
      reason,
    });
  }

  // ── Batch operations ───────────────────────────────────────────

  batchAssignTeacher(input: BatchAssignInput): Observable<BatchAssignResult> {
    return this.http.patch<BatchAssignResult>(`${this.endpoint}/batch-assign-teacher`, input);
  }

  batchUpdateTime(input: BatchTimeInput): Observable<BatchActionResult> {
    return this.http.patch<BatchActionResult>(`${this.endpoint}/batch-update-time`, input);
  }

  batchCancel(input: BatchCancelInput): Observable<BatchActionResult> {
    return this.http.patch<BatchActionResult>(`${this.endpoint}/batch-cancel`, input);
  }

  batchUncancel(input: { sessionIds: string[]; dryRun?: boolean }): Observable<BatchActionResult> {
    return this.http.patch<BatchActionResult>(`${this.endpoint}/batch-uncancel`, input);
  }

  batchSubstitute(input: BatchSubstituteInput): Observable<BatchActionResult> {
    return this.http.patch<BatchActionResult>(`${this.endpoint}/batch-substitute`, input);
  }

  /** 回應另帶 `planned`（每堂落點），這裡只用到共同的欄位 */
  batchReschedule(input: BatchRescheduleInput): Observable<BatchActionResult> {
    return this.http.patch<BatchActionResult>(`${this.endpoint}/batch-reschedule`, input);
  }
}
