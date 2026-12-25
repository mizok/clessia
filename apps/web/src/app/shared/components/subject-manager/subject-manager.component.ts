import type { MenuItem } from 'primeng/api';
import { MobileMoreComponent } from '../mobile-more/mobile-more.component';
import { PopupMenuComponent } from '../popup-menu/popup-menu.component';
import { concatMap, from } from 'rxjs';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { NgTemplateOutlet } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  ElementRef,
  inject,
  Injector,
  output,
  signal,
  viewChild,
  OnDestroy,
  OnInit,
} from '@angular/core';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { FormsModule } from '@angular/forms';
import { ButtonModule } from 'primeng/button';
import { InputTextModule } from 'primeng/inputtext';
import { SkeletonModule } from 'primeng/skeleton';
import { TooltipModule } from 'primeng/tooltip';
import { DialogService, DynamicDialogRef } from 'primeng/dynamicdialog';
import { SubjectsService } from '@core/subjects.service';
import type { Subject } from '@core/subjects.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import {
  InlineNoticeComponent,
  type InlineNoticeSeverity,
} from '@shared/components/inline-notice/inline-notice.component';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';

interface SubjectManagerNotice {
  readonly severity: InlineNoticeSeverity;
  readonly summary: string;
  readonly detail: string;
}

/** 國小＋國中常見科目，順序照課表上常見的排法 */
export const COMMON_SUBJECTS = [
  '國語',
  '國文',
  '英文',
  '數學',
  '自然',
  '社會',
  '理化',
  '生物',
  '地科',
  '歷史',
  '地理',
  '公民',
  '作文',
] as const;

@Component({
  selector: 'app-subject-manager',
  standalone: true,
  imports: [
    FormsModule,
    ButtonModule,
    InputTextModule,
    SkeletonModule,
    TooltipModule,
    InlineNoticeComponent,
    LoadFailedComponent,
    DialogFrameComponent,
    NgTemplateOutlet,
    MobileMoreComponent,
    PopupMenuComponent,
  ],
  providers: [DialogService],
  templateUrl: './subject-manager.component.html',
})
export class SubjectManagerComponent implements OnInit, OnDestroy {
  private readonly subjectsService = inject(SubjectsService);
  /** 列表增刪的頁內 VT（#1641 項 5）：新列淡入、刪掉的淡出、其餘補位 */
  private readonly viewTransition = injectViewTransition();
  private readonly dialogService = inject(DialogService);
  private readonly ref = inject(DynamicDialogRef, { optional: true });
  private readonly refData = inject(ReferenceDataService);
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  readonly changed = output<Subject[]>();

  protected readonly subjects = signal<Subject[]>([]);
  protected readonly loading = signal(false);
  /**
   * 取數失敗。**不能沿用 `subjects().length === 0`** —— 那句「尚無科目，請新增」
   * 在失敗時是謊話，而底下還有一個「新增」欄位邀請使用者建出重複的科目（#788 / #812）。
   */
  protected readonly loadFailed = signal(false);
  protected readonly editingId = signal<string | null>(null);
  protected readonly editingName = signal('');
  protected readonly newSubjectName = signal('');
  private readonly newNameInput = viewChild<ElementRef<HTMLInputElement>>('newNameInput');
  private readonly editInput = viewChild<ElementRef<HTMLInputElement>>('editInput');
  private readonly injector = inject(Injector);
  protected readonly saving = signal(false);
  protected readonly notice = signal<SubjectManagerNotice | null>(null);
  protected readonly isDialog = signal(!!this.ref);

  /** 手機（<640）的新增列預設收起，從 ⋯ 打開；沒有任何科目時照出（#3204） */
  protected readonly adding = signal(false);
  protected readonly mobileMenuItems: MenuItem[] = [
    {
      label: '新增科目',
      icon: 'pi pi-plus',
      command: () => {
        this.adding.set(true);
        afterNextRender(() => this.newNameInput()?.nativeElement.focus(), {
          injector: this.injector,
        });
      },
    },
  ];

  private readonly rowMenu = viewChild<PopupMenuComponent>('rowMenu');
  private readonly menuFor = signal<Subject | null>(null);
  protected readonly rowMenuItems = computed<MenuItem[]>(() => {
    const subject = this.menuFor();
    if (!subject) return [];
    return [
      { label: '改名', icon: 'pi pi-pencil', command: () => this.startEdit(subject) },
      {
        label: '刪除',
        icon: 'pi pi-trash',
        danger: true,
        command: () => this.confirmDelete(subject),
      },
    ];
  });

