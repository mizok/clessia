import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { catchError, map, of } from 'rxjs';

import {
  CoursesService,
  type ClassEndDate,
  type Course,
  type CourseDeactivateChoice,
  type CourseDeactivatePreview,
} from '@core/courses.service';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  defaultPicked,
  day,
  hasMeals,
  notTold,
  tellsParents,
  willTellParents,
} from '../class-end-dialog/class-end-format';
import {
  ClassEndLinesComponent,
  ClassEndManyComponent,
  ClassEndTotalsComponent,
} from '../class-end-dialog/class-end-parts.component';

type Loaded = { readonly data: CourseDeactivatePreview } | { readonly error: string };

export interface DeactivateCourseDialogData {
  readonly course: Course;
  /** 為什麼開這個視窗（刪除被擋下時），寫在首句前面 */
  readonly note?: string;
  readonly openClasses: CourseDeactivatePreview['openClasses'];
  /** 「班也一起停用」的預覽 */
  readonly end: Loaded;
}

type Mode = CourseDeactivateChoice['mode'];

/**
 * 停用課程（#3463，擁有者 12-26）：底下沒有開班中的班就只確認；有的話選那些班怎麼辦——
 * - 班也一起停用（預設）：跟批次停用班級同一份總表
 * - 班繼續上到結束日：每班列上到哪天，沒有結束日的當場填；填了就寫出會動到什麼
 */
