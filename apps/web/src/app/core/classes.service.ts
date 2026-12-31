import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '@env/environment';
import type { SchoolCalendarKind } from './schools.service';

export interface Schedule {
  id: string;
  classId: string;
  weekday: number; // 1=Monday, 7=Sunday
  startTime: string; // HH:mm:ss
  endTime: string;
  teacherId: string | null;
  teacherName?: string;
  /** 從哪天起生效（含，#1100 #22） */
  effectiveFrom: string;
  effectiveTo: string | null;
  /** 指定的教室（#1796）；null = 不指定 */
  classroomId: string | null;
  classroomName: string | null;
}

export interface Class {
  id: string;
  orgId: string;
  campusId: string;
  courseId: string;
  courseName?: string;
  /** 所屬課程啟用與否（只有列表給，#2735 課程管理） */
  courseIsActive?: boolean;
  subjectId?: string | null;
  subjectName?: string | null;
  campusName?: string;
  name: string;
  maxStudents: number;
  /** 在籍人數（A6「17／24 人」）。列表 API 還沒帶時是 undefined，畫面退回「上限 N 人」 */
  enrolledCount?: number;
  /** 列表才有：其中待繳費的（#3377） */
  pendingCount?: number;
  /**
   * 最近一場有成績的校內考（#1314 G6，列表才有）。`avgScore` 是該場自己的尺度（配 `totalScore`），
   * 只含 scored；`null`＝沒考過；`undefined`＝API 沒帶或查詢失敗，缺值不畫
   */
  latestExam?: {
    examId: string;
    name: string;
    examDate: string;
    totalScore: number;
    avgScore: number | null;
    failCount: number;
    absentCount: number;
  } | null;
  /** 適用年級的合併值（班級沒填＝課程的）；列表、家長端看這個 */
  gradeLevels: string[];
  /** 班級自己存的年級，空＝沿用課程（#2089）；只給班級表單分辨「沿用」用 */
  ownGradeLevels?: string[];
  nextClassId: string | null;
  isActive: boolean;
  /**
   * 國小／國中模式的開關（kb/wiki/rules/contact-book-rules.md 規則 2）。
   * 開 = 這個班用個人聯絡簿；關 = 走 class_logs 教務日誌。
   */
  usesContactBook: boolean;
  /**
   * 目錄參考價的範本（#1175）。只有 id，金額去價目表讀。原本價目只給財務看；#2296 SD9 報名開單、
   * 報名一律開單（12-07）後改成**有報名權限就看得到價目**（報名的人要跟家長講價錢）。設定它仍要 `manage_finance`
   */
  defaultFeeTemplateId?: string | null;
  /** 家長端「推薦加選」的人工標記（#1118） */
  isRecommended?: boolean;
  /** 出現在匿名的公開報名／試聽表單（#1665 Q5）；DB 預設 true。家長端不受影響 */
  isPublicEnrollment?: boolean;
  /** 開放試聽（擁有者 12-08）：公開與家長端都看它；DB 預設 true */
  isTrialOpen?: boolean;
  scheduleCount?: number;
  /** 單筆才有：班延期後，幾位的學費要改期（#3529） */
  periodMoveCount?: number;
  scheduleTeacherIds?: string[];
  hasUpcomingSessions?: boolean;
  // 由 API 判（lib/class-past-sessions.ts，#2544）：點名制看 completed、日到班看日期且沒停課
  hasPastSessions?: boolean;
  upcomingCancelledCount?: number;
  upcomingUnassignedCount?: number;
  upcomingClassConflictCount?: number;
  upcomingTeacherConflictCount?: number;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string | null;
  updatedByName?: string | null;
  startDate?: string | null; // 'yyyy-MM-dd'
  endDate?: string | null;
  schedules?: Schedule[];
}

export interface ClassListResponse {
  data: Class[];
  meta: {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
  };
}

export interface ClassQueryParams {
  page?: number;
  pageSize?: number;
  search?: string;
  campusId?: string;
  courseId?: string;
  isActive?: boolean;
  includeHistorical?: boolean; // 新增
  historicalFrom?: string; // 新增 'yyyy-MM-dd'
  historicalTo?: string; // 新增 'yyyy-MM-dd'
}

