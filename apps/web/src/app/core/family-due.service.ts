import { Injectable, Injector, inject, signal } from '@angular/core';
import { catchError, forkJoin, map, of, tap, type Observable } from 'rxjs';
import { ChildScopeService } from './child-scope.service';
import type { Child } from './children.service';
import { type ManualRole, ParentAttendanceService } from './parent-attendance.service';
import { ParentBillingService } from './parent-billing.service';
import { ParentSessionsService, type ParentSession } from './parent-sessions.service';
import { SystemClockService } from './system-clock.service';

/** 一個孩子的待繳摘要（#2621 C-19）：全部讀 API `meta`，前端不加總 */
export interface ChildDue {
  readonly id: string;
  readonly name: string;
  readonly totalDue: number;
  readonly pending: number;
  /** 待繳裡最早、已過的期限；沒逾期 → null */
  readonly overdueSince: string | null;
  /** 待繳裡最早、還沒過的期限（家長繳費重做 Q2）：跨午夜判逾期要它（`dueState`） */
  readonly nextDue: string | null;
  /** 這個孩子在籍分校的帳戶資訊（#2651 N-17）：「怎麼繳」要看全家，不只目前孩子 */
  readonly paymentInfo: ReadonlyArray<{ campusName: string | null; text: string }>;
  /** 在籍分校的電話（家長繳費重做 Q6）：繳費頁「怎麼繳」畫誰的帳戶就配誰的電話 */
  readonly contacts: ReadonlyArray<{
    campusName: string;
    phone: string;
    businessHours: string | null;
  }>;
  /**
   * 今天第一堂（沒停課、沒請假的）幾點開始：`HH:mm`；今天沒課 → null；課表讀不到 → undefined。
   * 只給 `pickDefaultChild` 選預設孩子；首頁「其他孩子」的今天看 `todaySessions()`（#2735 D）
   */
  readonly todayStart?: string | null;
}

/** 一個孩子今天的到班紀錄（`/api/me/attendance/checkins`）：打卡時間＋哪些分校是日到班 */
export interface TodayArrival {
  /** `undefined`＝今天沒有卡；`null`＝人工標記（沒有到班時刻） */
  readonly time: string | null | undefined;
  readonly recordedByRole?: ManualRole;
  readonly dailyCampusIds: ReadonlySet<string>;
}

/**
 * 多孩子家長的「每個孩子各欠多少、今天有沒有課」。首頁與繳費頁都只看得到目前這個孩子，
 * 其他孩子的待繳會被讀成「沒有」—— 所以兩頁共用這份摘要，各自提示其他孩子。
 *
 * 不開新 API：每個孩子打一次帳單列表（pageSize 1，只取 `meta`）＋今天的課表。
 * 單一孩子不打；某個孩子帳單讀失敗就只略過他（寧可少提示，不要讓整頁失敗）。
 * ponytail: 每次進頁都重打（孩子數 × 2 支）；孩子多到慢再給 API 一支全家摘要
 */
@Injectable({ providedIn: 'root' })
export class FamilyDueService {
  private readonly scope = inject(ChildScopeService);
  private readonly injector = inject(Injector);
  private readonly _dues = signal<ChildDue[]>([]);
  readonly dues = this._dues.asReadonly();
  /**
   * 帳單讀不到的孩子（#2735 D）：**不進 `dues()`**（徽章照舊只吃讀到的），
   * 首頁「其他孩子」靠它把那一列寫成「帳單沒讀到」，不再整列略過（略過＝被讀成沒事）
   */
  private readonly _failedIds = signal<ReadonlySet<string>>(new Set());
  readonly failedIds = this._failedIds.asReadonly();
  /** 每個孩子今天的課（原樣，含點名結果）；`null` = 讀不到。首頁「其他孩子」的今天由它判 */
  private readonly _todaySessions = signal<ReadonlyMap<string, readonly ParentSession[] | null>>(
    new Map(),
  );
  readonly todaySessions = this._todaySessions.asReadonly();
  /**
   * 其他孩子今天的到班紀錄（#2735 D）：**另一條，不進 `summarize()`** —— 那是開 app 選預設孩子、
   * 最多等 1500 ms 的路徑。只有首頁要時才打；`null` = 讀不到
   */
  private readonly _arrivals = signal<ReadonlyMap<string, TodayArrival | null>>(new Map());
  readonly arrivals = this._arrivals.asReadonly();

