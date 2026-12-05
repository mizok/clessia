import { Component, input, output } from '@angular/core';

export type BatchMode = 'assign' | 'time' | 'cancel' | 'uncancel' | 'move' | 'sub';

/** 批次處理能做的事（＝既有批次 API 全部） */
export interface BatchAction {
  readonly mode: BatchMode;
  readonly label: string;
  readonly hint: string;
}

// 停課排最後（#2651 N-4：最重的動作不是視覺預設）
export const BATCH_ACTIONS: readonly BatchAction[] = [
  { mode: 'time', label: '改時間（同一天）', hint: '日期不動，換上課時間' },
  { mode: 'move', label: '改到別天', hint: '整批挪到同一週的另一天' },
  { mode: 'sub', label: '換老師（代課）', hint: '已經有老師的課換人上' },
  { mode: 'assign', label: '指派老師', hint: '還沒有老師的課' },
  { mode: 'uncancel', label: '恢復上課', hint: '已經停課的課恢復' },
  { mode: 'cancel', label: '停課', hint: '會留停課紀錄' },
];

export function batchAction(mode: BatchMode): BatchAction {
  return BATCH_ACTIONS.find((a) => a.mode === mode)!;
}

/**
 * 批次處理的底部固定列（12-05 擁有者：勾課就在課表上）：批次模式中浮出，桌機手機都有。
 * 「已勾 N 堂」＋「全勾」（週與篩選結果才有，預設不勾）＋〔要做什麼〕＋「取消」。
 */
@Component({
  selector: 'app-session-batch',
  templateUrl: './session-batch.component.html',
})
export class SessionBatchComponent {
  /** 在批次模式（且面板收起）才畫 */
  readonly active = input(false);
  readonly selectedCount = input(0);
  /** 週與篩選結果預設不勾，給一顆「全勾」（12-05 計畫席） */
  readonly showSelectAll = input(false);
  readonly allSelected = input(false);
  /** 篩選結果模式：篩出來共幾堂（`null`＝不在篩選結果） */
  readonly filterTotal = input<number | null>(null);
  /** 清單只列了前幾堂（`null`＝全列了） */
  readonly listLimit = input<number | null>(null);

  readonly openActions = output<void>();
  readonly selectAll = output<void>();
  readonly exitBatch = output<void>();
}
