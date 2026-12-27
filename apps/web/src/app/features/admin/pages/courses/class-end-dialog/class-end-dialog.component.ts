import { NgTemplateOutlet } from '@angular/common';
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

/**
 * 班級提前結束／改回／重開（R29，#3365，擁有者 12-25）。四種情況一個視窗：
 * - `end`：改結束日往前、或停用班級 → 寫出會取消幾堂、幾位報名一起結束、誰已繳結束日之後的學費
 * - `end-many`：一次停用好幾班（#3454）→ 每班一段寫取消幾堂、幾位、誰已繳之後的錢；餐只寫合計
 * - `restore`：結束日還沒到就改回去 → 還在班上的繼續、已退費／轉班／退班的不回來、取消的課要不要排回來
 * - `reopen`：結束日已過才重開 → 原本的學生不自動回來，行政勾選，預設不勾；已退費／轉班的不能勾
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

export interface ClassEndLeft extends ClassEndStudent {
  /** 為什麼不會回來／不能勾：「12/20 退班」「轉到國二數學 B 班」「已退費」 */
  readonly reason: string;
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
  | (BatchClassEnd & { readonly mode: 'end-many'; readonly note?: string })
  | (ClassRef & {
      readonly mode: 'restore';
      readonly fromDate: string;
      readonly toDate: string | null;
      readonly staying: readonly ClassEndStudent[];
      readonly left: readonly ClassEndLeft[];
      /** 提前結束時取消、現在可以排回來的課；0 就不問 */
      readonly cancelled: { readonly count: number; readonly first: string; readonly last: string };
    })
  | (ClassRef & {
      readonly mode: 'reopen';
      readonly endedOn: string;
      readonly toDate: string | null;
      /** 結束時還在班上、可以勾回來的 */
      readonly candidates: readonly ClassEndStudent[];
      /** 已退費／轉班：列出來但不能勾 */
      readonly locked: readonly ClassEndLeft[];
    });

