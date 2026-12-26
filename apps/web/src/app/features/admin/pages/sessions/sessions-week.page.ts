import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { DatePipe } from '@angular/common';
import { RouterLink, type Params } from '@angular/router';
import { addDays, format, isSameDay, isValid, parseISO, startOfDay, startOfWeek } from 'date-fns';
import { DialogService } from 'primeng/dynamicdialog';

import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { LiveRefreshControlsComponent } from '@shared/components/live-refresh-controls/live-refresh-controls.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import {
  StepMotionDirective,
  stepMotion,
  type StepMotion,
} from '@shared/directives/step-motion.directive';

import { ScheduleBoard, WIDE_QUERY, type ScheduleLoadPlan } from './schedule-board';
import { summarizeWeek } from './schedule-day.util';
import { ScheduleListComponent } from './components/schedule-list/schedule-list.component';
import { SessionBatchComponent } from './components/session-batch/session-batch.component';
import { ScheduleBatchSheetComponent } from './components/schedule-batch-sheet/schedule-batch-sheet.component';
import { SessionFiltersComponent } from './components/session-filters/session-filters.component';
import {
  ScheduleChangesTickerComponent,
  type TickerSessionPick,
} from './components/schedule-changes-ticker/schedule-changes-ticker.component';
import { ScheduleChangesDrawerComponent } from './components/schedule-changes-drawer/schedule-changes-drawer.component';
import { CampusScopeLineComponent } from '@shared/components/campus-scope-line/campus-scope-line.component';

const SCHEDULE = RoutesCatalog.ADMIN_SESSIONS.absolutePath;
const iso = (d: Date) => format(d, 'yyyy-MM-dd');
const mondayOf = (d: Date) => startOfWeek(d, { weekStartsOn: 1 });

/**
 * 週總覽（`/admin/sessions/week?from=YYYY-MM-DD`，12-05 擁有者）：原本課表頁的「週」檢視獨立成頁。
 * 七欄每天一欄（內容同原本桌機週視圖），欄頭「看這天 →」帶著篩選進課表那天。**桌機限定**：手機開到這裡導回課表。
 * 篩選、⋯、批次處理與課表共用 `ScheduleBoard`；篩選在兩頁之間靠網址 query 帶著走。
 */
