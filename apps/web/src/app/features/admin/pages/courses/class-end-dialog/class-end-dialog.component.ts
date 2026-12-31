import { Component, computed, inject, signal } from '@angular/core';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import type { Observable } from 'rxjs';
import { AuthService } from '@core/auth.service';
import {
  ClassesService,
  type BatchClassEnd,
  type ClassEndPreview,
  type ClassEndTarget,
} from '@core/classes.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  day,
  days,
  hasMeals,
  money,
  notTold,
  sum,
  toldParents,
  willTellParents,
} from './class-end-format';
import { ClassEndManyComponent, ClassEndMealPicksComponent } from './class-end-parts.component';

/**
 * 班級提前結束／停用（R29，#3365，擁有者 12-25）；恢復與延長在 `class-reopen-dialog`（#3469）：
 * - `end`：改結束日往前、或停用班級 → 寫出會取消幾堂、幾位報名一起結束、誰已繳結束日之後的學費
 * - `end-many`：一次停用好幾班（#3454）→ 每班一段寫取消幾堂、幾位、誰已繳之後的錢；餐只寫合計
 */
export interface ClassEndStudent {
  readonly enrollmentId: string;
  readonly name: string;
}

export interface ClassEndPaidAfter extends ClassEndStudent {
  /** 帳單上寫的那一期，例「1 月學費」「2027 上學期學費」 */
  readonly label: string;
  /** 堂數制剩堂是 null（label 寫「還剩 N 堂」） */
  readonly paid: number | null;
}

interface ClassRef {
  readonly className: string;
  /** 通知財務的對象寫哪間分校 */
  readonly campusName: string;
}

export type ClassEndDialogData =
  | (ClassRef & {
      readonly mode: 'end';
      readonly classId: string;
      /** 改結束日（shorten）或停用班級（deactivate）：只差標題與首句 */
      readonly via: 'shorten' | 'deactivate';
      /** 為什麼開這個視窗（刪除被擋下時），寫在首句前面 */
      readonly note?: string;
      readonly fromDate: string | null;
      readonly toDate: string;
      /** 會取消的課：只算還沒開始的（#3312） */
      readonly sessions: {
        readonly count: number;
        readonly first: string | null;
        readonly last: string | null;
      };
      /** 還沒排的課、結束日以前漏排的日子（#3404）：跟取消的課分開寫 */
      readonly unscheduled: ClassEndPreview['unscheduled'];
      readonly missedDates: ClassEndPreview['missedDates'];
      readonly ending: readonly ClassEndStudent[];
      /**
       * 結束日之後訂了的餐（照 R23：這幾天哪裡都沒有課才自動取消；別校還有課的在 `elsewhereMeals`）。
       * 已繳的餐費不在這裡，跟學費一起列在 `paidAfter`
       */
      readonly meals: readonly (ClassEndStudent & { readonly count: number })[];
      /** 停用時今天訂了的餐：預設不勾，勾了才取消（#3459） */
      readonly todayMeals: ClassEndPreview['todayMeals'];
      /** 之後的餐，這校沒課了、別校還有課：預設勾選取消，取消勾選就留著（#3468） */
      readonly elsewhereMeals: ClassEndPreview['elsewhereMeals'];
      /** 只列、不動：排在會取消的課上的試聽、想報這班還沒處理的申請（沒有 manage_students 只看筆數） */
      readonly trials: ClassEndPreview['trials'];
      readonly requests: ClassEndPreview['requests'];
      readonly requestCount: number;
      /**
       * 已繳結束日之後的學費、餐費、堂數制剩堂：不自動退，通知財務。
       * 沒有 manage_finance 的人拿到空陣列，只看 `paidAfterCount`（計畫席 12-26 裁 A）
       */
      readonly paidAfter: readonly ClassEndPaidAfter[];
      readonly paidAfterCount: number;
    })
  | (BatchClassEnd & { readonly mode: 'end-many'; readonly note?: string });

export interface ClassEndDialogResult {
  readonly mode: 'end';
}

