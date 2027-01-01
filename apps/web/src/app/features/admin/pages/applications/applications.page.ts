import { DatePipe } from '@angular/common';
import {
  Component,
  DestroyRef,
  type ElementRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { MessageService, type MenuItem } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { DialogService } from 'primeng/dynamicdialog';
import { TextareaModule } from 'primeng/textarea';
import { forkJoin, of, skip } from 'rxjs';

import {
  PublicApplicationsService,
  type PublicApplication,
  type PublicApplicationStatus,
} from '@core/public-applications.service';
import {
  ParentRequestsService,
  type ParentRequest,
  type ParentRequestGroup,
  type ScheduleTrialResult,
  type TrialRequestStatus,
  type TrialStatusResult,
} from '@core/parent-requests.service';
import { ReferenceDataService } from '@core/reference-data.service';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';
import {
  CampusContextService,
  campusScopeText,
  type CampusCounts,
} from '@core/campus-context.service';
import { GRADE_LEVEL_LABELS } from '@core/students.service';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { ChapterHeadComponent } from '@shared/components/chapter-head/chapter-head.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import {
  FilterBarComponent,
  type FilterBarChange,
  type FilterBarField,
} from '@shared/components/filter-bar/filter-bar.component';
import {
  SelectFieldComponent,
  type SelectFieldOption,
} from '@shared/components/select-field/select-field.component';
import {
  ParentFormDialogComponent,
  type ParentFormPrefill,
} from '../parents/parent-form-dialog/parent-form-dialog.component';
import type { ParentRelation } from '@core/parents.service';
import { LoginLinkDialogComponent } from '@shared/components/login-link-dialog/login-link-dialog.component';
import { ApproveRequestDialogComponent } from './approve-request-dialog/approve-request-dialog.component';
import { TrialScheduleDialogComponent } from './trial-schedule-dialog/trial-schedule-dialog.component';
import {
  TrialRemoveDialogComponent,
  type TrialRemoveDialogData,
} from './trial-remove-dialog/trial-remove-dialog.component';
import { isMealsChanged } from '../sessions/components/session-meal-picks/session-meals-state';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

const STATUS_OPTIONS: Array<{ label: string; value: PublicApplicationStatus }> = [
  { label: '新申請', value: 'new' },
  { label: '已聯絡', value: 'contacted' },
  { label: '已轉入', value: 'converted' },
  { label: '不受理', value: 'rejected' },
  { label: '垃圾送件', value: 'spam' },
];

/**
 * 篩選：同一個分頁對兩種來源各自的狀態（#1707 範圍說明 §2）。
 * 只有一邊有的分頁（進行中、已取消只有家長 App；垃圾送件只有公開表單），另一邊不打。
 */
const FILTERS: Array<{
  label: string;
  statuses: PublicApplicationStatus[];
  group: ParentRequestGroup | null;
}> = [
  { label: '待處理', statuses: ['new', 'contacted'], group: 'pending' },
  { label: '進行中', statuses: [], group: 'active' },
  { label: '已轉入', statuses: ['converted'], group: 'done' },
  { label: '不受理', statuses: ['rejected'], group: 'rejected' },
  { label: '已取消', statuses: [], group: 'cancelled' },
  { label: '垃圾送件', statuses: ['spam'], group: null },
];

/** 家長 App 申請的狀態標籤（報名、試聽兩套） */
const PARENT_STATUS_LABELS: Record<string, string> = {
  pending: '待審核',
  waitlist: '候補',
  awaiting_payment: '已核准・待繳費',
  completed: '已完成',
  rejected: '已拒絕',
  cancelled: '已取消',
  expired: '已過期',
};

/** 續課異動（#1122）：pending＝該生下期期繳暫停開單 */
const RENEWAL_STATUS_LABELS: Record<string, string> = {
  pending: '處理中',
  resolved: '已處理',
  withdrawn: '家長撤回',
};
const RENEWAL_KIND_LABELS: Record<string, string> = {
  transfer: '轉班',
  stop: '停課（不續報）',
  billing_mode: '變更繳費方式',
};

const TRIAL_STATUS_OPTIONS: Array<{ label: string; value: TrialRequestStatus }> = [
  { label: '待安排', value: 'pending' },
  { label: '已排定', value: 'scheduled' },
  { label: '已完成', value: 'completed' },
  { label: '已取消', value: 'cancelled' },
];