export interface CreateClassInput {
  courseId: string;
  name: string;
  maxStudents?: number;
  gradeLevels?: string[];
  nextClassId?: string | null;
  usesContactBook?: boolean;
  /** 要 `manage_finance`；沒有時不要帶這個 key（帶了整筆 403） */
  defaultFeeTemplateId?: string | null;
  isRecommended?: boolean;
  isPublicEnrollment?: boolean;
  isTrialOpen?: boolean;
  /** 不給＝DB 預設啟用 */
  isActive?: boolean;
  startDate?: string | null;
  endDate?: string | null;
}

export interface UpdateClassInput {
  name?: string;
  maxStudents?: number;
  gradeLevels?: string[];
  nextClassId?: string | null;
  usesContactBook?: boolean;
  /** 要 `manage_finance`；沒有時不要帶這個 key（帶了整筆 403） */
  defaultFeeTemplateId?: string | null;
  isRecommended?: boolean;
  isPublicEnrollment?: boolean;
  isTrialOpen?: boolean;
  startDate?: string | null;
  endDate?: string | null;
  isActive?: boolean;
}

export interface CreateScheduleInput {
  weekday: number;
  startTime: string;
  endTime: string;
  teacherId: string | null;
  /** 新增時沒帶＝班級開課日（沒有就今天） */
  effectiveFrom?: string;
  effectiveTo?: string | null;
  /** 要跟班級同一個分校（API 不同分校回 409）；null = 不指定 */
  classroomId?: string | null;
}

/** 「從某日起改時段」（#1100 #22）：舊時段止於 fromDate 前一天、新時段從 fromDate 起 */
export interface SplitScheduleInput {
  fromDate: string;
  weekday: number;
  startTime: string;
  endTime: string;
  teacherId: string | null;
  classroomId: string | null;
  /** 不要排課的日子；不給＝照預覽 `dates` 的預設（#3482） */
  excludeDates?: string[];
  /** true＝只預覽，什麼都不寫 */
  dryRun?: boolean;
}

export type SplitKeptReason =
  'status' | 'attendance' | 'schedule_change' | 'leave' | 'makeup' | 'waiver';

export interface SplitScheduleResult {
  dryRun: boolean;
  newSchedule: Schedule | null;
  /** 刪掉、由新時段重產的舊課堂數 */
  removedCount: number;
  createdCount: number;
  /** 重排會碰到的每一天；`skipReason` 有值＝預設不排（原本沒有課／舊課有資料會留著，#3482） */
  dates: Array<{ sessionDate: string; skipReason: 'no_session' | 'kept' | null }>;
  /** 有資料而保留的舊課堂，要行政自己用「批次改時間」處理 */
  kept: Array<{ id: string; sessionDate: string; startTime: string; reasons: SplitKeptReason[] }>;
}

/** 產生課堂的學校行事曆疊圖一筆（#1160）：這班在讀學生的學校、跟區間重疊的事件 */
export interface ClassSchoolCalendarEvent {
  readonly kind: SchoolCalendarKind;
  readonly startDate: string;
  readonly endDate: string;
  readonly note: string | null;
  readonly schoolId: string;
  readonly schoolName: string;
  /** 該校在這班有幾位在讀學生 */
  readonly studentCount: number;
}

export interface SessionPreview {
  sessionDate: string;
  startTime: string;
  endTime: string;
  teacherId: string | null;
  teacherName?: string;
  weekday: number;
  exists: boolean;
  /** 這格原本的課已經調到哪天（#3625）；沒調過＝null */
  movedTo: string | null;
}

export interface CheckConflictScheduleInput {
  weekday: number;
  startTime: string;
  endTime: string;
  teacherId: string | null;
  /** 生效起始日（#1100 #22）；新增的還沒有＝null（不限起點） */
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
}

export interface ScheduleConflict {
  scheduleIndex: number;
  teacherName: string;
  conflictingClassId: string;
  conflictingClassName: string;
  conflictingCourseName: string;
  conflictingWeekday: number;
  conflictingStartTime: string;
  conflictingEndTime: string;
}

