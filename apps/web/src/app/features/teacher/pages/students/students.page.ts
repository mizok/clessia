import type { TabLifecycle } from '@core/tab-reuse.strategy';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  computed,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { GRADE_LEVEL_LABELS, StudentsService, type Student } from '@core/students.service';
import { RouteObj } from '@core/smart-enums/routes-catalog';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import {
  FilterBarComponent,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import { SearchFieldComponent } from '@shared/components/search-field/search-field.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';

import { StudentPanelComponent } from './student-panel.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

/** 列表 API 單頁上限（`students.ts` 的 `max(100)`） */

/** 沒有班級的學生不該憑空消失，給一個明確的組 */
const NO_CLASS = '未分班';

/** 班結束後老師還看得到幾天（後端 `AFTER_CLASS_END_DAYS`，#3527） */
const AFTER_CLASS_END_DAYS = 30;

interface ClassGroup {
  /** 班 id；「未分班」那組是 null */
  readonly classId: string | null;
  readonly className: string;
  /** 班已結束：「已結束（1/30）」與「3/1 後不再列出」兩句；還在上是 null */
  readonly ended: { readonly on: string; readonly until: string } | null;
  readonly students: Student[];
}

/** `YYYY-MM-DD` → `M/D`；`plusDays` 往後推幾天（日期運算在 UTC，不受時區影響） */
function monthDay(iso: string, plusDays = 0): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + plusDays);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

/** 這位學生還在上的班（不含已結束的）：色面的「N 個班、M 位」只算這些 */
const runningClasses = (s: Student) => (s.classes ?? []).filter((k) => !k.endedOn);

/** 打開的面板：哪位學生、從哪一班點進來（面板只看「這班」） */
interface PanelTarget {
  readonly student: Student;
  readonly classId: string;
  readonly className: string;
}