/** 待審核、候補才能核准或拒絕；已核准（帳單開了）之後不能 —— 跟 API 的 409 同一條規則 */
const REJECTABLE = ['pending', 'waitlist'];

const TRIAL_STATUS_LABELS: Record<string, string> = {
  pending: '待安排',
  scheduled: '已排定',
  completed: '已完成',
  cancelled: '已取消',
};

type Item =
  | { source: 'public'; createdAt: string; value: PublicApplication }
  | { source: 'parent'; createdAt: string; value: ParentRequest };

/**
 * 章＝這一筆要你做什麼（#1874，使用者 10-22 確認）：家長 App 的報名（核准）、家長 App 的試聽（排時間）、
 * 公開表單（新家長，聯絡過再建檔；報名、試聽都在這章）。狀態已經是工具列的分頁，不再拿來分章
 */
type ChapterKey = 'enroll' | 'trial' | 'renewal' | 'lead';
const CHAPTERS: ReadonlyArray<{ key: ChapterKey; name: string; sub: string }> = [
  { key: 'enroll', name: '報名', sub: '家長在 app 送的。核准會建報名並開報名時的第一張帳單' },
  { key: 'trial', name: '試聽', sub: '排好時間家長端會看到' },
  // #1122（gate Q5 (a)：A6 沒畫管理端，併進這頁；R5）
  { key: 'renewal', name: '續課異動', sub: '處理完標為已處理，該生下期才會照常開單' },
  { key: 'lead', name: '新家長', sub: '公開表單送進來的。聯絡過再建檔' },
];
const chapterOf = (item: Item): ChapterKey =>
  item.source === 'public'
    ? 'lead'
    : item.value.kind === 'trial'
      ? 'trial'
      : item.value.kind === 'renewal'
        ? 'renewal'
        : 'enroll';

type KindFilter = 'enrollment' | 'trial' | 'renewal' | null;

const RELATION_LABELS = { father: '父親', mother: '母親', other: '其他' } as const;
/** 申請的關係字（API 寫英文）→ 家長關聯存的字 */
const RELATION_VALUES: Record<string, ParentRelation> = {
  father: '父',
  mother: '母',
  other: '其他',
};

/**
 * 公開申請（#1245）：公開報名／試聽表單（#1123、#1124）送進來的、還沒建檔的人。
 * **＋家長在 app 裡送的申請（#1707）**：兩支 API 平行打、依時間合在一份；兩套狀態不合併，分頁共用。
 * 家長 App 的報名可核准（開帳單，#1726）或拒絕（原因家長看得到）；試聽改狀態。
 *
 * 狀態是聯絡流程，任意切換。「建立家長」開既有的新增家長表單並預填 ——
 * **不自動改狀態、不自動建學生或報名**：rules/enrollment-rules.md 1.4 是首次收款才建主資料，
 * 學生建檔、報名、開帳本來就有各自的流程與檢查（計畫席裁：自動轉檔上線用過再說）。
 *
 * 版面（#1874，A6 沒畫這頁，零件借自家長／報名進出頁）：色面句 → 灰帶工具列（搜尋、狀態、類型）→
 * 依要做的事分章 → 一筆一列，主動作在列上、其餘收進「⋯」。規格：kb/wiki/specs/admin/enrollment/enrollment-requests.md「版面」
 */
