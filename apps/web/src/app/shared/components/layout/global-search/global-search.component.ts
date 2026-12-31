import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import {
  type Observable,
  catchError,
  debounceTime,
  distinctUntilChanged,
  forkJoin,
  map,
  of,
  switchMap,
} from 'rxjs';
import { StudentsService, type Student } from '@core/students.service';
import { ParentsService, type Parent } from '@core/parents.service';
import { InvoicesService, type Invoice } from '@core/invoices.service';
import { ClassesService, type Class } from '@core/classes.service';
import { CoursesService, type Course } from '@core/courses.service';
import { AuthService } from '@core/auth.service';
import { anyPermission } from '@core/permission.guard';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { leaveOverlay, cancelLeave } from '@shared/utils/overlay-enter.util';

/** 每一類最多幾筆（A6 `search()` 原本學生 6 筆；五類各 6 筆面板會太長） */
const LIMIT = 4;

/** 結果類型，順序＝面板上的分組順序（易用性第 7 線④） */
export type SearchKind = 'student' | 'parent' | 'invoice' | 'class' | 'course';
export const SEARCH_KIND_LABELS: Record<SearchKind, string> = {
  student: '學生',
  parent: '家長',
  invoice: '帳單',
  class: '班級',
  course: '課程',
};

export interface SearchHit {
  readonly kind: SearchKind;
  readonly id: string;
  readonly title: string;
  readonly sub: string;
  readonly link: readonly string[];
  readonly queryParams?: Record<string, string>;
}

export interface SearchGroup {
  readonly kind: SearchKind;
  readonly label: string;
  readonly hits: readonly SearchHit[];
}

/** 每一類的結果點下去到哪一頁 */
const KIND_PAGE: Record<SearchKind, RouteObj> = {
  student: RoutesCatalog.ADMIN_STUDENT_DETAIL,
  parent: RoutesCatalog.ADMIN_PARENTS,
  invoice: RoutesCatalog.ADMIN_PAYMENTS,
  class: RoutesCatalog.ADMIN_CLASS_DETAIL,
  course: RoutesCatalog.ADMIN_COURSES,
};

/** 一類的回應：`null`＝讀不到（不是沒有） */
export type SearchSources = Partial<Record<SearchKind, readonly SearchHit[] | null>>;

/** 依固定順序排成分組；沒有命中的類不出現，讀不到的類另外列 */
export function groupHits(sources: SearchSources): {
  groups: SearchGroup[];
  failed: SearchKind[];
} {
  const kinds = Object.keys(SEARCH_KIND_LABELS) as SearchKind[];
  return {
    groups: kinds
      .filter((k) => sources[k]?.length)
      .map((k) => ({ kind: k, label: SEARCH_KIND_LABELS[k], hits: sources[k]! })),
    failed: kinds.filter((k) => sources[k] === null),
  };
}

const studentHit = (s: Student): SearchHit => ({
  kind: 'student',
  id: s.id,
  title: s.name + (s.isActive ? '' : '（已停用）'),
  sub: s.parentNames[0]
    ? `${s.parentNames[0]} ${s.primaryParentPhone ? formatPhone(s.primaryParentPhone) : ''}`.trim()
    : '',
  link: [RoutesCatalog.ADMIN_STUDENTS.absolutePath, s.id],
});
const parentHit = (p: Parent): SearchHit => ({
  kind: 'parent',
  id: p.id,
  title: p.name,
  sub: p.phone ? formatPhone(p.phone) : '',
  link: [RoutesCatalog.ADMIN_PARENTS.absolutePath],
  queryParams: { open: p.id },
});
const invoiceHit = (i: Invoice): SearchHit => ({
  kind: 'invoice',
  id: i.id,
  title: i.invoiceNo ?? '',
  sub: `${i.studentName ?? ''} · NT$ ${i.total.toLocaleString('en-US')}`,
  link: [RoutesCatalog.ADMIN_PAYMENTS.absolutePath],
  queryParams: { invoice: i.id },
});
const classHit = (c: Class): SearchHit => ({
  kind: 'class',
  id: c.id,
  title: c.name,
  sub: [c.courseName, c.campusName].filter(Boolean).join(' · '),
  link: [
    RoutesCatalog.ADMIN_CLASS_DETAIL.absolutePath
      .replace(':courseId', c.courseId)
      .replace(':classId', c.id),
  ],
});
const courseHit = (c: Course): SearchHit => ({
  kind: 'course',
  id: c.id,
  title: c.name,
  sub: [c.subjectName, c.campusName].filter(Boolean).join(' · '),
  link: [RoutesCatalog.ADMIN_COURSES.absolutePath],
  queryParams: { search: c.name },
});

