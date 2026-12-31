import { MobileMoreComponent } from '@shared/components/mobile-more/mobile-more.component';
import { AuthService } from '@core/auth.service';
import { RouterLink } from '@angular/router';
import {
  AUDIT_LOG_PERMISSION,
  AuditLogButtonComponent,
} from '@shared/components/audit-log-button/audit-log-button.component';
import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { Component, DestroyRef, OnInit, inject, signal, computed, viewChild } from '@angular/core';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { injectOptimisticRemove } from '@shared/utils/optimistic-remove.util';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { EMPTY, Subject, catchError, debounceTime, switchMap } from 'rxjs';
import { FormsModule } from '@angular/forms';

// PrimeNG
import { ButtonModule } from 'primeng/button';
import { MessageService } from 'primeng/api';
import type { MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { MODE_LABEL } from './attendance-mode-field.component';
import { CampusFormDialogComponent } from './campus-form-dialog.component';
import { ClassroomsDialogComponent } from './classrooms-dialog.component';

import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PagerComponent } from '@shared/components/pager/pager.component';

// Services
import { CampusesService, Campus, CampusListResponse } from '@core/campuses.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import { ReferenceDataService } from '@core/reference-data.service';

// Shared
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { AuditLogDialogComponent } from '@shared/components/audit-log-dialog/audit-log-dialog.component';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import type { ConfirmDialogData } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';

import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { StatusPillComponent } from '../../../../shared/components/status/status-pill/status-pill.component';

@Component({
  selector: 'app-campuses',
  standalone: true,
  imports: [
    MobileMoreComponent,
    StatusPillComponent,
    RouterLink,
    AuditLogButtonComponent,
    TextSwapDirective,
    SkeletonComponent,
    ReloadVeilComponent,
    PageActionsComponent,
    FormsModule,
    ButtonModule,
    EmptyStateComponent,
    PopupMenuComponent,
    PagerComponent,
    LoadFailedComponent,
    ClassroomsDialogComponent,
    CampusFormDialogComponent,
  ],
  providers: [DialogService],
  templateUrl: './campuses.page.html',
})
export class CampusesPage implements OnInit {
  /** 沒權限看的人，工具列與 ⋯ 都不放操作紀錄（#3394） */
  private readonly canViewAuditLog = inject(AuthService).hasPermission(AUDIT_LOG_PERMISSION);
  /** 主要行動。**寫成 readonly property 不是模板裡的物件字面量** ——
   *  字面量每輪變更偵測都會產生新物件，讓 signal input 每次都判定為「變了」。 */

  readonly summary = signal({
    total: 0,
    activeCount: 0,
    inactiveCount: 0,
  });
  /** 新增分校是機構層的事：受分校限制的管理員 API 一律 403（#2493） */
  protected readonly canCreateCampus = inject(AuthService).hasPermission('all_campuses');
  protected readonly primaryAction: PageAction | null = this.canCreateCampus
    ? { label: '新增分校', icon: 'pi pi-plus' }
    : null;
  private readonly campusesService = inject(CampusesService);
  /** 重抓的資料平滑換上；新增／刪除造成的重抓帶 rows，那一列淡入或淡出（#1641 5b） */
  private readonly viewTransition = injectViewTransition();
  private readonly optimisticRemove = injectOptimisticRemove();
  /** 這一輪重抓是新增／刪除／停用造成的 —— 回應套上時列表帶名字（篩選、換頁不帶） */
  private reloadRows = false;
  private readonly destroyRef = inject(DestroyRef);

  /** 搜尋輸入 —— 節流 + 去重之後才進 `loadCampuses()`（#661） */
  private readonly searchInput = new Subject<string>();
  /**
   * **所有**取數都經過這裡，然後 `switchMap` 出去。
   *
   * `debounce` 只解一半：打字慢的人（每次間隔超過 300ms）仍然會送出多支請求，
   * 而它們回來的順序不保證 —— **先發的後到就會蓋掉畫面**，而畫面上的輸入框
   * 顯示的是最新的字，使用者無從分辨。**而且它不會自己追上**：
   * 沒有任何後續事件會重查。
   *
   * 讓每一個取數都走同一條 `switchMap`，新的一發就取消舊的那一支。
   */
  private readonly loadRequests = new Subject<void>();
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly refData = inject(ReferenceDataService);
  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  // State
  readonly campuses = signal<CampusListResponse['data']>([]);
  readonly loading = signal(true);
  /** 取數失敗。**不能沿用 `campuses().length === 0`** —— 那兩個空狀態在失敗時都是謊話（#812） */
  readonly loadFailed = signal(false);
  readonly searchQuery = signal('');
  protected readonly currentPage = signal(1);
  protected readonly total = signal(0);
  protected readonly PAGE_SIZE = LIST_PAGE_SIZE;
  protected readonly showInactiveCampuses = signal(false);

  // Computed
  readonly activeCampusCount = computed(() => this.summary().activeCount);
  readonly inactiveCampusCount = computed(() => this.summary().inactiveCount);