@Component({
  selector: 'app-applications',
  imports: [
    EmptyStateComponent,
    BackdropCloseDirective,
    SkeletonComponent,
    DatePipe,
    FormsModule,
    RouterLink,
    ButtonModule,
    TextareaModule,
    PageOpenComponent,
    CampusScopeLineComponent,
    ChapterHeadComponent,
    PopupMenuComponent,
    FilterBarComponent,
    SelectFieldComponent,
    ApproveRequestDialogComponent,
    TrialScheduleDialogComponent,
  ],
  providers: [DialogService],
  templateUrl: './applications.page.html',
})
export class ApplicationsPage {
  private readonly service = inject(PublicApplicationsService);
  private readonly parentRequests = inject(ParentRequestsService);
  private readonly messages = inject(MessageService);
  private readonly dialog = inject(DialogService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly approveDialog = viewChild<ElementRef<HTMLDialogElement>>('approveDialog');
  private readonly scheduleDialog = viewChild<ElementRef<HTMLDialogElement>>('scheduleDialog');

  protected readonly statusOptions = STATUS_OPTIONS;
  protected readonly filters = FILTERS;
  protected readonly kindOptions: SelectFieldOption<KindFilter>[] = [
    { label: '全部類型', value: null },
    { label: '報名', value: 'enrollment' },
    { label: '試聽', value: 'trial' },
    { label: '續課異動', value: 'renewal' },
  ];
  protected readonly renewalStatusLabels = RENEWAL_STATUS_LABELS;
  protected readonly renewalKindLabels = RENEWAL_KIND_LABELS;
  protected readonly gradeLabels = GRADE_LEVEL_LABELS;
  protected readonly relationLabels = RELATION_LABELS;
  protected readonly parentStatusLabels = PARENT_STATUS_LABELS;
  protected readonly trialStatusOptions = TRIAL_STATUS_OPTIONS;
  protected readonly trialStatusLabels = TRIAL_STATUS_LABELS;
  protected readonly publicStatusLabels = Object.fromEntries(
    STATUS_OPTIONS.map((o) => [o.value, o.label]),
  ) as Record<PublicApplicationStatus, string>;

  protected readonly filter = signal(FILTERS[0]!);
  /**
   * 通知連過來會帶 `?kind=enrollment|trial`（#1821 申請提醒，點了要落在對應分頁）；其他值當沒帶。
   * 只在進頁時讀一次，之後切換不回寫網址
   */
  protected readonly kind = signal<KindFilter>(
    ((k) => (k === 'enrollment' || k === 'trial' || k === 'renewal' ? k : null))(
      inject(ActivatedRoute).snapshot.queryParamMap.get('kind'),
    ),
  );
  protected readonly applications = signal<PublicApplication[]>([]);
  protected readonly requests = signal<ParentRequest[]>([]);
  /** 兩種來源依時間合在一份，新的在前 */
  protected readonly items = computed<Item[]>(() =>
    [
      ...this.applications().map((value) => ({
        source: 'public' as const,
        createdAt: value.createdAt,
        value,
      })),
      ...this.requests().map((value) => ({
        source: 'parent' as const,
        createdAt: value.createdAt,
        value,
      })),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  );
  /** 工具列搜尋：只在已載入的清單裡找（學生、家長姓名或電話），不另外打 API */
  protected readonly query = signal('');
  private readonly shown = computed(() => {
    const q = this.query().trim().toLowerCase();
    if (!q) return this.items();
    const digits = q.replace(/\D/g, '');
    return this.items().filter(({ value: v }) => {
      const names = [v.student.name, v.parent.name ?? ''].join(' ').toLowerCase();
      return names.includes(q) || (!!digits && (v.parent.phone ?? '').includes(digits));
    });
  });
  /** 依「要做的事」分章；沒有筆數的章不畫。章內維持時間序（新的在前） */
  protected readonly chapters = computed(() =>
    CHAPTERS.map((c) => ({
      ...c,
      items: this.shown().filter((i) => chapterOf(i) === c.key),
    })).filter((c) => c.items.length > 0),
  );
  /** 色面句要的兩個數：這個分頁有幾筆、家長 App 的試聽還有幾堂沒排 */
  protected readonly total = computed(() => this.items().length);
  protected readonly unscheduledTrials = computed(
    () => this.requests().filter((r) => r.kind === 'trial' && r.status === 'pending').length,
  );

  /** 搜尋後畫出來的筆數（清單畫的就是這些） */
  private readonly shownCount = computed(() => this.shown().length);

  /**
   * 色面句：第一句、（可有可無的）第二句。待處理：「N 筆申請等你處理，／M 堂試聽還沒排時間。」；
   * 別的分頁：「已轉入 N 筆。」。有搜尋字時跟著清單走（#2962 第 9 列，計畫席 12-10 定 (a)）：
   * 「符合「王」的 K 筆，／共 N 筆等你處理。」（別的分頁「已轉入共 N 筆。」）—— 兩個數同一份已載入清單
   */
  protected readonly headline = computed<[string, string | null]>(() => {
    const n = this.total();
    const label = this.filter().label;
    const q = this.query().trim();
    if (q && n > 0) {
      return [
        `符合「${q}」的 ${this.shownCount()} 筆，`,
        label === '待處理' ? `共 ${n} 筆等你處理。` : `${label}共 ${n} 筆。`,
      ];
    }
    if (label !== '待處理') return [`${label} ${n} 筆。`, null];
    const m = this.unscheduledTrials();
    if (n === 0) return ['沒有待處理的申請。', null];
    return m > 0
      ? [`${n} 筆申請等你處理，`, `${m} 堂試聽還沒排時間。`]
      : [`${n} 筆申請等你處理。`, null];
  });

  /** 列動作選單：全頁一份，打開時依那一列重算（同家長頁） */
  private readonly rowMenu = viewChild.required<PopupMenuComponent>('rowMenu');
  private readonly menuFor = signal<Item | null>(null);
  protected readonly rowMenuItems = computed<MenuItem[]>(() => {
    const item = this.menuFor();
    if (!item) return [];
    const primary = this.mobilePrimary(item);
    const lead = primary ? [primary] : [];
    if (item.source === 'public') {
      const a = item.value;
      return [
        ...lead,
        // 「已轉入」只由一鍵轉入成功後標（要帶學生，#3314），不給手動改
        ...STATUS_OPTIONS.filter((o) => o.value !== a.status && o.value !== 'converted').map(
          (o) => ({
            label: `改成「${o.label}」`,
            command: () => this.setStatus(a, o.value),
          }),
        ),
        { separator: true },
        { label: '櫃檯備註', icon: 'pi pi-pencil', command: () => this.notingId.set(a.id) },
      ];
    }
    const r = item.value;
    const profile: MenuItem = {
      label: '查看學生檔案',
      icon: 'pi pi-user',
      command: () => void this.router.navigate(['/admin/students', r.student.id]),
    };
    if (r.kind === 'trial') {
      return [
        ...lead,
        // 已排定只走「安排試聽／改安排」（選班、勾堂、開試聽單）
        ...TRIAL_STATUS_OPTIONS.filter(
          (o): o is { label: string; value: Exclude<TrialRequestStatus, 'scheduled'> } =>
            o.value !== r.status && o.value !== 'scheduled',
        ).map((o) => ({
          label: `改成「${o.label}」`,
          command: () => this.setTrialStatus(r, o.value),
        })),
        { separator: true },
        profile,
      ];
    }
    return [
      ...lead,
      ...(this.canReject(r)
        ? [{ label: '拒絕…', icon: 'pi pi-times', command: () => this.startReject(r) }]
        : []),
      profile,
    ];
  });
  /**
   * 列上那顆主動作在手機收進 ⋯ 第一項（#3157 盤點表：核准牽涉到錢；安排試聽、建立家長要挑時間或打字；
   * 標為已處理是低信心——都只能折）。桌機它在列上，所以這項 `wide:hidden`；跟模板的列上鈕同一組條件
   */
  private mobilePrimary(item: Item): MenuItem | null {
    const fold = (label: string, icon: string, command: () => void): MenuItem => ({
      label,
      icon,
      styleClass: 'wide:hidden',
      command,
    });
    if (item.source === 'public') {
      const a = item.value;
      return fold('建立家長', 'pi pi-user-plus', () => this.createParent(a));
    }
    const r = item.value;
    if (this.canReject(r)) return fold('核准', 'pi pi-check', () => this.openApprove(r));
    if (r.kind === 'renewal' && r.status === 'pending') {
      return fold('標為已處理', 'pi pi-check', () => this.resolvingId.set(r.id));
    }
    if (r.kind === 'trial' && (r.status === 'pending' || r.status === 'scheduled')) {
      return fold(r.trial ? '改安排' : '安排試聽', 'pi pi-calendar', () => this.openSchedule(r));
    }
    return null;
  }
  protected openRowMenu(event: Event, item: Item): void {
    this.menuFor.set(item);
    this.rowMenu().toggle(event);
  }

  /** 正在編輯櫃檯備註的那一筆（從「⋯」打開，#1874；原本一直攤在卡片上） */
  protected readonly notingId = signal<string | null>(null);

  /** 正在核准的那一筆（對話框開著） */
  protected readonly approving = signal<ParentRequest | null>(null);
  /** 正在填續課異動結案備註的那一筆（#1122） */
  protected readonly resolvingId = signal<string | null>(null);
  /** 正在填拒絕原因的那一筆 */
  protected readonly rejectingId = signal<string | null>(null);
  /** 正在安排試聽的那一筆（對話框開著；已安排的＝改安排） */
  protected readonly scheduling = signal<ParentRequest | null>(null);
  protected readonly loading = signal(true);
  protected readonly failed = signal(false);

  /** 分校跟頂欄走（#3108 擁有者 12-18）：申請的分校＝目標班／課程所在分校；跨校的兩邊都在 */
  private readonly refData = inject(ReferenceDataService);
  protected readonly campusCtx = inject(CampusContextService);
  /** 兩種來源的筆數相加（同一筆只屬於一種來源）。都沒載 → null（副行不顯示） */
  protected readonly campusCounts = signal<CampusCounts | null>(null);
  /** 色面下那一行：頂欄全部分校「全部分校 · 各校筆數」（受限者「只顯示 X 的申請」）；選一間「只顯示 景美分校 的申請」 */
  protected readonly campusLine = computed(() =>
    this.campusCtx.id() === null
      ? campusScopeText(this.refData.campuses(), this.campusCounts(), {
          noun: '申請',
          unassignedSentence: (n) => `${n} 筆的班或課程已經刪了`,
        })
      : null,
  );
  /** 最後一次 load 的序號：快速換分校／分頁時，晚到的舊回應不蓋掉新的 */
  private loadSeq = 0;

  constructor() {
    // 分校跟頂欄走（頂欄可選全部分校）；之後在頂欄換分校就重載
    this.refData.loadCampuses();
    this.campusCtx.use({ allowAll: true });
    toObservable(this.campusCtx.id)
      .pipe(skip(1), takeUntilDestroyed())
      .subscribe(() => this.load());
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.failed.set(false);
    const { statuses, group } = this.filter();
    const kind = this.kind();
    // 頂欄全部分校就不帶（＝全部）
    const id = this.campusCtx.id();
    const campus = id ? { campusIds: [id] } : {};
    const seq = ++this.loadSeq;
    // ponytail: 一邊失敗整頁算失敗（可重試）；真的常常一邊壞再改成各自顯示
    forkJoin([
      // 續課異動只有家長 App 那邊有；公開表單不收這一類
      statuses.length > 0 && kind !== 'renewal'
        ? this.service.list({ statuses, kind, ...campus })
        : of({ data: [], campusCounts: null }),
      group
        ? this.parentRequests.list({ group, kind, ...campus })
        : of({ data: [], campusCounts: null }),
    ])
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ([pub, parent]) => {
          if (seq !== this.loadSeq) return;
          this.applications.set(pub.data);
          this.requests.set(parent.data);
          this.campusCounts.set(addCounts(pub.campusCounts, parent.campusCounts));
          this.loading.set(false);
        },
        error: () => {
          if (seq !== this.loadSeq) return;
          this.failed.set(true);
          this.loading.set(false);
        },
      });
  }

