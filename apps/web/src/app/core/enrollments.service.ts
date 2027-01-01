import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { environment } from '@env/environment';
import type { GradeLevel } from './students.service';

/** 移除後那天就沒有課的餐（#3494）：今天的由行政決定；之後的一起取消，別校還有課的留著（#3468） */
export interface RemovalMeal {
  readonly date: string;
  readonly unitPrice: number;
  readonly today: boolean;
  /** 已經開進哪一張帳單；還沒開是 null */
  readonly invoiceId: string | null;
  /** 那天還有課的別校 */
  readonly campusNames: readonly string[];
}

export type TodayMealChoice = 'cancel' | 'keep';

/** 移除報名會動到什麼（#3280） */
export interface EnrollmentRemoval {
  /** 不能移除的原因；null＝可以 */
  readonly blocked: { readonly code: string; readonly message: string } | null;
  readonly invoices: readonly {
    readonly id: string;
    readonly invoiceNo: string | null;
    /** `void`＝整張作廢；`trim`＝只拿掉這班的明細 */
    readonly action: 'void' | 'trim';
    readonly amount: number;
  }[];
  /** 移除後沒有別的班、手上還有能用的到班卡 */
  readonly lastClassWithCard: boolean;
  readonly meals: readonly RemovalMeal[];
}

export type EnrollmentStatus = 'pending_payment' | 'active' | 'suspended' | 'withdrawal' | 'void';
/**
 * 計費模式。**掛在報名上不是班級上** —— 同一班可以同時有月繳生與期繳生
 * （kb/wiki/rules/billing-rules.md 規則 1）。取代了舊的 `PaymentCycle`：
 * 舊的 `semester` 對應到 `period`，差別是新制的「期」是機構自訂的日期區間。
 */
export type BillingMode = 'monthly' | 'period' | 'session_pack';

export const ENROLLMENT_STATUS_LABELS: Record<EnrollmentStatus, string> = {
  pending_payment: '待繳費',
  active: '在學',
  suspended: '停權中',
  withdrawal: '退班',
  void: '作廢',
};

export interface Enrollment {
  /** 只在 `hasInvoice=false`（未開單名單）時有：這位學生續課異動處理中（#1122） */
  renewalPending?: boolean;
  id: string;
  orgId: string;
  classId: string;
  className: string;
  campusId: string | null;
  campusName: string | null;
  courseId: string;
  courseName: string;
  studentId: string;
  studentName: string;
  studentSchool: string;
  studentGrade: string;
  status: EnrollmentStatus;
  billingMode: BillingMode | null;
  feeTemplateId: string | null;
  /** 談定的每月／每期金額，與價目表的定價分開（議價是常態） */
  agreedAmount: number | null;
  adjustmentNote: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  notes: string | null;
  /** 最近一次狀態變更的日期（#1314 EN5）；停權事件的日期只在這裡。舊資料為 null */
  statusChangedAt?: string | null;
  /** 停權／退班／作廢的原因；不再寫進 notes */
  statusReason?: string | null;
  /** 預定退班（#3405）：上到哪天、原因。已經退班還有值＝帳還沒算 */
  scheduledWithdrawal?: { lastDay: string; reason: string | null } | null;
  /** 跟著班結束的（收班或上到結束日，#3476）：班結束前的狀態；自己辦退班的、還沒結束的是 null */
  statusBeforeClassEnd?: EnrollmentStatus | null;
  /** 停權過幾次就幾段，舊到新（#3402）。`to`＝恢復那天，null＝沒恢復；沒有財務管理權限的拿不到 */
  suspensions?: { from: string; to: string | null; reason: string | null }[];
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  attendanceCount: number;
  /** 班目前有效的上課時段（#1314 SD1）。weekday：1=週一 … 7=週日 */
  classSchedule: {
    weekday: number;
    startTime: string;
    endTime: string;
    teacherName: string | null;
  }[];
  /** 各時段老師去重、以「、」連；沒有指派 → null */
  teacherName: string | null;
}

export interface ScheduleConflictWarning {
  studentId: string;
  conflictingClassId: string;
  conflictingClassName: string;
  conflictingCourseName: string;
  weekday: number;
  startTime: string;
  endTime: string;
}

