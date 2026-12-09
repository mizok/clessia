import { TextSwapDirective } from '@shared/directives/text-swap.directive';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { addDays, format, parseISO } from 'date-fns';
import type { Subscription } from 'rxjs';

import { CampusContextService } from '@core/campus-context.service';
import { SessionsService, type ChangeLogEntry } from '@core/sessions.service';
import { SystemClockService } from '@core/system-clock.service';
import {
  CHANGE_TYPE_ICONS,
  CHANGE_TYPE_LABELS,
  groupChanges,
} from '@shared/components/change-log-list/change-log.util';

/** 桌機灰條上放幾則（#2621 C-06）：其餘在「全部異動」抽屜 */
const RECENT = 3;
/** 今天起幾天內的異動 */
const WINDOW_DAYS = 7;

export interface TickerSessionPick {
  readonly sessionId: string;
  /** 上課日 `yyyy-MM-dd` */
  readonly date: string;
}

export interface TickerBatchPick {
  /** 清單裡那一則的 key（有 `batchId` 用它，舊資料是合成鍵）——抽屜用它展開那一批 */
  readonly key: string;
  /** 該批第一堂的上課日，抽屜用它決定預設月份 */
  readonly date: string;
}

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/** A6 `.tk__it` 的四個欄位（when／cls／類型小標／細節）；批次沒有班名與時間 */
interface TickerItem {
  readonly key: string;
  /** 「今天 18:00」「明天」「週六 10/3 13:00」；API 沒帶開始時間就只寫日子 */
  readonly when: string;
  readonly cls: string | null;
  readonly type: string;
  readonly typeKind: 'cancel' | 'other';
  readonly icon: string;
  /** 「劉建邦 → 江承睿」「從…移來」「颱風停課」；沒有就空字串（不畫） */
  readonly detail: string;
  readonly batch: boolean;
  readonly date: string;
  readonly sessionId: string;
}

/**
 * 課表的異動條（A6，#1314 S3）：灰底一條，左「異動 · 明天起 N 則」、中間最近 3 則、右「全部異動」。
 * 單堂點了切到那天並打開它的選單；同一批的收成一則，點了開抽屜並展開。
 *
 * **不捲動**（#2621 C-06，使用者 12-01 翻掉 10-02 的跑馬燈）：行政一天開幾十次，每次都在動、
 * 一次只露半顆。手機只剩一行直通抽屜。資料只有這一條查詢（`GET /sessions/changes`，今天起 7 天，含 `batchId`）。
 */
@Component({
  selector: 'app-schedule-changes-ticker',
  imports: [TextSwapDirective],
  templateUrl: './schedule-changes-ticker.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScheduleChangesTickerComponent {
  readonly pickSession = output<TickerSessionPick>();
  readonly pickBatch = output<TickerBatchPick>();

  private readonly sessionsService = inject(SessionsService);
  private readonly campusCtx = inject(CampusContextService);
  private readonly clock = inject(SystemClockService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);

  private readonly entries = signal<ChangeLogEntry[]>([]);
  protected readonly total = signal(0);
  /**
   * 灰條寫明窗口（#2924 A2）：色面「這週 4 堂有異動」含今天與這週已過的日子，灰條只數明天起，
   * 只寫「明天起 1 則」像算錯；寫出「明天起 7 天內」兩邊各說各的範圍
   */
  protected readonly windowDays = WINDOW_DAYS;
  private inFlight: Subscription | null = null;

  /**
   * 明天起 N 則：整數加總的是「則」（批次算一則），跟畫面上看到的項目數一致。
   * **不含今天**（#2651 N-5）：今天的異動已經在色面「N 堂有異動」與甘特上；原本「今天起 8 則」
   * 跟色面「1 堂有異動」並列、都叫異動，差 8 倍像算錯。抽屜「全部異動」照舊含今天
   */
  protected readonly items = computed<TickerItem[]>(() => {
    const today = this.clock.todayTaipei();
    const tomorrow = format(addDays(parseISO(today), 1), 'yyyy-MM-dd');
    const chapters = groupChanges(this.entries(), today).filter((c) => c.date > today);
    return chapters.flatMap((chapter) =>
      chapter.items.map((item): TickerItem => {
        const first = item.rows[0];
        const batch = item.rows.length > 1;
        const d = parseISO(chapter.date);
        const day =
          chapter.date === tomorrow ? '明天' : `週${WEEKDAYS[d.getDay()]} ${format(d, 'M/d')}`;
        const time = !batch && first.sessionStartTime ? ` ${first.sessionStartTime}` : '';
        const label = CHANGE_TYPE_LABELS[first.changeType] ?? first.changeType;
        // 後端的一句話是「類型：細節」；細節是冒號之後，沒有冒號（停課）就用原因
        const colon = first.summary.indexOf('：');
        const detail = batch
          ? (first.reason ?? '')
          : colon >= 0
            ? first.summary.slice(colon + 1)
            : (first.reason ?? '');
        return {
          key: item.key,
          when: day + time,
          cls: batch ? null : first.className,
          type: batch ? `${label} ${item.rows.length} 堂` : label,
          typeKind: first.changeType === 'cancellation' ? 'cancel' : 'other',
          icon: CHANGE_TYPE_ICONS[first.changeType] ?? 'pi-circle',
          detail,
          batch,
          date: chapter.date,
          sessionId: first.sessionId,
        };
      }),
    );
  });

  protected readonly recent = computed(() => this.items().slice(0, RECENT));

  constructor() {
    // 初次載入與頂欄換分校都走這裡（effect 追 `campusCtx.id`）
    effect(() => {
      const campusId = this.campusCtx.id();
      this.load(campusId);
    });
  }

  private load(campusId: string | null): void {
    this.inFlight?.unsubscribe();
    const today = this.clock.todayTaipei();
    this.inFlight = this.sessionsService
      .listChanges({
        from: today,
        to: format(addDays(parseISO(today), WINDOW_DAYS), 'yyyy-MM-dd'),
        campusId: campusId ?? undefined,
        page: 1,
        pageSize: 100,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.entries.set(res.data);
          this.total.set(res.meta.total);
        },
        // 失敗就不顯示這一條（它是輔助訊號，不擋課表）
        error: () => {
          this.entries.set([]);
          this.total.set(0);
        },
      });
  }

  /** 「全部異動」：開 `#changes` 抽屜（純 hash，返回鍵會關掉它） */
  protected openAll(): void {
    void this.router.navigate([], { fragment: 'changes', queryParamsHandling: 'preserve' });
  }

  protected pick(item: TickerItem): void {
    if (item.batch) this.pickBatch.emit({ key: item.key, date: item.date });
    else this.pickSession.emit({ sessionId: item.sessionId, date: item.date });
  }
}
