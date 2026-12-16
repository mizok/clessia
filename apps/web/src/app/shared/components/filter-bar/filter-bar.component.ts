import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DialogModule } from 'primeng/dialog';
import { SelectModule } from 'primeng/select';

import type { ActiveFilter } from '../active-filters/active-filters.component';

export interface FilterBarOption {
  readonly label: string;
  readonly value: unknown;
}

export interface FilterBarField {
  readonly key: string;
  /** 鈕上的小字、手機 sheet 的分組標題（「開課班」） */
  readonly label: string;
  readonly options: readonly FilterBarOption[];
  readonly value: unknown;
  /** 「全部」那個值；等於它＝沒在篩。預設 null */
  readonly resetValue?: unknown;
  /**
   * `switch`：桌機是帶小開關的 outline 鈕（「只看未簽收」），值是 false／true，
   * 鈕上寫 `options[1].label`；手機 sheet 照樣是選項列。
   */
  readonly kind?: 'select' | 'switch';
  /** 班名這種長值（#3062 第 3 條）：觸發鈕 180–260、面板 ≥320 且可搜尋；手機 sheet 一個一列直排 */
  readonly long?: boolean;
  /** 一直有值的（期間）：不算進「篩選 N」、不出 chip、「清除」不動它 */
  readonly always?: boolean;
  /**
   * 手機 sheet 用：選項多又長短不一（報名進出的 14 個期間）時排成等寬三欄，
   * 並可換一個順序（常用的放最前）；不給就照 `options`、自由換行
   */
  readonly sheetGrid?: { readonly options: readonly FilterBarOption[] };
  /** 排在搜尋框前面（報名進出的期間，後面接一條分隔線） */
  readonly lead?: boolean;
}

export interface FilterBarChange {
  readonly key: string;
  readonly value: unknown;
}

/** 手機 sheet 的長清單超過這麼多項才在上面放搜尋 */
const SHEET_SEARCH_MIN = 8;

const resetOf = (f: FilterBarField): unknown => f.resetValue ?? null;
const isActive = (f: FilterBarField): boolean => !f.always && f.value !== resetOf(f);
const optionLabel = (f: FilterBarField, value: unknown): string =>
  f.options.find((o) => o.value === value)?.label ?? '';

/** 生效中的篩選，給總數行後面的 chip（寫全名：「開課班：國小六年級英文班」） */
export function filterBarChips(fields: readonly FilterBarField[]): ActiveFilter[] {
  return fields.filter(isActive).map((f) => ({
    key: f.key,
    label:
      f.kind === 'switch'
        ? (f.options[1]?.label ?? f.label)
        : `${f.label}：${optionLabel(f, f.value)}`,
  }));
}

/**
 * 列表頁的篩選工具列（#3062，擁有者 12-16 裁定）：一條灰帶，搜尋框、「標籤＋值」下拉鈕、開關鈕、主鈕同高。
 *
 * - 桌機：每個欄位一顆 outline 鈕（p-select 換殼，鍵盤、搜尋都是它的）；有值時框變深、值變橘
 * - 手機（≤860）：搜尋＋主鈕常駐，其餘收進「篩選 N」鈕，按了從底部滑上方角 sheet；
 *   sheet 裡每個欄位是一排可點的選項，「套用」才生效、「清除」把草稿清回全部
 *
 * 只管殼：值由頁面持有，改了發 `changed`，頁面照舊呼叫自己的 onXxxChange（查詢參數、網址同步不動）。
 * 搜尋框與主鈕用內容投影：`[filterBarSearch]`、`[filterBarAction]`；其他控制項（自訂日期）用 `[filterBarExtra]`。
 * 生效中的 chip 不在這裡畫（它跟著頁面自己的總數行），用 `filterBarChips()`＋`app-filter-bar-chips`。
 */
@Component({
  selector: 'app-filter-bar',
  imports: [NgTemplateOutlet, FormsModule, SelectModule, DialogModule],
  templateUrl: './filter-bar.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'filter-bar block bg-zinc-100' },
})
export class FilterBarComponent {
  readonly fields = input.required<readonly FilterBarField[]>();
  /** 灰帶的 aria-label（「篩選報名紀錄」） */
  readonly ariaLabel = input.required<string>();
  readonly changed = output<FilterBarChange>();

  protected readonly leadFields = computed(() => this.fields().filter((f) => f.lead));
  protected readonly mainFields = computed(() => this.fields().filter((f) => !f.lead));
  protected readonly activeCount = computed(() => this.fields().filter(isActive).length);

  protected readonly sheetOpen = signal(false);
  /** sheet 的草稿：開的時候抄一份目前的值，「套用」才發出去 */
  protected readonly draft = signal<Record<string, unknown>>({});
  protected readonly sheetQuery = signal<Partial<Record<string, string>>>({});
  protected readonly SHEET_SEARCH_MIN = SHEET_SEARCH_MIN;

  protected isActive = isActive;
  protected isReset(f: FilterBarField): boolean {
    return f.value === resetOf(f);
  }
  protected valueText(f: FilterBarField): string {
    return !f.always && this.isReset(f) ? '全部' : optionLabel(f, f.value);
  }

  protected emit(f: FilterBarField, value: unknown): void {
    if (value !== f.value) this.changed.emit({ key: f.key, value });
  }

  protected openSheet(): void {
    this.draft.set(Object.fromEntries(this.fields().map((f) => [f.key, f.value])));
    this.sheetQuery.set({});
    this.sheetOpen.set(true);
  }

  protected pick(f: FilterBarField, value: unknown): void {
    this.draft.update((d) => ({ ...d, [f.key]: value }));
  }

  protected clearDraft(): void {
    this.draft.update((d) => ({
      ...d,
      ...Object.fromEntries(
        this.fields()
          .filter((f) => !f.always)
          .map((f) => [f.key, resetOf(f)]),
      ),
    }));
  }

  protected apply(): void {
    const d = this.draft();
    for (const f of this.fields()) this.emit(f, d[f.key]);
    this.sheetOpen.set(false);
  }

  protected sheetOptions(f: FilterBarField): readonly FilterBarOption[] {
    const q = (this.sheetQuery()[f.key] ?? '').trim();
    const options = f.sheetGrid?.options ?? f.options;
    return q ? options.filter((o) => o.value === resetOf(f) || o.label.includes(q)) : options;
  }

  protected sheetLayout(f: FilterBarField): string {
    if (f.long) return 'flex flex-col gap-1.5';
    return f.sheetGrid ? 'grid grid-cols-3 gap-1.5' : 'flex flex-wrap gap-1.5';
  }

  protected setQuery(f: FilterBarField, q: string): void {
    this.sheetQuery.update((s) => ({ ...s, [f.key]: q }));
  }
}
