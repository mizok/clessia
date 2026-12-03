import {
  Component,
  ElementRef,
  afterNextRender,
  computed,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';

import type { WorkbenchExpectedStudent } from '@core/workbench.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

/** 對話框裡的一列：還沒刷（`arrivedAt` null）或這一輪剛刷過（帶時間與可撤回的 id） */
export interface DeskRow {
  readonly student: WorkbenchExpectedStudent;
  readonly arrivedAt: string | null;
  readonly checkinId: string | null;
}

/**
 * 櫃台代刷到班（#2314；重做 D7）：搜尋框＋今天還沒到的人一列一顆「櫃台代刷到班」，依第一堂分組。
 * 刷完那一列寫「HH:mm 到班」、原位置換成「取消」（**回應前不可按**——連點第二下不會打到取消），對話框不關，
 * 下一位接著刷。寫入、撤回、狀態都在儀表板（跟看板列同一支 `checkIn`／取消到班同一支 DELETE）。
 * 一列一鈕不是表單送出，所以沒有 `<form>`。
 */
@Component({
  selector: 'app-checkin-desk',
  imports: [DialogFrameComponent],
  templateUrl: './checkin-desk.component.html',
  host: { class: 'block' },
})
export class CheckinDeskComponent {
  readonly rows = input.required<readonly DeskRow[]>();
  /** 正在寫入（或撤回）的學生 id；那一列的鈕鎖住 */
  readonly pendingId = input<string | null>(null);
  /** 列上紅字：學生 id → 訊息 */
  readonly errors = input<Readonly<Record<string, string>>>({});

  readonly checkIn = output<WorkbenchExpectedStudent>();
  readonly undo = output<DeskRow>();
  readonly closed = output<void>();

  protected readonly query = signal('');
  private readonly search = viewChild<ElementRef<HTMLInputElement>>('search');

  constructor() {
    // 打開就能打字找人（F1）；不用 autofocus 屬性（lint 規則）
    afterNextRender(() => this.search()?.nativeElement.focus());
  }

  protected readonly groups = computed(() => {
    const term = this.query().trim();
    const hit = this.rows().filter((r) => !term || r.student.studentName.includes(term));
    const byTime = new Map<string, DeskRow[]>();
    for (const row of hit) {
      const key = row.student.firstSession?.startTime ?? '';
      byTime.set(key, [...(byTime.get(key) ?? []), row]);
    }
    return [...byTime.entries()]
      .sort(([a], [b]) => (a || '99:99').localeCompare(b || '99:99'))
      .map(([time, rows]) => ({ time, rows }));
  });
}