export interface CreateEnrollmentInput {
  classId: string;
  studentId: string;
  billingMode: BillingMode;
  feeTemplateId: string;
  /** 0＝免收：要附 `adjustmentNote`，開 0 元的單、報名直接正式 */
  agreedAmount?: number;
  adjustmentNote?: string;
  effectiveFrom?: string;
  effectiveTo?: string | null;
  notes?: string;
  skipConflictCheck?: boolean;
  /** 報名一律開單（12-07）：同一個交易開第一期帳單。改 `amount` 要財務權限 */
  firstInvoice: {
    amount?: number;
    amountNote?: string;
    dueDate?: string;
    sessionCount?: number;
  };
}

/** 計費設定的草稿（R36，#3373） */
export interface BillingChangeInput {
  readonly billingMode: BillingMode;
  readonly feeTemplateId: string;
  /** null＝照方案定價；0＝免費 */
  readonly agreedAmount: number | null;
  readonly adjustmentNote: string | null;
  /** 待繳費改成堂數制要填 */
  readonly sessionCount: number | null;
}

/** 存了會怎樣：待繳費的作廢重開，付過錢的從哪天起用新方式 */
export interface BillingChangePlan {
  readonly reissue: {
    readonly invoiceId: string;
    readonly invoiceNo: string | null;
    readonly oldTotal: number;
    readonly newTotal: number;
    readonly dueDate: string | null;
    readonly note: string | null;
    readonly reported: boolean;
  } | null;
  readonly from: string | null;
  readonly sessionsLeft: number | null;
}

export interface EnrollmentListResponse {
  data: Enrollment[];
  meta: { total: number; page: number; pageSize: number; totalPages: number };
}

/** 報名進出的四種事件；判準在 API 的 `routes/enrollments/list-query.ts`（#1507） */
export type EnrollmentEventKind = 'joined' | 'left' | 'paused' | 'voided';

/** 列表與事件計數共用的篩選 —— 計數數的就是列表那一批 */
export interface EnrollmentFilterParams {
  classId?: string;
  studentId?: string;
  /** 部分姓名，一次篩出多位學生（#1100 #30） */
  studentName?: string;
  campusId?: string;
  status?: EnrollmentStatus;
  /** 用這個費用方案的報名（#1314 F1b） */
  feeTemplateId?: string;
  /** 期間內「發生過事情」：新報名、退班（含到期結束）、停權、作廢 */
  from?: string;
  to?: string;
}

/**
 * 期間內各事件的次數。數的是發生過的事、不是列：報了又退的人兩邊各算一次，
 * 所以加起來可以大於列表的 `meta.total`。
 */
export type EnrollmentEventCounts = Record<EnrollmentEventKind, number>;

export interface EnrollmentQueryParams extends EnrollmentFilterParams {
  /** 只留期間內發生過這種事件的列 */
  event?: EnrollmentEventKind;
  /** 預設 createdAt；進出總覽用 updatedAt，見 list-query.ts */
  sort?: 'createdAt' | 'updatedAt';
  /**
   * `false` = 從來沒開過任何帳單的報名（待開帳清單）；`true` = 開過的。
   *
   * 兩個方向在後端走**不同的 join**（`true` 用 `invoice_items!inner`，
   * `false` 用 left join 加 `is.null`）—— 這裡只要傳 boolean，別自己組 filter。
   */
  hasInvoice?: boolean;
  /** 只留結束日還沒過的（#3311，結束當天還算）：班級名單用；報名到期不改 status */
  current?: boolean;
  /** 配 `status`：跟著班結束的照結束前的狀態算（#3476），「還沒開單」用 */
  includeEnded?: boolean;
  page?: number;
  pageSize?: number;
}

export interface BatchCreateResultItem {
  studentId: string;
  status: 'enrolled' | 'already_exists' | 'error';
  enrollmentId?: string;
  /** 同交易開的第一張（enrolled 才有） */
  invoice?: FirstInvoiceResult;
  message?: string;
}

export interface FirstInvoiceResult {
  id: string;
  invoiceNo: string | null;
  amount: number;
  dueDate: string;
}

/**
 * 批次報名／複製名單的計費（擁有者 12-07 ②）：**整批一個方案**、照方案價，同交易每人開第一張。
 * 帶 `freeReason`＝整批不收費（#3592，要 manage_finance）：每位談定金額 0，之後每期也是。
 */
export interface BatchPlan {
  billingMode: BillingMode;
  feeTemplateId: string;
  /** 堂數制必填 */
  sessionCount?: number;
  /** 整批不收費的原因；堂數制不能帶 */
  freeReason?: string;
}

