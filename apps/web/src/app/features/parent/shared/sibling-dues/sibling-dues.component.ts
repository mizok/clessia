import { DecimalPipe } from '@angular/common';
import { Component, computed, effect, inject, untracked } from '@angular/core';
import { ChildScopeService } from '@core/child-scope.service';
import { FamilyDueService } from '@core/family-due.service';
import { SystemClockService, taipeiDateString } from '@core/system-clock.service';

const DAY_MS = 86_400_000;
const utc = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10));

/**
 * 「其他孩子還有待繳」（#2621 C-19／C-20）：首頁與繳費頁都只看目前這個孩子，
 * 沒出現不等於全家沒欠款。一個孩子一列，點了切過去；沒有其他孩子待繳就整塊不渲染。
 */
@Component({
  selector: 'app-sibling-dues',
  standalone: true,
  imports: [DecimalPipe],
  templateUrl: './sibling-dues.component.html',
})
export class SiblingDuesComponent {
  private readonly scope = inject(ChildScopeService);
  private readonly family = inject(FamilyDueService);
  private readonly today = taipeiDateString(inject(SystemClockService).nowEpochMs());

  protected readonly rows = computed(() =>
    this.family
      .dues()
      .filter((d) => d.id !== this.scope.activeChildId() && d.totalDue > 0)
      .map((d) => ({
        ...d,
        overdueDays: d.overdueSince
          ? Math.round((utc(this.today) - utc(d.overdueSince)) / DAY_MS)
          : null,
      })),
  );

  constructor() {
    effect(() => {
      this.scope.children();
      untracked(() => this.family.refresh());
    });
  }

  protected select(id: string): void {
    this.scope.setActiveChild(id);
  }
}
