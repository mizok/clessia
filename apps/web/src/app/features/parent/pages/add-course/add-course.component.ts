import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  Component,
  computed,
  inject,
  input,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { catchError, filter, finalize, of, switchMap, tap } from 'rxjs';

import { RouteObj } from '@core/smart-enums/routes-catalog';
import { ChildScopeService } from '@core/child-scope.service';
import {
  ParentApplicationsService,
  type ParentCatalogClass,
  type ParentEnrollmentRequest,
} from '@core/parent-applications.service';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { SystemClockService } from '@core/system-clock.service';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import { ChildSwitcherComponent } from '../../shared/child-switcher/child-switcher.component';
import { afterClassEnd, effectiveFromSuffix } from '@shared/utils/schedule-effective.util';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { feeUnit } from '../dashboard/dashboard.util';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';

/**
 * 家長端加選課程（#1727 ⑤，A6 p-add-course，設計稿 kb/wiki/specs/parent/applications.md）。
 *
 * - 用家長端共用的孩子切換器（不加「新增孩子」，新孩子走公開報名頁）
 * - 依孩子年級（目錄 `matchesGrade`）、排除已在班上（`enrolled`）、推薦優先；工具列科目／星期／關鍵字
 * - 撞時間（目錄 `conflictsWith`）琥珀字標在卡片與詳情
 * - 詳情 →「加選此課程」→ 繳費週期、開始日期、備註 → 送報名申請（帶 `billingMode`）→「繼續瀏覽／查看申請狀態」
 * - 額滿 →「登記候補」（只問備註）；候補與否由 API 數（擁有者 12-08：額滿自動候補），看回來的 status
 * - 已送出／已登記候補：由報名申請列表算（同一個孩子、同一班、還在處理中）
 */

type Mode = 'monthly' | 'period';
type Step = 'detail' | 'apply' | 'done';

const WEEKDAY = ['', '一', '二', '三', '四', '五', '六', '日'];
const SENT = ['pending', 'awaiting_payment'];

@Component({
  selector: 'app-add-course',
  standalone: true,
  imports: [
    BackdropCloseDirective,
    DialogFrameComponent,
    TextSwapDirective,
    PageOpenComponent,
    ChildScopeGateComponent,
    ChildSwitcherComponent,
    RouterLink,
    SelectFieldComponent,
  ],
  templateUrl: './add-course.component.html',
})
export class AddCourseComponent {
  readonly page = input.required<RouteObj>();

  private readonly api = inject(ParentApplicationsService);
  private readonly childScope = inject(ChildScopeService);

  protected readonly kid = this.childScope.activeChild;
  protected readonly today = inject(SystemClockService).todayTaipei();
  /** `null`＝這個孩子的目錄還沒到或讀不到（未知，不是 0 個班）—— 換孩子先清成 null（#2962 第 17 列） */
  protected readonly classes = signal<ParentCatalogClass[] | null>(null);
  private readonly requests = signal<ParentEnrollmentRequest[]>([]);

  // ── 工具列 ──
  protected readonly q = signal('');
  protected readonly subject = signal<string | null>(null);
  protected readonly weekday = signal<number | null>(null);
  // A6 只列週一～六；DB 與管理端開班都有週日（7），補上，不然週日的班篩不出來（R5 2026-10-19）
  protected readonly weekdayOptions = [
    { label: '星期不限', value: null as number | null },
    ...[1, 2, 3, 4, 5, 6, 7].map((w) => ({ label: `週${WEEKDAY[w]}`, value: w as number | null })),
  ];

  // ── 詳情／申請對話框 ──
  protected readonly open = signal<ParentCatalogClass | null>(null);
  protected readonly step = signal<Step>('detail');
  protected readonly mode = signal<Mode | null>(null);
  protected readonly start = signal('');
  protected readonly note = signal('');
  protected readonly sending = signal(false);
  protected readonly sendError = signal<string | null>(null);
  /** 這次送出的是候補（完成畫面的文案不同） */
  protected readonly wasWaitlist = signal(false);
  private readonly dialog = viewChild<ElementRef<HTMLDialogElement>>('dialog');

  /** 這個孩子能加選的班：年級對、還沒在班上；推薦的排前面 */
  protected readonly pool = computed(() =>
    (this.classes() ?? [])
      .filter((c) => c.matchesGrade && !c.enrolled)
      .sort((a, b) => Number(b.isRecommended) - Number(a.isRecommended)),
  );

  protected readonly subjectOptions = computed(() => [
    { label: '全部科目', value: null as string | null },
    ...[
      ...new Set(
        this.pool()
          .map((c) => c.subject)
          .filter((s): s is string => !!s),
      ),
    ].map((s) => ({
      label: s,
      value: s as string | null,
    })),
  ]);

  protected readonly filtered = computed(
    () => !!this.q().trim() || !!this.subject() || !!this.weekday(),
  );

  protected readonly list = computed(() => {
    const q = this.q().trim();
    return this.pool().filter(
      (c) =>
        (!q || `${c.className}${c.subject ?? ''}${c.courseName ?? ''}`.includes(q)) &&
        (!this.subject() || c.subject === this.subject()) &&
        (!this.weekday() || c.slots.some((s) => s.weekday === this.weekday())),
    );
  });

  /** 開始日晚於班的結束日（#3392，API 也擋）：在欄位旁說，先不送 */
  protected readonly startError = computed(() => afterClassEnd(this.start(), this.open()?.endDate));