export interface BatchCreateInput extends BatchPlan {
  classId: string;
  studentIds: string[];
  skipConflictCheck?: boolean;
  /** 不給就是今天。名單補灌時往前調到開課日，過去的課堂名單才有人 */
  effectiveFrom?: string;
}

export interface BatchCreateResult {
  results: BatchCreateResultItem[];
  warnings?: ScheduleConflictWarning[];
}

export interface CreateEnrollmentResponse {
  data: Enrollment;
  warnings?: ScheduleConflictWarning[];
  /** 開出來的第一期帳單（0 元單 `amount` 是 0，報名已是正式） */
  invoice: FirstInvoiceResult;
}

/** 第一張帳單的試算；算在哪一期由伺服器決定（開課前先收的新生算在開課那期，#3529） */
export interface ProrationPreviewInput {
  /** 堂數制不折算，不用試算 */
  billingMode: 'monthly' | 'period';
  effectiveFrom: string;
  effectiveTo?: string | null;
  classId: string;
  feeTemplateId: string;
  /** 談定金額；給了就蓋過方案的定價 */
  agreedAmount?: number;
  /** 選好的學生：他在這班試聽的那堂不收學費（#3489） */
  studentId?: string;
  /** 一次報好幾個人：回 `trialCount` */
  studentIds?: readonly string[];
}

export interface ProrationPreview {
  /** 未按比例的原價 —— 讓行政看得出來折了多少 */
  fullAmount: number;
  amount: number;
  /**
   * 算式的說明（「依剩餘天數折算：31 天中讀 12 天，3,100 × 12 ÷ 31 ＝ 1,200」）。**跟金額一樣重要** ——
   * 只給一個數字的話沒有人知道它怎麼來的，也就沒有人敢改它，
   * 而規則 2 說金額永遠可以人工覆寫。整期都在讀時是 `null`（沒有東西要解釋）。
   */
  note: string | null;
  /** 算在哪一期：月繳「2 月」、期繳是期的名稱 */
  periodLabel: string;
  /** 報名比開課早時的開課日；其餘 null */
  opensOn: string | null;
  /** 報名那期已經沒課、算在下一堂課那期時，那堂哪天上；其餘 null（#3531） */
  nextLessonOn: string | null;
  /** `studentIds` 裡有幾位試聽過這班、金額會跟 `amount` 不一樣（#3489） */
  trialCount: number;
}

export interface CopyFromClassInput extends BatchPlan {
  targetClassId: string;
  sourceClassId: string;
  statuses: EnrollmentStatus[];
}

export interface CopyFromClassResult {
  copied: number;
  skipped: number;
  /** 開出去的第一張帳單金額合計 */
  invoicedTotal: number;
}

export interface BatchMatchItem {
  name: string;
  school: string;
  /** 檔案上選填的年級（#3762）：只拿來提示 */
  grade?: GradeLevel | null;
}

export interface BatchMatchCandidate {
  id: string;
  name: string;
  /** 年級代碼（J2） */
  grade: string;
  school: string;
  birthday: string | null;
  parentNames: string[];
  isActive: boolean;
  /** 已經在這個班 */
  enrolled: boolean;
}

/** 要逐列選的原因（API `lib/roster-match.ts`） */
export type BatchMatchReason = 'same_name' | 'inactive' | 'duplicate_rows' | 'grade_mismatch';

export interface BatchMatchResultItem {
  index: number;
  /** out_of_scope：同名同校的人只在呼叫者範圍外的分校（#2493），回應不帶任何個資 */
  status: 'matched' | 'ambiguous' | 'not_found' | 'already_enrolled' | 'out_of_scope';
  /** matched、already_enrolled：配到的是誰 */
  student?: BatchMatchCandidate;
  candidates?: BatchMatchCandidate[];
  reasons?: BatchMatchReason[];
  /** 別的分校也有同名同校的（不給是誰） */
  elsewhere?: boolean;
}

export interface BatchMatchResponse {
  results: BatchMatchResultItem[];
}

/** 恢復停權時一張帳單怎麼處理（#3455）：還沒繳的減不減、已經繳的退不退 */
export interface ResumeInvoice {
  readonly id: string;
  /** 例：1 月學費 */
  readonly title: string;
  readonly total: number;
  readonly paid: number;
  /** 最多少收多少＝這班在這張帳單剩下的學費 */
  readonly max: number;
  /** 停權期間錯過的課，由早到晚 */
  readonly dates: readonly string[];
}

