import {
  Component,
  computed,
  linkedSignal,
  inject,
  input,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { ActivatedRoute } from '@angular/router';
import { MessageService } from 'primeng/api';
import { filter, finalize, switchMap } from 'rxjs';
import { format, parseISO } from 'date-fns';

import { RouteObj } from '@core/smart-enums/routes-catalog';
import { HeightFollowDirective } from '@shared/directives/height-follow.directive';
import { ChildScopeService } from '@core/child-scope.service';
import { GRADE_LEVEL_LABELS, type GradeLevel } from '@core/students.service';
import {
  ParentApplicationsService,
  type ParentCatalogClass,
  type ParentTrialRequest,
  type TrialRequestStatus,
} from '@core/parent-applications.service';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SystemClockService, taipeiDateString } from '@core/system-clock.service';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import {
  REQUEST_TAG_CLASS,
  RequestRowComponent,
  type RequestMetaPart,
  type RequestTagTone,
} from '../../shared/request-row/request-row.component';
import { dateRange, effectiveFromSuffix, mergeSlots } from '@shared/utils/schedule-effective.util';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { BackdropCloseDirective } from '../../../../shared/directives/backdrop-close.directive';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { leaveOverlay } from '@shared/utils/overlay-enter.util';
import { SelectedIndicatorDirective } from '@shared/directives/selected-indicator.directive';

/**
 * 家長端試聽申請（#1727 ④，A6 p-trial，設計稿 kb/wiki/specs/parent/applications.md）。
 *
 * - 兩分頁「新增申請／申請紀錄」（`#records`），表單裡選孩子、紀錄混列所有孩子（同報名頁）
 * - **一班一列、送 `classIds`**（擁有者 12-08：試聽選班不選課程，回到 A6 稿）。只列開放試聽的班；
 *   同一門課只能勾一班（勾另一班就換過去，API 也會回 SAME_COURSE）
 * - 孩子已在上的課不出現；同門課已有待處理／已安排的試聽列出但不能選
 * - 額滿也可以申請試聽（Q4 待使用者，未回覆前不擋）
 * - 沒有取消鈕（A6）：待處理、已安排的詳情放分校電話＋複製（#1750 的 `campusPhone`）
 */

type Tab = 'new' | 'records';

const STATUS: Record<TrialRequestStatus, [string, RequestTagTone]> = {
  pending: ['待處理', 'quiet'],
  scheduled: ['已安排', 'line'],
  completed: ['已完成', 'ok'],
  cancelled: ['已取消', 'off'],
};

const WEEKDAY = ['', '一', '二', '三', '四', '五', '六', '日'];
const DAY = ['日', '一', '二', '三', '四', '五', '六'];

interface ClassOption {
  classId: string;
  courseId: string;
  name: string;
  subject: string;
  recommended: boolean;
  /** 「週二 18:00–20:00、週五 18:00–20:00（11/1 起）」：同時間的段合併 */
  slots: string;
  /** 上課期間、分校、老師 */
  meta: string;
}

type TrialSessionView = ParentTrialRequest['sessions'][number];
/** 試聽的堂裡沒被取消的（已排序） */
const live = (r: ParentTrialRequest): TrialSessionView[] => r.sessions.filter((x) => !x.cancelled);

@Component({
  selector: 'app-trial',
  standalone: true,
  imports: [
    SelectedIndicatorDirective,
    EmptyStateComponent,
    BackdropCloseDirective,
    DialogFrameComponent,
    PageOpenComponent,
    ChildScopeGateComponent,
    RequestRowComponent,
    HeightFollowDirective,
  ],
  templateUrl: './trial.component.html',
})
export class TrialComponent {
  readonly page = input.required<RouteObj>();

  private readonly api = inject(ParentApplicationsService);
  private readonly childScope = inject(ChildScopeService);
  private readonly clock = inject(SystemClockService);
  private readonly messages = inject(MessageService);

  protected readonly tab = signal<Tab>(
    inject(ActivatedRoute).snapshot.fragment === 'records' ? 'records' : 'new',
  );
  protected readonly kids = this.childScope.children;
  protected readonly kidsPending = computed(() => this.childScope.status() === 'unloaded');

  // ── 新增申請 ──
  // linkedSignal：直接打開這頁時孩子名單還沒載完，activeChildId 晚到 —— 跟著它走，家長自己選了才固定
  protected readonly sid = linkedSignal<string>(() => this.childScope.activeChildId() ?? '');
  protected readonly picked = signal<string[]>([]);
  protected readonly slot = signal('');
  protected readonly note = signal('');
  protected readonly classes = signal<ParentCatalogClass[]>([]);
  /** 目錄第一次回來（或失敗）之前 true；換孩子不回到 true（#2441） */
  protected readonly catalogPending = signal(true);
  protected readonly sending = signal(false);
  protected readonly sendError = signal<string | null>(null);

  // ── 申請紀錄 ──
  protected readonly requests = signal<ParentTrialRequest[]>([]);
  protected readonly detail = signal<ParentTrialRequest | null>(null);
  private readonly detailDialog = viewChild<ElementRef<HTMLDialogElement>>('detailDialog');