@Component({
  selector: 'app-class-end-dialog',
  standalone: true,
  imports: [DialogFrameComponent, ClassEndManyComponent, ClassEndMealPicksComponent],
  templateUrl: './class-end-dialog.component.html',
})
export class ClassEndDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  private readonly classesService = inject(ClassesService);
  private readonly messageService = inject(MessageService);
  protected readonly data = inject(DynamicDialogConfig).data as ClassEndDialogData;

  /** 「公開申請」整頁要這個權限；沒有的人叫他請別人去 */
  protected readonly canHandleApplications = inject(AuthService).hasPermission('manage_students');

  protected readonly day = day;
  protected readonly days = days;
  protected readonly money = money;
  protected readonly sum = sum;

  /** 停用班級（一班或好幾班），不是改結束日 */
  protected readonly deactivating =
    this.data.mode === 'end-many' || (this.data.mode === 'end' && this.data.via === 'deactivate');

  /** end：送出中、失敗原因（留在視窗裡，不關） */
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  /** 勾了要取消哪幾份餐 */
  protected readonly picked = signal<ReadonlySet<string>>(
    new Set(this.data.elsewhereMeals.map((m) => m.mealId)),
  );

  protected readonly title = computed(() => {
    const d = this.data;
    if (d.mode === 'end') {
      return d.via === 'deactivate'
        ? `停用「${d.className}」`
        : `「${d.className}」提前在 ${day(d.toDate)}結束`;
    }
    return `停用 ${d.classes.length} 個班`;
  });

  private readonly tellsParents =
    this.data.mode === 'end' && this.data.sessions.count + this.data.unscheduled.count > 0;

  protected readonly lead = computed(() => {
    const d = this.data;
    if (d.mode === 'end') {
      const from = d.fromDate ? `結束日從 ${day(d.fromDate, true)}改成 ${day(d.toDate)}` : '';
      // 有課取消、或還有沒排的課不上了，才發家長通知（計畫席 12-26 裁 C①、#3404）
      const quiet = this.tellsParents ? '' : notTold(d.ending.length, hasMeals(d));
      const tail = `確認後一次處理下面幾件事${this.tellsParents ? '，並通知這班的家長' : ''}。${
        quiet && `${quiet}。`
      }`;
      if (d.via === 'deactivate') {
        // 班早就結束了：結束日不動（只往前不往後）
        return d.fromDate === d.toDate
          ? `${d.note ?? ''}這班 ${day(d.toDate, true)}已經結束，停用後不再開。${tail}`
          : `${d.note ?? ''}停用後這班今天 ${day(d.toDate)}就結束。${tail}`;
      }
      return `${from || `結束日改成 ${day(d.toDate)}`}。${tail}`;
    }
    const n = d.classes.length;
    // 早就結束的班：結束日不動（只往前不往後）
    const ended = d.classes.filter((x) => x.endDate < d.endDate).length;
    const what =
      ended === n
        ? `這 ${n} 個班都已經結束，停用後不再開。`
        : ended > 0
          ? `停用後還在上的 ${n - ended} 個班今天 ${day(d.endDate)}就結束，另外 ${ended} 個早就結束了。`
          : `停用後這 ${n} 個班今天 ${day(d.endDate)}就結束。`;
    return `${d.note ?? ''}${what}確認後一次處理下面幾件事${willTellParents(d)}。`;
  });

  protected readonly submitLabel = computed(() => {
    const d = this.data;
    if (d.mode === 'end') return d.via === 'deactivate' ? '停用班級' : '提前結束';
    return `停用 ${d.classes.length} 個班`;
  });

  protected submit(): void {
    const d = this.data;
    if (d.mode === 'end')
      this.end(
        d.classId,
        d.className,
        d.via === 'deactivate' ? { deactivate: true } : { endDate: d.toDate },
      );
    else this.endMany(d);
  }

  private end(classId: string, className: string, target: ClassEndTarget): void {
    const cancelMealIds = [...this.picked()];
    const body = cancelMealIds.length > 0 ? { ...target, cancelMealIds } : target;
    this.send(this.classesService.end(classId, body), {
      summary: 'deactivate' in target ? '班級已停用' : '班級已提前結束',
      detail: this.tellsParents
        ? `「${className}」已處理完，已通知這班的家長`
        : `「${className}」已處理完`,
    });
  }

  private endMany(d: BatchClassEnd): void {
    const ids = d.classes.map((x) => x.classId);
    this.send(this.classesService.batchEnd(ids, [...this.picked()]), {
      summary: `已停用 ${ids.length} 個班`,
      detail: `都處理完了${toldParents(d, this.picked())}`,
    });
  }

  private send(request: Observable<unknown>, done: { summary: string; detail: string }): void {
    if (this.saving()) return;
    this.saving.set(true);
    this.error.set(null);
    request.subscribe({
      next: () => {
        this.messageService.add({ severity: 'success', ...done });
        this.ref.close({ mode: 'end' } satisfies ClassEndDialogResult);
      },
      error: (err: { error?: { error?: string } }) => {
        this.saving.set(false);
        this.error.set(`沒有處理：${err.error?.error ?? '請稍後再試'}`);
      },
    });
  }

  protected cancel(): void {
    this.ref.close();
  }
}