  /** 手機（<640）工具列 ⋯：新增分校、操作紀錄（#3204） */
  protected readonly mobileMenuItems: MenuItem[] = [
    ...(this.canCreateCampus
      ? [{ label: '新增分校', icon: 'pi pi-plus', command: () => this.openCreateDialog() }]
      : []),
    ...(this.canViewAuditLog
      ? [{ label: '操作紀錄', icon: 'pi pi-clock', command: () => this.openAuditLog() }]
      : []),
  ];

  // Action menu
  protected readonly actionMenu = viewChild.required<PopupMenuComponent>('actionMenu');
  protected readonly selectedCampus = signal<Campus | null>(null);
  protected readonly actionMenuItems = computed<MenuItem[]>(() => {
    const campus = this.selectedCampus();
    if (!campus) return [];
    const items: MenuItem[] = [
      { label: '編輯', icon: 'pi pi-pencil', command: () => this.openEditDialog(campus) },
      { label: '教室', icon: 'pi pi-th-large', command: () => this.openClassrooms(campus) },
      { separator: true },
    ];
    if (campus.isActive) {
      items.push({
        label: '停用分校',
        icon: 'pi pi-lock',
        command: () => this.confirmDeactivate(campus),
      });
    } else {
      items.push({
        label: '啟用分校',
        icon: 'pi pi-unlock',
        command: () => this.confirmActivate(campus),
      });
    }
    items.push(
      { separator: true },
      {
        label: '刪除分校',
        icon: 'pi pi-trash',
        danger: true,
        command: () => this.confirmDelete(campus),
      },
    );
    return items;
  });

  protected openActionMenu(event: MouseEvent, campus: Campus): void {
    this.selectedCampus.set(campus);
    this.actionMenu().toggle(event);
  }

  /** 列上的點名方式。只有分校一層（12-05），分校值直接寫 */
  protected modeText(campus: Campus): string {
    return MODE_LABEL[campus.attendanceMode];
  }

  ngOnInit(): void {
    this.setupLoadPipeline();

    // 搜尋：節流 + 去重，然後才觸發取數。
    // 去重比對的是 `searchQuery` signal 而不是 `distinctUntilChanged` ——
    // 後者的記憶是這個狀態的第二份複本，任何不經過這條管線的重設
    // （清除篩選之類）都會讓它跟畫面脫鉤，然後靜靜吞掉下一次同樣的字。
    this.searchInput
      .pipe(debounceTime(300), takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        if (value === this.searchQuery()) return;
        this.searchQuery.set(value);
        this.currentPage.set(1);
        this.loadCampuses();
      });