export interface BatchAssignTimeRangeInput {
  startTime: string;
  endTime: string;
}

export type BatchAssignMode = 'skip-conflicts' | 'strict' | 'force';

export interface BatchAssignTeacherInput {
  from: string;
  to: string;
  toTeacherId: string;
  weekday?: number[];
  timeRanges?: BatchAssignTimeRangeInput[];
  mode?: BatchAssignMode;
  includeAssigned?: boolean;
  dryRun?: boolean;
}

export interface BatchAssignConflict {
  sessionId: string;
  sessionDate: string;
  startTime: string;
  endTime: string;
  conflictWithSessionId: string;
}

export interface BatchAssignTeacherResult {
  updated: number;
  skippedConflicts: number;
  skippedNotEligible: number;
  conflicts: BatchAssignConflict[];
  dryRun: boolean;
}

export type BatchSessionConflictReason =
  | 'status_not_editable'
  | 'already_held'
  | 'status_not_cancellable'
  | 'status_not_reopenable'
  | 'class_conflict'
  | 'teacher_conflict'
  | 'makeup_target_already_covered';

export interface BatchSessionConflict {
  sessionId: string;
  sessionDate: string;
  reason: BatchSessionConflictReason;
  detail: string;
  conflictingSessionId?: string;
}

export interface BatchSessionActionResult {
  updated: number;
  skipped: number;
  processableIds: string[];
  conflicts: BatchSessionConflict[];
  dryRun: boolean;
}

export interface BatchUpdateSessionTimeInput {
  sessionIds: string[];
  startTime: string;
  endTime: string;
  dryRun?: boolean;
}

export interface GenerateSessionsResult {
  createdAssigned: number;
  createdUnassigned: number;
  skippedExisting: number;
  skippedNoTeacher: number;
  totalPlanned: number;
}

/** 改結束日到 `endDate`（不早於今天），或停用（今天結束） */
export type ClassEndTarget = { readonly endDate: string } | { readonly deactivate: true };

export interface ClassEndPreview {
  readonly className: string;
  readonly campusName: string;
  readonly fromDate: string | null;
  /** 這次算的結束日（停用＝台北今天） */
  readonly endDate: string;
  readonly sessions: {
    readonly count: number;
    readonly first: string | null;
    readonly last: string | null;
  };
  /** 結束日之後、固定課表上該有但還沒產生的課（#3404）：不算進取消的堂數 */
  readonly unscheduled: {
    readonly count: number;
    readonly first: string | null;
    readonly last: string | null;
  };
  /** 結束日以前、照固定課表有課但沒有排的日子 */
  readonly missedDates: readonly string[];
  readonly ending: readonly { readonly enrollmentId: string; readonly name: string }[];
  readonly meals: readonly {
    readonly enrollmentId: string;
    readonly name: string;
    readonly count: number;
  }[];
  readonly paidAfter: readonly {
    readonly enrollmentId: string;
    readonly name: string;
    readonly label: string;
    /** 堂數制剩堂是 null */
    readonly paid: number | null;
  }[];
  /** 停用時今天訂了的餐：勾了才取消 */
  readonly todayMeals: readonly { readonly mealId: string; readonly name: string }[];
  /** 之後的餐：這間分校那天沒課了、別校（`campusNames`）還有課；勾了才取消 */
  readonly elsewhereMeals: readonly {
    readonly mealId: string;
    readonly name: string;
    readonly date: string;
    /** 餐訂在哪校 */
    readonly campusName: string;
    readonly campusNames: readonly string[];
  }[];
  /** 排在會取消的課上的試聽：只列 */
  readonly trials: readonly {
    readonly requestId: string;
    readonly name: string;
    readonly dates: readonly string[];
  }[];
  /** 想報這班、還沒處理的申請：只列。沒有 manage_students 時是空的，只看 `requestCount` */
  readonly requests: readonly {
    readonly id: string;
    readonly name: string;
    readonly waitlist: boolean;
  }[];
  readonly requestCount: number;
  /** 有已繳之後的錢的人數；沒有 manage_finance 時 `paidAfter` 是空的，只看這個 */
  readonly paidAfterCount: number;
}

