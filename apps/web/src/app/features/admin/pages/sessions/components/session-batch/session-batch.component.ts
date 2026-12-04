import { Component, computed, input, output } from '@angular/core';

export type BatchMode = 'assign' | 'time' | 'cancel' | 'uncancel' | 'move' | 'sub';

/** 批次處理能做的事（＝既有批次 API 全部）。`statuses`／`assignment`：這件事只算哪些課 */
export interface BatchAction {
  readonly mode: BatchMode;
  readonly label: string;
  readonly hint: string;
  readonly statuses: readonly string[];
  readonly assignment?: 'assigned' | 'unassigned';
}

// 停課排最後（#2651 N-4：最重的動作不是視覺預設）
export const BATCH_ACTIONS: readonly BatchAction[] = [
  {
    mode: 'time',
    label: '改時間（同一天）',
    hint: '日期不動，換上課時間',
    statuses: ['scheduled'],
  },
  { mode: 'move', label: '改到別天', hint: '整批挪到同一週的另一天', statuses: ['scheduled'] },
  {
    mode: 'sub',
    label: '換老師（代課）',
    hint: '已經有老師的課換人上',
    statuses: ['scheduled'],
    assignment: 'assigned',
  },
  {
    mode: 'assign',
    label: '指派老師',
    hint: '還沒有老師的課',
    statuses: ['scheduled'],
    assignment: 'unassigned',
  },
  { mode: 'uncancel', label: '恢復上課', hint: '已經停課的課恢復', statuses: ['cancelled'] },
  { mode: 'cancel', label: '停課', hint: '會留停課紀錄', statuses: ['scheduled'] },
];

export function batchAction(mode: BatchMode): BatchAction {
  return BATCH_ACTIONS.find((a) => a.mode === mode)!;
}

/**
 * 批次處理的底部固定列（12-04 擁有者重做）：在批次模式、面板收起時浮出，桌機手機都有。
 * 動作在面板裡選，這條只負責「回到清單／下一步／取消」。
 */
@Component({
  selector: 'app-session-batch',
  templateUrl: './session-batch.component.html',
})
export class SessionBatchComponent {
  /** 在批次模式（且面板收起）才畫 */
  readonly active = input(false);
  readonly action = input<BatchMode | null>(null);
  readonly selectedCount = input(0);

  readonly openSheet = output<void>();
  readonly next = output<void>();
  readonly exitBatch = output<void>();

  protected readonly actionLabel = computed(() => {
    const a = this.action();
    return a ? batchAction(a).label : null;
  });
}