export interface ResumePlan {
  readonly invoices: readonly ResumeInvoice[];
  /** 已經開的帳單裡，停權期間還沒排的課：到帳單改。`dates` 空的＝後面的課還沒排，數不出來 */
  readonly unscheduled: readonly {
    readonly id: string;
    readonly title: string;
    readonly dates: readonly string[];
  }[];
  /** 停權期間沒開到、恢復時補開的帳單。`uncounted`＝數不出停幾堂：這期還沒排課、或後面的課還沒排 */
  readonly newInvoices: readonly {
    readonly title: string;
    readonly amount: number;
    readonly uncounted: 'none_scheduled' | 'open_ended' | null;
  }[];
  /** 堂數制剩幾堂；不是堂數制為 null */
  readonly packRemaining: number | null;
  /** 班已滿時的人數；沒滿為 null */
  readonly full: { readonly taken: number; readonly quota: number } | null;
  /** 停權時取消掉的餐，恢復不會訂回 */
  readonly cancelledMeals: number;
  readonly pendingReports: number;
}

export interface ResumeInput {
  /** `amount`＝少收（退）多少，`null`＝全部照收；其餘是畫面上看到的，跟現在不同就回 409 */
  readonly invoices: readonly (Pick<ResumeInvoice, 'id' | 'total' | 'paid' | 'dates'> & {
    readonly amount: number | null;
  })[];
  readonly newInvoicesTotal: number;
  readonly note: string | null;
}

/** 退班時一張帳單的錢（#3300；#3477 起少收多少由財務填） */
/** 上了幾堂／幾天；`total` 0＝看不出共幾堂 */
export interface WithdrawalUsage {
  used: number;
  total: number;
  unit: 'session' | 'day';
  /** 停權沒來、還沒決定過的堂（#3580），不算在 `used` 裡 */
  suspended: number;
  /** 停權沒來、之前處理過的堂：算在 `used` 裡，不再問 */
  handled: number;
}

export interface WithdrawalPlanInvoice {
  id: string;
  invoiceNo: string | null;
  type: 'tuition' | 'session_pack';
  periodName: string | null;
  periodMonth: string | null;
  usage: WithdrawalUsage;
  /** 這班在這張帳單上的錢 */
  amount: number;
  /** 同一張帳單上別班、餐費的錢 */
  othersAmount: number;
  netPaid: number;
  /** 最多能少收多少：這班在這張帳單剩下的學費 */
  maxWaive: number;
  /** 最後上課日之後、這期還有幾堂：少收平均記到這幾堂，所以少收不能比堂數少（每堂至少 1 元） */
  laterSessions: number;
}

/** 最後上課日那期（含之前）還沒開學費的（#3478）：財務填多少，送出時當場開單；0 也開（0 元單） */
export interface WithdrawalUnbilled {
  periodMonth: string | null;
  billingPeriodId: string | null;
  periodName: string | null;
  usage: WithdrawalUsage;
  /** 這段到最後上課日要上幾堂（#3501 billed_sessions） */
  billedSessions: number | null;
}

export interface WithdrawalPlan {
  lastDay: string;
  /** 還沒上過課、可以選「一堂都不上」的人的開始日；其他人是 null（#3539） */
  startDay: string | null;
  /** 這份試算是一堂都不上：`lastDay` 是昨天 */
  noClass: boolean;
  minDay: string;
  /** 最晚能選哪天；沒有結束日是 null。晚於今天＝預定（#3405） */
  maxDay: string | null;
  today: string;
  /** 已經預定的；`due`：那天過了，等著算帳 */
  scheduled: { lastDay: string; reason: string; due: boolean } | null;
  finishToday: boolean;
  lastDayUntil: string | null;
  upcoming: string[];
  startedToday: boolean;
  pendingReports: { invoiceId: string; amount: number | null; last5: string | null }[];
  /** 這班的帳單，沒繳清、已繳清都列：每張填少收或全部照收 */
  invoices: WithdrawalPlanInvoice[];
  unbilled: WithdrawalUnbilled[];
  /** 還沒開帳、整段都在停權的月或期：不用開單，寫一行就好 */
  pausedPeriods: Pick<WithdrawalUnbilled, 'periodMonth' | 'billingPeriodId' | 'periodName'>[];
  /** `invoiceId`：已經開進哪一張；還沒開是 null */
  meals: { date: string; unitPrice: number; invoiceId: string | null }[];
  /** 吃過、還沒開進帳單的餐：照收，算進總額 */
  unbilledMeals: { count: number; amount: number };
}