  /**
   * 手機的篩選欄（#3157 手機減法）：狀態一直有值（chip 常駐、預設待處理），申請類型預設全部。
   * 值跟桌機灰帶同一組 signal，兩種寬度切換不會各記各的
   */
  protected readonly mobileFields = computed<FilterBarField[]>(() => [
    {
      key: 'status',
      label: '狀態',
      options: FILTERS.map((f) => ({ label: f.label, value: f.label })),
      value: this.filter().label,
      resetValue: FILTERS[0]!.label,
      always: true,
    },
    {
      key: 'kind',
      label: '申請類型',
      options: this.kindOptions,
      value: this.kind(),
    },
  ]);
  protected onMobileFilter({ key, value }: FilterBarChange): void {
    if (key === 'kind') return this.setKind(value as KindFilter);
    const next = FILTERS.find((f) => f.label === value);
    if (next) this.setFilter(next);
  }

  protected setFilter(filter: (typeof FILTERS)[number]): void {
    this.filter.set(filter);
    this.load();
  }

  protected setKind(kind: KindFilter): void {
    this.kind.set(kind);
    this.load();
  }

  /**
   * 「⋯ → 櫃檯備註」按儲存：**存成功才收起**。失敗時編輯列留著、打的字還在，跳錯誤讓人重按
   * （二讀：原本送出就收起，失敗時字直接不見）。沒改就直接收起，不送
   */
  protected submitNote(app: PublicApplication, value: string): void {
    const note = value.trim() || null;
    if (note === (app.staffNote ?? null)) {
      this.notingId.set(null);
      return;
    }
    this.patch(app, { staffNote: note }, () => this.notingId.set(null));
  }