  protected readonly status = STATUS;
  protected readonly tagClass = REQUEST_TAG_CLASS;

  /** 排好、下一堂還沒過的試聽，下一堂最早的在前（試聽的堂，12-07 提案第二段） */
  private readonly upcoming = computed(() => {
    const today = this.clock.todayTaipei();
    return this.requests()
      .filter((r) => r.status === 'scheduled')
      .map((r) => ({ r, next: live(r).find((x) => x.date >= today) }))
      .filter((x): x is { r: ParentTrialRequest; next: TrialSessionView } => !!x.next)
      .sort((a, b) =>
        (a.next.date + a.next.startTime).localeCompare(b.next.date + b.next.startTime),
      );
  });

  protected readonly headline = computed(() => {
    const [first, ...more] = this.upcoming();
    const wait = this.requests().filter((r) => r.status === 'pending').length;
    if (first) {
      const { r: next, next: session } = first;
      const sub = more.length
        ? `另外還有 ${more.length} 筆試聽已排好${wait ? `、${wait} 筆在等安排` : ''}。`
        : wait
          ? `另外 ${wait} 筆在等補習班安排。`
          : '';
      return {
        first: `${next.studentName ?? ''} ${this.mdw(session.date)}`,
        second: `去試聽${next.courseName ?? ''}。`,
        sub,
      };
    }
    if (wait) return { first: `${wait} 筆試聽在等補習班安排。`, second: null, sub: '' };
    return { first: '想讓孩子先上一堂看看？', second: null, sub: '' };
  });