/** 一次停用好幾班（#3454）：預覽與執行同一種形狀 */
export interface BatchClassEnd {
  readonly endDate: string;
  readonly classes: readonly {
    readonly classId: string;
    readonly className: string;
    readonly campusName: string;
    /** 班早就結束了就是原結束日，不往後改 */
    readonly endDate: string;
    readonly sessionCount: number;
    readonly unscheduledCount: number;
    readonly missedDates: ClassEndPreview['missedDates'];
    readonly endingCount: number;
    readonly trials: ClassEndPreview['trials'];
    readonly requestCount: number;
    readonly paidAfter: ClassEndPreview['paidAfter'];
    readonly paidAfterCount: number;
  }[];
  /** 整批合計、一位一列：一份餐可能同時跟兩班有關，不分班 */
  readonly meals: readonly {
    readonly studentId: string;
    readonly name: string;
    readonly count: number;
  }[];
  /** 整批的今天的餐：勾了才取消 */
  readonly todayMeals: ClassEndPreview['todayMeals'];
  /** 整批都停用後，別校還有課的餐：勾了才取消 */
  readonly elsewhereMeals: ClassEndPreview['elsewhereMeals'];
}

/** `batch-end` 一次最多幾班（後端同值，超過 400） */
export const BATCH_END_MAX = 50;

/** 恢復開班、延長、改結束日的預覽（#3469）；`endDate` null＝不設結束日 */
export interface ClassReopenPreview {
  readonly className: string;
  /** 已經結束（含停用）、還在上、還沒開課 */
  readonly stage: 'ended' | 'running' | 'upcoming';
  readonly fromDate: string | null;
  readonly endDate: string | null;
  readonly maxStudents: number;
  readonly students: readonly {
    readonly enrollmentId: string;
    readonly name: string;
    readonly status: string;
    /** false＝不能勾，原因在 `note` */
    readonly selectable: boolean;
    /** 先勾好 */
    readonly selected: boolean;
    readonly note: string | null;
    /** 勾了會上到哪天 */
    readonly until: string | null;
    /** 收班後少收過：有 manage_finance 的是金額，其他人只有 true */
    readonly waived: number | boolean | null;
    /** 堂數制還剩幾堂；不是堂數制是 null */
    readonly packLeft: number | null;
  }[];
  /** 收班取消、可以排回的課 */
  readonly sessions: readonly {
    readonly sessionId: string;
    readonly date: string;
    readonly startTime: string;
    readonly endTime: string;
    /** 收班時還沒排、系統補建的 */
    readonly unscheduled: boolean;
    /** 不能排回的原因 */
    readonly blocked: string | null;
    readonly teacherGone: boolean;
    /** 有補課名單：排回就會通知名單上的家長 */
    readonly listed: boolean;
  }[];
  /** 收班時跟著取消的家長申請：哪幾位學生的 */
  readonly cancelledRequests: readonly string[];
  readonly cancelledMeals: readonly { readonly name: string; readonly dates: readonly string[] }[];
  /** 只有執行會回：排回的課有幾位刷過卡卻沒補到出席；null＝不知道幾位 */
  readonly attendanceBackfillFailed?: number | null;
}

export interface ClassReopenInput {
  readonly endDate: string | null;
  readonly enrollmentIds: readonly string[];
  readonly sessionIds: readonly string[];
  readonly notifyParents: boolean;
}

/** 班級快結束的提示（#3362） */
export interface ClassEndingNotice {
  readonly endDate: string;
  /** 在班學生數（#3311 判準） */
  readonly currentCount: number;
  /** 已通知家長的日期（台北）；沒發過是 null */
  readonly parentsNotifiedOn: string | null;
}