  protected setStatus(app: PublicApplication, status: PublicApplicationStatus): void {
    if (status === app.status) return;
    this.patch(app, { status });
  }

  /** 失焦存；沒改不送 */
  protected saveNote(app: PublicApplication, value: string): void {
    const note = value.trim() || null;
    if (note === (app.staffNote ?? null)) return;
    this.patch(app, { staffNote: note });
  }

  /**
   * 一鍵轉入（#2899）：家長、關係、新學生預填；報名類帶申請的班（同交易報名＋第一張），
   * 試聽類帶課程（同交易建試聽申請，建完接著安排試聽）。轉入成功申請標「已轉入」。
   */
  protected createParent(app: PublicApplication): void {
    const target = app.targets.find((t) => !t.deleted);
    const label = target
      ? `${target.name}${target.campusName ? `（${target.campusName}）` : ''}`
      : '';
    const ref = this.dialog.open(ParentFormDialogComponent, {
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      // 表單自己聚焦姓名（桌機）；PrimeNG 預設會聚焦第一個可聚焦元素＝關閉鈕
      focusOnShow: false,
      appendTo: 'body',
      data: {
        parent: null,
        prefill: {
          name: app.parent.name,
          email: app.parent.email,
          phone: app.parent.phone,
          relation: RELATION_VALUES[app.parent.relation as string],
          newStudent: {
            name: app.student.name,
            grade: app.student.grade,
            schoolName: app.student.school,
          },
          ...(app.kind === 'enrollment' && target?.classId
            ? { enroll: { classId: target.classId, label, isWaitlist: target.isWaitlist } }
            : {}),
          ...(app.kind === 'trial' && target?.courseId
            ? {
                trial: {
                  courseId: target.courseId,
                  classId: target.classId,
                  label,
                  preferredTimes: app.preferredTimes,
                  note: app.note,
                },
              }
            : {}),
        } satisfies ParentFormPrefill,
      },
    });
    ref?.onClose
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(
        (result?: {
          type?: string;
          trialRequestId?: string | null;
          data?: { name: string; students?: Array<{ id: string }> };
          loginUrl?: string | null;
          newStudentId?: string | null;
        }) => {
          if (result?.type !== 'created') return;
          this.markConverted(app, result.newStudentId ?? result.data?.students?.[0]?.id);
          const schedule = () => {
            if (result.trialRequestId) this.scheduleNewTrial(result.trialRequestId);
          };
          // #2924 A20：同一般新增家長，建好就給登入連結／QR（設為家長的人員沒有新連結）；
          // 試聽類關掉連結畫面再接「安排試聽」
          if (result.loginUrl && result.data)
            this.openLoginLink(result.data.name, result.loginUrl, schedule);
          else schedule();
        },
      );
  }

