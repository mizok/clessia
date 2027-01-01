import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { CARD_BLOCKED_TEXT } from '@core/checkin-cards.service';
import type { Student } from '@core/students.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

export interface PrintCardsDialogData {
  /** 符合篩選的全部學生（分頁抓齊）。對話框一開就叫，抓的過程中就能按取消 */
  load: () => Promise<readonly Student[]>;
  /** 有 `manage_students`：沒卡的發新卡；沒有就略過沒卡的、照印有卡的 */
  canIssue: boolean;
}

/** 超過這個張數提醒先縮小篩選（計畫席 12-01：一次印幾百張多半是篩選沒套好） */
const LARGE_BATCH = 200;

/**
 * 發到班卡（#2621 C-10）：範圍是「符合篩選的全部」，不是目前這一頁。
 * 名單要分頁抓齊才知道幾位新卡，所以先開框、邊抓邊顯示「正在整理名單…」；
 * 主鈕回傳要印的學生，頁面在**同一個 tick** 開列印視窗（不被擋彈窗）。
 */
@Component({
  selector: 'app-print-cards-dialog',
  imports: [DialogFrameComponent],
  templateUrl: './print-cards-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PrintCardsDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  private readonly data =
    inject<DynamicDialogConfig<PrintCardsDialogData>>(DynamicDialogConfig).data!;

  protected readonly students = signal<readonly Student[] | null>(null);
  protected readonly failed = signal(false);

  /** 要卡的人：不用到班卡的（#3241）先拿掉，下面的計數與張數都從這裡算 */
  private readonly eligible = computed(() =>
    (this.students() ?? []).filter((s) => !s.cardBlockedReason),
  );

  /** 要印的：能發卡就全部；不能就只印有卡的 */
  protected readonly printable = computed(() => {
    const all = this.eligible();
    return this.data.canIssue ? all : all.filter((s) => s.hasActiveCard !== false);
  });

  protected readonly message = computed(() => {
    const all = this.students();
    if (all === null) return '';
    if (all.length === 0) return '符合篩選的學生是 0 位，沒有卡可以印。';
    const eligible = this.eligible();
    const lacking = eligible.filter((s) => s.hasActiveCard === false).length;
    const n = eligible.length;
    const scope = `符合篩選的 ${all.length} 位`;
    let text: string;
    if (n === 0) {
      text = `${scope}都不用發卡。`;
    } else if (!this.data.canIssue) {
      text =
        `${scope}，會印 ${n - lacking} 位的到班卡。` +
        (lacking > 0
          ? `\n有 ${lacking} 位學生還沒有到班卡，這次先不印。第一次發卡，請找有高級權限的人來印。`
          : '');
    } else if (lacking === 0) {
      text = n === all.length ? `${scope}，都重印原本那張。` : `${scope}：${n} 位重印原本那張。`;
    } else {
      text =
        `${scope}：${lacking} 位發新卡` +
        (n - lacking > 0 ? `、${n - lacking} 位重印原本那張。` : '。');
    }
    for (const reason of new Set(all.flatMap((s) => s.cardBlockedReason ?? []))) {
      const skipped = all.filter((s) => s.cardBlockedReason === reason).length;
      text += `\n略過 ${skipped} 位：${CARD_BLOCKED_TEXT[reason]}。`;
    }
    const count = this.printable().length;
    if (count > LARGE_BATCH) text += `\n會印 ${count} 張，建議先用篩選縮小。`;
    return text;
  });

  protected readonly acceptLabel = computed(() => {
    const count = this.printable().length;
    const issuing = this.data.canIssue && this.eligible().some((s) => s.hasActiveCard === false);
    return `${issuing ? '發卡並列印' : '列印'}（${count} 張）`;
  });

  constructor() {
    this.fetch();
  }

  protected fetch(): void {
    this.failed.set(false);
    this.students.set(null);
    this.data.load().then(
      (list) => this.students.set(list),
      () => this.failed.set(true),
    );
  }

  protected accept(): void {
    if (this.printable().length === 0) return;
    this.ref.close(this.printable());
  }

  protected dismiss(): void {
    this.ref.close();
  }
}