@Component({
  selector: 'app-students',
  imports: [
    EmptyStateComponent,
    BackdropCloseDirective,
    TextSwapDirective,
    SkeletonComponent,
    FilterBarComponent,
    SearchFieldComponent,
    PageOpenComponent,
    StudentPanelComponent,
  ],
  templateUrl: './students.page.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class StudentsPage implements TabLifecycle {
  readonly page = input.required<RouteObj>();

  private readonly studentsService = inject(StudentsService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly GRADE_LABELS = GRADE_LEVEL_LABELS;

  protected readonly loading = signal(true);
  protected readonly loadError = signal(false);
  protected readonly students = signal<Student[]>([]);
  protected readonly search = signal('');
  /** 篩選的班 id（同名班分得開） */
  protected readonly classFilter = signal<string | null>(null);
  protected readonly panel = signal<PanelTarget | null>(null);
  private readonly panelDialog = viewChild<ElementRef<HTMLDialogElement>>('panelDialog');

  /** 依班級分組（以班 id 為鍵）。一個學生可能同時在兩個班，所以會出現在兩組裡 */
  protected readonly groups = computed<ClassGroup[]>(() => {
    const term = this.search().trim();
    const selected = this.classFilter();
    const byClass = new Map<string | null, ClassGroup>();

    for (const student of this.students()) {
      if (term && !student.name.includes(term)) continue;

      const classes = student.classes ?? [];
      const keys: Array<{ id: string | null; name: string; endedOn?: string }> =
        classes.length > 0 ? classes : [{ id: null, name: NO_CLASS }];
      for (const { id, name, endedOn } of keys) {
        if (selected && id !== selected) continue;
        const group = byClass.get(id) ?? {
          classId: id,
          className: name,
          ended: endedOn
            ? { on: monthDay(endedOn), until: monthDay(endedOn, AFTER_CLASS_END_DAYS) }
            : null,
          students: [],
        };
        byClass.set(id, { ...group, students: [...group.students, student] });
      }
    }

    // 已結束的班排在最下面（#3527）
    return [...byClass.values()].sort(
      (a, b) =>
        Number(!!a.ended) - Number(!!b.ended) || a.className.localeCompare(b.className, 'zh-Hant'),
    );
  });

  protected readonly classOptions = computed(() => [
    { label: '全部班級', value: null as string | null },
    ...[
      ...new Map(this.students().flatMap((s) => (s.classes ?? []).map((k) => [k.id, k]))).values(),
    ]
      .sort(
        (a, b) =>
          Number(!!a.endedOn) - Number(!!b.endedOn) || a.name.localeCompare(b.name, 'zh-Hant'),
      )
      .map((k) => ({
        label: k.endedOn ? `${k.name}（已結束）` : k.name,
        value: k.id as string | null,
      })),
  ]);

  protected readonly filterFields = computed<FilterBarField[]>(() => [
    {
      key: 'class',
      label: '班級',
      long: true,
      options: this.classOptions(),
      value: this.classFilter(),
    },
  ]);

  /** 色面的「共 M 位」：只在已結束的班的學生不算（#3527）；沒有班的照算 */
  protected readonly total = computed(
    () =>
      this.students().filter((s) => !(s.classes ?? []).length || runningClasses(s).length).length,
  );

  /** 色面數字句的「N 個班」：還在上的任課班（不隨搜尋／篩選變），不含已結束的班、「未分班」那個備用組 */
  protected readonly classCount = computed(
    () => new Set(this.students().flatMap((s) => runningClasses(s).map((k) => k.id))).size,
  );

  /** 已結束、還列著的班數：數字句沒算它們，提示行要說一聲（#3527 看圖驗收） */
  protected readonly endedClassCount = computed(
    () =>
      new Set(
        this.students().flatMap((s) => (s.classes ?? []).filter((k) => k.endedOn).map((k) => k.id)),
      ).size,
  );

  /** 提示行後半（不放模板：@if 換行會在「；」前多一個空格） */
  protected readonly endedNote = computed(() => {
    const n = this.endedClassCount();
    return n ? `；已結束的 ${n} 個班列在最下面，不算在上面的數字裡` : '';
  });

  protected readonly filtered = computed(
    () => this.search().trim() !== '' || this.classFilter() !== null,
  );

  /** 篩選後的「找到 N 位」：數不重複的學生（跨班學生在兩組都出現，不能數組內人數加總） */
  protected readonly foundCount = computed(
    () => new Set(this.groups().flatMap((g) => g.students.map((s) => s.id))).size,
  );

  constructor() {
    this.load();
  }

  /** 底部列分頁常駐（#3195）：這頁沒有自動刷新，離開時沒有東西要停 */
  onTabPause(): void {}

  /** 回來：安靜重抓——名單留在畫面上，回應到了才換；失敗留著舊的 */
  onTabResume(): void {
    this.load(true);
  }

  private load(quiet = false): void {
    this.studentsService
      .listAllTaughtByMe()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (students) => {
          this.students.set(students);
          this.loadError.set(false);
          this.loading.set(false);
        },
        error: () => {
          if (quiet) return;
          this.students.set([]);
          this.loadError.set(true);
          this.loading.set(false);
        },
      });
  }

  /** 點名字開面板（A6 `panel()`）。「未分班」那組沒有班，不開 */
  protected openPanel(student: Student, group: ClassGroup): void {
    if (!group.classId) return;
    this.panel.set({ student, classId: group.classId, className: group.className });
    // 等 @if 把面板畫進 dialog 再 showModal（焦點才落得到裡面）
    queueMicrotask(() => this.panelDialog()?.nativeElement.showModal());
  }

  protected closePanel(): void {
    leaveOverlay(this.panelDialog()?.nativeElement);
  }

  protected gradeLabel(grade: string): string {
    return this.GRADE_LABELS[grade as keyof typeof GRADE_LEVEL_LABELS] ?? grade;
  }
}
