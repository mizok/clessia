import {
  afterNextRender,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  Injector,
  OnInit,
  signal,
  viewChild,
} from '@angular/core';
import { injectPersonSearch } from '@shared/utils/person-search.util';
import { whoTexts, type WhoFields } from '@shared/utils/student-identity.util';
import { tap } from 'rxjs';
import { AuthService } from '@core/auth.service';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AutoCompleteModule } from 'primeng/autocomplete';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { SkeletonModule } from 'primeng/skeleton';
import { ParentsService, type ParentDetail, type ParentDetailStudent } from '@core/parents.service';
import type { Enrollment } from '@core/enrollments.service';
import { IdentityChipComponent } from '../../identity-chip/identity-chip.component';
import { DirectEnrollDialogComponent } from '../../enrollments/direct-enroll-dialog.component';
import { OverlayContainerService } from '@core/overlay-container.service';
import {
  GRADE_LEVEL_LABELS,
  StudentsService,
  type GradeLevel,
  type Student,
} from '@core/students.service';
import type { Class } from '@core/classes.service';
import { ClassPickerDialogComponent } from '@shared/components/class-picker-dialog/class-picker-dialog.component';
import {
  InlineNoticeComponent,
  type InlineNoticeSeverity,
} from '@shared/components/inline-notice/inline-notice.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';

interface InlineNoticeState {
  readonly severity: InlineNoticeSeverity;
  readonly summary: string;
  readonly detail: string;
}

const whoFields = (s: Student): WhoFields => ({
  ...s,
  school: s.school?.shortName || s.school?.name,
});

