import { injectCanOpen } from '@core/page-access';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { MessageService } from 'primeng/api';

import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { AcademyScoreEditorComponent } from './academy-score-editor/academy-score-editor.component';
import { SchoolScoreEditorComponent } from './school-score-editor/school-score-editor.component';

import { AcademyExamsService, type AcademyExamDetail } from '@core/academy-exams.service';
import { SchoolExamsService, type SchoolExamDetail } from '@core/school-exams.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import { AuthService } from '@core/auth.service';
import { ClassesService } from '@core/classes.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

type ScoreEntryType = 'academy' | 'school';

interface ExamInfo {
  readonly name: string;
  readonly metaLine: string;
  readonly status: 'active' | 'closed';
}

/** 補習班考試的副行（A6 scores：`分校 › <a>班</a> · 小考 · 數學 · 10/21（二）`，#1925） */
interface AcademySubLine {
  readonly campus: string | null;
  readonly className: string | null;
  /** 只有一個班時才有：班級詳情的路由（要 courseId，從 ClassesService 查） */
  readonly classLink: readonly string[] | null;
  readonly rest: string;
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];
/** `2026-10-21` → `10/21（二）`；不是日期就照原樣 */
function monthDayWeekday(iso: string): string {
  const [y, m, d] = iso.split('-').map(Number);
  if (!y || !m || !d) return iso;
  return `${m}/${d}（${WEEKDAY[new Date(y, m - 1, d).getDay()]}）`;
}

interface SummaryStats {
  readonly recordedCount: number;
  readonly average: number | null;
  readonly highest: number | null;
  readonly lowest: number | null;
}

