import { Injectable, Injector, inject, signal } from '@angular/core';
import { catchError, forkJoin, map, of, tap, type Observable } from 'rxjs';
import { ChildScopeService } from './child-scope.service';
import type { Child } from './children.service';
import { ParentBillingService } from './parent-billing.service';
import { ParentSessionsService } from './parent-sessions.service';
import { SystemClockService } from './system-clock.service';

/** 一個孩子的待繳摘要（#2621 C-19）：全部讀 API `meta`，前端不加總 */
export interface ChildDue {
  readonly id: string;
  readonly name: string;
  readonly totalDue: number;
  readonly pending: number;
  /** 待繳裡最早、已過的期限；沒逾期 → null */
  readonly overdueSince: string | null;
  /** 這個孩子在籍分校的帳戶資訊（#2651 N-17）：「怎麼繳」要看全家，不只目前孩子 */
  readonly paymentInfo: ReadonlyArray<{ campusName: string | null; text: string }>;
  /**
   * 今天第一堂（沒停課的）幾點開始（#2651 N-16「全家今天」）：`HH:mm`；今天沒課 → null；
   * 課表讀不到 → undefined（首頁那行略過他，不說成「沒有課」）
   */
  readonly todayStart?: string | null;
  /** 今天有課、而且沒停課的每一堂都請假（#2693）：首頁那行寫「請假」不寫「沒有課」 */
  readonly todayLeave?: boolean;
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
  /** 每個孩子都讀到了 —— 全家合計只在這時才畫數字（#2651，計畫席裁 1） */
  private readonly _complete = signal(false);
  readonly complete = this._complete.asReadonly();
  /**
   * 這一輪讀完了（#2735 R4-11）：`complete` 是 false 時分得出「還在讀」與「有人讀不到」——
   * 首頁那行讀完才下結論（「張語晨沒有待繳」／「張允澤的帳單讀不到」），還在讀不先講。
   */
  private readonly _settled = signal(false);
  readonly settled = this._settled.asReadonly();

  refresh(): void {
    const kids = this.scope.children();
    if (kids.length < 2) {
      this._dues.set([]);
      this._complete.set(false);
      this._settled.set(true);
      return;
    }
    this._settled.set(false);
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
          bill: billing.list({ childId: k.id, page: 1, pageSize: 1 }),
          today: sessions.list(k.id, today, today).pipe(
            map((r) => {
              const live = r.data.filter((s) => s.date === today && s.status !== 'cancelled');
              // 請假的堂不算「有課」（#2693）：出缺席頁說請假，這裡就不能說幾點有課
              const attending = live.filter((s) => s.attendance?.status !== 'on_leave');
              return {
                start:
                  attending
                    .filter((s) => s.startTime)
                    .map((s) => s.startTime!.slice(0, 5))
                    .sort()[0] ?? null,
                leave: live.length > 0 && attending.length === 0,
              };
            }),
            catchError(() => of(undefined)),
          ),
        }).pipe(
          map(({ bill: r, today: t }): ChildDue => ({
            id: k.id,
            name: k.name,
            totalDue: r.meta.totalDue,
            pending: r.meta.counts.pending,
            overdueSince: r.meta.overdueSince,
            paymentInfo: r.meta.paymentInfo,
            todayStart: t?.start,
            todayLeave: t?.leave,
          })),
          catchError(() => of(null)),
        ),
      ),
    ).pipe(
      map((rows) => rows.filter((r): r is ChildDue => r !== null)),
      tap((ok) => {
        this._dues.set(ok);
        this._complete.set(ok.length === kids.length);
        this._settled.set(true);
      }),
    );
  }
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