  protected openRowMenu(event: Event, subject: Subject): void {
    this.menuFor.set(subject);
    this.rowMenu()?.toggle(event);
  }

  ngOnInit(): void {
    this.loadSubjects();
  }

  ngOnDestroy(): void {
    this.clearNoticeTimer();
  }

  protected cancel(): void {
    this.ref?.close();
  }

  protected dismissNotice(): void {
    this.clearNotice();
  }

  protected loadSubjects(): void {
    this.loading.set(true);
    this.loadFailed.set(false);
    this.subjectsService.list().subscribe({
      next: (res) => {
        this.subjects.set(res.data);
        this.loading.set(false);
      },
      // 原本只關掉 loading —— **零訊號**，畫面直接變成「尚無科目」（#812）
      error: () => {
        this.loadFailed.set(true);
        this.loading.set(false);
      },
    });
  }

  protected startEdit(subject: Subject): void {
    this.editingId.set(subject.id);
    this.editingName.set(subject.name);
    // 編輯框是這一刻才長出來的：渲染完把游標放進去（原本是 `autofocus` 屬性，a11y lint 不收）
    afterNextRender(() => this.editInput()?.nativeElement.focus(), { injector: this.injector });
  }

  protected cancelEdit(): void {
    this.editingId.set(null);
    this.editingName.set('');
  }

  protected confirmRename(): void {
    const id = this.editingId();
    const name = this.editingName().trim();
    if (!id || !name) return;

    this.saving.set(true);
    this.subjectsService.update(id, name).subscribe({
      next: (res) => {
        this.subjects.update((list) => list.map((s) => (s.id === id ? res.data : s)));
        this.editingId.set(null);
        this.editingName.set('');
        this.saving.set(false);
        this.refData.invalidate('subjects');
        this.changed.emit(this.subjects());
      },
      error: (err) => {
        this.showNotice({
          severity: 'error',
          summary: '更新失敗',
          detail: err.error?.error || '科目名稱更新失敗',
        });
        this.saving.set(false);
      },
    });
  }

  /**
   * `courseCount`/`academyExamCount`（PR #392）到位後，用量在事先就查得到，
   * 不用再等 409 才知道——跟 `Student.hasEnrollments` 同一個範本。這裡只算
   * 文字，實際擋點擊的 `[disabled]` 在 template。
   */
  protected deleteBlockReason(subject: Subject): string | null {
    const parts: string[] = [];
    if (subject.courseCount > 0) parts.push(`${subject.courseCount} 個課程`);
    if (subject.academyExamCount > 0) parts.push(`${subject.academyExamCount} 場校內考`);
    if (parts.length === 0) return null;
    return `已被 ${parts.join('、')}使用中，無法刪除`;
  }

  /**
   * 被用到的科目按刪除：**跳說明，不是只灰掉**（A6 settings#subjects）。灰掉的鈕不說為什麼，
   * 而行政真正想做的通常是整理名稱 —— 說明裡直接給改名的出口。
   */
  private explainBlocked(subject: Subject): void {
    const parts: string[] = [];
    if (subject.courseCount > 0) parts.push(`${subject.courseCount} 個課程`);
    if (subject.academyExamCount > 0) parts.push(`${subject.academyExamCount} 場校內考`);
    const dialogRef = this.dialogService.open(ConfirmDialogComponent, {
      header: `「${subject.name}」不能刪除`,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: 'body',
      data: {
        message: `已被 ${parts.join('、')}使用中。要整理名稱可以改名；不再開課的科目留著不影響。`,
        acceptLabel: '改名',
        rejectLabel: '關閉',
        acceptSeverity: 'secondary',
      } satisfies ConfirmDialogData,
    });
    dialogRef?.onClose.subscribe((rename) => {
      if (rename) this.startEdit(subject);
    });
  }

