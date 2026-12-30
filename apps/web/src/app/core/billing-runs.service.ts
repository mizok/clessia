import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

/**
 * 每月／每期的帳務作業（run）。見 kb/wiki/rules/billing-rules.md。
 *
 * **run 是冪等的**：它只撈「要收費且尚未結算」的東西，處理完在同一個 transaction 裡
 * 蓋上 `invoice_item_id`。所以遲補的舊記錄下次會自動被撈進來，已結的不會重複收 ——
 * 同一個月跑第二次不會產生第二張帳單。
 */

/**
 * 三步式月結的安全網：item 金額對不上蓋章的餐記錄總額。
 * **非空就是要人看的東西**，不要在 UI 裡吞掉。
 */
export interface BillingRunAnomaly {
  invoiceItemId: string;
  itemAmount: number;
  stampedTotal: number;
  expectedAmount: number;
}

/**
 * 這次沒開成的學生（#1943）：每位學生一筆交易，失敗只回滾他自己、其他人照開。
 * **非空就要明顯列出來** —— 再按一次會補開（run 冪等）。
 */
export interface BillingRunFailedStudent {
  studentId: string;
  studentName: string | null;
  code: 'WRITE_FAILED';
}

export interface BillingRunResult {
  invoicesCreated: number;
  tuitionItems: number;
  mealItems: number;
  mealRecordsSettled: number;
  /** 這次開出的帳單合計（學費＋餐費） */
  totalAmount: number;
  anomalies: BillingRunAnomaly[];
  failedStudents: BillingRunFailedStudent[];
  /** 期 run 因續課異動處理中略過的學生（#1122）；結案或家長撤回後重跑會補開 */
  pausedStudents?: Array<{ studentId: string; studentName: string | null }>;
}

/** 開帳預覽（`POST /billing-runs/preview`）：跟真的開帳同一套挑選邏輯，不寫入 */
export interface BillingRunPreview {
  /** 幾位學生 */
  students: number;
  /** 會開幾張：一位學生 × 一間分校一張（#3298） */
  invoices: number;
  tuitionEnrollments: number;
  tuitionTotal: number;
  mealRecords: number;
  mealTotal: number;
  /** 這個週期已經開過、這次不會再開的學生數 */
  alreadyBilledStudents: number;
  /** 這一筆（月／期）開帳已開出的有效帳單張數（手動開的不算） */
  invoicesAlreadyOpened: number;
  /** 班級在這期當中結束、照原價開的班（R26）：`sessions`＝這期到結束日的堂數，`enrollments`＝會開的報名數 */
  endingClasses: Array<{
    classId: string;
    className: string;
    endDate: string;
    sessions: number;
    enrollments: number;
  }>;
  /** 停權過、數不出停幾堂（這期還沒排課、或後面的課還沒排）：照原價開，財務自己看要不要少收（#3455） */
  suspendedUncounted: Array<{
    studentName: string | null;
    className: string;
    uncounted: 'none_scheduled' | 'open_ended';
  }>;
  /** 有人的學費是用還沒排的課折算的（#3501）：這班這期 `sessions` 堂、其中 `unscheduled` 堂照固定課表數，影響幾筆報名；
   * `unscheduled` null＝照天數算：`sessions` null 是後面沒有固定課表，0 是這期一堂都沒有 */
  unscheduledClasses: Array<{
    classId: string;
    className: string;
    sessions: number | null;
    unscheduled: number | null;
    enrollments: number;
  }>;
  /** 班延期、學費還沒改到這段的（#3529）：這次先不開，一班一列 */
  periodMoves: Array<{
    classId: string;
    className: string;
    opensOn: string;
    /** 幾位要改期 */
    enrollments: number;
    /** 改過計費方式：不能直接改期，要先處理 */
    billingChanged: number;
    /** 開課前就離開：不用處理，只寫這次不開 */
    leaving: number;
  }>;
  skipped: Array<{ studentId: string; studentName: string | null; reason: 'RENEWAL_PENDING' }>;
}

export interface BillingRunInput {
  /** 月 run：`2026-03` 或 `2026-03-01` 都收。與 `billingPeriodId` **二擇一** */
  periodMonth?: string;
  /** 期 run */
  billingPeriodId?: string;
  dueDate?: string;
}

@Injectable({ providedIn: 'root' })
export class BillingRunsService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/billing-runs`;

  /** `campusId`：只開那間分校的學生（開帳跟頂欄，#2924 A2）；不帶＝自己的權限範圍 */
  run(input: BillingRunInput, campusId?: string): Observable<BillingRunResult> {
    return this.http.post<BillingRunResult>(this.endpoint, input, {
      params: campusId ? { campusId } : {},
    });
  }

  /** `campusId`：只看那間分校（帳務頁色面「預計約」跟頂欄走）；不帶＝自己的權限範圍 */
  preview(input: BillingRunInput, campusId?: string): Observable<BillingRunPreview> {
    return this.http.post<BillingRunPreview>(`${this.endpoint}/preview`, input, {
      params: campusId ? { campusId } : {},
    });
  }
}
