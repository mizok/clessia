import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable, forkJoin, map, mergeMap, of } from 'rxjs';
import { environment } from '@env/environment';
import type { CampusCounts } from './campus-context.service';
import type { CardBlockedReason } from './checkin-cards.service';

export type GradeLevel =
  'P1' | 'P2' | 'P3' | 'P4' | 'P5' | 'P6' | 'J1' | 'J2' | 'J3' | 'S1' | 'S2' | 'S3';

export type StudentGender = 'male' | 'female' | 'prefer_not_to_say';

export interface Student {
  id: string;
  orgId: string;
  name: string;
  grade: GradeLevel;
  school: { id: string; name: string; shortName: string | null } | null;
  birthday: string | null;
  gender: StudentGender | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  notes: string | null;
  isActive: boolean;
  parentNames: string[];
  /** 主要家長電話：只有 `/api/students` 列表回、只有管理員有值（#1138），老師是 null */
  primaryParentPhone?: string | null;
  /** 列表、而且有算的時候才有（#1314 SL1）。null = 今天沒有他的課 */
  todayStatus?: { state: StudentTodayState; dueAt: string | null; arrivedAt: string | null } | null;
  /** 列表才有（#1314 SL2）：任一待繳費 → pending_payment；否則在籍 → active；停權 → suspended；只剩退班 → withdrawal；沒報名 → null */
  enrollmentState?: 'pending_payment' | 'active' | 'suspended' | 'withdrawal' | null;
  campusNames: string[];
  /** 在籍班級名稱，老師端用來分組 */
  classNames: string[];
  /** 列表才有：在籍班級的 id 與名稱，範圍同 classNames（老師端依班分章、面板用班 id 查「這班」） */
  /** `endedOn`：老師端，班已結束（結束後 30 天內還列著，#3527）時的班結束日 */
  classes?: { id: string; name: string; endedOn?: string }[];
  hasEnrollments: boolean;
  /** 列表才有（#2053）：有有效到班卡。false＝要發卡 */
  hasActiveCard?: boolean;
  /** 列表才有、只給管理員（#3241）：不用到班卡的原因；null＝要卡 */
  cardBlockedReason?: CardBlockedReason | null;
  /** 列表才有（學生帳號 v1）：有登入帳號（不分停用與否） */
  hasAccount?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface StudentDetailParent {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  relation: string | null;
  isPrimary: boolean;
}

/** 學生自己的登入帳號（學生帳號 v1）。只有手機時 email 是 null */
export interface StudentAccount {
  userId: string;
  email: string | null;
  phone: string | null;
  /** 行政「停用帳號」；學生本身停用時一樣登不進來 */
  active: boolean;
}

export interface StudentDetail extends Student {
  parents: StudentDetailParent[];
  /** 沒有帳號 → null；老師端一律 null */
  account: StudentAccount | null;
}

export interface StudentListResponse {
  data: Student[];
  summary: {
    total: number;
    activeCount: number;
    /** 依年級分章（#1314 SL3）：高年級在前（S3→P1，同列表排序）、每級都有；吃列表篩選但不吃 grade */
    byGrade: { grade: GradeLevel; count: number }[];
    /** 今日到班各狀態人數（#1314 SL1）。只套分校範圍；沒算或逐堂點名模式 → null */
    today?: Record<StudentTodayFilter, number> | null;
    /** 分校 chip 的人數（報名所在分校；在籍、不受其他篩選影響）。老師端是 null */
    campusCounts: CampusCounts | null;
  };
  meta: {
    total: number;
    page: number;
    pageSize: number;
    totalPages: number;
    /** 受限分校打的字跟別的分校某位學生全名一樣（#3762）：只說有、不說是誰 */
    elsewhere?: boolean;
  };
}

/**
 * 學生檔案的到班格（#1314 SD2）：區間內他有課的每一天一格。
 * 日到班分校看打卡、逐堂分校看出勤紀錄（依班的分校判）；late 當到
 */
/** `untaken`＝隨堂分校上完了沒有人點名，不等於缺席（#3240） */
/** `unconfirmed`：日到班分校的試聽，課開始了還沒有人確認他到了（#3341） */
export type AttendanceState =
  | 'came'
  | 'absent'
  | 'untaken'
  /** 日到班：那天整間分校沒有任何一張卡（#3281） */
  | 'no_data'
  | 'unconfirmed'
  | 'on_leave'
  /** 停權期間、繳費前（#3402）：不算該到、不算沒到 */
  | 'suspended'
  | 'unpaid'
  | 'cancelled'
  | 'future';

export interface AttendanceDay {
  date: string;
  state: AttendanceState;
  /** 那天的課全在日到班分校（#2500）：這種天的 absent 是「沒刷卡」，不是點過名的缺席 */
  dailyCheckin: boolean;
  /** 那天只有試聽的課：標「試聽」，不進該到／沒到的數字（#3341） */
  trial?: boolean;
  sessions: {
    sessionId: string;
    className: string;
    startTime: string | null;
    status: string;
    /** 人工出勤紀錄（#3294）；沒有是 null */
    attendance?: 'present' | 'absent' | 'on_leave' | null;
  }[];
}

/** `due` = 非停課非未來的天數（「到班 came／due 天」） */
export interface AttendanceSummary {
  due: number;
  came: number;
  absentDates: string[];
}

/** 隨堂分校的一堂（判定同格子，逐堂不合併） */
export interface AttendanceSessionRow {
  sessionId: string;
  date: string;
  classId: string;
  className: string;
  startTime: string | null;
  endTime: string | null;
  trial?: boolean;
  state: AttendanceState;
}

/** 出勤章按分校分組（擁有者 12-06）：日到班給格子，隨堂給逐堂 */
export type AttendanceCampus =
  | {
      campusId: string;
      name: string;
      mode: 'daily_checkin';
      days: AttendanceDay[];
      summary: AttendanceSummary;
    }
  | { campusId: string; name: string; mode: 'per_session'; sessions: AttendanceSessionRow[] };

export interface StudentAttendanceDays {
  /** 全學生（任一校有到就算那天）：色面、紀錄時間軸、老師端學生卡讀這裡 */
  days: AttendanceDay[];
  summary: AttendanceSummary;
  today: { startTime: string | null } | null;
  /** 區間內今天之後的第一堂（區間外不找） */
  nextSession: { date: string; startTime: string | null; className: string } | null;
  /** 有他的課的分校，依校名排 */
  campuses: AttendanceCampus[];
}

/** 今日到班（#1314 SL1）。判準跟作業台同一份（後端 `lib/today-attendance.ts`） */
export type StudentTodayState = 'arrived' | 'on_leave' | 'missing' | 'unconfirmed' | 'not_yet';
export type StudentTodayFilter = 'any' | StudentTodayState;

export interface StudentQueryParams {
  search?: string;
  searchScope?: 'default' | 'student_name';
  grade?: GradeLevel;
  /** 分校 chip（多選，報名所在分校）：只能縮小範圍，後端取交集 */
  campusIds?: readonly string[];
  /** 「未報名」chip：連一筆報名都沒有的學生一起列（只對不受分校限制的人生效） */
  includeUnassigned?: boolean;
  page?: number;
  pageSize?: number;
  isActive?: boolean;
  schoolId?: string | null;
  /** 老師端用。實際範圍由後端依角色決定，這個旗標只是意圖 */
  taughtByMe?: boolean;
  /** 今日到班篩選。逐堂點名模式的分校 → 400 `TODAY_UNSUPPORTED_MODE` */
  today?: StudentTodayFilter;
  /** `false` = 不算今日到班（只要總數的呼叫用）。後端預設第一頁才算 */
  withToday?: boolean;
  /** 學制跟年級不合（#1820）：學校學制跟年級不同；未分類學校不算 */
  schoolMismatch?: boolean;
  /** 沒有有效到班卡（#2053）：舊卡、從沒發過、作廢沒補發 */
  withoutCard?: boolean;
  /** 今天（台北）發的有效卡（#2267） */
  cardIssuedToday?: boolean;
}

export interface UpdateStudentInput {
  name?: string;
  grade?: GradeLevel;
  schoolId?: string | null;
  birthday?: string | null;
  gender?: StudentGender | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  emergencyContactName?: string | null;
  emergencyContactPhone?: string | null;
  notes?: string | null;
  isActive?: boolean;
}

export interface CreateStudentInput {
  name: string;
  grade: GradeLevel;
  schoolId?: string | null;
  birthday?: string | null;
  gender?: StudentGender | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  emergencyContactName?: string | null;
  emergencyContactPhone?: string | null;
  notes?: string | null;
  parentId?: string;
  /** 有同名時的選擇（#3762）：`"new"` 照建；`{ studentId }` 就是這位（帶了 `parentId` 才會掛上） */
  sameName?: SameNameChoice;
}

/** 新增前先問（#3762）：系統裡同名的學生，後端 409 `SAME_NAME_STUDENTS` 帶回來 */
export interface SameNameStudent {
  studentId: string;
  name: string;
  grade: GradeLevel;
  schoolName: string | null;
  parentNames: string[];
  /** YYYY-MM-DD */
  birthday: string | null;
  isActive: boolean;
}

export interface SameNameList {
  students: SameNameStudent[];
  /** 別的分校也有同名的（受限的人看不到是誰） */
  hiddenElsewhere: boolean;
}

export type SameNameChoice = 'new' | { studentId: string };

export const GRADE_LEVELS: GradeLevel[] = [
  'P1',
  'P2',
  'P3',
  'P4',
  'P5',
  'P6',
  'J1',
  'J2',
  'J3',
  'S1',
  'S2',
  'S3',
];

export const GRADE_LEVEL_LABELS: Record<GradeLevel, string> = {
  P1: '小一',
  P2: '小二',
  P3: '小三',
  P4: '小四',
  P5: '小五',
  P6: '小六',
  J1: '國一',
  J2: '國二',
  J3: '國三',
  S1: '高一',
  S2: '高二',
  S3: '高三',
};

@Injectable({ providedIn: 'root' })
export class StudentsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/students`;

  list(params?: StudentQueryParams): Observable<StudentListResponse> {
    return this.http.get<StudentListResponse>(this.endpoint, {
      params: this.toQueryParams(params),
    });
  }

  /**
   * 老師任課的學生，一頁一頁拿到底（老師端學生頁、成績登錄共用）。API 單頁上限 100，超過就會被
   * **靜默截斷**，所以用 `meta.total` 算頁數，任何一頁失敗就整體失敗（半份名單配完整的數字句比錯誤更糟）。
   * 範圍由後端依角色強制（`classes` 也只含自己任課的班），帶旗標只是表達意圖。
   */
  listAllTaughtByMe(): Observable<Student[]> {
    const pageSize = 100;
    const fetchPage = (page: number) => this.list({ taughtByMe: true, pageSize, page });
    return fetchPage(1).pipe(
      mergeMap((first) => {
        const lastPage = Math.ceil(first.meta.total / pageSize);
        if (lastPage <= 1) return of(first.data);
        const rest = Array.from({ length: lastPage - 1 }, (_, i) => fetchPage(i + 2));
        return forkJoin(rest).pipe(
          map((pages) => [first.data, ...pages.map((r) => r.data)].flat()),
        );
      }),
      // 翻頁途中資料有增減時，同一人可能落在相鄰兩頁
      map((all) => [...new Map(all.map((s) => [s.id, s])).values()]),
    );
  }

  create(input: CreateStudentInput): Observable<{ data: Student }> {
    return this.http.post<{ data: Student }>(this.endpoint, input);
  }

  get(id: string): Observable<{ data: StudentDetail }> {
    return this.http.get<{ data: StudentDetail }>(`${this.endpoint}/${id}`);
  }

  /** 學生檔案的到班格（#1314 SD2）。`from`／`to` 必填（`YYYY-MM-DD`，≤ 366 天） */
  attendanceDays(id: string, from: string, to: string): Observable<StudentAttendanceDays> {
    return this.http.get<StudentAttendanceDays>(`${this.endpoint}/${id}/attendance-days`, {
      params: { from, to },
    });
  }

  update(id: string, input: UpdateStudentInput): Observable<{ data: Student }> {
    return this.http.put<{ data: Student }>(`${this.endpoint}/${id}`, input);
  }

  /** 建立學生帳號：回帳號與一次性登入連結（櫃檯當場給 QR） */
  createAccount(
    id: string,
    input: { email?: string; phone?: string },
  ): Observable<{ data: StudentAccount; loginUrl: string | null }> {
    return this.http.post<{ data: StudentAccount; loginUrl: string | null }>(
      `${this.endpoint}/${id}/account`,
      input,
    );
  }

  setAccountActive(id: string, active: boolean): Observable<{ data: { active: boolean } }> {
    return this.http.patch<{ data: { active: boolean } }>(`${this.endpoint}/${id}/account`, {
      active,
    });
  }

  delete(id: string): Observable<{ success: boolean }> {
    return this.http.delete<{ success: boolean }>(`${this.endpoint}/${id}`);
  }

  private toQueryParams(params?: StudentQueryParams): Record<string, string | number | boolean> {
    if (!params) return {};
    const q: Record<string, string | number | boolean> = {};
    if (params.search !== undefined) q['search'] = params.search;
    if (params.searchScope !== undefined) q['searchScope'] = params.searchScope;
    if (params.grade !== undefined) q['grade'] = params.grade;
    if (params.campusIds?.length) q['campusIds'] = params.campusIds.join(',');
    if (params.includeUnassigned) q['includeUnassigned'] = 'true';
    if (params.page !== undefined) q['page'] = params.page;
    if (params.pageSize !== undefined) q['pageSize'] = params.pageSize;
    if (params.isActive !== undefined) q['isActive'] = params.isActive;
    if (params.schoolId !== undefined && params.schoolId !== null) q['schoolId'] = params.schoolId;
    if (params.taughtByMe !== undefined) q['taughtByMe'] = params.taughtByMe;
    if (params.today !== undefined) q['today'] = params.today;
    if (params.withToday !== undefined) q['withToday'] = params.withToday;
    if (params.schoolMismatch) q['schoolMismatch'] = 'true';
    if (params.withoutCard) q['withoutCard'] = 'true';
    if (params.cardIssuedToday) q['cardIssuedToday'] = 'true';
    return q;
  }
}