  private openLoginLink(personName: string, loginUrl: string, then: () => void): void {
    const ref = this.dialog.open(LoginLinkDialogComponent, {
      width: '480px',
      modal: true,
      showHeader: false,
      appendTo: 'body',
      data: { loginUrl, personName },
    });
    if (ref) ref.onClose.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => then());
    else then();
  }

  /** 轉入成功：申請標 converted，備註補一行「已轉入」（原本的備註留著） */
  private markConverted(app: PublicApplication, studentId: string | undefined): void {
    const staffNote = app.staffNote?.trim() ? `${app.staffNote.trim()}\n已轉入` : '已轉入';
    this.service.update(app.id, { status: 'converted', staffNote, studentId }).subscribe({
      next: (res) => {
        this.messages.add({ severity: 'success', summary: `已轉入 ${app.parent.name}` });
        this.applications.update((list) => list.map((a) => (a.id === app.id ? res.data : a)));
        this.load();
      },
      error: () =>
        this.messages.add({
          severity: 'warn',
          summary: '家長建好了，但申請沒標成已轉入',
          // #3314：已轉入要帶建好的學生；沒開新學生、也沒掛孩子就標不了
          detail: '要有學生才能標已轉入，這筆申請先留著',
        }),
    });
  }

  /** 試聽類：剛建的試聽申請直接開「安排試聽」 */
  private scheduleNewTrial(id: string): void {
    this.parentRequests.list({ group: 'pending', kind: 'trial' }).subscribe({
      next: (res) => {
        const r = res.data.find((x) => x.id === id);
        if (r) this.openSchedule(r);
      },
      error: () => undefined,
    });
  }

  protected canReject(r: ParentRequest): boolean {
    return r.kind === 'enrollment' && REJECTABLE.includes(r.status);
  }

  protected startReject(r: ParentRequest): void {
    this.rejectingId.set(r.id);
  }

  /** 原因必填（家長看得到）；空白不送 */
  /** 續課異動標為已處理（＝解除該生暫停）；備註選填 */
  protected submitResolve(r: ParentRequest, value: string): void {
    this.parentRequests.resolveRenewal(r.id, value.trim() || undefined).subscribe({
      next: (res) => {
        this.replaceRequest(res.data);
        this.resolvingId.set(null);
        this.messages.add({ severity: 'success', summary: `已處理 ${r.student.name} 的續課異動` });
      },
      error: (err: { status?: number }) => {
        // 409＝家長同時撤回或別人先結案：說清楚並重抓
        if (err.status === 409) {
          this.resolvingId.set(null);
          this.messages.add({
            severity: 'warn',
            summary: '這筆已經結案或被撤回',
            detail: '已重新整理',
          });
          this.load();
          return;
        }
        this.messages.add({ severity: 'error', summary: '沒有標成已處理', detail: '請稍後再試' });
      },
    });
  }

  protected submitReject(r: ParentRequest, value: string): void {
    const reason = value.trim();
    if (!reason) return;
    this.parentRequests.reject(r.id, reason).subscribe({
      next: (res) => {
        this.replaceRequest(res.data);
        this.rejectingId.set(null);
      },
      error: (err: { status?: number }) => {
        // 409＝被搶先核准（帳單開了）：再試也一樣，說清楚並重抓，讓卡片換成現在的狀態
        if (err.status === 409) {
          this.rejectingId.set(null);
          this.messages.add({
            severity: 'warn',
            summary: '這筆已經不是待審核',
            detail: '已重新整理',
          });
          this.load();
          return;
        }
        this.messages.add({ severity: 'error', summary: '拒絕失敗', detail: '請稍後再試' });
      },
    });
  }

  protected openApprove(r: ParentRequest): void {
    this.approving.set(r);
    // 等 @if 把表單畫進 dialog 再 showModal（焦點才落得到第一個欄位）
    queueMicrotask(() => this.approveDialog()?.nativeElement.showModal());
  }

  protected closeApprove(): void {
    leaveOverlay(this.approveDialog()?.nativeElement);
  }

  /** 成功：toast 帳單編號、重抓（這筆移到「進行中」）；取消只關 */
  protected onApproveClosed(result: { invoiceNo: string | null } | null): void {
    this.closeApprove();
    if (!result) return;
    this.messages.add({
      severity: 'success',
      summary: `已核准，帳單 ${result.invoiceNo ?? ''} 已開`,
    });
    this.load();
  }

  protected setTrialStatus(
    r: ParentRequest,
    status: Exclude<TrialRequestStatus, 'scheduled'>,
  ): void {
    if (status === r.status) return;
    if (status === 'completed') {
      this.sendTrialStatus(r, status);
      return;
    }
    // 試聽拿掉的那天有便當要問才開視窗，沒有就直接做（#3765）
    this.parentRequests.previewTrialStatus(r.id, status).subscribe({
      next: ({ meals }) => {
        if (meals && meals.cancellable.length + meals.billed.length + meals.restorable.length > 0)
          this.askTrialMeals({ request: r, status, meals });
        else this.sendTrialStatus(r, status);
      },
      error: (err) => this.trialStatusFailed(r, err),
    });
  }

  private sendTrialStatus(
    r: ParentRequest,
    status: Exclude<TrialRequestStatus, 'scheduled'>,
  ): void {
    this.parentRequests.setTrialStatus(r.id, status).subscribe({
      next: (res) => this.trialStatusDone(res),
      error: (err) => {
        // 查完到送出之間剛好有人訂了便當：重查一次，會開視窗問
        if (isMealsChanged(err)) this.setTrialStatus(r, status);
        else this.trialStatusFailed(r, err);
      },
    });
  }

  private askTrialMeals(data: TrialRemoveDialogData): void {
    this.dialog
      .open(TrialRemoveDialogComponent, {
        width: 'var(--dlg-w-md)',
        modal: true,
        showHeader: false,
        appendTo: 'body',
        data,
      })
      ?.onClose.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((res: TrialStatusResult | undefined) => {
        if (res) this.trialStatusDone(res);
      });
  }

  private trialStatusDone(res: TrialStatusResult): void {
    this.replaceRequest(res.data);
    this.warnIfEnrolled(res.enrolled);
  }

  private trialStatusFailed(
    r: ParentRequest,
    err: { status?: number; error?: { error?: string } },
  ): void {
    // 下拉已經在畫面上選了新值；換一個新物件讓它重畫回原本的狀態
    this.replaceRequest({ ...r });
    // 409＝試聽單收過錢（取消、退回待處理會作廢它），照伺服器的話說
    const detail = err.status === 409 ? (err.error?.error ?? '請稍後再試') : '請稍後再試';
    this.messages.add({ severity: 'error', summary: '儲存失敗', detail });
  }

  protected openSchedule(r: ParentRequest): void {
    this.scheduling.set(r);
    queueMicrotask(() => this.scheduleDialog()?.nativeElement.showModal());
  }

  protected closeSchedule(): void {
    leaveOverlay(this.scheduleDialog()?.nativeElement);
  }

  /** 成功：toast 試聽單、重抓（這筆移到「進行中」）；取消只關 */
  protected onScheduleClosed(result: ScheduleTrialResult | null): void {
    this.closeSchedule();
    if (!result) return;
    this.messages.add({
      severity: 'success',
      summary: `已安排試聽 ${result.sessions.length} 堂，試聽單 ${result.invoiceNo ?? ''} 已開`,
    });
    this.warnIfEnrolled(result.enrolled);
    this.load();
  }

  /** 試聽那堂不收學費；試聽拿掉了，已經開的帳單系統不自動改（#3489） */
  private warnIfEnrolled(enrolled: boolean): void {
    if (!enrolled) return;
    this.messages.add({
      severity: 'warn',
      summary: '他已報名這班，學費要不要改請到帳單處理',
      life: 10_000,
    });
  }

  /** 試聽的堂（沒取消的）：`12/9（二） 17:00、12/11（四） 17:00` */
  protected trialLine(r: ParentRequest): string {
    return (r.trial?.sessions ?? [])
      .filter((x) => !x.cancelled)
      .map((x) => `${this.mdw(x.date)} ${x.startTime}`)
      .join('、');
  }

  /** `2026-11-04` → `11/4（三）`；本地時區解析，不會因 UTC 跨日 */
  protected mdw(iso: string): string {
    const [y, m, d] = iso.split('-').map(Number);
    return `${m}/${d}（${'日一二三四五六'[new Date(y!, m! - 1, d).getDay()]}）`;
  }

  private replaceRequest(next: ParentRequest): void {
    this.requests.update((list) => list.map((r) => (r.id === next.id ? next : r)));
  }

  private patch(
    app: PublicApplication,
    patch: { status?: PublicApplicationStatus; staffNote?: string | null },
    onSaved?: () => void,
  ): void {
    this.service.update(app.id, patch).subscribe({
      next: (res) => {
        this.applications.update((list) => list.map((a) => (a.id === app.id ? res.data : a)));
        onSaved?.();
      },
      error: () =>
        this.messages.add({ severity: 'error', summary: '儲存失敗', detail: '請稍後再試' }),
    });
  }
}

/** 兩種來源的各分校筆數相加；受限（`unassigned: null`）兩邊一致，任一邊 null 就是 null */
function addCounts(a: CampusCounts | null, b: CampusCounts | null): CampusCounts | null {
  if (!a || !b) return a ?? b;
  const byCampus = { ...a.byCampus };
  for (const [id, n] of Object.entries(b.byCampus)) byCampus[id] = (byCampus[id] ?? 0) + n;
  return {
    total: a.total + b.total,
    unassigned: a.unassigned === null || b.unassigned === null ? null : a.unassigned + b.unassigned,
    byCampus,
  };
}
