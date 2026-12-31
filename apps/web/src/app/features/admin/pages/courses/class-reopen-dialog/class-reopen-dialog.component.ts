import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import type { Subscription } from 'rxjs';

import { ClassesService, type ClassReopenPreview } from '@core/classes.service';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { backfillFailedText } from '../../sessions/services/sessions-actions.service';
import { day, days, money } from '../class-end-dialog/class-end-format';

export interface ClassReopenDialogData {
  readonly classId: string;
  readonly preview: ClassReopenPreview;
  /** 已經選好的新結束日；null＝不設。沒有這個欄位＝視窗自己問 */
  readonly endDate?: string | null;
  readonly minDate?: string;
  readonly canGenerate: boolean;
}

export interface ClassReopenResult {
  readonly endDate: string | null;
  readonly sessionIds: readonly string[];
  readonly generate: boolean;
}

type Student = ClassReopenPreview['students'][number];
type Lesson = ClassReopenPreview['sessions'][number];

const nextDay = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * 恢復開班／延長／改結束日（#3469）：新的結束日、誰繼續上、取消過的課排回哪幾堂、要不要通知家長，按一次做完。
 * 三種叫法看伺服器回的 `stage`；規則見 kb/wiki/rules/enrollment-rules.md「班級恢復與延長」。
 */