/** 停權視窗要的（R48，#3403） */
export interface SuspensionPlan {
  today: string;
  /** 還有多少沒繳：只提醒 */
  unpaid: number;
  /** 明天起訂了的餐，那天在這間分校沒有別的課 */
  mealsAfter: WithdrawalPlan['meals'];
  mealsToday: WithdrawalPlan['meals'];
}

export interface WithdrawInput {
  /** 一堂都不上的不送日期，送 `noClass`：伺服器在送出當下算（過了午夜才按也對，#3539） */
  lastDay?: string;
  noClass?: true;
  finishToday: boolean;
  reason: string;
  /** `waive` null＝全部照收；`total`／`netPaid` 是畫面上看到的，跟伺服器的不同就 409 */
  invoices: { id: string; waive: number | null; total: number; netPaid: number }[];
  unbilled: { periodMonth: string | null; billingPeriodId: string | null; amount: number }[];
  /** 照收、少收、不收的原因（家長看不到）；跟退班原因分開 */
  keepNote: string | null;
  cancelMeals: string[];
}

/** 預定退班期間開的學費少收的一期；`hint`＝提醒的那句，跟財務收到的通知同一種寫法 */
export interface ShortBilledPeriod {
  readonly hint: string;
}

@Injectable({ providedIn: 'root' })
export class EnrollmentsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/api/enrollments`;

  list(params: EnrollmentQueryParams = {}): Observable<EnrollmentListResponse> {
    const query = this.toQuery(params);
    if (params.event) query.set('event', params.event);
    if (params.sort) query.set('sort', params.sort);
    // **`!== undefined` 不是 truthy 檢查** —— 待開帳清單要的正是 `false`，
    // 寫成 `if (params.hasInvoice)` 會把它靜靜地漏掉，然後撈回全部報名
    if (params.hasInvoice !== undefined) query.set('hasInvoice', String(params.hasInvoice));
    if (params.current) query.set('current', 'true');
    if (params.includeEnded) query.set('includeEnded', 'true');
    if (params.page) query.set('page', String(params.page));
    if (params.pageSize) query.set('pageSize', String(params.pageSize));
    return this.http.get<EnrollmentListResponse>(`${this.base}?${query}`);
  }

  getEventCounts(params: EnrollmentFilterParams = {}): Observable<{ data: EnrollmentEventCounts }> {
    return this.http.get<{ data: EnrollmentEventCounts }>(
      `${this.base}/event-counts?${this.toQuery(params)}`,
    );
  }

  private toQuery(params: EnrollmentFilterParams): URLSearchParams {
    const query = new URLSearchParams();
    if (params.classId) query.set('classId', params.classId);
    if (params.studentId) query.set('studentId', params.studentId);
    if (params.studentName) query.set('studentName', params.studentName);
    if (params.campusId) query.set('campusId', params.campusId);
    if (params.status) query.set('status', params.status);
    if (params.feeTemplateId) query.set('feeTemplateId', params.feeTemplateId);
    if (params.from) query.set('from', params.from);
    if (params.to) query.set('to', params.to);
    return query;
  }

  create(input: CreateEnrollmentInput): Observable<CreateEnrollmentResponse> {
    return this.http.post<CreateEnrollmentResponse>(this.base, input);
  }

  batchCreate(input: BatchCreateInput): Observable<BatchCreateResult> {
    return this.http.post<BatchCreateResult>(`${this.base}/batch`, input);
  }

  /** 試算改計費方式之後的結果，什麼都不寫 */
  previewBilling(id: string, input: BillingChangeInput): Observable<{ data: BillingChangePlan }> {
    return this.http.post<{ data: BillingChangePlan }>(`${this.base}/${id}/billing/preview`, input);
  }

  /** 照看到的試算存；帳單剛剛變了回 409 */
  changeBilling(
    id: string,
    input: BillingChangeInput,
    { reissue, from }: BillingChangePlan,
  ): Observable<{ data: Enrollment; plan: BillingChangePlan }> {
    return this.http.put<{ data: Enrollment; plan: BillingChangePlan }>(
      `${this.base}/${id}/billing`,
      { ...input, expected: { reissue, from } },
    );
  }

  suspensionPlan(id: string): Observable<{ data: SuspensionPlan }> {
    return this.http.get<{ data: SuspensionPlan }>(`${this.base}/${id}/suspension`);
  }

  /** 停權，連同勾選要取消的餐（#3403） */
  suspend(
    id: string,
    input: { reason: string; cancelMeals: string[] },
  ): Observable<{ data: { mealsCancelled: number } }> {
    return this.http.post<{ data: { mealsCancelled: number } }>(
      `${this.base}/${id}/suspension`,
      input,
    );
  }

  /** 退班視窗要的帳單、餐、能選的日期；改日期就帶 `lastDay` 再問一次（#3300） */
  withdrawalPlan(
    id: string,
    pick: { lastDay?: string; noClass?: boolean; finishToday?: boolean } = {},
  ): Observable<{ data: WithdrawalPlan }> {
    const params: Record<string, string> = {};
    if (pick.lastDay) params['lastDay'] = pick.lastDay;
    if (pick.noClass) params['noClass'] = 'true';
    if (pick.finishToday !== undefined) params['finishToday'] = String(pick.finishToday);
    return this.http.get<{ data: WithdrawalPlan }>(`${this.base}/${id}/withdrawal`, { params });
  }

  /** 退班：最後上課日、未繳帳單、之後的餐一次處理；要財務管理權限（#3300） */
  withdraw(
    id: string,
    input: WithdrawInput,
  ): Observable<{ data: { lastDay: string; due: number; refund: number } }> {
    return this.http.post<{ data: { lastDay: string; due: number; refund: number } }>(
      `${this.base}/${id}/withdrawal`,
      input,
    );
  }

  /** 預定退班、改日期：帳單先不動，那天過了再算（#3405）。`shortBilled`：預定期間開的學費少收了哪幾期（#3755） */
  scheduleWithdrawal(
    id: string,
    input: Pick<WithdrawInput, 'lastDay' | 'reason' | 'cancelMeals'>,
  ): Observable<{ data: { shortBilled: ShortBilledPeriod[] } }> {
    return this.http.put<{ data: { shortBilled: ShortBilledPeriod[] } }>(
      `${this.base}/${id}/scheduled-withdrawal`,
      input,
    );
  }

  cancelScheduledWithdrawal(
    id: string,
  ): Observable<{ data: { shortBilled: ShortBilledPeriod[] } }> {
    return this.http.delete<{ data: { shortBilled: ShortBilledPeriod[] } }>(
      `${this.base}/${id}/scheduled-withdrawal`,
    );
  }

  /** 移除前先問：能不能移除、哪些帳單會怎樣（#3280） */
  removal(id: string): Observable<{ data: EnrollmentRemoval }> {
    return this.http.get<{ data: EnrollmentRemoval }>(`${this.base}/${id}/removal`);
  }

  /** `todayMeal`：今天有訂餐時一定要給 */
  delete(id: string, todayMeal?: TodayMealChoice): Observable<void> {
    return this.http.delete<void>(`${this.base}/${id}`, {
      params: todayMeal ? { todayMeal } : {},
    });
  }

  batchMatch(classId: string, items: BatchMatchItem[]): Observable<BatchMatchResponse> {
    return this.http.post<BatchMatchResponse>(`${this.base}/batch-match`, { classId, items });
  }

  copyFromClass(input: CopyFromClassInput): Observable<CopyFromClassResult> {
    return this.http.post<CopyFromClassResult>(`${this.base}/copy-from-class`, input);
  }

  /**
   * 第一張帳單的試算（不寫入），跟真的開單走同一支。要用的期還沒建回 409 `NO_BILLING_PERIOD`，
   * 句子寫好要建哪一期。
   */
  prorationPreview(input: ProrationPreviewInput): Observable<ProrationPreview> {
    return this.http.post<ProrationPreview>(`${this.base}/proration-preview`, input);
  }

  /** 恢復停權前先看：錯過哪些堂、每張帳單怎麼選、會補開什麼（不寫入） */
  resumePlan(id: string): Observable<{ data: ResumePlan }> {
    return this.http.post<{ data: ResumePlan }>(`${this.base}/${id}/resume/preview`, {});
  }

  resume(id: string, input: ResumeInput): Observable<{ data: { refundable: number } }> {
    return this.http.post<{ data: { refundable: number } }>(`${this.base}/${id}/resume`, input);
  }
}