@Component({
  selector: 'app-sessions-week',
  standalone: true,
  imports: [
    CampusScopeLineComponent,
    DatePipe,
    RouterLink,
    PageOpenComponent,
    LiveRefreshControlsComponent,
    LoadFailedComponent,
    SkeletonComponent,
    PopupMenuComponent,
    StepMotionDirective,
    ScheduleListComponent,
    SessionBatchComponent,
    ScheduleBatchSheetComponent,
    SessionFiltersComponent,
    ScheduleChangesTickerComponent,
    ScheduleChangesDrawerComponent,
  ],
  providers: [DialogService],
  templateUrl: './sessions-week.page.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionsWeekPage extends ScheduleBoard {
  readonly page = input.required<RouteObj>();

  protected readonly schedulePath = SCHEDULE;

  /** 畫面上的那週（週一）：跟 `sessions` 同一刻換（資料回來才動） */
  protected readonly monday = signal(mondayOf(this.taipeiNow()));
  /** 使用者要看的那週：請求回來才併進 `monday` */
  private pendingMonday = this.monday();

  protected readonly days = computed(() => {
    const monday = this.monday();
    const dates = Array.from({ length: 7 }, (_, i) => iso(addDays(monday, i)));
    return summarizeWeek(dates, this.displayedSessions()).map((d) => ({
      ...d,
      day: parseISO(d.date),
    }));
  });
  protected readonly isThisWeek = computed(() => isSameDay(this.monday(), mondayOf(this.now())));
  /** `12/7–12/13` */
  protected readonly rangeLabel = computed(
    () => `${format(this.monday(), 'M/d')}–${format(addDays(this.monday(), 6), 'M/d')}`,
  );

  /** 色面兩行（A6：「…堂課，」換行「…堂有異動。」） */
  protected readonly headlineLines = computed<[string, string | null]>(() => {
    const days = this.days();
    const name = `${this.rangeLabel()} 這週`;
    const live = days.reduce((n, d) => n + d.sessions.length - d.cancelled, 0);
    const changed = days.reduce((n, d) => n + d.changed, 0);
    if (live === 0)
      return [days.some((d) => d.cancelled) ? `${name}全部停課。` : `${name}沒有排課。`, null];
    return [`${name} ${live} 堂課，`, changed ? `${changed} 堂有異動。` : '沒有異動。'];
  });

  protected readonly pickOrder = computed(() =>
    this.days().flatMap((d) => d.groups.flatMap((g) => g.sessions.map((s) => s.id))),
  );

  /** 換週的方向淡入（同課表 #1641 項 3）：資料套上那一刻才給 */
  protected readonly contentMotion = signal<StepMotion | null>(null);

  constructor() {
    super();
    const from = this.route.snapshot.queryParams['from'];
    const date = typeof from === 'string' ? parseISO(from) : null;
    if (date && isValid(date)) {
      this.monday.set(mondayOf(date));
      this.pendingMonday = this.monday();
    }
    // 桌機限定（12-05）：手機開到這裡、或視窗縮到手機寬，導回課表當天（篩選照帶）
    const mq = globalThis.matchMedia?.(WIDE_QUERY);
    if (mq) {
      const toSchedule = () => {
        if (!mq.matches) {
          void this.router.navigate([SCHEDULE], {
            queryParams: { ...this.route.snapshot.queryParams, from: null },
            replaceUrl: true,
          });
        }
      };
      toSchedule();
      mq.addEventListener('change', toSchedule);
      inject(DestroyRef).onDestroy(() => mq.removeEventListener('change', toSchedule));
    }
  }

  protected loadPlan(): ScheduleLoadPlan {
    const target = this.pendingMonday;
    return {
      from: target,
      to: addDays(target, 6),
      onSuccess: () => {
        const current = this.monday().getTime();
        if (target.getTime() !== current) {
          this.contentMotion.set(stepMotion(target.getTime() > current ? 'forward' : 'back'));
        }
        this.monday.set(target);
      },
      onError: () => (this.pendingMonday = this.monday()),
    };
  }

  /** ‹ ›：上一週／下一週 */
  protected shiftWeek(weeks: 1 | -1): void {
    this.goToWeek(addDays(this.pendingMonday, weeks * 7));
  }

  /** 中間「本週」 */
  protected goThisWeek(): void {
    this.goToWeek(this.taipeiNow());
  }

  private goToWeek(d: Date): void {
    this.pendingMonday = mondayOf(startOfDay(d));
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { from: iso(this.pendingMonday) },
      queryParamsHandling: 'merge',
      replaceUrl: true,
    });
    this.loadSessions();
  }

  /** 去課表看某天（帶著篩選）；`extra` 是課表認得的其他鍵（標出某堂等） */
  protected dayQuery(d: Date, extra: Params = {}): Params {
    return { ...this.filterQuery(), day: iso(d), ...extra };
  }

  /** 「← 回課表」：這週就回今天，別週回那週的週一 */
  protected readonly backQuery = computed(() =>
    this.isThisWeek() ? this.filterQuery() : this.dayQuery(this.monday()),
  );

  protected override showDay(d: Date): void {
    void this.router.navigate([SCHEDULE], { queryParams: this.dayQuery(d) });
  }

  /** 跑馬燈點單堂：一律進課表那天並標出那一堂（#2816） */
  protected onTickerSession(pick: TickerSessionPick): void {
    void this.router.navigate([SCHEDULE], {
      queryParams: { ...this.filterQuery(), focusDate: pick.date, focusSession: pick.sessionId },
    });
  }

  /** 篩選選了日期區間＝跨日的篩選結果：帶著篩選去課表的「篩選結果」 */
  protected applyFilterDateRange(from: string | null, to: string | null): void {
    if (!from) return;
    void this.router.navigate([SCHEDULE], {
      queryParams: { ...this.filterQuery(), dateFrom: from, dateTo: to ?? from },
    });
  }

  protected weekColumnLabel(d: { date: string; day: Date }): string {
    return `週${this.weekdayLabel(d.date)} ${format(d.day, 'M/d')}`;
  }
}