  protected readonly missing = computed(() =>
    this.step() === 'apply' && !this.isFull(this.open()) && !this.start() ? ['開始日期'] : [],
  );

  constructor() {
    this.childScope.load();
    this.loadRequests();
    // switchMap：快速換孩子時丟掉前一個孩子還沒回來的目錄
    toObservable(this.childScope.activeChildId)
      .pipe(
        filter((id): id is string => !!id),
        // 換孩子：新孩子的目錄到之前，色面不能寫著新名字＋上一個孩子的班數
        tap(() => this.classes.set(null)),
        switchMap((id) => this.api.catalog(id).pipe(catchError(() => of(null)))),
        takeUntilDestroyed(),
      )
      .subscribe((res) => {
        if (!res) return;
        this.classes.set(res.data);
        this.preselect(res.data);
      });
  }

  /** `?classId=`（首頁推薦的「申請加選」，#2621 C-42）：目錄載入後直接開那一班的詳情；找不到或已報名就當沒帶，只開一次 */
  private wantedClassId: string | null =
    inject(ActivatedRoute).snapshot.queryParamMap.get('classId');

  private preselect(list: readonly ParentCatalogClass[]): void {
    const id = this.wantedClassId;
    if (!id) return;
    const c = list.find((x) => x.classId === id && !x.enrolled);
    if (c) this.show(c);
    this.wantedClassId = null;
  }

  protected clear(): void {
    this.q.set('');
    this.subject.set(null);
    this.weekday.set(null);
  }

  /** 對話框標題隨步驟換（共用殼 app-dialog-frame 收字串，#2290） */
  protected dialogTitle(c: ParentCatalogClass): string {
    switch (this.step()) {
      case 'detail':
        return c.className;
      case 'apply':
        return `${this.isFull(c) ? '登記候補' : '加選'} ${c.className}`;
      case 'done':
        return this.wasWaitlist() ? '已登記候補' : '已送出加選申請';
    }
  }

  protected isFull(c: ParentCatalogClass | null): boolean {
    return (c?.remainingSeats ?? 1) <= 0;
  }

  /** 這個孩子在這班的申請：還在處理中 → 'sent'；候補中 → 'waitlist' */
  protected applied(c: ParentCatalogClass): 'sent' | 'waitlist' | null {
    const mine = this.requests().filter(
      (r) => r.studentId === this.kid()?.id && r.classId === c.classId,
    );
    if (mine.some((r) => SENT.includes(r.status))) return 'sent';
    if (mine.some((r) => r.status === 'waitlist')) return 'waitlist';
    return null;
  }

  protected slotText(c: ParentCatalogClass): string {
    return c.slots
      .map(
        (s) =>
          `每週${WEEKDAY[s.weekday]} ${s.startTime}–${s.endTime}${effectiveFromSuffix(s.effectiveFrom)}`,
      )
      .join('、');
  }

  protected metaText(c: ParentCatalogClass): string {
    return [this.slotText(c), ...c.teacherNames].filter(Boolean).join(' · ');
  }

  protected feeText(c: ParentCatalogClass): string | null {
    return c.fee ? `${c.fee.amount.toLocaleString('zh-TW')} 元／${feeUnit(c.fee)}` : null;
  }

  protected seatText(c: ParentCatalogClass): string {
    if (c.remainingSeats > 0) return `剩 ${c.remainingSeats} 位`;
    return this.applied(c) === 'waitlist' ? '已登記候補' : '已額滿 · 可登記候補';
  }

  // ── 對話框 ──
  protected show(c: ParentCatalogClass): void {
    this.open.set(c);
    this.step.set('detail');
    queueMicrotask(() => this.dialog()?.nativeElement.showModal());
  }

  protected close(): void {
    leaveOverlay(this.dialog()?.nativeElement);
  }

  protected onClosed(): void {
    this.open.set(null);
  }

  /** 「加選此課程」／「登記候補」：班有啟用中的預設範本（月繳或期繳）就預選那個，家長可以改 */
  protected toApply(c: ParentCatalogClass): void {
    const m = c.fee?.billingMode;
    this.mode.set(m === 'monthly' || m === 'period' ? m : null);
    this.start.set('');
    this.note.set('');
    this.sendError.set(null);
    this.step.set('apply');
  }

  protected submit(): void {
    const c = this.open();
    const kid = this.kid();
    if (!c || !kid || this.sending() || this.missing().length || this.startError()) return;
    const waitlist = this.isFull(c);
    this.sending.set(true);
    this.sendError.set(null);
    this.api
      .createEnrollmentRequest({
        studentId: kid.id,
        classId: c.classId,
        preferredStartDate: waitlist ? undefined : this.start(),
        note: this.note().trim() || undefined,
        billingMode: waitlist ? undefined : (this.mode() ?? undefined),
      })
      // finalize：成功、失敗都解除「送出中」（kb/wiki/lessons/submit-busy-flag-finalize.md）
      .pipe(finalize(() => this.sending.set(false)))
      .subscribe({
        next: (res) => {
          this.wasWaitlist.set(res.status === 'waitlist');
          this.step.set('done');
          this.loadRequests();
        },
        // 錯誤留在表單、填的不清
        error: (err) => this.sendError.set(err?.error?.error ?? '送出失敗，請檢查網路後再試'),
      });
  }

  protected modeLabel(m: Mode | null): string {
    return m === 'monthly' ? '月繳' : m === 'period' ? '期繳' : '跟補習班確認';
  }

  private loadRequests(): void {
    this.api.enrollmentRequests().subscribe({ next: (res) => this.requests.set(res.data) });
  }
}