@Component({
  selector: 'app-score-entry',
  standalone: true,
  imports: [
    DialogFrameComponent,
    SkeletonComponent,
    PageOpenComponent,
    RouterLink,
    AcademyScoreEditorComponent,
    SchoolScoreEditorComponent,
    PageActionsComponent,
  ],
  templateUrl: './score-entry.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScoreEntryComponent implements OnInit {
  readonly page = input<RouteObj>();
  /**
   * 老師端（#3122，路由資料 `teacher: true`）：同一張登分表，差在——返回「成績登錄」、只有補習班考試、
   * 只列自己任課班的學生（API 寫入只收這些人，混進別班會整批 403）、學生名不連管理端學生頁、
   * 沒有「加入其他學生」、「標記完成」只給這場的建立者（API 只准建立者或管理員）
   */
  readonly teacher = input(false);

  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly academyExamsService = inject(AcademyExamsService);
  private readonly schoolExamsService = inject(SchoolExamsService);
  private readonly refData = inject(ReferenceDataService);
  private readonly messageService = inject(MessageService);
  private readonly classesService = inject(ClassesService);
  private readonly auth = inject(AuthService);
  /** 班名要不要連到班級頁：進不去的人只看到字（#3705） */
  private readonly canOpen = injectCanOpen();
  private readonly clock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly type = signal<ScoreEntryType>('academy');
  protected readonly examId = signal('');
  protected readonly loading = signal(true);
  protected readonly saving = signal(false);
  protected readonly dirty = signal(false);

  /**
   * 有未儲存變更時，重新整理／關分頁／改網址也要攔（#1020）。站內導頁由 `canDeactivate`
   * 管，這條管「離開整個頁面」；瀏覽器自己出確認框，文案不可自訂。
   */
  private readonly warnOnUnload = effect((onCleanup) => {
    if (!this.dirty()) return;
    const handler = (e: BeforeUnloadEvent): void => e.preventDefault();
    window.addEventListener('beforeunload', handler);
    onCleanup(() => window.removeEventListener('beforeunload', handler));
  });
  private readonly schoolFilter = signal<{ campusId: string; grade: string | null } | null>(null);

  protected readonly academyExam = signal<AcademyExamDetail | null>(null);
  /** 老師看得到的班（考試 API 的 `myAccess`，#3527：過期、已換手的照列）；管理員是 null＝不收斂 */
  protected readonly myClassIds = computed<readonly string[] | null>(() => {
    const exam = this.academyExam();
    if (!this.teacher() || !exam) return null;
    return exam.classes.filter((c) => c.myAccess !== 'none').map((c) => c.classId);
  });
  /** 老師能改的班（`myAccess` 是 edit）；管理員 null＝都能改。混班考試時只能看那班的列鎖住（#3527） */
  protected readonly editableClassIds = computed<readonly string[] | null>(() => {
    const exam = this.academyExam();
    if (!this.teacher() || !exam) return null;
    return exam.classes.filter((c) => c.myAccess === 'edit').map((c) => c.classId);
  });
  /** 老師只能看、不能改（他看得到的班都不是現任）；後端送出也擋 */
  protected readonly readOnly = computed(() => {
    const exam = this.academyExam();
    return this.teacher() && !!exam && !exam.classes.some((c) => c.myAccess === 'edit');
  });

  protected readonly backLink = computed(() =>
    this.teacher()
      ? RoutesCatalog.TEACHER_GRADES.absolutePath
      : RoutesCatalog.ADMIN_GRADES_EXAMS.absolutePath,
  );
  protected readonly backLabel = computed(() => (this.teacher() ? '成績登錄' : '考試管理'));

  /** 老師只有自己建的考試才能標記完成；管理員都能 */
  protected readonly canComplete = computed(() => {
    if (!this.teacher()) return true;
    const createdBy = this.academyExam()?.createdBy;
    return !!createdBy && createdBy === this.auth.user()?.id;
  });
  protected readonly schoolExam = signal<SchoolExamDetail | null>(null);
  protected readonly academyEditor = viewChild<AcademyScoreEditorComponent>('academyEditor');
  protected readonly schoolEditor = viewChild<SchoolScoreEditorComponent>('schoolEditor');

  private readonly leaveDialog = viewChild<ElementRef<HTMLDialogElement>>('leaveDialog');
  /** 站內導頁被攔下時，等使用者在對話框裡選（Q3）；`saveThenLeave` = 選了「儲存後離開」、正在等存檔結果 */
  private leaveDecision: ((leave: boolean) => void) | null = null;
  private saveThenLeave = false;

  /**
   * 標記完成（A6 data-complete，#1925）：有沒存的變更先一起存，存成功才呼叫既有的 close。
   * 完成後仍可修改（#1931，照 A6）：完成只是從待辦拿掉，改過的由 API 記進操作紀錄
   */
  private readonly completeDialog = viewChild<ElementRef<HTMLDialogElement>>('completeDialog');

  /** 標記完成的副標（A6 scores.html data-complete：「N／M 已登錄 · K 位的變更會一起儲存。完成後仍可修改。」） */
  protected completeSummary(): string {
    const editor = this.academyEditor();
    if (!editor) return '完成後仍可修改。';
    const { logged, total } = editor.tally();
    const dirty = editor.dirtyCount();
    return `${logged}／${total} 已登錄${dirty ? ` · ${dirty} 位的變更會一起儲存` : ''}。完成後仍可修改。`;
  }
  /** 選了「標記完成」而且要先存檔：存成功（onSaved）才 close；存失敗就作罷 */
  private completeAfterSave = false;
  protected readonly completing = signal(false);
  /** 手機底部托盤（A6 dock：其餘標記缺考＋標記完成）；桌機的鈕在灰帶工具列裡自己畫 */
  protected readonly completeAction: PageAction = { label: '標記完成' };
  protected readonly absentAction: PageAction = { label: '其餘標記缺考' };

  protected readonly examInfo = computed<ExamInfo | null>(() => {
    if (this.type() === 'academy') {
      const exam = this.academyExam();
      if (!exam) return null;
      const campuses = Array.from(
        new Set(exam.classes.map((c) => c.campusName).filter((n): n is string => !!n)),
      );
      const courses = Array.from(
        new Set(exam.classes.map((c) => c.courseName).filter((n): n is string => !!n)),
      );
      const classNames = exam.classes.map((c) => c.className).filter(Boolean);
      const hierarchy = [
        exam.campusName ?? campuses.join('、'),
        courses.join('、'),
        classNames.join('、'),
      ]
        .filter(Boolean)
        .join(' › ');
      const parts = [
        hierarchy,
        this.getAcademyTypeLabel(exam.examType),
        exam.subjectName,
        exam.examDate,
      ].filter(Boolean);
      return {
        name: exam.name,
        metaLine: parts.join(' · '),
        status: exam.status,
      };
    }
    const exam = this.schoolExam();
    if (!exam) return null;
    const filter = this.schoolFilter();
    const campusName = filter?.campusId
      ? (this.refData.campuses().find((c) => c.id === filter.campusId)?.name ?? null)
      : '全部分校';
    const gradeLabel = filter?.grade
      ? (GRADE_LEVEL_LABELS[filter.grade as GradeLevel] ?? filter.grade)
      : '全部年級';

    const dateLabel = exam.examDate ?? '日期未定';
    const schoolName = exam.schoolName || null;
    const subjectLabel = exam.subjectId && exam.subjectName ? `科目：${exam.subjectName}` : null;

    const parts = [schoolName, subjectLabel, dateLabel, campusName, gradeLabel].filter(Boolean);
    return {
      name: exam.label,
      metaLine: parts.join(' · '),
      status: exam.status,
    };
  });

  protected readonly summaryStats = computed<SummaryStats | null>(() => {
    if (this.type() === 'academy') {
      const s = this.academyExam()?.summary;
      if (!s) return null;
      return {
        recordedCount: s.recordedCount,
        average: s.averageScore,
        highest: s.highestScore,
        lowest: s.lowestScore,
      };
    }
    const exam = this.schoolExam();
    if (!exam) return null;
    return {
      recordedCount: exam.summary.totalRecordedCount,
      average: null,
      highest: null,
      lowest: null,
    };
  });

  /** 班級詳情路由要 courseId，考試詳情只帶 classId → 單一班時另外查一次（不改 API） */
  private readonly classCourseId = signal<string | null>(null);

  protected readonly academySub = computed<AcademySubLine | null>(() => {
    if (this.type() !== 'academy') return null;
    const exam = this.academyExam();
    if (!exam) return null;
    const mine = this.myClassIds();
    const shown = mine ? exam.classes.filter((c) => mine.includes(c.classId)) : exam.classes;
    const others = exam.classes.length - shown.length;
    const only = exam.classes.length === 1 ? exam.classes[0] : null;
    const courseId = this.classCourseId();
    const campus =
      exam.campusName ??
      (Array.from(new Set(exam.classes.map((c) => c.campusName).filter(Boolean))).join('、') ||
        null);
    return {
      campus,
      className:
        [
          shown
            .map((c) => c.className)
            .filter(Boolean)
            .join('、'),
          others > 0 ? `另 ${others} 個班` : '',
        ]
          .filter(Boolean)
          .join(' · ') || null,
      classLink:
        only && courseId && this.canOpen(`/admin/courses/${courseId}/classes/${only.classId}`)
          ? ['/admin/courses', courseId, 'classes', only.classId]
          : null,
      rest: [
        this.getAcademyTypeLabel(exam.examType),
        exam.subjectName,
        exam.examDate ? monthDayWeekday(exam.examDate) : null,
      ]
        .filter(Boolean)
        .join(' · '),
    };
  });

  /**
   * 色面的四個數字（A6：已登錄（含缺考）、平均、最高、最低）。編輯器載好之後跟著畫面上的分數走
   * （A6 是即時算的）；編輯器還沒好時先用伺服器的摘要
   */
  protected readonly academyStats = computed(() => {
    const exam = this.academyExam();
    if (!exam) return null;
    const editor = this.academyEditor();
    if (editor) {
      const t = editor.tally();
      return { logged: t.logged, total: t.total, ...editor.liveStats() };
    }
    const s = exam.summary;
    return {
      logged: s.recordedCount,
      total: null as number | null,
      average: s.averageScore,
      highest: s.highestScore,
      lowest: s.lowestScore,
    };
  });

  protected readonly isClosed = computed(() => {
    const info = this.examInfo();
    return info?.status === 'closed';
  });

  /** 考試日還沒到（台北）：登錄區反灰，寫這句（#3370）；API 也擋。段考沒填日期的不限制 */
  protected readonly notHeldText = computed(() => {
    const date = (this.type() === 'academy' ? this.academyExam() : this.schoolExam())?.examDate;
    const day = date?.slice(0, 10);
    if (!day || day <= this.clock.todayTaipei()) return null;
    const [, month, dayOfMonth] = day.split('-').map(Number);
    return `考試 ${month}/${dayOfMonth} 才開始，之後才能登`;
  });

  protected readonly canSave = computed(() => {
    return this.dirty() && !this.saving();
  });

  ngOnInit(): void {
    this.refData.loadSubjects();
    this.refData.loadCampuses();
    const params = this.route.snapshot.params;
    // 老師端的網址沒有 type（只有補習班考試）
    const type = (this.teacher() ? 'academy' : params['type']) as ScoreEntryType;
    const id = params['id'] as string;

    if (type !== 'academy' && type !== 'school') {
      this.router.navigate([this.backLink()]);
      return;
    }

    this.type.set(type);
    this.examId.set(id);
    this.loadExam();
  }

  private loadExam(): void {
    this.loading.set(true);

    if (this.type() === 'academy') {
      // 老師看得到哪些班、能不能改由考試 API 一起回（#3527），名單不會先閃出別班的學生
      this.academyExamsService
        .get(this.examId())
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: ({ data }) => {
            this.academyExam.set(data);
            this.loading.set(false);
            this.loadClassCourse(data);
          },
          error: () => {
            this.messageService.add({
              severity: 'error',
              summary: '載入失敗',
              detail: '無法載入考試資料',
            });
            this.loading.set(false);
            this.router.navigate([this.backLink()]);
          },
        });
    } else {
      const filter = this.schoolFilter();
      this.schoolExamsService
        .get(this.examId(), {
          campusId: filter?.campusId || undefined,
          grade: filter?.grade ?? undefined,
        })
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: ({ data }) => {
            this.schoolExam.set(data);
            this.loading.set(false);
          },
          error: () => {
            this.messageService.add({
              severity: 'error',
              summary: '載入失敗',
              detail: '無法載入學校考試資料',
            });
            this.loading.set(false);
            this.router.navigate([this.backLink()]);
          },
        });
    }
  }

  private loadClassCourse(exam: AcademyExamDetail): void {
    // 老師沒有班級頁可連（班級 API 也只給管理員）
    if (exam.classes.length !== 1 || this.teacher()) return;
    this.classesService
      .get(exam.classes[0].classId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      // 查不到就不給連結，班名照樣顯示
      .subscribe({ next: ({ data }) => this.classCourseId.set(data.courseId), error: () => {} });
  }

  private refreshSchoolSummary(): void {
    if (this.type() !== 'school') return;
    const filter = this.schoolFilter();
    this.schoolExamsService
      .get(this.examId(), {
        campusId: filter?.campusId || undefined,
        grade: filter?.grade ?? undefined,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.schoolExam.set(data);
        },
        error: () => {
          this.messageService.add({
            severity: 'error',
            summary: '載入失敗',
            detail: '無法更新學校考試統計',
          });
        },
      });
  }

  protected onDirtyChange(isDirty: boolean): void {
    this.dirty.set(isDirty);
  }

  protected onSavingChange(isSaving: boolean): void {
    this.saving.set(isSaving);
    // 存檔成功時編輯器先發 savingChange(false) 再發 saved；等一拍，saved 沒來＝存失敗，不標完成
    if (!isSaving && this.completeAfterSave) {
      setTimeout(() => (this.completeAfterSave = false));
    }
    // 「儲存後離開」：存完才放行。成功時 onSaved 會先把 dirty 清掉；失敗則 dirty 還在 → 留下來
    if (!isSaving && this.saveThenLeave) {
      setTimeout(() => this.settleLeave(!this.dirty()));
    }
  }

  protected onSaved(): void {
    this.dirty.set(false);
    if (this.completeAfterSave) {
      this.completeAfterSave = false;
      this.closeExam();
      return;
    }
    // 兩種考試都要重抓統計。原本只叫了 `refreshSchoolSummary()`，
    // **academy 那條路從來沒接上** —— 函式名就寫著 School，但 onSaved 是兩種共用的。
    // 症狀是存檔成功、列表頁的「已登錄」也對了，只有這一頁的統計列停在 0 / — / — / —。
    if (this.type() === 'academy') {
      this.refreshAcademySummary();
    } else {
      this.refreshSchoolSummary();
    }
  }

  /**
   * 存檔後重抓考試統計。**刻意不重用初始載入那段**：它會 `loading.set(true)`
   * 把整個編輯器換成骨架屏（使用者剛打完的畫面會閃掉），失敗時還會導回列表頁。
   * 存檔後的重抓失敗只是統計沒更新，不該把人踢走。
   */
  private refreshAcademySummary(): void {
    if (this.type() !== 'academy') return;
    this.academyExamsService
      .get(this.examId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.academyExam.set(data);
        },
        error: () => {
          this.messageService.add({
            severity: 'error',
            summary: '載入失敗',
            detail: '無法更新考試統計',
          });
        },
      });
  }

  protected openComplete(): void {
    this.completeDialog()?.nativeElement.showModal();
  }

  protected resolveComplete(confirmed: boolean): void {
    leaveOverlay(this.completeDialog()?.nativeElement);
    if (!confirmed) return;
    if (this.dirty()) {
      this.completeAfterSave = true;
      this.saveScores();
      return;
    }
    this.closeExam();
  }

  private closeExam(): void {
    const name = this.academyExam()?.name ?? '這場考試';
    this.completing.set(true);
    this.academyExamsService
      .close(this.examId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.completing.set(false);
          this.messageService.add({ severity: 'success', summary: `「${name}」已標記完成` });
          // 狀態變 closed → 收起工具列的批次動作、頂上出現「仍可修改」那行（不用 loadExam：那會把整頁換成骨架）
          this.refreshAcademySummary();
        },
        error: () => {
          this.completing.set(false);
          this.messageService.add({
            severity: 'error',
            summary: '標記完成失敗',
            detail: '請稍後再試',
          });
        },
      });
  }

  protected onSchoolFilterChange(filter: { campusId: string; grade: string | null }): void {
    const current = this.schoolFilter();
    if (current?.campusId === filter.campusId && current?.grade === filter.grade) {
      return;
    }
    this.schoolFilter.set(filter);
    this.refreshSchoolSummary();
  }

  protected saveScores(): void {
    const academyEd = this.academyEditor();
    if (academyEd) {
      academyEd.save();
      return;
    }
    const schoolEd = this.schoolEditor();
    if (schoolEd) {
      schoolEd.save();
    }
  }

  protected goBack(): void {
    this.router.navigate([this.backLink()]);
  }

  protected formatStat(value: number | null): string {
    if (value === null) return '—';
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }

  protected getStatusLabel(status: 'active' | 'closed'): string {
    // A6：進行中／已完成（#1925 起動作叫「標記完成」）
    return status === 'active' ? '進行中' : '已完成';
  }

  private getAcademyTypeLabel(type: string): string {
    const map: Record<string, string> = {
      quiz: '小考',
      mock_exam: '模擬考',
      placement_test: '分班考',
    };
    return map[type] ?? type;
  }

  /** canDeactivate guard：有沒存的變更時開頁內對話框（Q3，取代 window.confirm） */
  canDeactivate(): boolean | Promise<boolean> {
    if (!this.dirty()) return true;
    this.leaveDialog()?.nativeElement.showModal();
    return new Promise((resolve) => (this.leaveDecision = resolve));
  }

  protected resolveLeave(choice: 'stay' | 'discard' | 'save'): void {
    leaveOverlay(this.leaveDialog()?.nativeElement);
    if (choice === 'save') {
      this.saveThenLeave = true;
      this.saveScores();
      return;
    }
    this.settleLeave(choice === 'discard');
  }

  private settleLeave(leave: boolean): void {
    this.saveThenLeave = false;
    if (leave) this.dirty.set(false); // 放行後 beforeunload 不該再攔
    this.leaveDecision?.(leave);
    this.leaveDecision = null;
  }
}
