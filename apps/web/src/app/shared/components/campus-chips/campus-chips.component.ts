import { ChangeDetectionStrategy, Component, computed, input, model } from '@angular/core';

import type { CampusCounts } from '@core/campus-context.service';

import { FilterChipComponent } from '../filter-chip/filter-chip.component';

export type { CampusCounts };

/** 勾了哪些。兩者都空＝全部（不篩） */
export interface CampusChipSelection {
  campusIds: readonly string[];
  unassigned: boolean;
}

export const NO_CAMPUS_SELECTION: CampusChipSelection = { campusIds: [], unassigned: false };

interface CampusOption {
  id: string;
  name: string;
}

/** 色面那一行的用詞，各頁不同（人員「還沒指派分校」、家長「孩子還沒報名」） */
export interface CampusScopeWording {
  /** 「人員」「家長」 */
  noun: string;
  /** 「位」 */
  unit: string;
  /** chip 上的字：「未指派」 */
  unassignedLabel: string;
  /** 全部分校那句的尾巴：n → 「2 位還沒指派分校」 */
  unassignedSentence: (n: number) => string;
}

/** 受限管理員（API 不給未指派）：沒有「全部」也沒有「未指派」，chip 只有他的分校 */
const isLimited = (counts: CampusCounts) => counts.unassigned === null;

/**
 * 色面下那一行：這份清單現在涵蓋哪些分校（取代頂欄分校的 `app-campus-scope-line`）。
 *
 * - 不受限、沒勾：「全部分校 · 文山 11、景美 9，2 位還沒指派分校。」
 * - 勾了：「篩選：景美分校（全部 23 位）」
 * - 受限只有一間（chip 列不顯示）：「只顯示 景美分校 的人員」
 * - 受限多間、沒勾：「只顯示 文山、景美 的人員」
 */
export function campusScopeText(
  campuses: readonly CampusOption[],
  counts: CampusCounts | null,
  selection: CampusChipSelection,
  w: CampusScopeWording,
): string | null {
  if (!counts || campuses.length === 0) return null;
  const picked = [
    ...campuses.filter((c) => selection.campusIds.includes(c.id)).map((c) => c.name),
    ...(selection.unassigned ? [w.unassignedLabel] : []),
  ];
  if (picked.length > 0) return `篩選：${picked.join('、')}（全部 ${counts.total} ${w.unit}）`;
  if (isLimited(counts)) return `只顯示 ${campuses.map((c) => c.name).join('、')} 的${w.noun}`;
  const per = campuses.map((c) => `${c.name} ${counts.byCampus[c.id] ?? 0}`).join('、');
  const tail = counts.unassigned ? `，${w.unassignedSentence(counts.unassigned)}` : '';

  return `全部分校 · ${per}${tail}。`;
}

/**
 * 人的頁面（人員、家長、學生、申請）的分校 chip（12-05 擁有者裁定）。
 *
 * 人跟課不一樣：一門課只屬於一間分校，一個人卻常跨分校 —— 所以這些頁**不跟頂欄分校走**
 * （頁面不呼叫 `CampusContextService.use()`，頂欄的分校切換自然隱藏），分校由這一列 chip 控制，可多選。
 *
 * - 不受限的管理員：全部（N）、各分校（n）、未指派（n）；預設全部
 * - 受限的管理員（`counts.unassigned === null`）：只有自己的分校，沒有全部、沒有未指派；
 *   沒勾＝他的全部分校，所以每顆都是按下的；按掉一顆＝只看其餘的。**只有一間時整列不顯示**
 * - 人數還沒到之前不顯示（不然受限者會先閃一下「全部」）
 */
@Component({
  selector: 'app-campus-chips',
  imports: [FilterChipComponent],
  template: `
    @if (visible()) {
      <div
        class="flex items-center gap-2 overflow-x-auto [scrollbar-width:none] wide:flex-wrap wide:overflow-visible"
        role="group"
        aria-label="分校"
        data-testid="campus-chips"
      >
        <span class="shrink-0 text-sm text-zinc-600">分校</span>
        @if (!limited()) {
          <app-filter-chip [active]="isAll()" (toggled)="selection.set(none)"
            >全部<span class="tabular-nums text-zinc-600">{{
              counts()!.total
            }}</span></app-filter-chip
          >
        }
        @for (c of campuses(); track c.id) {
          <app-filter-chip [active]="isOn(c.id)" (toggled)="toggle(c.id)"
            >{{ c.name
            }}<span class="tabular-nums text-zinc-600">{{
              counts()!.byCampus[c.id] ?? 0
            }}</span></app-filter-chip
          >
        }
        @if (!limited()) {
          <app-filter-chip [active]="selection().unassigned" (toggled)="toggleUnassigned()"
            >{{ unassignedLabel()
            }}<span class="tabular-nums text-zinc-600">{{
              counts()!.unassigned
            }}</span></app-filter-chip
          >
        }
      </div>
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CampusChipsComponent {
  /** 可選的分校（`ReferenceDataService.campuses()`：已是授權過的） */
  readonly campuses = input.required<readonly CampusOption[]>();
  readonly counts = input.required<CampusCounts | null>();
  readonly unassignedLabel = input('未指派');
  readonly selection = model<CampusChipSelection>(NO_CAMPUS_SELECTION);

  protected readonly none = NO_CAMPUS_SELECTION;
  protected readonly limited = computed(() => {
    const counts = this.counts();
    return counts != null && isLimited(counts);
  });
  protected readonly visible = computed(
    () =>
      this.counts() != null &&
      this.campuses().length > 0 &&
      !(this.limited() && this.campuses().length === 1),
  );
  protected readonly isAll = computed(
    () => this.selection().campusIds.length === 0 && !this.selection().unassigned,
  );

  protected isOn(id: string): boolean {
    const ids = this.selection().campusIds;
    return ids.includes(id) || (this.limited() && ids.length === 0);
  }

  protected toggle(id: string): void {
    const all = this.campuses().map((c) => c.id);
    const { campusIds, unassigned } = this.selection();
    // 受限者沒勾＝全部按下：按掉一顆從「全部」裡拿掉它
    const from = this.limited() && campusIds.length === 0 ? all : campusIds;
    const next = from.includes(id) ? from.filter((x) => x !== id) : [...from, id];
    // 全部勾滿（不受限者還要連未指派）就等於全部：回到沒勾，chip「全部」亮起
    const full = next.length === all.length && (this.limited() || unassigned);
    this.selection.set(full ? NO_CAMPUS_SELECTION : { campusIds: next, unassigned });
  }

  protected toggleUnassigned(): void {
    const { campusIds, unassigned } = this.selection();
    const full = !unassigned && campusIds.length === this.campuses().length;
    this.selection.set(full ? NO_CAMPUS_SELECTION : { campusIds, unassigned: !unassigned });
  }
}
