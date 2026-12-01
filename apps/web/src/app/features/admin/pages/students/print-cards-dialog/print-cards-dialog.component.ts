import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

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

  /** 要印的：能發卡就全部；不能就只印有卡的 */
  protected readonly printable = computed(() => {
    const all = this.students() ?? [];
    return this.data.canIssue ? all : all.filter((s) => s.hasActiveCard !== false);
  });

  protected readonly message = computed(() => {
    const all = this.students();
    if (all === null) return '';
    if (all.length === 0) return '符合篩選的學生是 0 位，沒有卡可以印。';
    const lacking = all.filter((s) => s.hasActiveCard === false).length;
    const n = all.length;
    let text: string;
    if (!this.data.canIssue) {
      text =
        `符合篩選的 ${n} 位，會印 ${n - lacking} 位的到班卡。` +
        (lacking > 0
          ? `\n略過 ${lacking} 位還沒有到班卡的學生：第一次發卡要有「學生管理」權限的人來印。`
          : '');
    } else if (lacking === 0) {
      text = `符合篩選的 ${n} 位，都重印原本那張。`;
    } else {
      text =
        `符合篩選的 ${n} 位：${lacking} 位發新卡` +
        (n - lacking > 0 ? `、${n - lacking} 位重印原本那張。` : '。');
    }
    const count = this.printable().length;
    if (count > LARGE_BATCH) text += `\n會印 ${count} 張，建議先用篩選縮小。`;
    return text;
  });

  protected readonly acceptLabel = computed(() => {
    const count = this.printable().length;
    const issuing =
      this.data.canIssue && (this.students() ?? []).some((s) => s.hasActiveCard === false);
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
