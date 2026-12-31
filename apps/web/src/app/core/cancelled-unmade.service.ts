import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

/** 停課沒補課的一列：一堂一人（#3472，`GET /api/cancelled-unmade`） */
export interface UnmadeRow {
  sessionId: string;
  classId: string;
  className: string;
  /** 停掉那堂現在的日期（名單照它排） */
  sessionDate: string;
  date: string;
  startTime: string;
  enrollmentId: string;
  studentId: string;
  studentName: string;
  billingMode: 'monthly' | 'period';
  periodKey: string;
  periodLabel: string;
  /** 涵蓋這堂的學費帳單；還沒開帳＝null */
  invoiceId: string | null;
  source: 'cancel' | 'class_end';
  /** 開帳時沒收這堂、之後另外補收過：財務要一位一位看，不放進批次（#3723） */
  maybePaid: boolean;
}

/** 學費開帳之後另外收他的一筆；認不出是不是這堂的，寫出來給財務看（#3723） */
export interface UnmadeRecharge {
  /** 補收那張帳單 */
  invoiceId: string;
  /** 開在他打不開的分校＝那間的名字；打得開＝null */
  otherCampus: string | null;
  issuedAt: string;
  total: number;
  netPaid: number;
  amount: number;
  note: string | null;
  /** 這筆之後因停課退過他的，一堂一列 */
  refunds: Array<{ date: string; amount: number }>;
}

/** 一張帳單上這位的錢（有財務權限才有） */
export interface UnmadeMoney {
  invoiceId: string;
  enrollmentId: string;
  /** 這張帳單上這位的學費 */
  tuition: number;
  /** 還能退的上限 */
  left: number;
  total: number;
  netPaid: number;
  recharges: UnmadeRecharge[];
}

export interface UnmadeList {
  data: UnmadeRow[];
  /** 沒有財務權限＝沒有這個 key */
  money?: UnmadeMoney[];
  /** 停課退過、多繳還沒退給家長的 */
  /** 一張帳單一列；同一位兩張是兩列，畫面照學生算人（#3617） */
  owed?: Array<{ invoiceId: string; studentId: string; studentName: string; amount: number }>;
}

export interface RefundDecisionRow {
  enrollmentId: string;
  invoiceId: string;
  sessionIds: string[];
  amount: number;
  /** 畫面上看到的應收、已繳：送出時不同後端回 409 */
  expected: { total: number; netPaid: number };
}

export type DecisionBody =
  | { choice: 'refund'; reason: string; rows: RefundDecisionRow[] }
  | { choice: 'keep'; reason: string; rows: Array<{ enrollmentId: string; sessionIds: string[] }> };

/** 點某位的灰框（`GET /api/cancelled-unmade/member`，#3572 第 2 項） */
export interface MemberSummary {
  summary: {
    /** 這期排了幾堂 */
    sessions: number;
    attended: number;
    onLeave: number;
    absent: number;
    /** 停課沒補的那幾天（YYYY-MM-DD） */
    cancelled: string[];
    future: number;
  } | null;
  /** 列不出這期的堂：灰框只寫帳單上有的 */
  unavailable: 'no-tuition' | 'multi-period' | 'no-period' | 'no-sessions' | null;
}

/** 已經選過的一位（`GET /api/cancelled-unmade/decided`，#3572 第 1 項） */
export interface DecidedPerson {
  enrollmentId: string;
  studentId: string;
  studentName: string;
  choice: 'refund' | 'keep';
  reason: string;
  decidedBy: string | null;
  decidedOn: string;
  /** 退錢：改選要撤的那筆 */
  invoiceId: string | null;
  actionId: string | null;
  /** 這筆一共少收多少（同一筆涵蓋的那幾堂加總，見 actionDates）；沒有財務權限沒有這個 key */
  amount?: number | null;
  /** 這筆退費涵蓋的那幾堂（「連同 1/20、1/22 共少收 1,000 元」） */
  actionDates: string[];
  /** 不能改的那句話；null＝可以改 */
  locked: string | null;
}

export interface DecidedSession {
  sessionId: string;
  classId: string;
  className: string;
  sessionDate: string;
  startTime: string;
  people: DecidedPerson[];
}

@Injectable({ providedIn: 'root' })
export class CancelledUnmadeService {
  private readonly http = inject(HttpClient);
  private readonly endpoint = `${environment.apiUrl}/api/cancelled-unmade`;

  list(): Observable<UnmadeList> {
    return this.http.get<UnmadeList>(this.endpoint);
  }

  member(enrollmentId: string, invoiceId: string): Observable<MemberSummary> {
    const params = new HttpParams().set('enrollmentId', enrollmentId).set('invoiceId', invoiceId);
    return this.http.get<MemberSummary>(`${this.endpoint}/member`, { params });
  }

  /** 已經選過的清單：畫面在後續那張（打開路由與選單）接上 */
  decided(): Observable<{ data: DecidedSession[] }> {
    return this.http.get<{ data: DecidedSession[] }>(`${this.endpoint}/decided`);
  }

  /** 改選：拿掉不退，這幾堂回到還沒決定（財務才能撤）；`note`＝為什麼撤，必填，寫進稽核（#3624） */
  unkeep(body: {
    enrollmentId: string;
    sessionIds: string[];
    note: string;
  }): Observable<{ removed: number }> {
    return this.http.delete<{ removed: number }>(`${this.endpoint}/keeps`, { body });
  }

  /** 整批全存或全不存；回這幾堂還剩幾位沒決定 */
  decide(body: DecisionBody): Observable<{ left: number }> {
    return this.http.post<{ left: number }>(`${this.endpoint}/decisions`, body);
  }
}
