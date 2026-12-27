import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { Session } from '@core/sessions.service';

/**
 * 課塊上的狀態字（A6 `tags()`）：每種狀態都有字，框線與底色只是加強。
 * 異動的字吃 `latestChange`（#1194）：代課・原 X／調課・從 M/D HH:mm 移來／停課・原因；
 * 其餘類型（改時間、恢復、加開）仍標「有異動」。
 */
/** `2026-09-02` → `9/2`（月日不補零） */
function monthDay(iso: string): string {
  const [, m, d] = iso.split('-');
  return `${+m}/${+d}`;
}

@Component({
  selector: 'app-session-tags',
  templateUrl: './session-tags.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionTagsComponent {
  readonly session = input.required<Session>();
  readonly live = input(false);
  readonly clash = input(false);

  protected readonly cancelLabel = computed(() => {
    if (this.session().unscheduledAtClassEnd) return '收班時還沒排';
    const c = this.session().latestChange;
    return c?.type === 'cancellation' && c.reason ? `停課 · ${c.reason}` : '停課';
  });

  /**
   * 補課的兩端互相寫日期（#2651 N-3）：停課那堂「已補 12/9」（原本已補跟沒按鈕長得一樣）、
   * 補課那堂「補 11/30 停課」。月日不補零，同調課標籤。`madeUpBy` 只會是有效的補課（後端濾過）
   */
  protected readonly madeUpLabel = computed(() => {
    const s = this.session();
    return s.status === 'cancelled' && s.madeUpBy
      ? `已補 ${monthDay(s.madeUpBy.sessionDate)}`
      : null;
  });
  protected readonly makeupForLabel = computed(() => {
    const f = this.session().makeupFor;
    return f ? `補 ${monthDay(f.sessionDate)} 停課` : null;
  });

  /** `null` = 不標（沒異動、停課由停課標籤說、補課由補課標籤說） */
  protected readonly changeLabel = computed(() => {
    const s = this.session();
    if (!s.hasChanges || s.status === 'cancelled') return null;
    const c = s.latestChange;
    if (c?.type === 'substitute') {
      return c.originalTeacherName ? `代課 · 原 ${c.originalTeacherName}` : '代課';
    }
    if (c?.type === 'reschedule') {
      if (!c.originalDate) return '調課';
      const at = `${monthDay(c.originalDate)}${c.originalStartTime ? ' ' + c.originalStartTime : ''}`;
      return `調課 · 從 ${at} 移來`;
    }
    if (c?.type === 'makeup' && s.makeupFor) return null;
    return '有異動';
  });
}
