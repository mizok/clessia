import type { SameNameChoice, SameNameList } from './students.service';
import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';
import type { CampusCounts } from './campus-context.service';
import type { BatchPlan } from './enrollments.service';

export type ParentStatus = 'active' | 'inactive' | 'archived';

export interface Parent {
  id: string;
  userId: string; // ba_user.id（text，非 uuid 格式）
  orgId: string;
  name: string;
  phone: string | null;
  email: string | null;
  /**
   * 辨識用的識別字串（email 優先，否則 phone）。**名字是密碼時代留下的** ——
   * 這個系統沒有帳號密碼登入，沒有人輸入它。改名要連 API 一起動，留待日後。
   */
  loginAccount: string;
  status: ParentStatus;
  studentCount: number;
  studentNames: string[]; // 關聯學生姓名列表
  /** 只有列表（`GET /parents`）帶；單筆的 `ParentDetail.students` 是更完整的形狀 */
  students?: Array<{ id: string; name: string; grade: string | null }>;
  /**
   * 登入過沒有（只有列表帶，#1314）。false＝還沒登入過，列上標「還沒登入過」提醒發登入連結。
   * 後端取自 `ba_user.emailVerified`（這個系統裡它的意思是「成功登入過」）；查不到就回 true
   */
  hasLoggedIn?: boolean;
  /** 孩子一筆報名都沒有（含沒孩子；只有列表帶，#2801）。true＝列上標「孩子未報名」，同名 chip 收的那群 */
  childrenUnenrolled?: boolean;
  /** 同一個帳號也是人員（#2920，列表與單筆帶）：那位人員的 id；不是就 null。議價、開單時看得出是員工子女 */
  staffId?: string | null;
  /** 看得到那位人員那頁才連（受限管理員看不到就只標字） */
  staffInScope?: boolean;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ParentDetailStudent {
  id: string;
  name: string;
  grade: string;
  relation: string | null;
  isPrimary: boolean;
}

export interface ParentDetail extends Parent {
  students: ParentDetailStudent[];
}

export interface ParentListResponse {
  data: Parent[];
  summary: {
    total: number;
    activeCount: number;
    inactiveCount: number;
    archivedCount: number;
    /** 分校 chip 的人數（孩子報名的分校；不含封存、不受其他篩選影響）。受限管理員沒有未指派 → `null` */
    campusCounts: CampusCounts;
  };
  meta: { total: number; page: number; pageSize: number; totalPages: number };
}

export interface ParentQueryParams {
  search?: string;
  status?: ParentStatus;
  /** 沒指定 status 時不含封存（列表頁預設） */
  excludeArchived?: boolean;
  /** 分校 chip（多選，孩子報名的分校）：只能縮小範圍，後端取交集 */
  campusIds?: readonly string[];
  /** 「孩子未報名」chip：連孩子一筆報名都沒有的家長一起列（只對不受分校限制的人生效） */
  includeUnassigned?: boolean;
  page?: number;
  pageSize?: number;
}

export interface CreateParentInput {
  name: string;
  email?: string;
  phone?: string;
  notes?: string;
  studentIds?: string[];
  /** #1844：確認「把這位教職員設為家長」後帶回 409 `STAFF_ACCOUNT_EXISTS` 給的 userId */
  linkExistingUserId?: string;
  /** #2899：與學生的關係，套在這次掛上的孩子（既有＋新建） */
  relation?: ParentRelation;
  /** #2899：同一個交易新建一位學生並掛上 */
  newStudent?: { name: string; grade: string; schoolId?: string | null };
  /** #3762：新學生有同名時的選擇 —— `"new"` 照建；`{ studentId }` 就是這位（不建，報名／試聽做在他身上） */
  sameName?: SameNameChoice;
  /** 報名類申請轉入：新學生報名到這個班＋開第一張（照方案價） */
  enroll?: BatchPlan & { classId: string };
  /** 試聽類申請轉入：新學生建一筆待處理的試聽申請 */
  trial?: {
    courseId: string;
    classId?: string | null;
    preferredTimes?: string | null;
    note?: string | null;
  };
}

/** 存在關聯上的字，跟既有資料同一組 */
export const PARENT_RELATIONS = ['父', '母', '其他'] as const;
export type ParentRelation = (typeof PARENT_RELATIONS)[number];

export interface CreateParentResponse {
  data: Parent;
  loginUrl: string | null;
  newStudentId: string | null;
  invoice: { invoiceNo: string | null; amount: number } | null;
  trialRequestId: string | null;
  /** #3762：選了既有的學生、他已經在那班 —— 沒有重複報名、沒有開帳單 */
  alreadyEnrolled: boolean;
}

export interface UpdateParentInput {
  name?: string;
  email?: string | null;
  phone?: string | null;
  notes?: string | null;
  /**
   * ⚠️ **全量替換，不是新增。** 後端 `PUT /api/parents/{id}` 收到這個欄位就
   * `delete().eq('parent_id', id)` 再 insert（`apps/api/src/routes/parents.ts:632`），
   * 所以 **`[]` 會解除所有關聯**。
   *
   * **送出前一定要帶上「這個家長現有的全部學生」＋你要加的那一個。**
   * 少帶就是靜靜解除既有關聯 —— 而**那個失效跟「本來就沒綁」在畫面上一模一樣**，
   * 不會有錯誤、不會有紅燈，只有家長少了一個小孩。
   *
   * **所以呼叫端要挑手上已經有完整清單的地方**（`parent-detail-dialog` 的
   * `parentDetail.students`）。要先 GET 再 PUT 的地方不要用它 ——
   * 「GET 失敗或回空」跟「這個家長本來就只有一個小孩」在程式裡長得一樣。
   */
  studentIds?: string[];
}

export interface BatchImportRow {
  parentName: string;
  parentPhone?: string;
  parentEmail?: string;
  parentNotes?: string;
  studentName: string;
  studentGrade: string; // 'P1'|'P2'|...|'S3'
  studentSchool: string;
  studentBirthday?: string;
  studentGender?: string;
  /** 畫面上的序號，伺服器的錯誤訊息用它說「第 N 列」 */
  rowNumber?: number;
  /** #3762：孩子有同名時的選擇 —— 「就是這位」只掛家長，不報名、不開帳單 */
  sameName?: SameNameChoice;
}

export interface BatchImportResultItem {
  rowIndex: number;
  status: 'success' | 'failed';
  parentId?: string;
  studentId?: string;
  error?: string;
  /** #3762：掛到原本的學生（沒建、沒報名、沒開帳單） */
  linkedExisting?: boolean;
}

export interface BatchImportResponse {
  parentsCreated: number;
  studentsCreated: number;
  /** 有選班時：報名幾人（＝開幾張帳單）、首期合計 */
  enrolledCount: number;
  invoicedTotal: number;
  results: BatchImportResultItem[];
}

/** 匯入時順便報名到一個班（#2849）：受分校限制的人必填 */
export interface BatchImportEnroll extends BatchPlan {
  classId: string;
}

export interface BatchCheckRow {
  parentName: string;
  parentPhone?: string;
  parentEmail?: string;
  studentName?: string; // optional; absent means skip student duplicate check
  /** 以下給檔內比對用（#3301） */
  rowNumber?: number;
  studentGrade?: string;
  studentSchool?: string;
  studentBirthday?: string;
  studentGender?: string;
}

export interface BatchCheckWarning {
  rowIndex: number; // 0-based, maps to parsedRows array index
  type:
    'same_name_exists' | 'student_already_exists' | 'merging_with_existing' | 'duplicate_in_file';
  message: string;
}

export interface BatchCheckError {
  rowIndex: number; // 0-based array index
  type: 'student_already_exists' | 'contact_belongs_to_another_parent' | 'student_data_conflict';
  message: string;
}

export interface BatchCheckResponse {
  warnings: BatchCheckWarning[];
  errors: BatchCheckError[];
  /** #3762：孩子跟系統裡的學生同名的列；`existingChildId`＝會併進的家長本來就有的那位 */
  sameName?: Array<SameNameList & { rowIndex: number; existingChildId: string | null }>;
}

export const PARENT_STATUS_LABELS: Record<ParentStatus, string> = {
  active: '啟用',
  inactive: '停用',
  archived: '封存',
};

@Injectable({ providedIn: 'root' })
export class ParentsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/parents`;

  list(params?: ParentQueryParams): Observable<ParentListResponse> {
    return this.http.get<ParentListResponse>(this.endpoint, {
      params: this.toQueryParams(params),
    });
  }

  get(id: string): Observable<{ data: ParentDetail }> {
    return this.http.get<{ data: ParentDetail }>(`${this.endpoint}/${id}`);
  }

  create(input: CreateParentInput): Observable<CreateParentResponse> {
    return this.http.post<CreateParentResponse>(this.endpoint, input);
  }

  update(id: string, input: UpdateParentInput): Observable<{ data: Parent }> {
    return this.http.put<{ data: Parent }>(`${this.endpoint}/${id}`, input);
  }

  /** 產生一次性登入連結。取代原本的重設密碼 —— 這個系統沒有密碼了。 */
  createLoginLink(userId: string): Observable<{ url: string; expiresInSeconds: number }> {
    return this.http.post<{ url: string; expiresInSeconds: number }>(
      `${environment.apiUrl}/api/login-links`,
      { userId },
    );
  }

  activate(id: string): Observable<{ success: boolean }> {
    return this.http.patch<{ success: boolean }>(`${this.endpoint}/${id}/activate`, {});
  }

  /** 停用／封存前先查：哪些還在上課的孩子會沒有家長收通知（#3398；只提醒） */
  deactivateCheck(id: string): Observable<{ childrenWithoutReachableParent: string[] }> {
    return this.http.get<{ childrenWithoutReachableParent: string[] }>(
      `${this.endpoint}/${id}/deactivate-check`,
    );
  }

  deactivate(id: string): Observable<{ success: boolean }> {
    return this.http.patch<{ success: boolean }>(`${this.endpoint}/${id}/deactivate`, {});
  }

  archive(id: string): Observable<{ success: boolean }> {
    return this.http.patch<{ success: boolean }>(`${this.endpoint}/${id}/archive`, {});
  }

  batchImport(rows: BatchImportRow[], enroll?: BatchImportEnroll): Observable<BatchImportResponse> {
    return this.http.post<BatchImportResponse>(`${this.endpoint}/batch-import`, {
      rows,
      ...(enroll ? { enroll } : {}),
    });
  }

  batchCheck(rows: BatchCheckRow[]): Observable<BatchCheckResponse> {
    return this.http.post<BatchCheckResponse>(`${this.endpoint}/batch-check`, { rows });
  }

  private toQueryParams(params?: ParentQueryParams): Record<string, string | number> {
    if (!params) return {};
    const q: Record<string, string | number> = {};
    if (params.search !== undefined) q['search'] = params.search;
    if (params.status !== undefined) q['status'] = params.status;
    if (params.excludeArchived) q['excludeArchived'] = 'true';
    if (params.campusIds?.length) q['campusIds'] = params.campusIds.join(',');
    if (params.includeUnassigned) q['includeUnassigned'] = 'true';
    if (params.page !== undefined) q['page'] = params.page;
    if (params.pageSize !== undefined) q['pageSize'] = params.pageSize;
    return q;
  }
}