/** 電話樣子的輸入（`0912-345 678`）收成純數字 —— 後端只對 3 碼以上純數字比家長電話 */
export function toSearchTerm(raw: string): string {
  const q = raw.trim();
  const digits = q.replace(/[\s-]/g, '');
  return /^\d+$/.test(digits) ? digits : q;
}

/** `0912345678` → `0912-345-678`；其他格式照原樣 */
export function formatPhone(phone: string): string {
  return /^09\d{8}$/.test(phone)
    ? `${phone.slice(0, 4)}-${phone.slice(4, 7)}-${phone.slice(7)}`
    : phone;
}

/**
 * 頂欄全站搜尋（A6 `search()`，#1138 H1）：打學生名字或家長電話就出結果，點了進學生檔案。
 * 易用性第 7 線④（擁有者 12-10）：擴到家長、帳單編號、班名、課程名，結果依類型分組，鍵盤上下跨組選。
 * 每類打各自既有的清單 API（唯讀，都有 `search`）；某一類讀不到只那一類寫讀不到，其他照列。
 * 要去的頁進不了的類不查（帳單要 `manage_finance`…）；帳單的 `search` 也比學生／家長姓名，
 * 這裡只留**編號**有中的（名字找人已經在學生、家長兩組）。
 * 桌機是頂欄輸入框、結果浮在它下面；手機是放大鏡鈕，從底部升起同一個面板（面板裡自己有輸入框）。
 * 面板是原生 popover：點外面、Esc 由瀏覽器關。只有管理員看得到（殼決定掛不掛）。
 */