@Injectable({ providedIn: 'root' })
export class ClassesService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = environment.apiUrl;
  private readonly endpoint = `${this.baseUrl}/api/classes`;

  list(params?: ClassQueryParams): Observable<ClassListResponse> {
    return this.http.get<ClassListResponse>(this.endpoint, {
      params: this.toListParams(params),
    });
  }

  get(id: string): Observable<{ data: Class }> {
    return this.http.get<{ data: Class }>(`${this.endpoint}/${id}`);
  }

  create(input: CreateClassInput): Observable<{ data: Class }> {
    return this.http.post<{ data: Class }>(this.endpoint, input);
  }

  update(id: string, input: UpdateClassInput): Observable<{ data: Class }> {
    return this.http.put<{ data: Class }>(`${this.endpoint}/${id}`, input);
  }

  /** #3362：結束日前 14 天內的提示；不在窗內 data 是 null */
  getEndingNotice(id: string): Observable<{ data: ClassEndingNotice | null }> {
    return this.http.get<{ data: ClassEndingNotice | null }>(
      `${this.endpoint}/${id}/ending-notice`,
    );
  }

  /** #3362：通知在班學生的家長這班快結束了；同一個結束日第二次回 409 ALREADY_SENT（帶 notifiedOn） */
  notifyEndingParents(id: string): Observable<{ data: { endDate: string; parents: number } }> {
    return this.http.post<{ data: { endDate: string; parents: number } }>(
      `${this.endpoint}/${id}/notify-ending-parents`,
      {},
    );
  }

  delete(id: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(`${this.endpoint}/${id}`);
  }

  addSchedule(classId: string, input: CreateScheduleInput): Observable<{ data: Schedule }> {
    return this.http.post<{ data: Schedule }>(`${this.endpoint}/${classId}/schedules`, input);
  }

  updateSchedule(
    classId: string,
    scheduleId: string,
    input: Partial<CreateScheduleInput>,
  ): Observable<{ data: Schedule }> {
    return this.http.put<{ data: Schedule }>(
      `${this.endpoint}/${classId}/schedules/${scheduleId}`,
      input,
    );
  }

  splitSchedule(
    classId: string,
    scheduleId: string,
    input: SplitScheduleInput,
  ): Observable<{ data: SplitScheduleResult }> {
    return this.http.post<{ data: SplitScheduleResult }>(
      `${this.endpoint}/${classId}/schedules/${scheduleId}/split`,
      input,
    );
  }

  deleteSchedule(classId: string, scheduleId: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(
      `${this.endpoint}/${classId}/schedules/${scheduleId}`,
    );
  }

  previewSessions(
    classId: string,
    from: string,
    to: string,
    excludeDates?: string[],
  ): Observable<{ data: SessionPreview[] }> {
    const params: Record<string, string> = { from, to };
    if (excludeDates && excludeDates.length > 0) {
      params['excludeDates'] = excludeDates.join(',');
    }
    return this.http.get<{ data: SessionPreview[] }>(
      `${this.endpoint}/${classId}/sessions/preview`,
      { params },
    );
  }

  /** `meta.studentCount` 為 0 ＝這班還沒有在讀學生（畫面寫原因、不疊，#1160 Q3） */
  schoolCalendar(
    classId: string,
    from: string,
    to: string,
  ): Observable<{ data: ClassSchoolCalendarEvent[]; meta: { studentCount: number } }> {
    return this.http.get<{ data: ClassSchoolCalendarEvent[]; meta: { studentCount: number } }>(
      `${this.endpoint}/${classId}/school-calendar`,
      { params: { from, to } },
    );
  }

  generateSessions(
    classId: string,
    from: string,
    to: string,
    excludeDates?: string[],
  ): Observable<GenerateSessionsResult> {
    return this.http.post<GenerateSessionsResult>(`${this.endpoint}/${classId}/sessions/generate`, {
      from,
      to,
      ...(excludeDates && excludeDates.length > 0 ? { excludeDates } : {}),
    });
  }

  checkScheduleConflicts(
    schedules: CheckConflictScheduleInput[],
    excludeClassId?: string,
  ): Observable<{ conflicts: ScheduleConflict[] }> {
    return this.http.post<{ conflicts: ScheduleConflict[] }>(`${this.endpoint}/check-conflicts`, {
      schedules,
      ...(excludeClassId ? { excludeClassId } : {}),
    });
  }

  batchAssignTeacher(
    classId: string,
    input: BatchAssignTeacherInput,
  ): Observable<BatchAssignTeacherResult> {
    return this.http.patch<BatchAssignTeacherResult>(
      `${this.endpoint}/${classId}/sessions/batch-assign-teacher`,
      input,
    );
  }

  batchUpdateSessionTime(
    classId: string,
    input: BatchUpdateSessionTimeInput,
  ): Observable<BatchSessionActionResult> {
    return this.http.patch<BatchSessionActionResult>(
      `${this.endpoint}/${classId}/sessions/batch-update-time`,
      input,
    );
  }

  /** 批次停用前的預覽：什麼都不寫、不通知 */
  batchEndPreview(ids: readonly string[]): Observable<{ data: BatchClassEnd }> {
    return this.http.post<{ data: BatchClassEnd }>(`${this.endpoint}/batch-end-preview`, { ids });
  }

  /** 一次停用好幾班：一班失敗整批不動 */
  batchEnd(
    ids: readonly string[],
    cancelMealIds: readonly string[] = [],
  ): Observable<{ data: BatchClassEnd }> {
    return this.http.post<{ data: BatchClassEnd }>(`${this.endpoint}/batch-end`, {
      ids,
      ...(cancelMealIds.length > 0 ? { cancelMealIds } : {}),
    });
  }

  batchDelete(
    ids: string[],
  ): Observable<{ deleted: number; deletedIds: string[]; skipped: number }> {
    return this.http.delete<{ deleted: number; deletedIds: string[]; skipped: number }>(
      `${this.endpoint}/batch`,
      { body: { ids } },
    );
  }

  /** 提前結束／停用前的預覽（R29，#3365）：停用＝今天結束 */
  endPreview(id: string, target: ClassEndTarget): Observable<{ data: ClassEndPreview }> {
    const params: Record<string, string> = {};
    if ('deactivate' in target) params['deactivate'] = 'true';
    else params['endDate'] = target.endDate;
    return this.http.get<{ data: ClassEndPreview }>(`${this.endpoint}/${id}/end-preview`, {
      params,
    });
  }

  /** 恢復開班、延長、改結束日前的預覽：什麼都不寫（#3469） */
  reopenPreview(id: string, endDate: string | null): Observable<{ data: ClassReopenPreview }> {
    return this.http.get<{ data: ClassReopenPreview }>(`${this.endpoint}/${id}/reopen-preview`, {
      params: endDate ? { endDate } : {},
    });
  }

  reopen(id: string, input: ClassReopenInput): Observable<{ data: ClassReopenPreview }> {
    return this.http.post<{ data: ClassReopenPreview }>(`${this.endpoint}/${id}/reopen`, input);
  }

  /** 一次做完：取消之後的課、結束報名、取消之後的餐，通知家長與財務 */
  end(
    id: string,
    target: ClassEndTarget & { readonly cancelMealIds?: readonly string[] },
  ): Observable<{ data: ClassEndPreview }> {
    return this.http.post<{ data: ClassEndPreview }>(`${this.endpoint}/${id}/end`, target);
  }

  private toListParams(params?: ClassQueryParams): Record<string, string | number | boolean> {
    if (!params) return {};

    const query: Record<string, string | number | boolean> = {};
    if (params.page !== undefined) query['page'] = params.page;
    if (params.pageSize !== undefined) query['pageSize'] = params.pageSize;
    if (params.search !== undefined) query['search'] = params.search;
    if (params.campusId !== undefined) query['campusId'] = params.campusId;
    if (params.courseId !== undefined) query['courseId'] = params.courseId;
    if (params.isActive !== undefined) query['isActive'] = params.isActive;
    if (params.includeHistorical) query['includeHistorical'] = 'true';
    if (params.historicalFrom) query['historicalFrom'] = params.historicalFrom;
    if (params.historicalTo) query['historicalTo'] = params.historicalTo;

    return query;
  }
}
