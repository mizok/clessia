import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import { ReloadVeilComponent } from '@shared/components/reload-veil/reload-veil.component';
import { injectOptimisticRemove } from '@shared/utils/optimistic-remove.util';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import {
  Component,
  OnInit,
  DestroyRef,
  inject,
  signal,
  computed,
  input,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { EMPTY, Subject, catchError, debounceTime, distinctUntilChanged, switchMap } from 'rxjs';

// PrimeNG
import { ButtonModule } from 'primeng/button';
import { FilterPanelComponent } from '@shared/components/filter-panel/filter-panel.component';
import {
  ActiveFiltersComponent,
  type ActiveFilter,
} from '@shared/components/active-filters/active-filters.component';
import { MessageService } from 'primeng/api';
import type { MenuItem } from 'primeng/api';
import { DialogService } from 'primeng/dynamicdialog';
import { IconFieldModule } from 'primeng/iconfield';
import { InputIconModule } from 'primeng/inputicon';
import { TooltipModule } from 'primeng/tooltip';
import { SkeletonModule } from 'primeng/skeleton';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { PagerComponent } from '@shared/components/pager/pager.component';

// Responsive Table

// Services
import { ParentsService, Parent, ParentStatus, PARENT_STATUS_LABELS } from '@core/parents.service';
import { AuthService } from '@core/auth.service';
import { ParentsFilterStateService } from './parents-filter-state.service';
import { dialogStepsActive } from '@shared/components/dialog-steps/dialog-steps.component';
import { ReferenceDataService } from '@core/reference-data.service';
import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import { OverlayContainerService } from '@core/overlay-container.service';
import type { RouteObj } from '@core/smart-enums/routes-catalog';

// Shared
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';
import { FilterToggleComponent } from '@shared/components/filter-toggle/filter-toggle.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { ConfirmDialogComponent } from '@shared/components/confirm-dialog/confirm-dialog.component';
import type { ConfirmDialogData } from '@shared/components/confirm-dialog/confirm-dialog.component';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';
import { ParentFormDialogComponent } from './parent-form-dialog/parent-form-dialog.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import { StudentFormDialogComponent } from '@features/admin/pages/students/student-form-dialog.component';
import { ParentImportDialogComponent } from './parent-import-dialog/parent-import-dialog.component';
import { ParentDetailDialogComponent } from './parent-detail-dialog/parent-detail-dialog.component';
import {
  CampusChipsComponent,
  NO_CAMPUS_SELECTION,
  campusScopeText,
  type CampusChipSelection,
  type CampusCounts,
} from '@shared/components/campus-chips/campus-chips.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { LIST_PAGE_SIZE } from '@shared/utils/list-page-size';
import { loginLinkErrorDetail } from '@shared/utils/login-link-error.util';
import {
  PageActionsComponent,
  type PageAction,
} from '@shared/components/page-actions/page-actions.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { IdentityChipComponent } from '../identity-chip/identity-chip.component';

@Component({
  selector: 'app-parents',
  standalone: true,
  imports: [
    IdentityChipComponent,
    TextSwapDirective,
    SkeletonComponent,
    ReloadVeilComponent,
    FilterPanelComponent,
    ActiveFiltersComponent,
    ChapterHeadComponent,
    PagerComponent,
    FilterToggleComponent,
    PageActionsComponent,
    PageOpenComponent,
    CampusChipsComponent,
    RouterLink,
    FormsModule,
    ButtonModule,
    InputIconModule,
    IconFieldModule,
    TooltipModule,
    SkeletonModule,
    InputTextModule,
    SelectModule,
    EmptyStateComponent,
    LoadFailedComponent,
    PopupMenuComponent,
  ],
  providers: [DialogService],
  templateUrl: './parents.page.html',
})
export class ParentsPage implements OnInit {
  /** 主要行動。**寫成 readonly property 不是模板裡的物件字面量** ——
   *  字面量每輪變更偵測都會產生新物件，讓 signal input 每次都判定為「變了」。 */
  /** 新增、匯入家長的 API 要 manage_students（#2924 A4）：沒有就不畫那兩顆，同 #2867 */
  protected readonly canManage = inject(AuthService).hasPermission('manage_students');
  protected readonly primaryAction: PageAction | null = this.canManage
    ? { label: '新增家長', icon: 'pi pi-plus' }
    : null;

  private readonly parentsService = inject(ParentsService);
  private readonly auth = inject(AuthService);
  private readonly messageService = inject(MessageService);
  private readonly dialogService = inject(DialogService);
  private readonly overlayContainerService = inject(OverlayContainerService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly refData = inject(ReferenceDataService);

  constructor() {
    // 還原上次離開時的篩選（#2396 L4）；頁碼在第一次載入時套（分校 chip 那條會先把頁碼歸 1）
    const fs = inject(ParentsFilterStateService);
    this.searchQuery.set(fs.searchQuery);
    this.selectedStatus.set(fs.selectedStatus);
    let restorePage = fs.currentPage;
    this.destroyRef.onDestroy(() => {
      fs.searchQuery = this.searchQuery();
      fs.selectedStatus = this.selectedStatus();
      fs.currentPage = this.currentPage();
    });
    // 分校 chip（12-05）：家長頁不跟頂欄分校走（不呼叫 campusCtx.use()，頂欄的分校切換在這頁隱藏）。
    // 第一次載入也由這條觸發，之後按 chip 回第 1 頁重載。
    // 管線（setupLoadPipeline）在 ngOnInit 接上；toObservable 第一次發出是在 effect 裡，晚於 ngOnInit
    this.refData.loadCampuses();
    toObservable(this.campusSelection)
      .pipe(takeUntilDestroyed())
      .subscribe(() => {
        this.currentPage.set(restorePage);
        restorePage = 1;
        this.loadParents();
      });
  }
  /** 重抓的資料平滑換上；增刪改造成的重抓帶 rows，那一列淡入或淡出（#1641 5b） */
  private readonly viewTransition = injectViewTransition();
  private readonly optimisticRemove = injectOptimisticRemove();
  /** 這一輪重抓是增刪改造成的 —— 回應套上時列表帶名字（篩選、換頁不帶） */
  private reloadRows = false;
  readonly page = input.required<RouteObj>();

  protected get overlayContainer(): HTMLElement | null {
    return this.overlayContainerService.getContainer();
  }

  protected static readonly PAGE_SIZE = LIST_PAGE_SIZE;
  protected readonly PAGE_SIZE = ParentsPage.PAGE_SIZE;
  protected readonly statusLabels = PARENT_STATUS_LABELS;

  // State
  protected readonly parents = signal<Parent[]>([]);
  protected readonly loading = signal(true);

  /**
   * 取數失敗。**跟「清單長度 0」是兩件事** —— 錯誤被吃掉之後兩者在狀態上相同，
   * 而畫面只看狀態，於是失敗被渲染成「尚未有資料」（#788）。
   */
  protected readonly loadFailed = signal(false);
  protected readonly searchQuery = signal('');
  protected readonly selectedStatus = signal<ParentStatus | null>(null);
  protected readonly summary = signal({
    total: 0,
    activeCount: 0,
    inactiveCount: 0,
    archivedCount: 0,
  });
  protected readonly currentPage = signal(1);
  protected readonly total = signal(0);

  /** 分校 chip：家長的分校＝孩子報名的分校；跨校的家長兩邊都在。預設全部 */
  protected readonly campusSelection = signal<CampusChipSelection>(NO_CAMPUS_SELECTION);
  protected readonly campusCounts = signal<CampusCounts | null>(null);
  protected readonly chipCampuses = this.refData.campuses;
  protected readonly campusPicked = computed(
    () => this.campusSelection().campusIds.length > 0 || this.campusSelection().unassigned,
  );
  /** 色面下那一行：全部分校 · 各校人數／篩選：景美分校（全部 N 位）／只顯示 X 的家長 */
  protected readonly campusLine = computed(() =>
    campusScopeText(this.chipCampuses(), this.campusCounts(), this.campusSelection(), {
      noun: '家長',
      unit: '位',
      unassignedLabel: '孩子未報名',
      unassignedSentence: (n) => `${n} 位的孩子還沒報名`,
    }),
  );

  /** 搜尋輸入 —— 節流 + 去重之後才觸發取數 */
  private readonly searchSubject = new Subject<string>();

  /**
   * **所有**取數都經過這裡，然後 `switchMap` 出去（#661）。
   *
   * 這一頁原本就有 `debounceTime(300)` + `distinctUntilChanged`，**所以它看起來是
   * 修好的** —— 而 `debounce` 只解一半：打字間隔超過 300ms 的人仍然會送出多支請求，
   * 它們回來的順序不保證，**先發的後到就會蓋掉畫面**，而輸入框顯示的是最新的字。
   * 使用者看到「陳小華」配「陳」的結果，**而且它不會自己追上**。
   *
   * 讓每一個取數都走同一條 `switchMap`，新的一發就取消在途的舊請求。
   */
  private readonly loadRequests = new Subject<void>();

  // Status options
  protected readonly statusOptions = [
    { label: '啟用＋停用（不含封存）', value: null },
    { label: PARENT_STATUS_LABELS.active, value: 'active' as ParentStatus },
    { label: PARENT_STATUS_LABELS.inactive, value: 'inactive' as ParentStatus },
    { label: PARENT_STATUS_LABELS.archived, value: 'archived' as ParentStatus },
  ];

  /** 「篩選」面板開合與摘要（#1314 ③）：搜尋框之外只有狀態一項；沒條件時鈕只寫「篩選」（A6 #fmeta） */
  protected readonly filtersOpen = signal(false);
  protected readonly filterSummary = computed(() => {
    const status = this.selectedStatus();
    return status === null ? '' : PARENT_STATUS_LABELS[status];
  });
  /** 手機的已套用條件 chip（#2206）：只有狀態一項 */
  protected readonly activeFilters = computed<ActiveFilter[]>(() => {
    const status = this.filterSummary();
    return status ? [{ key: 'status', label: status }] : [];
  });

  protected readonly activeCount = computed(() => this.summary().activeCount);
  /** 標題的人數不含封存：跟清單預設（不含封存）與分校 chip「全部 N」同一個口徑；封存的在狀態篩選裡看 */
  protected readonly liveTotal = computed(
    () => this.summary().total - this.summary().archivedCount,
  );

  // Action menu
  protected readonly actionMenu = viewChild.required<PopupMenuComponent>('actionMenu');
  protected readonly selectedParent = signal<Parent | null>(null);
  protected readonly actionMenuItems = computed<MenuItem[]>(() => {
    const parent = this.selectedParent();
    if (!parent) return [];
    const items: MenuItem[] = [
      {
        label: '查看詳情',
        icon: 'pi pi-user',
        command: () => this.openDetailDialog(parent),
      },
      {
        label: '新增學生',
        icon: 'pi pi-user-plus',
        disabled: parent.status === 'archived',
        command: () => this.openAddStudentDialog(parent),
      },
      {
        label: '編輯',
        icon: 'pi pi-pencil',
        disabled: parent.status === 'archived',
        command: () => this.openEditDialog(parent),
      },
      {
        label: '產生登入連結',
        icon: 'pi pi-qrcode',
        disabled: parent.status === 'archived',
        command: () => this.issueLoginLink(parent),
      },
      { separator: true },
    ];
    if (parent.status === 'active') {
      items.push({
        label: '停用帳號',
        icon: 'pi pi-lock',
        command: () => this.confirmDeactivate(parent),
      });
    } else if (parent.status === 'inactive') {
      items.push({
        label: '啟用帳號',
        icon: 'pi pi-unlock',
        command: () => this.confirmActivate(parent),
      });
    }
    if (parent.status !== 'archived') {
      items.push({
        label: '封存帳號',
        icon: 'pi pi-inbox',
        command: () => this.confirmArchive(parent),
      });
    }
    return items;
  });

  protected openActionMenu(event: MouseEvent, parent: Parent): void {
    this.selectedParent.set(parent);
    this.actionMenu().toggle(event);
  }

  ngOnInit(): void {
    this.setupLoadPipeline();
    this.openFromLink();

    this.searchSubject
      .pipe(debounceTime(300), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        this.searchQuery.set(value);
        this.currentPage.set(1);
        this.loadParents();
      });
    // 第一次載入由頂欄分校觸發（constructor）
  }

  /**
   * 觸發取數。實際的請求在 `setupLoadPipeline()` 那條 `switchMap` 管線裡（#661）。
   * `quiet`：封存成功後的背景重抓 —— 畫面已經是「封存了」，不再變淡（#1641 5b 第 1 點）。
   * `rows`：新增／編輯／匯入／停用造成的重抓，回應套上時那一列淡入、淡出或換章（篩選、換頁不帶）。
   */
  protected loadParents({
    quiet = false,
    rows = false,
  }: { quiet?: boolean; rows?: boolean } = {}): void {
    this.reloadRows = rows;
    if (!quiet) this.loading.set(true);
    this.loadFailed.set(false);
    this.loadRequests.next();
  }

  private setupLoadPipeline(): void {
    this.loadRequests
      .pipe(
        switchMap(() =>
          this.parentsService
            .list({
              search: this.searchQuery() || undefined,
              status: this.selectedStatus() ?? undefined,
              excludeArchived: this.selectedStatus() === null,
              campusIds: this.campusSelection().campusIds,
              includeUnassigned: this.campusSelection().unassigned,
              page: this.currentPage(),
              pageSize: this.PAGE_SIZE,
            })
            // **`catchError` 必須在內層，不能掛在外層 `pipe` 上。**
            // 所有取數收進單一管線之後，內層的 error 會終止外層 ——
            // **一次網路錯誤就讓這一頁再也載入不了任何東西**，而畫面上只有一則
            // toast，看起來像「這次失敗了」不是「這一頁壞了」。
            // 改成單一管線引入的新失效模式，由 spec 的「一次請求失敗之後…」那條釘住。
            .pipe(
              catchError(() => {
                // **不再發 toast** —— 主體現在有常駐的失敗狀態（照 /admin/payments）。
                // 會消失的 toast + 留著的錯誤畫面＝兩個互相矛盾的訊號（#788）。
                this.loadFailed.set(true);
                this.loading.set(false);
                // `EMPTY` 照舊 —— #689 的修法，拆掉整條管線會死在第一次錯誤上。
                return EMPTY;
              }),
            ),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => {
        this.viewTransition(
          () => {
            this.parents.set(res.data);
            this.total.set(res.meta.total);
            this.summary.set(res.summary);
            this.campusCounts.set(res.summary.campusCounts);
            this.loading.set(false);
          },
          { rows: this.reloadRows },
        );
        this.reloadRows = false;
      });
  }

  protected onSearchChange(value: string): void {
    this.searchSubject.next(value);
  }

  protected onStatusChange(status: ParentStatus | null): void {
    this.selectedStatus.set(status);
    this.currentPage.set(1);
    this.loadParents();
  }

  /** 空狀態的「清除篩選」：搜尋、狀態、分校 chip 一起放回預設 */
  protected clearFilters(): void {
    this.onSearchChange('');
    this.selectedStatus.set(null);
    this.currentPage.set(1);
    // chip 的 toObservable 會觸發重載；chip 本來就是全部時沒有發出，所以自己載一次（switchMap 收成一支）
    this.campusSelection.set(NO_CAMPUS_SELECTION);
    this.loadParents();
  }

  /** 頁碼從 1 起算（app-pager） */
  protected onPage(page: number): void {
    this.currentPage.set(page);
    this.loadParents();
  }

  /** 章名照 A6（`PARENT_STATUS_LABELS` 是狀態點用的短詞：啟用／停用／封存） */
  protected readonly chapterLabels: Record<ParentStatus, string> = {
    active: '啟用中',
    inactive: '停用',
    archived: '已封存',
  };

  /** 孩子名旁的年級（A6「王柏翰 · 小五」）。API 沒給或不認得就不顯示，不顯示原始代碼（P5） */
  protected gradeLabel(grade: string | null | undefined): string | null {
    return grade ? (GRADE_LEVEL_LABELS[grade as GradeLevel] ?? null) : null;
  }

  /** 識別帳號：Email 優先，沒有才用手機（A6 把兩欄合成一欄） */
  protected identOf(parent: Parent): string | null {
    return parent.email || parent.phone || null;
  }

  /**
   * 這一頁的列依狀態切成章。列表由後端先依狀態再依姓名排（#1314 PA1），所以同狀態的列一定
   * 相鄰；翻頁時章可能在頁首接續，章名照寫（同 courses 的 §三）。
   */
  protected readonly chapters = computed(() => {
    const result: { status: ParentStatus; rows: Parent[] }[] = [];
    for (const parent of this.parents()) {
      const last = result.at(-1);
      if (last && last.status === parent.status) last.rows.push(parent);
      else result.push({ status: parent.status, rows: [parent] });
    }
    return result;
  });

  /**
   * 章名旁的人數。用 `summary`（全量），所以只有在沒有搜尋時才成立 ——
   * `summary` 不受搜尋影響，搜尋中顯示它會跟底下的列數對不上（改顯示 `total`）。
   */
  protected chapterTally(status: ParentStatus): number | null {
    if (this.searchQuery()) return null;
    const s = this.summary();
    return { active: s.activeCount, inactive: s.inactiveCount, archived: s.archivedCount }[status];
  }

  /** 搜尋或篩選中：顯示「顯示 N 位」，章名不帶人數 */
  protected readonly narrowed = computed(
    () => this.searchQuery() !== '' || this.selectedStatus() !== null,
  );
  protected readonly shownTotal = this.total.asReadonly();

  // ── Create / Edit ──────────────────────────────────────────────────────────

  protected openCreateDialog(): void {
    const ref = this.dialogService.open(ParentFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      // 表單自己聚焦姓名（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
      focusOnShow: false,
      appendTo: this.overlayContainer || 'body',
      data: { parent: null },
    });

    if (!ref) return;
    ref.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(
        (result?: { type: string; data: Parent; loginUrl: string; linkedStaff?: boolean }) => {
          if (!result) return;
          if (result.type === 'created') {
            this.loadParents({ rows: true });
            // #1844：設為家長的是已有帳號的教職員，沒有新的登入連結可給
            if (result.linkedStaff) {
              // 設的是自己（12-05 擁有者實機）：重讀 /api/me，帳戶選單立刻能切到家長，不必重新整理
              const self = result.data.userId === this.auth.user()?.id;
              if (self) void this.auth.refreshRoles();
              this.messageService.add({
                severity: 'success',
                summary: `已把 ${result.data.name} 設為家長`,
                detail: self
                  ? '可以從右上角帳戶選單切到家長身分'
                  : '他重新整理後就能切換到家長身分',
              });
              return;
            }
            this.openLoginLinkDialog(result.data, result.loginUrl);
          }
        },
      );
  }

  protected openImportDialog(): void {
    // #1007：匯入**成功的當下**就刷新，不等關閉時的回傳值 —— 關窗的路不只「完成」一條
    // （右上 ✕、Esc），只靠回傳值的話，沒按「完成」的人會一直看到舊列表與舊統計
    this.dialogService.open(ParentImportDialogComponent, {
      header: '匯入家長',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: {
        onImported: () => this.loadParents({ rows: true }),
        // #2849：結果頁每位家長點名字看詳情、〔登入連結〕直接產生（不用回列表一個個找）
        openParent: (p: { id: string; name: string }) => this.openDetailDialog(p as Parent),
        issueLoginLink: (p: { id: string }) =>
          this.parentsService.get(p.id).subscribe({
            next: (res) => this.issueLoginLink(res.data),
            error: (err) =>
              this.messageService.add({
                severity: 'error',
                summary: '產生失敗',
                detail: loginLinkErrorDetail(err, '家長'),
              }),
          }),
      },
    });
  }

  protected openEditDialog(parent: Parent): void {
    // Load full detail first then open dialog
    this.parentsService.get(parent.id).subscribe({
      next: (res) => {
        const ref = this.dialogService.open(ParentFormDialogComponent, {
          width: 'var(--dlg-w-md)',
          modal: true,
          showHeader: false,
          // 表單自己聚焦姓名（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
          focusOnShow: false,
          appendTo: this.overlayContainer || 'body',
          data: { parent: res.data },
        });

        if (!ref) return;
        ref.onClose
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe((result?: { type: string }) => {
            if (result?.type !== 'updated') return;
            // #1007：同頁其他操作都有成功 toast，只有編輯沒有
            this.messageService.add({
              severity: 'success',
              summary: '已儲存',
              detail: `「${res.data.name}」的資料已更新`,
            });
            this.loadParents({ rows: true });
          });
      },
      error: () => {
        this.messageService.add({
          severity: 'error',
          summary: '載入失敗',
          detail: '無法載入家長資料',
        });
      },
    });
  }

  protected openAddStudentDialog(parent: Parent): void {
    // 手機整頁（#2396 L4）：家長名放 navigation state，給整頁存檔後的 toast
    if (dialogStepsActive()) {
      void this.router.navigate(['/admin/students/new'], {
        queryParams: { parentId: parent.id },
        state: { parentName: parent.name },
      });
      return;
    }
    const ref = this.dialogService.open(StudentFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { student: null, parentId: parent.id },
    });

    if (!ref) return;
    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
      if (result) {
        this.messageService.add({
          severity: 'success',
          summary: '學生已建立',
          detail: `「${result.name}」已建立並關聯至「${parent.name}」`,
        });
        this.loadParents({ rows: true });
      }
    });
  }

  /**
   * `?open=<家長 id>`：人員那邊的「也是家長」連過來，直接打開那一位的詳情（#2920）。
   * 打開後把參數拿掉，重新整理不會再開一次；查不到（含範圍外）就只停在列表
   */
  private openFromLink(): void {
    const id = this.route.snapshot.queryParamMap.get('open');
    if (!id) return;
    void this.router.navigate([], { queryParams: { open: null }, replaceUrl: true });
    this.parentsService
      .get(id)
      .subscribe({ next: (res) => this.openDetailDialog(res.data), error: () => {} });
  }

  protected openDetailDialog(parent: Parent): void {
    this.dialogService.open(ParentDetailDialogComponent, {
      header: parent.name,
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { parentId: parent.id },
    });
  }

  private openLoginLinkDialog(parent: Parent, loginUrl: string): void {
    this.dialogService.open(LoginLinkDialogComponent, {
      width: '480px',
      modal: true,
      showHeader: false,
      appendTo: this.overlayContainer || 'body',
      data: { loginUrl, personName: parent.name },
    });
  }

  // ── 登入連結 ───────────────────────────────────────────────────────────────
  //
  // 取代原本的「重設密碼」。這個系統沒有密碼了 —— 家長用一次性連結登入、綁定 LINE，
  // 之後直接用 LINE。連結會過期、只能用一次；密碼會被寫在便條紙上留著。

  protected issueLoginLink(parent: Parent): void {
    if (!parent.userId) {
      this.messageService.add({
        severity: 'warn',
        summary: '無法產生',
        detail: '這位家長還沒有帳號，無法產生連結',
      });
      return;
    }

    this.parentsService.createLoginLink(parent.userId).subscribe({
      next: (res) => this.openLoginLinkDialog(parent, res.url),
      // 403（權限或分校範圍不夠，#464／#966）是永久拒絕 —— 顯示伺服器說的原因，不叫人「稍後再試」
      // （loginLinkErrorDetail 對 403 優先採伺服器訊息；其餘錯誤碼給可行動文案，#1006）
      error: (err) => {
        this.messageService.add({
          severity: 'error',
          summary: '產生失敗',
          detail: loginLinkErrorDetail(err, '家長'),
        });
      },
    });
  }

  // ── Status Operations ──────────────────────────────────────────────────────

  protected confirmDeactivate(parent: Parent): void {
    this.openConfirmDialog(
      '停用家長帳號',
      {
        message: `確定要停用「${parent.name}」嗎？停用後該家長將無法登入系統。`,
        acceptLabel: '停用',
        rejectLabel: '取消',
        acceptSeverity: 'warn',
      },
      () => this.changeStatus(parent, 'deactivate', '已停用'),
    );
  }

  protected confirmActivate(parent: Parent): void {
    this.openConfirmDialog(
      '啟用家長帳號',
      {
        message: `確定要啟用「${parent.name}」嗎？`,
        acceptLabel: '啟用',
        rejectLabel: '取消',
        acceptSeverity: 'success',
      },
      () => this.changeStatus(parent, 'activate', '已啟用'),
    );
  }

  protected confirmArchive(parent: Parent): void {
    this.openConfirmDialog(
      '封存家長帳號',
      {
        message: `封存後無法透過系統自動復原。確定要封存「${parent.name}」的帳號嗎？`,
        acceptLabel: '封存',
        rejectLabel: '取消',
        acceptSeverity: 'danger',
      },
      () => this.changeStatus(parent, 'archive', '已封存'),
    );
  }

  private changeStatus(
    parent: Parent,
    action: 'activate' | 'deactivate' | 'archive',
    successMsg: string,
  ): void {
    const req =
      action === 'activate'
        ? this.parentsService.activate(parent.id)
        : action === 'deactivate'
          ? this.parentsService.deactivate(parent.id)
          : this.parentsService.archive(parent.id);

    const handlers = {
      next: () => {
        this.messageService.add({
          severity: 'success',
          summary: successMsg,
          detail: `「${parent.name}」${successMsg}`,
          // #1314 PA8（A6 parents：停用可以復原，toast 上給「復原」）。封存是單向的、啟用不給。
          // 「已復原」由 toast 自己出，這裡只打啟用、重抓；失敗才說
          ...(action === 'deactivate' && {
            data: {
              undo: () =>
                this.parentsService.activate(parent.id).subscribe({
                  next: () => this.loadParents({ rows: true }),
                  error: () =>
                    this.messageService.add({ severity: 'error', summary: '復原失敗，請再試一次' }),
                }),
            },
          }),
        });
        this.loadParents({ quiet: action === 'archive', rows: true });
      },
      error: (err: any) => {
        const detail =
          err.error?.code === 'ALREADY_ARCHIVED' ? '帳號已封存，無法再次操作' : '請稍後再試';
        this.messageService.add({ severity: 'error', summary: '操作失敗', detail });
      },
    };
    // 封存是樂觀的（#1641 5b 第 1 點）：能按封存時，篩選一定不含已封存（已封存的人選單停用），
    // 所以封存＝離開清單。停用／啟用只是換章，等伺服器回來由重抓移過去。
    if (action === 'archive') {
      this.optimisticRemove(this.parents, (p) => p.id === parent.id, req, handlers);
    } else {
      req.subscribe(handlers);
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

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
    ref?.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((result) => {
      if (result) onAccept();
    });
  }
}
