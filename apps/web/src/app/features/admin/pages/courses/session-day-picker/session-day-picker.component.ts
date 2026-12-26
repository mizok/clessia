import { Component, input, model } from '@angular/core';

/** 勾選清單的一列：一天一列 */
export interface SessionPickDay {
  readonly date: string;
  readonly label: string;
  /** 預設沒勾的原因：「原本沒有課」 */
  readonly hint?: string | null;
  /** 學校行事曆副標（`marksOn`） */
  readonly marks: readonly string[];
}

/**
 * 要排課的日子：取消勾選就排除那一天，上方帶學校行事曆摘要（A6 class.html `.prev`）。
 * 「產生課堂」與「從某天起改時段」共用（#3482）。
 */
@Component({
  selector: 'app-session-day-picker',
  standalone: true,
  templateUrl: './session-day-picker.component.html',
})
export class SessionDayPickerComponent {
  readonly heading = input.required<string>();
  readonly summary = input<string | null>(null);
  readonly days = input.required<readonly SessionPickDay[]>();
  readonly excluded = model.required<ReadonlySet<string>>();

  protected toggle(date: string, included: boolean): void {
    const next = new Set(this.excluded());
    if (included) next.delete(date);
    else next.add(date);
    this.excluded.set(next);
  }
}