export type ClassEndDialogResult =
  | { readonly mode: 'end' }
  | { readonly mode: 'restore'; readonly reschedule: boolean }
  | { readonly mode: 'reopen'; readonly enrollmentIds: readonly string[] };

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];
/** `2027-01-18` → `1/18（一）`；年份不同才寫年 */
function day(date: string, withYear = false): string {
  const d = new Date(`${date}T00:00:00Z`);
  const md = `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
  return `${withYear ? `${d.getUTCFullYear()}/` : ''}${md}（${WEEK[d.getUTCDay()]}）`;
}
const money = (n: number) => n.toLocaleString('en-US');
const sum = (list: readonly { readonly count: number }[]) =>
  list.reduce((acc, m) => acc + m.count, 0);

@Component({
  selector: 'app-class-end-dialog',
  standalone: true,
  imports: [DialogFrameComponent, NgTemplateOutlet],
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
  protected readonly days = (dates: readonly string[]) => dates.map((d) => day(d)).join('、');
  protected readonly money = money;
  protected readonly sum = sum;

  /** end：送出中、失敗原因（留在視窗裡，不關） */
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  /** restore：取消的課要不要排回來（預設排回來：改回去通常就是要照原本上） */
  protected readonly reschedule = signal(true);
  /** reopen：勾了誰（預設都不勾，擁有者 12-25）；end：勾了要取消哪幾份餐 */
  protected readonly picked = signal<ReadonlySet<string>>(
    new Set(
      this.data.mode === 'end' || this.data.mode === 'end-many'
        ? this.data.elsewhereMeals.map((m) => m.mealId)
        : [],
    ),
  );

  /** end-many：整批合計 */
  protected readonly totals = computed(() => {
    const list = this.data.mode === 'end-many' ? this.data.classes : [];
    return {
      sessions: sum(list.map((x) => ({ count: x.sessionCount }))),
      ending: sum(list.map((x) => ({ count: x.endingCount }))),
      paid: sum(list.map((x) => ({ count: x.paidAfterCount }))),
      missed: list.some((x) => x.missedDates.length > 0),
      toHandle: list.some((x) => x.trials.length + x.requestCount > 0),
    };
  });

  protected readonly title = computed(() => {
    const d = this.data;
    if (d.mode === 'end') {
      return d.via === 'deactivate'
        ? `停用「${d.className}」`
        : `「${d.className}」提前在 ${day(d.toDate)}結束`;
    }
    if (d.mode === 'end-many') return `停用 ${d.classes.length} 個班`;
    if (d.mode === 'restore') return `「${d.className}」改回原本的結束日`;
    return `重開「${d.className}」`;
  });

  private readonly tellsParents =
    this.data.mode === 'end'
      ? this.data.sessions.count + this.data.unscheduled.count > 0
      : this.data.mode === 'end-many' &&
        this.data.classes.some((x) => x.sessionCount + x.unscheduledCount > 0);

  protected readonly lead = computed(() => {
    const d = this.data;
    const until = (to: string | null) => (to ? `上到 ${day(to, true)}` : '不設結束日');
    if (d.mode === 'end') {
      const from = d.fromDate ? `結束日從 ${day(d.fromDate, true)}改成 ${day(d.toDate)}` : '';
      // 有課取消、或還有沒排的課不上了，才發家長通知（計畫席 12-26 裁 C①、#3404）
      const tail = `確認後一次處理下面幾件事${this.tellsParents ? '，並通知這班的家長' : ''}。`;
      if (d.via === 'deactivate') {
        // 班早就結束了：結束日不動（只往前不往後）
        return d.fromDate === d.toDate
          ? `${d.note ?? ''}這班 ${day(d.toDate, true)}已經結束，停用後不再開。${tail}`
          : `${d.note ?? ''}停用後這班今天 ${day(d.toDate)}就結束。${tail}`;
      }
      return `${from || `結束日改成 ${day(d.toDate)}`}。${tail}`;
    }
    if (d.mode === 'end-many') {
      const n = d.classes.length;
      // 早就結束的班：結束日不動（只往前不往後）
      const ended = d.classes.filter((x) => x.endDate < d.endDate).length;
      const what =
        ended === n
          ? `這 ${n} 個班都已經結束，停用後不再開。`
          : ended > 0
            ? `停用後還在上的 ${n - ended} 個班今天 ${day(d.endDate)}就結束，另外 ${ended} 個早就結束了。`
            : `停用後這 ${n} 個班今天 ${day(d.endDate)}就結束。`;
      return `${d.note ?? ''}${what}確認後一次處理下面幾件事${this.tellsParents ? '，並通知取消課的家長' : ''}。`;
    }
    if (d.mode === 'restore') {
      return `原本 ${day(d.fromDate)}結束，還沒到。改回${until(d.toDate)}。`;
    }
    return `這班 ${day(d.endedOn, true)}已經結束，重開後${until(d.toDate)}。原本的學生不會自動回來。`;
  });

  protected readonly submitLabel = computed(() => {
    const d = this.data;
    if (d.mode === 'end') return d.via === 'deactivate' ? '停用班級' : '提前結束';
    if (d.mode === 'end-many') return `停用 ${d.classes.length} 個班`;
    if (d.mode === 'restore') return '改回';
    const n = this.picked().size;
    return n > 0 ? `重開，帶回 ${n} 位` : '重開，先不帶人';
  });

  /** reopen：全部勾選／全部不勾（名單長時用；預設仍是都不勾） */
  protected readonly allPicked = computed(
    () => this.data.mode === 'reopen' && this.picked().size === this.data.candidates.length,
  );
  protected toggleAll(): void {
    const d = this.data;
    if (d.mode !== 'reopen') return;
    this.picked.set(
      this.allPicked() ? new Set() : new Set(d.candidates.map((c) => c.enrollmentId)),
    );
  }

  protected toggle(id: string): void {
    const next = new Set(this.picked());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.picked.set(next);
  }

  protected submit(): void {
    const d = this.data;
    if (d.mode === 'end')
      this.end(
        d.classId,
        d.className,
        d.via === 'deactivate' ? { deactivate: true } : { endDate: d.toDate },
      );
    else if (d.mode === 'end-many') this.endMany(d.classes.map((x) => x.classId));
    else if (d.mode === 'restore') {
      this.ref.close({
        mode: 'restore',
        reschedule: this.reschedule(),
      } satisfies ClassEndDialogResult);
    } else {
      this.ref.close({
        mode: 'reopen',
        enrollmentIds: [...this.picked()],
      } satisfies ClassEndDialogResult);
    }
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

  private endMany(ids: readonly string[]): void {
    this.send(this.classesService.batchEnd(ids, [...this.picked()]), {
      summary: `已停用 ${ids.length} 個班`,
      detail: this.tellsParents ? '都處理完了，已通知取消課的家長' : '都處理完了',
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