    this.loadCampuses();
  }

  protected toggleShowInactiveCampuses(): void {
    this.showInactiveCampuses.set(!this.showInactiveCampuses());
    this.currentPage.set(1);
    this.loadCampuses();
  }

  /** 觸發取數。實際的請求在 `ngOnInit` 的那條 `switchMap` 管線裡（#661） */
  /**
   * `quiet`：刪除成功後的背景重抓 —— 畫面已經是「刪掉了」，不再變淡（#1641 5b 第 1 點）。
   * `rows`：新增／刪除／停用造成的重抓，回應套上時那一列淡入或淡出。
   */
  loadCampuses({ quiet = false, rows = false }: { quiet?: boolean; rows?: boolean } = {}): void {
    this.reloadRows = rows;
    if (!quiet) this.loading.set(true);
    this.loadFailed.set(false);
    this.loadRequests.next();
  }

  private setupLoadPipeline(): void {
    this.loadRequests
      .pipe(
        switchMap(() =>
          this.campusesService
            .list({
              search: this.searchQuery() || undefined,
              page: this.currentPage(),
              pageSize: this.PAGE_SIZE,
              isActive: this.showInactiveCampuses() ? undefined : true,
            })
            // **`catchError` 必須在內層，不能掛在外層 `pipe` 上。**
            // 所有取數收進單一管線之後，內層的 error 會終止外層 ——
            // **一次網路錯誤就讓這一頁再也載入不了任何東西**，而畫面上只有一則
            // toast，看起來像「這次失敗了」不是「這一頁壞了」。
            // 由 spec 的「一次請求失敗之後…」那條釘住（#689）。
            .pipe(
              // **不再發 toast** —— 主體現在有常駐的失敗狀態；會消失的 toast
              // 加留著的錯誤畫面是兩個互相矛盾的訊號（#788 的裁定）
              catchError((err) => {
                console.error('Failed to load campuses', err);
                this.loadFailed.set(true);
                this.loading.set(false);
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res: CampusListResponse) => {
        this.viewTransition(
          () => {
            this.campuses.set(res.data);
            this.total.set(res.meta.total);
            this.summary.set(res.summary);
            this.loading.set(false);
          },
          { rows: this.reloadRows },
        );
        this.reloadRows = false;
        this.refData.invalidate('campuses');
      });
  }

  protected onSearchChange(value: string): void {
    this.searchInput.next(value);
  }

  /** 頁碼從 1 起算（app-pager） */
  protected onPage(page: number): void {
    this.currentPage.set(page);
    this.loadCampuses();
  }

  /** 分校表單（A6 campusForm，原生 dialog）。存成功才重抓，那一列淡入 */
  private readonly campusForm = viewChild.required(CampusFormDialogComponent);
  openCreateDialog(): void {
    this.campusForm().open();
  }

  openEditDialog(campus: Campus): void {
    this.campusForm().open(campus);
  }

  /** 剛建好第一間分校：提示下一步（科目）。只在這次開頁看得到，不存 */
  protected readonly firstCampusTip = signal(false);

  protected onCampusFormClosed(saved: Campus | null): void {
    if (!saved) return;
    // 存之前一間都沒有（summary 還是重抓前的）＝這是第一間
    if (this.summary().total === 0) this.firstCampusTip.set(true);
    this.loadCampuses({ rows: true });
  }

  /** 教室對話框（#1314 SE3）。有改過才重抓（安靜重抓：列上的教室數） */
  private readonly classroomsDialog = viewChild.required(ClassroomsDialogComponent);
  openClassrooms(campus: Campus): void {
    this.classroomsDialog().open(campus);
  }
  protected onClassroomsClosed(changed: boolean): void {
    if (changed) this.loadCampuses({ quiet: true });
  }

  openAuditLog(): void {
    this.dialogService.open(AuditLogDialogComponent, {
      // A6 操作紀錄是 .acset.fdlg（寬 520）
      width: '520px',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { resourceTypes: ['campus'] },
    });
  }

  confirmDelete(campus: Campus): void {
    this.openConfirmDialog(
      '確認刪除',
      {
        message: `確定要刪除「${campus.name}」嗎？此操作無法復原。`,
        acceptLabel: '刪除',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => this.deleteCampus(campus),
    );
  }

  /** 樂觀刪除：先淡出，失敗就放回去並說明（#1641 5b 第 1 點） */
  private deleteCampus(campus: Campus): void {
    this.optimisticRemove(
      this.campuses,
      (c) => c.id === campus.id,
      this.campusesService.delete(campus.id),
      {
        next: () => {
          this.messageService.add({
            severity: 'success',
            summary: '刪除成功',
            detail: `「${campus.name}」已刪除`,
          });
          this.loadCampuses({ quiet: true, rows: true });
        },
        error: (err: any) => {
          console.error('Failed to delete campus', err);
          if (err.error?.code === 'HAS_COURSES') {
            this.openConfirmDialog(
              '無法刪除',
              {
                message: `「${campus.name}」底下還有課程，無法刪除。是否改為停用？`,
                acceptLabel: '停用',
                rejectLabel: '取消',
                acceptSeverity: 'warn',
              },
              () => this.deactivateCampus(campus),
            );
          } else {
            this.messageService.add({
              severity: 'error',
              summary: '刪除失敗',
              detail: err.error?.error || '請稍後再試',
            });
          }
        },
      },
    );
  }

  confirmDeactivate(campus: Campus): void {
    this.openConfirmDialog(
      '停用分校',
      {
        message: `確定要停用「${campus.name}」嗎？停用後該分校將無法新增課程。`,
        acceptLabel: '停用',
        rejectLabel: '取消',
        acceptSeverity: 'warn',
      },
      () => this.deactivateCampus(campus),
    );
  }

  confirmActivate(campus: Campus): void {
    this.openConfirmDialog(
      '啟用分校',
      {
        message: `確定要啟用「${campus.name}」嗎？`,
        acceptLabel: '啟用',
        rejectLabel: '取消',
        acceptSeverity: 'success',
      },
      () => this.activateCampus(campus),
    );
  }

  private deactivateCampus(campus: Campus): void {
    this.campusesService.update(campus.id, { isActive: false }).subscribe({
      next: () => {
        if (!this.showInactiveCampuses()) this.showInactiveCampuses.set(true);
        this.loadCampuses({ rows: true });
        this.messageService.add({
          severity: 'success',
          summary: '已停用',
          detail: `「${campus.name}」已停用`,
        });
      },
      error: (err) => {
        console.error('Failed to deactivate campus', err);
        this.messageService.add({
          severity: 'error',
          summary: '停用失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  private activateCampus(campus: Campus): void {
    this.campusesService.update(campus.id, { isActive: true }).subscribe({
      next: () => {
        this.loadCampuses({ rows: true });
        this.messageService.add({
          severity: 'success',
          summary: '已啟用',
          detail: `「${campus.name}」已啟用`,
        });
      },
      error: (err) => {
        this.messageService.add({
          severity: 'error',
          summary: '啟用失敗',
          detail: err.error?.error || '請稍後再試',
        });
      },
    });
  }

  private openConfirmDialog(header: string, data: ConfirmDialogData, onAccept: () => void): void {
    const ref = this.dialogService.open(ConfirmDialogComponent, {
      header,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data,
    });
    if (!ref) return;
    ref.onClose.subscribe((result) => {
      if (result) onAccept();
    });
  }
}
