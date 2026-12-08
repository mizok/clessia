import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { RouterLink } from '@angular/router';
import { addDays, format, parseISO } from 'date-fns';

import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import type { ChangeLogEntry, ScheduleChangeType } from '@core/sessions.service';

import {
  CHANGE_TYPE_ICONS,
  CHANGE_TYPE_LABELS,
  groupChanges,
  noticeText,
  type ChangeChapter,
} from './change-log.util';

/**
 * 寬版（桌機頁面）的版面 class。**全部是完整字面量** —— Tailwind 掃的是原始碼字串，
 * 不能用字串拼接。`compact`（窄容器，例如課表的抽屜）時整組不套：抽屜在桌機也只有
 * 480px，用 `wide:`（視窗 ≥861px）會把它排成左 208px 的兩欄而擠爆。
 */
const WIDE = {
  // A6 `.chap`：桌機上下 32；changes.html 手機覆寫成 24 0 8
  chapter: 'pb-2 wide:grid-cols-[208px_minmax(0,1fr)] wide:gap-8 wide:py-8',
  chapterHead: 'wide:sticky wide:top-sticky-chapter wide:block wide:self-start',
  // changes.html 手機覆寫 `.chap__big` 成 28px；抽屜沿用 a6.css 的 32px
  day: 'text-[28px] wide:text-[44px]',
  dayMeta: 'wide:mt-0.5',
  count: 'wide:mt-3 wide:text-xl',
  // 時間｜班名＋標籤｜說明｜原因與操作者｜看這堂（批次列最後一格是「看是哪 N 堂」）
  // 手機（changes.html）：時間一欄 48px，其餘疊在第二欄
  row: 'max-wide:grid-cols-[48px_minmax(0,1fr)] max-wide:gap-x-3 max-wide:gap-y-0.5 max-wide:[&>:nth-child(n+3)]:col-start-2 wide:grid-cols-[3rem_minmax(0,1.3fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto] wide:items-baseline',
  summary:
    'max-wide:grid-cols-[48px_minmax(0,1fr)] max-wide:gap-x-3 max-wide:gap-y-0.5 max-wide:[&>:nth-child(n+3)]:col-start-2 wide:grid-cols-[3rem_minmax(0,1.3fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto] wide:items-baseline',
  // 該堂沒有開始時間時占住時間欄，讓同章其他列對得齊
  timeGap: 'block',
} as const;
const NARROW = {
  chapter: '',
  chapterHead: '',
  day: 'text-[32px]',
  dayMeta: '',
  count: '',
  row: '',
  summary: '',
  timeGap: 'hidden',
};

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

/**
 * 課務異動清單：依上課日分章、同一次批次收成一則、批次可展開看是哪幾堂（A6）。
 *
 * **`/admin/changes`（#991）與課表的 `#changes` 抽屜共用這一份** —— 兩處講同一份紀錄，
 * 各寫一份會對同一則異動說不一樣的話。只負責畫清單：取數、篩選、分頁在呼叫端。
 */
@Component({
  selector: 'app-change-log-list',
  imports: [DatePipe, NgTemplateOutlet, RouterLink],
  templateUrl: './change-log-list.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChangeLogListComponent {
  readonly entries = input.required<readonly ChangeLogEntry[]>();
  /** 今天（台北，`yyyy-MM-dd`）：決定章的排序與「今天／明天」 */
  readonly today = input.required<string>();
  /** 窄容器（抽屜）：不用 `wide:` 的左右兩欄版面 */
  readonly compact = input(false);
  /** 要預先展開的那一批（`ChangeItem.key`）；沒有就都收著 */
  readonly expandKey = input<string | null>(null);
  /**
   * 通知沒發出去時給〔重發〕（#2759）：呼叫端有權限（manage_courses）而且接了 `retryNotice` 才開。
   * 清單只負責畫與發事件，打 API、重抓在呼叫端
   */
  readonly canRetry = input(false);
  /** 正在重發的那則（`ChangeItem.key`）：鈕寫「重發中…」並停用 */
  readonly retryingKey = input<string | null>(null);
  /** 按〔重發〕：送出那則的 key 與第一列的異動 id（一批會整批重發） */
  readonly retryNotice = output<{ key: string; changeId: string }>();

  protected readonly sessionsPath = RoutesCatalog.ADMIN_SESSIONS.absolutePath;

  protected readonly wide = computed(() => (this.compact() ? NARROW : WIDE));

  protected readonly chapters = computed<ChangeChapter[]>(() =>
    groupChanges(this.entries(), this.today()),
  );

  /**
   * `?? value` 是最後的退路，不是設計 —— 它會顯示原始英文字（`makeup`）。
   * `CHANGE_TYPE_LABELS` 綁死 `ScheduleChangeType`，漏標籤會編不過，所以正常情況走不到那個 `??`；
   * 留著是因為後端的 `changeType` 回的是 `z.string()`，執行期仍可能出現型別沒涵蓋的值。
   */
  protected typeLabel(value: ScheduleChangeType): string {
    return CHANGE_TYPE_LABELS[value] ?? value;
  }

  protected typeIcon(value: ScheduleChangeType): string {
    return CHANGE_TYPE_ICONS[value] ?? 'pi-circle';
  }

  /** 章的大字：今天／明天／M/D；沒有上課日（理論上不會有）寫「未排日期」 */
  protected dayLabel(date: string): string {
    if (!date) return '未排日期';
    if (date === this.today()) return '今天';
    if (date === format(addDays(parseISO(this.today()), 1), 'yyyy-MM-dd')) return '明天';
    return format(parseISO(date), 'M/d');
  }

  /** 章的小字：今天／明天要補上日期，其他只寫星期 */
  protected dayMeta(date: string): string {
    if (!date) return '';
    const d = parseISO(date);
    const weekday = `週${WEEKDAYS[d.getDay()]}`;
    return this.dayLabel(date).includes('/') ? weekday : `${format(d, 'M/d')} ${weekday}`;
  }

  protected noticeOf(rows: readonly ChangeLogEntry[]) {
    return noticeText(rows);
  }

  protected classCount(rows: readonly ChangeLogEntry[]): number {
    return new Set(rows.map((r) => r.className)).size;
  }
}
