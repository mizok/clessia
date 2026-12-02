import { Injectable, Injector, inject, signal } from '@angular/core';
import { catchError, forkJoin, map, of } from 'rxjs';
import { ChildScopeService } from './child-scope.service';
import { ParentBillingService } from './parent-billing.service';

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
}

/**
 * 多孩子家長的「每個孩子各欠多少」。首頁與繳費頁都只看得到目前這個孩子，
 * 其他孩子的待繳會被讀成「沒有」—— 所以兩頁共用這份摘要，各自提示其他孩子。
 *
 * 不開新 API：每個孩子打一次帳單列表（pageSize 1，只取 `meta`）。
 * 單一孩子不打；某個孩子讀失敗就只略過他（寧可少提示，不要讓整頁失敗）。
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

  refresh(): void {
    const kids = this.scope.children();
    if (kids.length < 2) {
      this._dues.set([]);
      this._complete.set(false);
      return;
    }
    const billing = this.injector.get(ParentBillingService);
    forkJoin(
      kids.map((k) =>
        billing.list({ childId: k.id, page: 1, pageSize: 1 }).pipe(
          map((r): ChildDue => ({
            id: k.id,
            name: k.name,
            totalDue: r.meta.totalDue,
            pending: r.meta.counts.pending,
            overdueSince: r.meta.overdueSince,
            paymentInfo: r.meta.paymentInfo,
          })),
          catchError(() => of(null)),
        ),
      ),
    ).subscribe((rows) => {
      const ok = rows.filter((r): r is ChildDue => r !== null);
      this._dues.set(ok);
      this._complete.set(ok.length === rows.length);
    });
  }
}
