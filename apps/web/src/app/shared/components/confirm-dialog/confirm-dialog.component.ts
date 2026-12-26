import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TextareaModule } from 'primeng/textarea';
import { DynamicDialogRef, DynamicDialogConfig } from 'primeng/dynamicdialog';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

/** 確認前多問一題，第一個選項是預設；`required` 不給預設，沒選不能按主鈕 */
export interface ConfirmDialogChoice {
  label: string;
  required?: boolean;
  options: readonly { value: string; label: string; hint: string }[];
}

export interface ConfirmDialogData {
  message: string;
  acceptLabel?: string;
  rejectLabel?: string;
  /** false：只留主鈕（學校「它已經停用了」只是告知，沒有第二個選擇） */
  rejectVisible?: boolean;
  /** 不再影響顏色：A6 的確認主鈕一律是 cta（#2290）。留著讓既有呼叫端不用改 */
  acceptSeverity?: 'danger' | 'warn' | 'success' | 'secondary';
  requireNotes?: boolean;
  notesPlaceholder?: string;
  /** 有給就多一題單選；主鈕改回 `{ notes?, choice }` */
  choice?: ConfirmDialogChoice;
}

@Component({
  selector: 'app-confirm-dialog',
  standalone: true,
  imports: [DialogFrameComponent, FormsModule, TextareaModule],
  templateUrl: './confirm-dialog.component.html',
})
export class ConfirmDialogComponent {
  private readonly ref = inject(DynamicDialogRef);
  protected readonly config = inject(DynamicDialogConfig<ConfirmDialogData>);

  protected get data(): ConfirmDialogData {
    return this.config.data;
  }

  protected notes = '';
  protected readonly choice = signal(
    this.data.choice?.required ? undefined : this.data.choice?.options[0]?.value,
  );
  protected readonly choiceHint = computed(() =>
    this.choice() === undefined
      ? '請先選一個'
      : this.data.choice?.options.find((o) => o.value === this.choice())?.hint,
  );

  protected get canAccept(): boolean {
    if (this.data.choice && this.choice() === undefined) return false;
    if (this.data.requireNotes) return this.notes.trim().length > 0;
    return true;
  }

  protected accept(): void {
    if (!this.canAccept) return;
    const notes = this.data.requireNotes ? { notes: this.notes.trim() } : null;
    const choice = this.data.choice ? { choice: this.choice() } : null;
    this.ref.close(notes || choice ? { ...notes, ...choice } : true);
  }

  /** 按次要鈕回 false；✕／Esc 回 undefined —— 次要鈕是第二個動作時（請假「完全刪除」）分得出來 */
  protected reject(): void {
    this.ref.close(false);
  }

  protected dismiss(): void {
    this.ref.close();
  }
}