@Component({
  selector: 'app-class-reopen-dialog',
  standalone: true,
  imports: [DialogFrameComponent],
  templateUrl: './class-reopen-dialog.component.html',
})
export class ClassReopenDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  private readonly classesService = inject(ClassesService);
  private readonly messageService = inject(MessageService);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly data = inject(DynamicDialogConfig).data as ClassReopenDialogData;
  private readonly today = inject(SystemClockService).todayTaipei();

  protected readonly day = day;
  protected readonly days = days;

  protected readonly preview = signal(this.data.preview);
  protected readonly stage = this.data.preview.stage;
  protected readonly asks = this.data.endDate === undefined;

  /** 視窗自己問的日期；空字串＝還沒選 */
  protected readonly date = signal(this.data.minDate ?? '');
  protected readonly noEnd = signal(false);
  /** undefined＝還沒選 */
  protected readonly endDate = computed(() =>
    this.asks ? (this.noEnd() ? null : this.date() || undefined) : this.data.endDate,
  );
  protected readonly minDate = [
    this.today,
    this.data.minDate ?? '',
    // 還在上的要比現在晚；停用的可以跟原本同一天
    this.stage === 'ended' || !this.data.preview.fromDate
      ? (this.data.preview.fromDate ?? '')
      : nextDay(this.data.preview.fromDate),
  ].reduce((a, b) => (a > b ? a : b));

  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);
  private reading: Subscription | null = null;

  /** 行政自己改過的勾選：換日期重讀預覽時留著 */
  private readonly studentPicks = signal<ReadonlyMap<string, boolean>>(new Map());
  private readonly sessionPicks = signal<ReadonlyMap<string, boolean>>(new Map());

  protected readonly isPicked = (s: Student) =>
    s.selectable && (this.studentPicks().get(s.enrollmentId) ?? s.selected);
  protected readonly isBack = (s: Lesson) =>
    !s.blocked && (this.sessionPicks().get(s.sessionId) ?? true);

  private readonly selectable = computed(() => this.preview().students.filter((s) => s.selectable));
  protected readonly pickedIds = computed(() =>
    this.selectable()
      .filter(this.isPicked)
      .map((s) => s.enrollmentId),
  );
  protected readonly allPicked = computed(
    () => this.pickedIds().length === this.selectable().length,
  );
  protected readonly canPick = computed(() => this.selectable().length > 0);
  /** 不能勾的裡面有人不在班上：告訴行政要重新報名 */
  protected readonly needsEnroll = computed(() =>
    this.preview().students.some(
      (s) => !s.selectable && s.note !== '他已經在班上了。' && !s.note?.includes('請勾那一筆'),
    ),
  );

  private readonly openLessons = computed(() => this.preview().sessions.filter((s) => !s.blocked));
  protected readonly backIds = computed(() =>
    this.openLessons()
      .filter(this.isBack)
      .map((s) => s.sessionId),
  );
  protected readonly allBack = computed(() => this.backIds().length === this.openLessons().length);

  protected readonly notify = signal(true);
  /** 排回的課裡有補課名單：沒有人勾也會通知名單上的家長 */
  protected readonly listedBack = computed(() =>
    this.openLessons().some((s) => s.listed && this.isBack(s)),
  );

  /** 做完了；有要接著處理的才留在視窗裡講，沒有就直接關 */
  protected readonly done = signal<{
    readonly months: readonly string[];
    readonly missed: string | null;
  } | null>(null);
  private result: Omit<ClassReopenResult, 'generate'> | null = null;

  private readonly verb = { ended: '恢復開班', running: '延長', upcoming: '改結束日' }[this.stage];
  protected readonly title = {
    ended: `恢復開班「${this.data.preview.className}」`,
    running: `延長「${this.data.preview.className}」`,
    upcoming: `改「${this.data.preview.className}」的結束日`,
  }[this.stage];
  /** 離今天快一年以上的才寫年份，不然看不出是哪一年 */
  private near(date: string): string {
    return day(date, Math.abs(Date.parse(date) - Date.parse(this.today)) > 330 * 86_400_000);
  }

  protected readonly doneTitle = {
    ended: `已恢復開班「${this.data.preview.className}」`,
    running: `已延長「${this.data.preview.className}」`,
    upcoming: `已改「${this.data.preview.className}」的結束日`,
  }[this.stage];
  protected readonly pickTitle = {
    ended: '勾選要回來的學生',
    running: '勾選繼續上的學生',
    upcoming: '勾選上到新結束日的學生',
  }[this.stage];

  protected readonly lead = computed(() => {
    const from = this.data.preview.fromDate;
    const pick = {
      ended: '勾選要回來的學生',
      running: '勾選繼續上的學生',
      upcoming: '勾選要上到新結束日的學生',
    }[this.stage];
    const to = this.data.endDate;
    const until = to ? `上到 ${this.near(to)}` : '不設結束日';
    if (this.stage !== 'ended') {
      const now = `這個班原本上到 ${this.near(from!)}`;
      return this.asks
        ? `${now}。請先選新的結束日，再${pick}。`
        : `${now}，要改成${until}。請${pick}。`;
    }
    const now = from ? `這個班在 ${this.near(from)}結束了。` : '這個班已經停用了。';
    return this.asks
      ? `${now}要重新開班，請先選新的結束日，再${pick}。`
      : `${now}恢復之後會${until}。請${pick}。`;
  });

  protected readonly leftBehind = computed(() => {
    const from = this.data.preview.fromDate;
    return this.stage === 'ended'
      ? '沒有勾的學生，這次不會回到班上。之後想回來，再幫他重新報名就好。'
      : `沒有勾的學生，只上到 ${from ? day(from) : '原本的結束日'}。之後想繼續上，再幫他重新報名就好。`;
  });

  protected readonly doneLead = {
    ended: '班已經恢復了',
    running: '班已經延長了',
    upcoming: '結束日已經改好了',
  }[this.stage];

  protected readonly submitLabel = computed(() => {
    if (this.stage !== 'ended' || this.endDate() === undefined) return this.verb;
    const n = this.pickedIds().length;
    return n > 0 ? `恢復開班，帶回 ${n} 位` : '恢復開班，沒有學生回來';
  });

  /** 名字右邊那句：不能勾的原因、會上到哪天、停權與待繳費、少收過、剩幾堂 */
  protected notesOf(s: Student): string {
    if (!s.selectable) return s.note ?? '';
    const end = this.endDate();
    const back = this.stage === 'ended' ? '回來上課後' : '';
    return [
      s.note,
      s.until && end !== undefined && s.until !== end
        ? `他的報名只到 ${day(s.until)}，勾了也只上到那天。`
        : null,
      s.status === 'suspended'
        ? '他現在停權中。勾了也不會解除停權。'
        : s.status === 'pending_payment'
          ? '他還沒繳費。勾了一樣要繳。'
          : null,
      typeof s.waived === 'number'
        ? `班結束時，我們少收了他 ${money(s.waived)} 元。${back}要補收的話，請到他的帳單處理。`
        : s.waived
          ? `班結束時，我們少收過他的學費。${back}要補收的話，請財務到他的帳單處理。`
          : null,
      s.packLeft === null
        ? null
        : s.packLeft > 0
          ? `買的堂數還剩 ${s.packLeft} 堂。`
          : `買的堂數用完了，${this.stage === 'ended' ? '回來上課' : '繼續上'}要再買。`,
    ]
      .filter(Boolean)
      .join('');
  }

  protected notesOfLesson(s: Lesson): string {
    if (s.blocked) return `${s.blocked}，這堂不能排回。`;
    return [
      s.unscheduled ? '之前還沒有排這堂，勾了就會排進課表。' : null,
      s.teacherGone ? '原本的老師已經離開了，排回之後要再排老師。' : null,
    ]
      .filter(Boolean)
      .join('');
  }

  protected toggleStudent(s: Student): void {
    this.studentPicks.update((m) => new Map(m).set(s.enrollmentId, !this.isPicked(s)));
  }
  protected toggleAllStudents(): void {
    const to = !this.allPicked();
    this.studentPicks.set(new Map(this.selectable().map((s) => [s.enrollmentId, to])));
  }
  protected toggleLesson(s: Lesson): void {
    this.sessionPicks.update((m) => new Map(m).set(s.sessionId, !this.isBack(s)));
  }
  protected toggleAllLessons(): void {
    const to = !this.allBack();
    this.sessionPicks.set(new Map(this.openLessons().map((s) => [s.sessionId, to])));
  }

  protected onDate(value: string): void {
    this.date.set(value);
    this.reload();
  }
  protected onNoEnd(value: boolean): void {
    this.noEnd.set(value);
    this.reload();
  }

  /** 換了日期、或名單在別處變了：重讀，手動改過的勾選留著。`message` 講的是「已經更新」，讀到了才寫 */
  private reload(message: string | null = null): void {
    this.reading?.unsubscribe();
    this.loading.set(false);
    this.error.set(null);
    const endDate = this.endDate();
    if (endDate === undefined) return;
    this.loading.set(true);
    this.reading = this.classesService
      .reopenPreview(this.data.classId, endDate)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.preview.set(data);
          this.loading.set(false);
          this.error.set(message);
        },
        error: (err: { error?: { error?: string } }) => {
          this.loading.set(false);
          this.error.set(err.error?.error ?? '讀不到名單與課，請稍後再試');
        },
      });
  }

  protected submit(): void {
    if (this.saving() || this.loading() || this.done()) return;
    const endDate = this.endDate();
    if (endDate === undefined) {
      this.error.set('請先選新的結束日，或勾「不設結束日」');
      return;
    }
    // 換日期那次沒讀到：手上還是上一個日期的名單與課，送出去中間那段取消的課沒有人問過
    if (this.preview().endDate !== endDate) {
      this.reload('剛才沒有讀到這一天的名單，現在重新讀了，請確認後再按一次。');
      return;
    }
    const enrollmentIds = this.pickedIds();
    const sessionIds = this.backIds();
    this.saving.set(true);
    this.error.set(null);
    this.classesService
      .reopen(this.data.classId, {
        endDate,
        enrollmentIds,
        sessionIds,
        // 有課排回一定通知（R46），不管之前有沒有取消勾選；後端也照這樣守
        notifyParents: enrollmentIds.length > 0 && (sessionIds.length > 0 || this.notify()),
      })
      .subscribe({
        next: ({ data }) => {
          this.saving.set(false);
          this.result = { endDate, sessionIds };
          this.messageService.add({
            severity: 'success',
            summary: { ended: '已恢復開班', running: '已延長', upcoming: '已改結束日' }[this.stage],
            detail: `「${data.className}」${endDate ? `上到 ${day(endDate)}` : '不設結束日'}`,
          });
          const months = this.unscheduledMonths(endDate);
          const missed = backfillFailedText(data.attendanceBackfillFailed);
          if (months.length > 0 || missed) this.done.set({ months, missed });
          else this.close();
        },
        error: (err: { error?: { error?: string; code?: string } }) => {
          this.saving.set(false);
          if (err.error?.code === 'CLASS_CHANGED') {
            this.reload('名單或課表剛剛有變動，下面已經更新，請再確認一次。');
          } else this.error.set(`沒有處理：${err.error?.error ?? '請稍後再試'}`);
        },
      });
  }

  /**
   * 整個月都在原本結束日之後、又一堂都沒排回的月份：排了課才會開學費（同 `billing-runs.ts` 的條件）。
   * 過去的月份不提；不設結束日的只提最近一個月
   */
  private unscheduledMonths(endDate: string | null): string[] {
    const from = this.data.preview.fromDate?.slice(0, 7);
    if (!from) return [];
    const back = new Set(this.backIds());
    const taught = new Set(
      this.preview()
        .sessions.filter((s) => back.has(s.sessionId))
        .map((s) => s.date.slice(0, 7)),
    );
    const last = endDate?.slice(0, 7);
    const months: string[] = [];
    const cursor = new Date(`${from}-01T00:00:00Z`);
    for (;;) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1);
      const ym = cursor.toISOString().slice(0, 7);
      if (last !== undefined && ym > last) break;
      if (ym < this.today.slice(0, 7)) continue;
      if (!taught.has(ym)) months.push(`${cursor.getUTCMonth() + 1} 月`);
      if (last === undefined) break;
    }
    return months;
  }

  /** ✕、Esc、〔取消〕、〔關閉〕：做完之後才關的，要告訴呼叫端已經做了 */
  protected close(generate = false): void {
    this.ref.close(this.result ? { ...this.result, generate } : undefined);
  }
}