  protected confirmDelete(subject: Subject): void {
    if (this.deleteBlockReason(subject)) {
      this.explainBlocked(subject);
      return;
    }
    const dialogRef = this.dialogService.open(ConfirmDialogComponent, {
      header: '確認刪除科目',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: 'body',
      data: {
        message: `確定要刪除「${subject.name}」嗎？此操作無法復原。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      } satisfies ConfirmDialogData,
    });

    if (!dialogRef) return;
    dialogRef.onClose.subscribe((confirmed) => {
      if (!confirmed) return;
      this.subjectsService.delete(subject.id).subscribe({
        next: () => {
          this.viewTransition(
            () => this.subjects.update((list) => list.filter((s) => s.id !== subject.id)),
            { rows: true },
          );
          this.showNotice({
            severity: 'success',
            summary: '已刪除',
            detail: `「${subject.name}」已刪除`,
          });
          this.refData.invalidate('subjects');
          this.changed.emit(this.subjects());
        },
        error: (err) => {
          this.showNotice({
            severity: 'error',
            summary: '無法刪除',
            detail: err.error?.error || '刪除失敗',
          });
        },
      });
    });
  }

  /** 國小、國中補習班常見科目（易用性策略 ⑤）：一鍵建好，用不到的逐筆刪（沒被課程用到的都能刪） */
  protected readonly commonSubjects = COMMON_SUBJECTS;
  protected readonly loadingCommon = signal(false);
  /** 這次載入中途失敗：才留〔補上常見科目〕。不看「缺常見科目」——照提示刪掉用不到的之後鈕會常駐、按了又建回來 */
  protected readonly commonLoadFailed = signal(false);

  /** 還沒建的常見科目（重按時只建這些；鈕上的「還缺 N 個」） */
  protected readonly missingCommon = computed(() =>
    COMMON_SUBJECTS.filter((n) => !this.subjects().some((s) => s.name === n)),
  );

  /**
   * 依序建（不並行）：後端用目前筆數當 sort_order，並行會撞成同一個順序。
   * 已經有的名字跳過；中途失敗就停，已建的留著（重按會從缺的補）。
   */
  protected loadCommonSubjects(): void {
    const missing = this.missingCommon();
    if (missing.length === 0) return;
    let created = 0;
    this.loadingCommon.set(true);
    from(missing)
      .pipe(concatMap((name) => this.subjectsService.create(name)))
      .subscribe({
        next: (res) => {
          created++;
          this.viewTransition(() => this.subjects.update((list) => [...list, res.data]), {
            rows: true,
          });
        },
        error: () => {
          this.loadingCommon.set(false);
          this.commonLoadFailed.set(true);
          this.refData.invalidate('subjects');
          this.changed.emit(this.subjects());
          this.showNotice({
            severity: 'error',
            summary: '沒有載完',
            detail: '有些科目沒有建到，再按一次會從缺的補上',
          });
        },
        complete: () => {
          this.loadingCommon.set(false);
          this.commonLoadFailed.set(false);
          this.refData.invalidate('subjects');
          this.changed.emit(this.subjects());
          this.showNotice({
            severity: 'success',
            summary: `已載入 ${created} 個科目`,
            detail: '用不到的按垃圾桶刪掉',
          });
        },
      });
  }

  protected addSubject(): void {
    const name = this.newSubjectName().trim();
    if (!name) {
      // A6：鈕不灰掉，空著按就把游標送回輸入框
      this.newNameInput()?.nativeElement.focus();
      this.showNotice({
        severity: 'warning',
        summary: '尚未輸入科目名稱',
        detail: '請先輸入名稱再新增',
      });
      return;
    }
    // 重名先在這裡擋：API 也會回 409，但那要等一趟往返，而清單就在眼前
    if (this.subjects().some((s) => s.name === name)) {
      this.showNotice({
        severity: 'warning',
        summary: `已經有「${name}」了`,
        detail: '同名的科目不能重複新增',
      });
      return;
    }

    this.saving.set(true);
    this.subjectsService.create(name).subscribe({
      next: (res) => {
        this.viewTransition(() => this.subjects.update((list) => [...list, res.data]), {
          rows: true,
        });
        this.newSubjectName.set('');
        this.saving.set(false);
        this.showNotice({
          severity: 'success',
          summary: '已新增',
          detail: `「${res.data.name}」已新增`,
        });
        this.refData.invalidate('subjects');
        this.changed.emit(this.subjects());
      },
      error: (err) => {
        this.showNotice({
          severity: 'error',
          summary: '新增失敗',
          detail: err.error?.error || '科目新增失敗',
        });
        this.saving.set(false);
      },
    });
  }

  protected onNewNameKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') this.addSubject();
    if (event.key === 'Escape') this.newSubjectName.set('');
  }

  protected onEditNameKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter') this.confirmRename();
    if (event.key === 'Escape') this.cancelEdit();
  }

  private showNotice(notice: SubjectManagerNotice): void {
    this.notice.set(notice);
    this.clearNoticeTimer();
    this.noticeTimer = globalThis.setTimeout(() => this.notice.set(null), 5000);
  }

  private clearNotice(): void {
    this.notice.set(null);
    this.clearNoticeTimer();
  }

  private clearNoticeTimer(): void {
    if (this.noticeTimer === null) {
      return;
    }

    globalThis.clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
  }
}