@Component({
  selector: 'app-global-search',
  imports: [RouterLink],
  templateUrl: './global-search.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GlobalSearchComponent {
  private readonly studentsService = inject(StudentsService);
  private readonly parentsService = inject(ParentsService);
  private readonly invoicesService = inject(InvoicesService);
  private readonly classesService = inject(ClassesService);
  private readonly coursesService = inject(CoursesService);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  private readonly panel = viewChild.required<ElementRef<HTMLElement>>('panel');
  private readonly head = viewChild.required<ElementRef<HTMLInputElement>>('head');
  private readonly own = viewChild.required<ElementRef<HTMLInputElement>>('own');

  protected readonly query = signal('');
  /** `null`＝還沒有結果（空白或第一次查詢還沒回來） */
  protected readonly results = signal<{ groups: SearchGroup[]; failed: SearchKind[] } | null>(null);
  /** 鍵盤上下走的是攤平的清單（跨組） */
  protected readonly flat = computed(() => this.results()?.groups.flatMap((g) => g.hits) ?? []);
  /** 全部類都讀不到才當整體失敗 */
  protected readonly failed = computed(() => {
    const r = this.results();
    return (
      !!r && r.groups.length === 0 && r.failed.length > 0 && r.failed.length === this.kinds().length
    );
  });
  protected readonly failedLabels = computed(() =>
    (this.results()?.failed ?? []).map((k) => SEARCH_KIND_LABELS[k]).join('、'),
  );
  /** 這個人查得到哪幾類：結果要去的那一頁進得去才查（普通管理員只有學生，#3705） */
  private readonly kinds = computed<SearchKind[]>(() =>
    (Object.keys(KIND_PAGE) as SearchKind[]).filter((k) =>
      anyPermission(KIND_PAGE[k].permission, (p) => this.auth.hasPermission(p)),
    ),
  );
  protected readonly onlyStudents = computed(() => this.kinds().length === 1);
  /** 輸入框裡的提示。課程不寫（放不下），底下的說明有寫 */
  protected readonly placeholder = computed(
    () =>
      '找' +
      this.kinds()
        .filter((k) => k !== 'course')
        .map((k) => SEARCH_KIND_LABELS[k])
        .join('、'),
  );
  protected readonly active = signal(0);
  protected readonly open = signal(false);
  /** 桌機：面板貼在頂欄輸入框下面（popover 在 top layer，要自己算位置） */
  protected readonly pos = signal<{ left: number; top: number; width: number } | null>(null);
  protected readonly activeId = computed(() =>
    this.open() && this.flat().length ? `global-search-opt-${this.active()}` : null,
  );
  protected readonly formatPhone = formatPhone;

  constructor() {
    toObservable(this.query)
      .pipe(
        map(toSearchTerm),
        debounceTime(250),
        distinctUntilChanged(),
        // switchMap：打下一個字就丟掉上一批還沒回來的
        switchMap((search) => (search ? this.searchAll(search) : of(null))),
        takeUntilDestroyed(),
      )
      .subscribe((r) => {
        this.results.set(r);
        this.active.set(0);
      });
  }

  private searchAll(search: string) {
    const one = <T>(src: Observable<T[]>, hit: (x: T) => SearchHit) =>
      src.pipe(
        map((list) => list.slice(0, LIMIT).map(hit)),
        catchError(() => of(null)),
      );
    const q = search.toLowerCase();
    // 函式：沒權限的類連 list() 都不呼叫
    const sources: Record<SearchKind, () => Observable<readonly SearchHit[] | null>> = {
      student: () =>
        one(
          this.studentsService.list({ search, page: 1, pageSize: LIMIT }).pipe(map((r) => r.data)),
          studentHit,
        ),
      parent: () =>
        one(
          this.parentsService.list({ search, page: 1, pageSize: LIMIT }).pipe(map((r) => r.data)),
          parentHit,
        ),
      invoice: () =>
        one(
          this.invoicesService
            .list({ search, page: 1, pageSize: 20 })
            .pipe(map((r) => r.data.filter((i) => i.invoiceNo?.toLowerCase().includes(q)))),
          invoiceHit,
        ),
      class: () =>
        one(
          this.classesService.list({ search, page: 1, pageSize: LIMIT }).pipe(map((r) => r.data)),
          classHit,
        ),
      course: () =>
        one(
          this.coursesService.list({ search, page: 1, pageSize: LIMIT }).pipe(map((r) => r.data)),
          courseHit,
        ),
    };
    const kinds = this.kinds();
    return forkJoin(kinds.map((k) => sources[k]())).pipe(
      map((lists) => groupHits(Object.fromEntries(kinds.map((k, i) => [k, lists[i]])))),
    );
  }

  /** 桌機輸入框：打字就打開面板，焦點留在輸入框 */
  protected onHeadInput(value: string): void {
    this.query.set(value);
    if (!this.open()) this.show(true);
  }

  /** 手機放大鏡：清空、升起面板、焦點進面板裡的輸入框 */
  protected openSheet(): void {
    this.query.set('');
    this.own().nativeElement.value = '';
    this.show(false);
    this.own().nativeElement.focus();
  }

  protected onKeydown(event: KeyboardEvent): void {
    const n = this.flat().length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!n) return;
      event.preventDefault();
      if (!this.open()) this.show(event.target === this.head().nativeElement);
      this.active.update((i) => (i + (event.key === 'ArrowDown' ? 1 : n - 1)) % n);
    } else if (event.key === 'Enter') {
      const hit = this.flat()[this.active()];
      if (!hit) return;
      event.preventDefault();
      void this.router.navigate([...hit.link], { queryParams: hit.queryParams });
      this.done();
    } else if (event.key === 'Escape' && this.open()) {
      this.hide();
    }
  }

  /** 點了一筆（routerLink 負責導過去）：收起面板、清掉字 */
  protected done(): void {
    this.hide();
    this.query.set('');
    this.head().nativeElement.value = '';
    this.own().nativeElement.value = '';
  }

  protected onToggle(event: Event): void {
    this.open.set((event as ToggleEvent).newState === 'open');
  }

  private show(underHead: boolean): void {
    if (underHead) {
      // 對齊外框（label），不是裡面的 input —— 不然往右偏一個圖示寬
      const box = this.head().nativeElement.closest('label') ?? this.head().nativeElement;
      const r = box.getBoundingClientRect();
      this.pos.set({ left: r.left, top: r.bottom + 6, width: Math.max(r.width, 320) });
    } else {
      this.pos.set(null);
    }
    const panel = this.panel().nativeElement;
    if (!cancelLeave(panel)) panel.showPopover();
  }

  private hide(): void {
    if (this.open()) leaveOverlay(this.panel().nativeElement);
  }
}
