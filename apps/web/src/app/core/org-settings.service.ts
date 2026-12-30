import { HttpClient } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { tap, type Observable } from 'rxjs';
import { environment } from '@env/environment';

export type AttendanceMode = 'per_session' | 'daily_checkin';
export type AttendanceResponsible = 'admin' | 'teacher';

/**
 * 設定的載入狀態。
 *
 * **存在的理由**：`settings` 是 `OrgSettings | null`，而消費端普遍寫成
 * `settings()?.attendanceResponsible ?? 'admin'` —— 那個 `??` 把
 * 「**還沒載到**」跟「**真的是 admin 負責**」壓成同一個答案。壓掉之後畫面
 * 沒有任何差別：老師端的逾期警示整批消失，跟「這週都點完了」一模一樣（#484 H2）。
 *
 * **預設值本身沒有錯**（保守、不誤責老師）；錯的是兩個狀態共用一個值。
 */
export type OrgSettingsStatus = 'unloaded' | 'ready' | 'failed';

export interface OrgSettings {
  id: string;
  name: string;
  attendanceResponsible: AttendanceResponsible;
  attendanceRetroactiveDays: number;
  /** 學年升級日（`MM-DD`，#1820）。只用來提醒管理員，不自動執行 */
  gradePromotionMonthDay: string;
  /** 升級日前幾天提醒（0＝不提醒，0–60） */
  gradePromotionReminderDays: number;
  /** 申請送出幾天還沒處理就提醒（#1821，0＝關，0–30） */
  applicationReviewDays: number;
  /** 試聽日之後幾天還沒報名就提醒跟進（#1821，0＝關，0–30） */
  trialFollowupDays: number;
  // 下面三個是**財務設定，只有帶 `manage_finance` 的請求拿得到** ——
  // 沒有那個權限時 API 回的物件裡根本沒有這幾個 key（不是 0，也不是 null）。
  // 所以型別上是 optional，不要在 UI 裡假設它們一定在。
  /** 開帳時 due_date 的預設天數（kb/wiki/rules/billing-rules.md 規則 7） */
  invoiceDueDays?: number;
  /** 待開單提醒的提前天數（#1305，1–90）。財務設定：沒有 `manage_finance` 時這個 key 不存在 */
  billingReminderDays?: number;
  /** 連續請假滿幾個上課日可以不收費（#1732，2–30）。只用來提醒。財務設定：沒有 `manage_finance` 時這個 key 不存在 */
  leaveWaiverDays?: number;
  /** 餐費預設單價（單價實際存在每一筆餐記錄上） */
  mealDefaultPrice?: number;
  /** 插班／退班的折算依據（#2961），預設 sessions（按該班課表堂數；那段期間沒排課退回按天） */
  prorationBasis?: 'days' | 'sessions';
  /**
   * 補習班帳戶資訊的機構預設（#1073，多行文字），家長待付款頁會看到。`null` = 還沒設定。
   * 也是財務設定：沒有 `manage_finance` 時這個 key 不存在。
   */
  paymentInfo?: string | null;
  /**
   * 家長繳費提醒時間點（#1660）：相對到期日的天數，負＝到期前、0＝當天、正＝逾期第 N 天，由小到大。
   * 財務設定：沒有 `manage_finance` 時這個 key 不存在。不是 `billingReminderDays`（行政的待開單提醒）
   */
  invoiceReminderOffsets?: number[];
  /** 不同期制的期可否重疊（易用性第 2 線④，預設 false）。財務設定 */
  allowCrossCalendarOverlap?: boolean;
  /** 收據上的退費規定（#3506）；null＝沒填，印 `refundTermsDefault`。財務設定 */
  refundTerms?: string | null;
  /** 沒填時印的標準文字 */
  refundTermsDefault?: string;
}

export interface UpdateOrgSettingsInput {
  attendanceResponsible?: AttendanceResponsible;
  attendanceRetroactiveDays?: number;
  gradePromotionMonthDay?: string;
  gradePromotionReminderDays?: number;
  applicationReviewDays?: number;
  trialFollowupDays?: number;
  invoiceDueDays?: number;
  /** 待開單提醒的提前天數（#1305，1–90）。財務設定：沒有 `manage_finance` 時這個 key 不存在 */
  billingReminderDays?: number;
  leaveWaiverDays?: number;
  mealDefaultPrice?: number;
  prorationBasis?: 'days' | 'sessions';
  /** 空白存成 null（= 未設定）。要 `manage_finance` */
  paymentInfo?: string | null;
  /** 最多 6 個、不重複、[-30, 60]。要 `manage_finance` */
  invoiceReminderOffsets?: number[];
  /** 不同期制的期可否重疊（易用性第 2 線④，預設 false）。財務設定 */
  allowCrossCalendarOverlap?: boolean;
  /** 空白＝改回標準文字，最多 2,000 字。要 `manage_finance` */
  refundTerms?: string | null;
}

@Injectable({ providedIn: 'root' })
export class OrgSettingsService {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = `${environment.apiUrl}/api/org`;

  readonly settings = signal<OrgSettings | null>(null);

  /** 見 `OrgSettingsStatus`：把「還沒載到／載入失敗」跟設定的內容分開 */
  readonly status = signal<OrgSettingsStatus>('unloaded');

  /**
   * 載入設定並記錄結果。
   *
   * 呼叫端原本各自寫 `getSettings().subscribe({ next })` —— **沒有 error 分支**，
   * 失敗時連拋到哪裡都沒有人接，而 `settings` 留在 `null`。
   * 這支把「載入」跟「記錄載入結果」綁在一起，呼叫端就不會只實作一半。
   */
  load(): void {
    this.getSettings().subscribe({
      next: (s) => {
        this.settings.set(s);
        this.status.set('ready');
      },
      error: () => this.status.set('failed'),
    });
  }

  getSettings(): Observable<OrgSettings> {
    return this.http.get<OrgSettings>(`${this.baseUrl}/settings`);
  }

  /**
   * 存完順手更新快取（#2991）：「依設定：…」讀 `settings`，按「改設定」改完回原頁要看到新的值，
   * 不能停在進站時載的那份
   */
  updateSettings(input: UpdateOrgSettingsInput): Observable<OrgSettings> {
    return this.http.patch<OrgSettings>(`${this.baseUrl}/settings`, input).pipe(
      tap((saved) => {
        this.settings.set(saved);
        this.status.set('ready');
      }),
    );
  }
}
