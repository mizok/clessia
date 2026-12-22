import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  effect,
  input,
  output,
  viewChild,
} from '@angular/core';
import { BackdropCloseDirective } from '../../../../../../shared/directives/backdrop-close.directive';
import { BATCH_ACTIONS, type BatchMode } from '../session-batch/session-batch.component';
import { leaveOverlay, cancelLeave } from '@shared/utils/overlay-enter.util';

/**
 * 批次處理「要做什麼」面板（12-05 擁有者：勾課在課表上，這裡只選動作）。
 * 手機從底部升起、桌機右側抽屜，原生 `<dialog>`。選了動作就進該動作既有的表單。
 * 收起（✕、Esc、點外面）不會離開批次模式；離開只有底部列的「取消」。
 */
@Component({
  selector: 'app-schedule-batch-sheet',
  imports: [BackdropCloseDirective],
  templateUrl: './schedule-batch-sheet.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ScheduleBatchSheetComponent {
  readonly open = input(false);
  readonly selectedCount = input(0);

  readonly chooseAction = output<BatchMode>();
  readonly closed = output<void>();

  protected readonly actions = BATCH_ACTIONS;

  private readonly dialog = viewChild.required<ElementRef<HTMLDialogElement>>('dialog');

  constructor() {
    effect(() => {
      const d = this.dialog().nativeElement;
      if (this.open()) cancelLeave(d);
      if (this.open() && !d.open) d.showModal();
      if (!this.open() && d.open) leaveOverlay(d);
    });
  }

  protected collapse(): void {
    leaveOverlay(this.dialog().nativeElement);
  }
}