@Component({
  selector: 'app-deactivate-course-dialog',
  imports: [
    DialogFrameComponent,
    ClassEndLinesComponent,
    ClassEndManyComponent,
    ClassEndTotalsComponent,
  ],
  templateUrl: './deactivate-course-dialog.component.html',
})
export class DeactivateCourseDialogComponent {
  private readonly coursesService = inject(CoursesService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly data = inject(DynamicDialogConfig).data as DeactivateCourseDialogData;

  protected readonly course = this.data.course;
  protected readonly endData = 'data' in this.data.end ? this.data.end.data : null;
  protected readonly endError = 'error' in this.data.end ? this.data.end.error : null;
  protected readonly today = inject(SystemClockService).todayTaipei();
  protected readonly day = day;

  protected readonly modes = [
    { value: 'end_classes', label: '班也一起停用' },
    { value: 'keep_classes', label: '班繼續上到結束日' },
  ] as const;
  protected readonly openClasses = signal(this.data.openClasses);
  protected readonly mode = signal<Mode>(
    this.data.openClasses.length > 0 ? 'end_classes' : 'keep_classes',
  );

  /** 沒有結束日的班填的日期；先帶入最後一堂已經排的課 */
  protected readonly dates = signal<ReadonlyMap<string, string>>(
    new Map(
      this.data.openClasses.flatMap((c) =>
        c.suggestedEndDate ? [[c.classId, c.suggestedEndDate] as const] : [],
      ),
    ),
  );
  /** 填了日期之後會動到什麼；重算中是 null */
  private readonly keep = signal<Loaded | null>(null);
  protected readonly keepData = computed(() => {
    const k = this.keep();
    return k && 'data' in k ? k.data : null;
  });
  protected readonly keepError = computed(() => {
    const k = this.keep();
    return k && 'error' in k ? k.error : null;
  });
  protected readonly impacts = computed(
    () => new Map(this.keepData()?.classes.map((c) => [c.classId, c])),
  );
  protected readonly missing = computed(
    () => this.openClasses().filter((c) => !c.endDate && !this.dates().get(c.classId)).length,
  );

  /** 要取消的餐：兩個選項各記各的（那天沒課的餐不一樣），預設勾哪些見 `defaultPicked` */
  protected readonly endPicked = signal<ReadonlySet<string>>(
    new Set(this.endData ? defaultPicked(this.endData) : []),
  );
  protected readonly keepPicked = signal<ReadonlySet<string>>(new Set());
  /** 上一次預覽列過的餐：重算時留著行政取消的勾 */
  private keepListed: ReadonlySet<string> = new Set();

  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly title = computed(() => {
    const n = this.openClasses().length;
    return this.mode() === 'end_classes'
      ? `停用「${this.course.name}」和底下 ${n} 個班`
      : `停用「${this.course.name}」`;
  });

  protected readonly lead = computed(() => {
    const n = this.openClasses().length;
    const note = this.data.note ?? '';
    if (n === 0) return `${note}停用後課程資料都留著，只是不能再開新班，家長也不能報名。`;
    return `${note}這門課還有 ${n} 個班在開，停用後這些班怎麼辦？`;
  });

  protected readonly endLead = computed(() => {
    if (!this.endData) return '';
    const { classes, endDate } = this.endData;
    return `這 ${classes.length} 個班今天 ${day(endDate)}就結束，也不能再開新班。確認後一次處理下面幾件事${willTellParents(this.endData)}。`;
  });

  /** 日期格前面那句：看得出是系統先帶的、還是要他填（#3576） */
  protected endDateHint(c: CourseDeactivatePreview['openClasses'][number]): string {
    const date = this.dates().get(c.classId);
    if (!date) return '還沒有結束日，請選上到哪天';
    return date === c.suggestedEndDate
      ? '還沒有結束日，已先帶最後一堂課那天，可以改'
      : '還沒有結束日，上到';
  }

  /** 填了日期的班會怎樣；會通知家長的條件跟停用班級的視窗同一個 */
  protected impactText(c: CourseDeactivatePreview['classes'][number]): string {
    const until = day(c.endDate);
    const quiet = notTold(c.endingCount, hasMeals(this.keepData()!));
    const sessions =
      c.sessionCount > 0 ? `上到 ${until}，之後的 ${c.sessionCount} 堂會取消` : '沒有要取消的課';
    return `${sessions}；${c.endingCount} 位學生的報名在 ${until}結束${
      tellsParents([c]) ? '，會通知這班的家長' : quiet && `。${quiet}`
    }`;
  }

  /** 能不能反悔（#3616）。沒有要結束的班就沒有東西回不來 */
  protected readonly undo = computed(() => {
    const back = '取消的課、餐和結束的報名';
    if (this.mode() === 'end_classes' && this.openClasses().length > 0)
      return `之後可以再啟用課程，但班不會跟著恢復，${back}也不會自動回來。`;
    return this.openClasses().some((c) => !c.endDate)
      ? `之後可以再啟用課程，但${back}不會自動回來。`
      : '之後可以再啟用課程。';
  });

  protected readonly submitLabel = computed(() => {
    if (this.saving()) return '停用中…';
    return this.mode() === 'end_classes'
      ? `停用課程和 ${this.openClasses().length} 個班`
      : '停用課程';
  });

  /** 沒填完、還沒算出會動到什麼，都不能送 */
  protected readonly blocked = computed(() => {
    if (this.saving()) return true;
    if (this.mode() === 'end_classes') return !this.endData;
    if (this.missing() > 0) return true;
    return this.endDates().length > 0 && !this.keepData();
  });

  private readonly endDates = computed<ClassEndDate[]>(() =>
    this.openClasses()
      .filter((c) => !c.endDate)
      .flatMap((c) => {
        const endDate = this.dates().get(c.classId);
        return endDate ? [{ classId: c.classId, endDate }] : [];
      }),
  );

  private recalculating = false;
  private stale = false;

  protected choose(mode: Mode): void {
    this.mode.set(mode);
    this.error.set(null);
    if (mode === 'keep_classes' && !this.keep()) this.recompute();
  }

  protected setDate(classId: string, date: string): void {
    const next = new Map(this.dates());
    if (date) next.set(classId, date);
    else next.delete(classId);
    this.dates.set(next);
    this.recompute();
  }

  /** 一次只算一個：後端要鎖同一門課，還沒算完又送會等不到鎖。算的時候又改了日期，回來再算最後那次 */
  protected recompute(): void {
    this.keep.set(null);
    this.stale = this.recalculating;
    if (this.stale) return;
    this.recalculating = true;
    this.coursesService
      .deactivatePreview(this.course.id, { mode: 'keep_classes', endDates: this.endDates() })
      .pipe(
        map(({ data }): Loaded => ({ data })),
        catchError((err: { error?: { error?: string } }) =>
          of<Loaded>({ error: err.error?.error ?? '算不出會動到什麼，請再試一次' }),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((loaded) => {
        this.recalculating = false;
        if (this.stale) this.recompute();
        else this.show(loaded);
      });
  }

  private show(loaded: Loaded): void {
    this.keep.set(loaded);
    if (!('data' in loaded)) return;
    this.openClasses.set(loaded.data.openClasses);
    const { elsewhereMeals, trialMeals } = loaded.data;
    const ids = [...elsewhereMeals, ...trialMeals].map((m) => m.mealId);
    const preset = new Set(defaultPicked(loaded.data));
    const before = this.keepPicked();
    this.keepPicked.set(
      new Set(ids.filter((id) => (this.keepListed.has(id) ? before : preset).has(id))),
    );
    this.keepListed = new Set(ids);
  }

  protected submit(): void {
    if (this.blocked()) return;
    const end = this.mode() === 'end_classes';
    this.saving.set(true);
    this.error.set(null);
    this.coursesService
      .deactivate(
        this.course.id,
        end
          ? { mode: 'end_classes', classIds: this.endData?.classes.map((c) => c.classId) ?? [] }
          : { mode: 'keep_classes', endDates: this.endDates() },
        [...(end ? this.endPicked() : this.keepPicked())],
      )
      .subscribe({
        next: () => {
          this.messageService.add({
            severity: 'success',
            summary: '已停用',
            detail: this.doneText(),
          });
          this.ref.close(true);
        },
        error: (err: { error?: { error?: string; code?: string } }) => {
          this.saving.set(false);
          this.error.set(`沒有停用：${err.error?.error ?? '請稍後再試'}`);
          // 剛好有人開了沒有結束日的新班：重抓，填好的日期留著
          if (err.error?.code === 'END_DATE_REQUIRED') this.recompute();
        },
      });
  }

  private doneText(): string {
    const name = `「${this.course.name}」`;
    const n = this.openClasses().length;
    if (n === 0) return `已停用${name}`;
    if (this.mode() === 'end_classes') return `已停用${name}和底下 ${n} 個班`;
    return `已停用${name}，現有的班照常上到各自的結束日`;
  }

  protected cancel(): void {
    this.ref.close();
  }
}