  refresh(): void {
    const kids = this.scope.children();
    if (kids.length < 2) {
      this._dues.set([]);
      return;
    }
    this.summarize(kids).subscribe();
  }

  /** 讀一次全家摘要並存起來；`ChildScopeService` 開 app 選預設孩子時也用它（孩子清單還沒寫進 scope） */
  summarize(kids: readonly Pick<Child, 'id' | 'name'>[]): Observable<ChildDue[]> {
    const billing = this.injector.get(ParentBillingService);
    const sessions = this.injector.get(ParentSessionsService);
    const today = this.injector.get(SystemClockService).todayTaipei();
    return forkJoin(
      kids.map((k) =>
        forkJoin({
          // 帳單、課表各自失敗：一支讀不到不連累另一支（那一列兩段各寫各的）
          bill: billing
            .list({ childId: k.id, page: 1, pageSize: 1 })
            .pipe(catchError(() => of(null))),
          today: sessions.list(k.id, today, today).pipe(
            map((r) => r.data.filter((s) => s.date === today)),
            catchError(() => of(null)),
          ),
        }).pipe(map(({ bill, today: todays }) => ({ id: k.id, bill, todays }))),
      ),
    ).pipe(
      map((rows) => {
        this._todaySessions.set(new Map(rows.map((r) => [r.id, r.todays])));
        this._failedIds.set(new Set(rows.filter((r) => !r.bill).map((r) => r.id)));
        return rows
          .filter((r) => r.bill)
          .map(({ id, bill: r, todays }): ChildDue => {
            return {
              id,
              name: kids.find((k) => k.id === id)!.name,
              totalDue: r!.meta.totalDue,
              pending: r!.meta.counts.pending,
              overdueSince: r!.meta.overdueSince,
              nextDue: r!.meta.nextDue,
              paymentInfo: r!.meta.paymentInfo,
              contacts: r!.meta.contacts,
              todayStart: todays ? firstStart(todays) : undefined,
            };
          });
      }),
      tap((ok) => this._dues.set(ok)),
    );
  }

  /** 首頁「其他孩子」：今天有課的那幾個各打一次到班紀錄（日到班要看打卡）。已有就不重打 */
  loadArrivals(ids: readonly string[]): void {
    const todo = ids.filter((id) => !this._arrivals().has(id));
    if (todo.length === 0) return;
    const attendance = this.injector.get(ParentAttendanceService);
    const today = this.injector.get(SystemClockService).todayTaipei();
    for (const id of todo) {
      attendance
        .checkins(id, today, today)
        .pipe(
          map((r): TodayArrival | null => ({
            time: r.data.find((c) => c.date === today)?.time,
            recordedByRole: r.data.find((c) => c.date === today)?.recordedByRole,
            dailyCampusIds: new Set(r.dailyCheckinCampusIds),
          })),
          catchError(() => of(null)),
        )
        .subscribe((a) => this._arrivals.update((m) => new Map(m).set(id, a)));
    }
  }

  /** 換一天或重讀時清掉，下次 `loadArrivals` 重打 */
  resetArrivals(): void {
    this._arrivals.set(new Map());
  }
}

/** 今天第一堂（沒停課、沒請假）幾點、是不是全請假 —— 選預設孩子用（#2651 N-16、#2693） */
function firstStart(todays: readonly ParentSession[]): string | null {
  // 請假的堂不算「有課」（#2693）
  return (
    todays
      .filter((s) => s.status !== 'cancelled' && s.attendance?.status !== 'on_leave')
      .filter((s) => s.startTime)
      .map((s) => s.startTime!.slice(0, 5))
      .sort()[0] ?? null
  );
}

/**
 * 開 app 時預設看哪個孩子（#2651 N-16，計畫席裁 2）：有逾期 ＞ 今天有課 ＞ 上次看的 ＞ 第一個。
 * 同一層有好幾個時，上次看的那個在裡面就選它，不然照清單順序。
 */
export function pickDefaultChild(
  kids: readonly Pick<Child, 'id'>[],
  rows: readonly ChildDue[],
  saved: string | null,
): string | null {
  const tiers: ((r: ChildDue) => boolean)[] = [
    (r) => r.overdueSince !== null && r.totalDue > 0,
    (r) => !!r.todayStart,
  ];
  for (const inTier of tiers) {
    const ids = rows.filter(inTier).map((r) => r.id);
    if (ids.length > 0) return saved && ids.includes(saved) ? saved : ids[0];
  }
  return kids.find((k) => k.id === saved)?.id ?? kids[0]?.id ?? null;
}