  protected readonly sorted = computed(() =>
    [...this.requests()].sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? '')),
  );

  /** 開放試聽的班一班一列；孩子已在上的課整門不出現（A6） */
  private readonly options = computed<ClassOption[]>(() => {
    const list = this.classes().filter((c) => c.courseId);
    const enrolled = new Set(list.filter((c) => c.enrolled).map((c) => c.courseId));
    const campuses = new Set(list.map((c) => c.campusName));
    return list
      .filter((c) => c.trialOpen && !enrolled.has(c.courseId))
      .map((c) => {
        const dates = dateRange(c.startDate, c.endDate);
        return {
          classId: c.classId,
          courseId: c.courseId!,
          name: c.className,
          subject: c.subject ?? c.courseName ?? '其他',
          recommended: c.isRecommended,
          slots: mergeSlots(c.slots)
            .map(
              (s) =>
                `週${WEEKDAY[s.weekday]} ${s.startTime}–${s.endTime}${effectiveFromSuffix(s.effectiveFrom)}`,
            )
            .join('、'),
          meta: [
            dates && `上課期間 ${dates}`,
            campuses.size > 1 ? c.campusName : '',
            ...c.teacherNames.map((t) => `${t} 老師`),
          ]
            .filter(Boolean)
            .join(' · '),
        };
      });
  });

  /** 推薦的一組放最前，其餘依科目（A6） */
  protected readonly groups = computed(() => {
    const all = this.options();
    const rest = all.filter((c) => !c.recommended);
    const groups = [...new Set(rest.map((c) => c.subject))].map((subject) => ({
      title: subject,
      items: rest.filter((c) => c.subject === subject),
    }));
    const rec = all.filter((c) => c.recommended);
    return rec.length ? [{ title: '推薦加選', items: rec }, ...groups] : groups;
  });

  protected readonly missing = computed(() =>
    [!this.sid() && '孩子', !this.picked().length && '想試聽的班'].filter((m): m is string => !!m),
  );

  constructor() {
    this.childScope.load();
    this.loadRequests();
    // switchMap：快速換孩子時丟掉前一個孩子還沒回來的目錄
    toObservable(this.sid)
      .pipe(
        filter(Boolean),
        switchMap((sid) => this.api.catalog(sid)),
        takeUntilDestroyed(),
      )
      .subscribe({
        next: (res) => {
          this.classes.set(res.data);
          this.catalogPending.set(false);
        },
        error: () => this.catalogPending.set(false),
      });
  }

  protected gradeLabel(grade: string | null): string {
    return GRADE_LEVEL_LABELS[grade as GradeLevel] ?? grade ?? '';
  }

  protected setTab(tab: Tab): void {
    this.tab.set(tab);
    history.replaceState(null, '', tab === 'records' ? '#records' : location.pathname);
  }

  protected pickKid(id: string): void {
    this.sid.set(id);
    this.picked.set([]);
  }

  /** 同門課已有進行中的試聽 → 不能選（API 也會回 DUPLICATE_REQUEST） */
  protected busy(c: ClassOption): string | null {
    const open = this.requests().find(
      (r) =>
        r.studentId === this.sid() &&
        r.courseId === c.courseId &&
        (r.status === 'pending' || r.status === 'scheduled'),
    );
    if (!open) return null;
    return open.status === 'scheduled' ? '已安排試聽' : '試聽申請處理中';
  }

  /** 同一門課只能一班：勾另一班就把同課的那班換掉 */
  protected toggleClass(c: ClassOption, on: boolean): void {
    const sameCourse = new Set(
      this.options()
        .filter((o) => o.courseId === c.courseId)
        .map((o) => o.classId),
    );
    this.picked.update((ids) => [
      ...ids.filter((id) => !sameCourse.has(id)),
      ...(on ? [c.classId] : []),
    ]);
  }

  protected submit(): void {
    if (this.sending() || this.missing().length) return;
    const kid = this.kids().find((k) => k.id === this.sid());
    const n = this.picked().length;
    const preferredTimes = this.slot().trim();
    this.sending.set(true);
    this.sendError.set(null);
    this.api
      .createTrialRequests({
        studentId: this.sid(),
        classIds: this.picked(),
        preferredTimes: preferredTimes || undefined,
        note: this.note().trim() || undefined,
      })
      // finalize：成功、失敗都解除「送出中」（kb/wiki/lessons/submit-busy-flag-finalize.md）
      .pipe(finalize(() => this.sending.set(false)))
      .subscribe({
        next: () => {
          this.messages.add({
            severity: 'success',
            summary: `已送出 ${kid?.name ?? ''} 的試聽申請（${n} 班），補習班會打電話跟你約時間`,
          });
          this.picked.set([]);
          this.slot.set('');
          this.note.set('');
          this.loadRequests();
          this.setTab('records');
        },
        // 錯誤留在表單、填的不清
        error: (err) => this.sendError.set(err?.error?.error ?? '送出失敗，請檢查網路後再試'),
      });
  }

  // ── 紀錄與詳情 ──
  /** 排好的試聽：第一堂的日期時間加粗、幾堂（A6 `.rq__m b`） */
  protected meta(r: ParentTrialRequest): RequestMetaPart[] {
    const sessions = live(r);
    const when: RequestMetaPart | null =
      r.status === 'scheduled' && sessions[0]
        ? {
            text: [
              this.mdw(sessions[0].date),
              sessions[0].startTime,
              sessions.length > 1 ? `試聽 ${sessions.length} 堂` : '試聽',
            ].join(' '),
            strong: true,
          }
        : null;
    return [{ text: r.studentName ?? '' }, when, { text: `${this.md(r.createdAt)} 送出` }].filter(
      (p): p is RequestMetaPart => !!p && !!p.text,
    );
  }

  /** 每堂一行：`10/21（三） 18:30–20:00`；之後被取消的堂標「已取消」 */
  protected arrangement(r: ParentTrialRequest): string[] {
    return r.sessions.map(
      (x) => `${this.mdw(x.date)} ${x.startTime}–${x.endTime}${x.cancelled ? '（已取消）' : ''}`,
    );
  }

  protected openDetail(r: ParentTrialRequest): void {
    this.detail.set(r);
    queueMicrotask(() => this.detailDialog()?.nativeElement.showModal());
  }

  protected closeDetail(): void {
    leaveOverlay(this.detailDialog()?.nativeElement);
  }

  protected isOpen(r: ParentTrialRequest): boolean {
    return r.status === 'pending' || r.status === 'scheduled';
  }

  protected copyPhone(phone: string): void {
    navigator.clipboard?.writeText(phone).then(
      () => this.messages.add({ severity: 'success', summary: `已複製電話 ${phone}` }),
      () => this.messages.add({ severity: 'error', summary: '複製失敗，請手動抄下電話' }),
    );
  }

  protected steps(r: ParentTrialRequest): Array<{ text: string; done: boolean; at?: string }> {
    const sent = { text: '送出申請', done: true, at: this.md(r.createdAt) };
    const set = { text: '補習班安排好試聽時間', done: true };
    const todo = (text: string) => ({ text, done: false });
    switch (r.status) {
      case 'pending':
        return [sent, todo('補習班安排試聽時間（會打電話跟你確認）'), todo('試聽')];
      case 'scheduled': {
        const last = live(r).at(-1);
        return [sent, set, todo(last ? `${this.md(last.date)} 試聽結束` : '試聽')];
      }
      case 'completed':
        return [
          sent,
          set,
          { text: '試聽完成', done: true, at: this.md(live(r).at(-1)?.date ?? null) || undefined },
        ];
      case 'cancelled':
        return [sent, { text: '已取消', done: true }];
    }
  }

  /** 日期或時間戳都收；時間戳先換成台灣日期（R34，#3371） */
  protected md(iso: string | null): string {
    if (!iso) return '';
    const day = iso.length > 10 ? taipeiDateString(Date.parse(iso)) : iso;
    return format(parseISO(day), 'M/d');
  }

  /** `10/21（三）` */
  protected mdw(iso: string | null): string {
    return iso ? `${this.md(iso)}（${DAY[parseISO(iso).getDay()]}）` : '';
  }

  private loadRequests(): void {
    this.api.trialRequests().subscribe({ next: (res) => this.requests.set(res.data) });
  }
}