@Component({
  selector: 'app-parent-detail-dialog',
  standalone: true,
  imports: [
    LoadFailedComponent,
    AutoCompleteModule,
    FormsModule,
    ButtonModule,
    SkeletonModule,
    InlineNoticeComponent,
    DialogFrameComponent,
    DirectEnrollDialogComponent,
    IdentityChipComponent,
  ],
  providers: [DialogService],
  templateUrl: './parent-detail-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ParentDetailDialogComponent implements OnInit {
  private readonly config = inject(DynamicDialogConfig);
  /** 殼的標題：開窗端的 header（家長姓名）；開窗端 `showHeader: false` */
  protected readonly title = this.config.header ?? '家長';
  /** 列表增刪的頁內 VT（#1641 項 5）：新列淡入、刪掉的淡出、其餘補位 */
  private readonly viewTransition = injectViewTransition();
  private readonly ref = inject(DynamicDialogRef);
  private readonly parentsService = inject(ParentsService);
  /** 報名 API 要 manage_students（#2924 A3）：沒有就不畫「報名班級」 */
  protected readonly canEnroll = inject(AuthService).hasPermission('manage_students');
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly studentsService = inject(StudentsService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly parent = signal<ParentDetail | null>(null);
  protected readonly loading = signal(true);
  protected readonly enrollingStudentId = signal<string | null>(null);
  protected readonly notice = signal<InlineNoticeState | null>(null);
  /** 直接報名對話框的班級選單：只放剛選的那個班 */
  protected readonly enrollClassOptions = signal<
    { label: string; value: string; endDate: string | null }[]
  >([]);
  private readonly directEnroll = viewChild.required(DirectEnrollDialogComponent);
  protected readonly gradeLevelLabels = GRADE_LEVEL_LABELS;

  /** 搜尋既有學生：已經在名單上的不再列 */
  protected readonly studentSearch = injectPersonSearch(
    '學生',
    (search) => {
      // 上一次的「別的分校也有」不能留到這次（搜尋失敗時會一直掛著，reviewer3）
      this.studentElsewhere.set(false);
      return this.studentsService.list({ search, pageSize: 10 }).pipe(
        tap((res) => {
          this.studentElsewhere.set(!!res.meta?.elsewhere);
          this.rememberMeta(res.data);
        }),
      );
    },
    (student) => !!this.parent()?.students.some((s) => s.id === student.id),
  );
  /** 打的字跟別的分校某位學生全名一樣（#3762）：寫一句請總管理者確認，不說是誰 */
  protected readonly studentElsewhere = signal(false);
  protected readonly binding = signal(false);
  /** 選了要綁的學生、還沒按〔加入〕（#3762：先確認再存） */
  protected readonly pendingBind = signal<Student | null>(null);

  /**
   * 搜尋結果、確認句、選好的那顆寫出是誰：「國二 · 景美國中 · 家長 王國峰 · 生日 2012/3/4」；
   * 同名兩位到生日還分不開再加編號（`whoTexts`，跟匯入同一套，reviewer3）。
   * 在搜尋回來時跟同一批結果一起算好、記住，選好之後換別的字搜尋，那顆的字也不會變。
   */
  private readonly metaById = signal<Record<string, string>>({});
  protected studentMeta(student: Student): string {
    return this.metaById()[student.id] ?? whoTexts([whoFields(student)])[0];
  }
  private rememberMeta(students: readonly Student[]): void {
    const texts = whoTexts(students.map(whoFields));
    this.metaById.update((m) => ({
      ...m,
      ...Object.fromEntries(students.map((s, i) => [s.id, texts[i]])),
    }));
  }

  /** 「要把王小明（國二 · 景美國中 · 家長 王大明）加到王媽媽的孩子裡嗎？」（#3762 定案六） */
  protected bindQuestion(student: Student, parentName: string): string {
    const meta = this.studentMeta(student);
    return `要把${student.name}${meta ? `（${meta}）` : ''}加到${parentName}的孩子裡嗎？`;
  }

  private readonly injector = inject(Injector);
  private readonly bindConfirm = viewChild<ElementRef<HTMLElement>>('bindConfirm');
  /** 按了〔取消〕或〔加入〕：搜尋框重新能用時把焦點放回去（搜尋框在確認時是停用的，焦點會掉） */
  private readonly returnFocus = signal(false);
  private readonly focusBack = effect(() => {
    if (!this.returnFocus() || this.binding() || this.pendingBind()) return;
    this.returnFocus.set(false);
    afterNextRender(() => document.getElementById('parent-bind-student')?.focus(), {
      injector: this.injector,
    });
  });

  protected pickStudent(picked: Student | string | null): void {
    if (!picked || typeof picked === 'string') return;
    this.pendingBind.set(picked);
    afterNextRender(() => this.bindConfirm()?.nativeElement.focus(), { injector: this.injector });
  }

  protected cancelBind(): void {
    this.pendingBind.set(null);
    this.returnFocus.set(true);
  }

  protected confirmBind(): void {
    const picked = this.pendingBind();
    this.pendingBind.set(null);
    this.returnFocus.set(true);
    this.bindExistingStudent(picked);
  }

  /**
   * 綁定一個**既有**的學生。
   *
   * ⚠️ **`studentIds` 是全量替換**（後端 `parents.ts:632` 先 delete 再 insert），
   * 所以這裡送的是「現有的全部 ＋ 新的那一個」，**不是只送新的那一個**。
   *
   * **這個操作放在這個對話框、而不是學生頁，正是因為這裡手上就有完整清單**
   * （`parentDetail.students`）。學生頁要先 GET 再 PUT，而
   * 「GET 失敗或回空」跟「這個家長本來就只有一個小孩」在程式裡長得一樣 ——
   * **能繞開那一步比能做那一步有價值**（#641 裁定的依據）。
   *
   * 防呆：`current` 取不到就直接不送。**寧可不做，也不要送一份可能不完整的清單。**
   */
  protected bindExistingStudent(picked: Student | string | null): void {
    const detail = this.parent();
    if (!detail || !picked || typeof picked === 'string') return;

    const current = detail.students.map((s) => s.id);
    if (current.includes(picked.id)) return;

    this.binding.set(true);
    this.parentsService
      .update(detail.id, { studentIds: [...current, picked.id] })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.binding.set(false);
          this.notice.set({
            severity: 'success',
            summary: '已綁定',
            detail: `「${picked.name}」已關聯至「${detail.name}」`,
          });
          this.loadParent(true);
        },
        error: () => {
          this.binding.set(false);
          this.notice.set({
            severity: 'error',
            summary: '綁定失敗',
            detail: '請稍後再試。既有的關聯沒有變動。',
          });
        },
      });
  }

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  ngOnInit(): void {
    this.loadParent();
  }

  /** `animate`：綁定學生之後的重查，新的那一列淡入（#1641 項 5）；開啟對話框的第一次不動 */
  /** 讀失敗後的「重試」：回到骨架再重打。綁定後的重查（animate）不走這裡 —— 要留著畫面淡入新的一列（#1641 項 5） */
  protected retryLoad(): void {
    this.loading.set(true);
    this.loadParent();
  }

  private loadParent(animate = false): void {
    const parentId = (this.config.data?.parentId as string | undefined) ?? this.parent()?.id;
    if (!parentId) {
      this.loading.set(false);
      return;
    }

    this.parentsService
      .get(parentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const apply = () => {
            this.parent.set(res.data);
            this.loading.set(false);
          };
          if (animate) this.viewTransition(apply, { rows: true });
          else apply();
        },
        error: () => {
          this.loading.set(false);
        },
      });
  }

  protected getGradeLabel(grade: string): string {
    return this.gradeLevelLabels[grade as GradeLevel] ?? grade;
  }

  protected openClassPicker(student: ParentDetailStudent): void {
    this.enrollingStudentId.set(student.id);

    const ref = this.dialogService.open(ClassPickerDialogComponent, {
      header: `${student.name} — 選擇班級`,
      width: '520px',
      modal: true,
      showHeader: false, // 標題由共用殼讀 header 畫（#2290）
      appendTo: this.overlayContainer || 'body',
      data: {
        existingClassIds: [],
        studentGrade: student.grade as GradeLevel,
      },
    });

    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((cls: Class | undefined) => {
      this.enrollingStudentId.set(null);
      if (cls) this.enroll(student, cls);
    });
  }

  protected dismissNotice(): void {
    this.notice.set(null);
  }

  /**
   * 加入班級＝報名＝開單（報名一律開單 12-07）：選好班就開直接報名對話框（預填學生與班），
   * 計費、撞課、額滿都在對話框裡處理，這裡只等它關。
   */
  private enroll(student: ParentDetailStudent, cls: Class): void {
    this.enrollClassOptions.set([{ label: cls.name, value: cls.id, endDate: cls.endDate ?? null }]);
    this.directEnroll().open({
      student,
      classId: cls.id,
      employeeChild: !!this.parent()?.staffId,
    });
  }

  protected onEnrolled(saved: Enrollment | null): void {
    // 成功的提示由對話框的 toast 給；這裡只把頁內那行舊提示清掉
    if (saved) this.notice.set(null);
  }

  /**
   * **這支對話框原本沒有任何關閉入口**（#714）。
   *
   * 開啟設定沒帶 `closable`，而 `DynamicDialogComponent` 一律把
   * `[closable]="ddconfig.closable"` 綁給內層 `p-dialog` —— **沒帶就是 `undefined`，
   * 把 `p-dialog` 自己的預設 `true` 蓋掉**，於是 header 的 × 不渲染。
   * Escape 與點遮罩也都沒開。使用者只能重新整理整頁。
   *
   * 補在內容區而不是去開 `closable` —— 這個 app 其餘的對話框都是這個形狀
   * （`invoice-detail`、`uninvoiced`、`session-leave-roster` …），
   * **一致性比少打一行重要**；而改 `closable` 的預設會動到全部 12 個開啟點。
   */
  protected close(): void {
    this.ref.close();
  }
}
