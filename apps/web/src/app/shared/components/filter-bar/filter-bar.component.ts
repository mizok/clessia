import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { DialogModule } from 'primeng/dialog';
import { MultiSelectModule, type MultiSelectPassThrough } from 'primeng/multiselect';
import { PopoverModule } from 'primeng/popover';
import { SelectModule, type SelectPassThrough } from 'primeng/select';

import { FitPopoverDirective } from '../../directives/fit-popover.directive';

/** 一個生效中的篩選（總數行的 chip）：`key` 給 ✕ 回報、頁面自己認得 */
export interface ActiveFilter {
  readonly key: string;
  readonly label: string;
}

export interface FilterBarOption {
  readonly label: string;
  readonly value: unknown;
  /** 選項旁的灰色人數（學生頁的年級「國一 12」）；只在選項上，不進鈕上的值與手機 chip */
  readonly count?: number;
  /** 名字下面一行灰字（課程頁的老師寫他教的科目，同名的靠它分辨，#3082）；桌機面板與手機 sheet 都畫 */
  readonly hint?: string;
}

export interface FilterBarField {
  readonly key: string;
  /** 鈕上的小字、手機 sheet 的分組標題（「開課班」） */
  readonly label: string;
  readonly options: readonly FilterBarOption[];
  readonly value: unknown;
  /** 「全部」那個值；等於它＝沒在篩。預設 null（`multi` 是空陣列，不必給） */
  readonly resetValue?: unknown;
  /**
   * `switch`：桌機是帶小開關的 outline 鈕（「只看未簽收」），值是 false／true，
   * 鈕上寫 `options[1].label`；手機 sheet 照樣是選項列。
   * `multi`（#3082 計畫席 12-18）：值是陣列、空＝全部；`options` 不放「全部」。桌機下拉可多勾，
   * 手機 sheet 的選項可多按（前面多一顆「全部」）；鈕值與 chip 寫「國二、國三」，超過兩個「國二 等 3 個」。
   */
  readonly kind?: 'select' | 'switch' | 'multi';
  /** 班名這種長值（#3062 第 3 條）：觸發鈕 180–260、面板 ≥320 且可搜尋；手機 sheet 一個一列直排 */
  readonly long?: boolean;
  /**
   * 一直有值的（期間）：不算進「篩選 N」、不出總數行的 chip、「清除」不動它。
   * 手機的條件 chip 列照樣出它（#3081）；給了 `resetValue` 時，值離開它 chip 才變黑框
   */
  readonly always?: boolean;
  /**
   * 手機 sheet 用：選項多又長短不一（報名進出的 14 個期間）時排成等寬三欄，
   * 並可換一個順序（常用的放最前）；不給就照 `options`、自由換行
   */
  readonly sheetGrid?: { readonly options: readonly FilterBarOption[] };
  /** 排在搜尋框前面（報名進出的期間，後面接一條分隔線） */
  readonly lead?: boolean;
  /**
   * 桌機留在灰帶上的常用欄（#3108 擁有者 12-18，最多兩顆）：頁面有任何一欄標了它，就只有標的那幾顆
   * 攤在灰帶上，其餘收進「更多篩選 ▾」小浮層；整頁都沒標的照舊全攤開。手機不受影響（全在 sheet）
   */
  readonly inline?: boolean;
  /**
   * 清單讀不到時的說明（「沒有讀到科目」，#3082 計畫席 12-18）：頁面同時把選項只留「全部」，
   * 這行寫在手機 sheet 那組下面；多選的桌機面板沒有選項，也拿它當空清單的字
   */
  readonly note?: string;
}

export interface FilterBarChange {
  readonly key: string;
  readonly value: unknown;
}

/** 手機 sheet 的長清單超過這麼多項才在上面放搜尋 */
const SHEET_SEARCH_MIN = 8;

const NONE: readonly unknown[] = [];
const isMulti = (f: FilterBarField): boolean => f.kind === 'multi';
const resetOf = (f: FilterBarField): unknown => f.resetValue ?? (isMulti(f) ? NONE : null);
const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : NONE);
/** 多選按一下：沒勾的加、勾了的拿掉；值照選項順序排 */
const toggled = (f: FilterBarField, now: unknown, value: unknown): unknown[] => {
  const list = asList(now);
  const next = list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  return f.options.map((o) => o.value).filter((v) => next.includes(v));
};
/** 多選比的是「勾了哪些」，不是陣列是不是同一個 */
const sameValue = (f: FilterBarField, a: unknown, b: unknown): boolean => {
  if (!isMulti(f)) return a === b;
  const [x, y] = [asList(a), asList(b)];
  return x.length === y.length && x.every((v) => y.includes(v));
};
const isActive = (f: FilterBarField): boolean => !f.always && !sameValue(f, f.value, resetOf(f));
const optionLabel = (f: FilterBarField, value: unknown): string => {
  if (!isMulti(f)) return f.options.find((o) => o.value === value)?.label ?? '';
  // 照選項順序寫，不照勾的順序
  const picked = f.options.filter((o) => asList(value).includes(o.value)).map((o) => o.label);
  if (picked.length === 0) return '全部';
  return picked.length <= 2 ? picked.join('、') : `${picked[0]} 等 ${picked.length} 個`;
};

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

/** 手機條件 chip 是黑框（值跟預設不同）：一般欄＝有在篩；一直有值的欄要頁面給了預設值才比 */
const chipOn = (f: FilterBarField): boolean =>
  f.always ? f.resetValue !== undefined && !sameValue(f, f.value, f.resetValue) : isActive(f);

/**
 * 列表頁的篩選工具列（#3062，擁有者 12-16 裁定）：搜尋框、「標籤＋值」下拉鈕、開關鈕、主鈕同高。
 *
 * - 桌機：一條灰帶，每個欄位一顆 outline 鈕（p-select 換殼，鍵盤、搜尋都是它的）；有值時框變深、值變橘
 * - 手機（≤860，#3081 擁有者 12-17 定案 P1）：沒有灰帶。搜尋一行 44、只有下緣線，右端文字鈕「篩選 N」；
 *   下面一排可橫捲的「標籤：值 ▾」條件 chip，只畫非預設值的欄與期間這種一直有值的欄（#3108），點它開 sheet 並捲到那一欄。
 *   這排就是手機的「已套用」顯示；全部預設值又沒有一直有值的欄時整排不畫。
 * - 桌機欄位多時（#3108 擁有者 12-18）：頁面用 `inline` 標兩顆常用的留在灰帶，其餘收進「更多篩選 ▾」浮層
 *   sheet 從底部滑上、方角，每個欄位是一排可點的選項，「套用」才生效、「清除」把草稿清回全部
 *
 * 只管殼：值由頁面持有，改了發 `changed`，頁面照舊呼叫自己的 onXxxChange（查詢參數、網址同步不動）。
 * 搜尋框與主鈕用內容投影：`[filterBarSearch]`、`[filterBarAction]`；其他控制項（自訂日期）用 `[filterBarExtra]`。
 * 桌機生效中的 chip 不在這裡畫（它跟著頁面自己的總數行），用 `filterBarChips()`＋`app-filter-bar-chips`。
 */
@Component({
  selector: 'app-filter-bar',
  imports: [
    NgTemplateOutlet,
    FormsModule,
    SelectModule,
    MultiSelectModule,
    DialogModule,
    PopoverModule,
    FitPopoverDirective,
  ],
  templateUrl: './filter-bar.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'filter-bar block wide:bg-zinc-100' },
})
export class FilterBarComponent {
  readonly fields = input.required<readonly FilterBarField[]>();
  /** 灰帶的 aria-label（「篩選報名紀錄」） */
  readonly ariaLabel = input.required<string>();
  /** 沒有搜尋框的（學生詳情的出勤分頁，#3082）：不畫搜尋那一格，手機「篩選」靠右 */
  readonly search = input(true);
  /** 條件暫不套用（課程頁 C2「只看這幾個班」）：欄位、「篩選」鈕與條件 chip 變淡，搜尋與行動不變 */
  readonly muted = input(false);
  readonly changed = output<FilterBarChange>();

  protected readonly leadFields = computed(() => this.fields().filter((f) => f.lead));
  private readonly mainFields = computed(() => this.fields().filter((f) => !f.lead));
  /** 頁面標了 inline（#3108）：桌機只攤標的那幾顆，其餘進「更多篩選」 */
  private readonly collapsing = computed(() => this.mainFields().some((f) => f.inline));
  protected readonly inlineFields = computed(() =>
    this.collapsing() ? this.mainFields().filter((f) => f.inline) : this.mainFields(),
  );
  protected readonly moreFields = computed(() =>
    this.collapsing() ? this.mainFields().filter((f) => !f.inline) : [],
  );
  /** 「更多篩選 N」：浮層裡生效中的篩選數 */
  protected readonly moreCount = computed(() => this.moreFields().filter(isActive).length);
  protected readonly moreOpen = signal(false);
  protected readonly activeCount = computed(() => this.fields().filter(isActive).length);
  /**
   * 手機「篩選」鈕要不要畫（#3118 計畫席 12-18）：欄位全是一直有值的（期間）時，它們已經是常駐 chip、點 chip 就開 sheet，
   * 這顆鈕沒東西可開 —— 不畫
   */
  protected readonly hasToggle = computed(() => this.fields().some((f) => !f.always));
  /**
   * 手機條件 chip（#3108 擁有者 12-18）：只畫非預設值與一直有值的欄（期間）；
   * 預設值的欄只在 sheet 裡。一顆都沒有時整列不畫
   */
  protected readonly chipFields = computed(() =>
    this.fields().filter((f) => f.always || isActive(f)),
  );

  protected readonly sheetOpen = signal(false);
  /** sheet 的草稿：開的時候抄一份目前的值，「套用」才發出去 */
  protected readonly draft = signal<Record<string, unknown>>({});
  protected readonly sheetQuery = signal<Partial<Record<string, string>>>({});
  protected readonly SHEET_SEARCH_MIN = SHEET_SEARCH_MIN;
  /**
   * 下拉面板的可捲清單要能用鍵盤聚焦（axe scrollable-region-focusable，#3098 a11y 掃描）：
   * 選項本身不吃焦點（焦點留在觸發鈕、靠 aria-activedescendant），清單容器給 tabindex=0
   */
  protected readonly listPt: SelectPassThrough = { listContainer: { tabindex: 0 } };
  protected readonly multiListPt: MultiSelectPassThrough = { listContainer: { tabindex: 0 } };

  protected isActive = isActive;
  protected chipOn = chipOn;
  protected isReset(f: FilterBarField): boolean {
    return sameValue(f, f.value, resetOf(f));
  }
  /**
   * 鈕上與手機 chip 的值。預設值是「全部班級」這種時寫「全部」；預設值本身是個條件時照寫
   * （學生的狀態預設「在籍」、家長的「啟用＋停用」——寫成「全部」就說錯了，#3082）
   */
  protected valueText(f: FilterBarField): string {
    const label = optionLabel(f, f.value);
    return !f.always && this.isReset(f) && label.startsWith('全部') ? '全部' : label;
  }

  protected emit(f: FilterBarField, value: unknown): void {
    if (!sameValue(f, value, f.value)) this.changed.emit({ key: f.key, value });
  }

  /** 「更多篩選」浮層的選項：按了就生效（不像 sheet 有套用），多選是加／拿掉 */
  protected choose(f: FilterBarField, value: unknown): void {
    this.emit(f, isMulti(f) ? toggled(f, f.value, value) : value);
  }

  protected isChosen(f: FilterBarField, value: unknown): boolean {
    return isMulti(f) ? asList(f.value).includes(value) : f.value === value;
  }

  /** 點條件 chip 開的：sheet 滑上來之後要捲到、聚焦哪一欄 */
  private focusKey: string | null = null;

  protected openSheet(key?: string): void {
    this.draft.set(Object.fromEntries(this.fields().map((f) => [f.key, f.value])));
    this.sheetQuery.set({});
    this.focusKey = key ?? null;
    this.sheetOpen.set(true);
  }

  /**
   * sheet 的 onShow（動畫跑完）：焦點放進 sheet —— 點 chip 開的捲到那一欄、聚焦它選中的選項，
   * 按「篩選」開的放在第一欄。p-dialog 自己的 focusOnShow 關掉：它在 onShow 之後才 setTimeout 聚焦第一顆，
   * 會把捲到的那一欄捲回頂端
   */
  protected onSheetShown(): void {
    const key = this.focusKey ?? this.fields()[0]?.key;
    const group = document.querySelector(`[data-testid="filter-sheet-${key}"]`);
    group?.scrollIntoView?.({ block: 'start' });
    (
      group?.querySelector<HTMLElement>('[aria-pressed="true"]') ??
      group?.querySelector<HTMLElement>('button')
    )?.focus({ preventScroll: true });
  }

  protected pick(f: FilterBarField, value: unknown): void {
    this.draft.update((d) => ({ ...d, [f.key]: value }));
  }

  /** 多選的選項：按一下加、再按一下拿掉；值照選項順序排 */
  protected toggle(f: FilterBarField, value: unknown): void {
    this.pick(f, toggled(f, this.draft()[f.key], value));
  }

  protected picked(f: FilterBarField, value: unknown): boolean {
    const d = this.draft()[f.key];
    return isMulti(f) ? asList(d).includes(value) : d === value;
  }

  protected draftEmpty(f: FilterBarField): boolean {
    return asList(this.draft()[f.key]).length === 0;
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
    return q
      ? options.filter((o) => o.value === resetOf(f) || o.label.includes(q) || o.hint?.includes(q))
      : options;
  }

  protected sheetLayout(f: FilterBarField): string {
    if (f.long) return 'flex flex-col gap-1.5';
    return f.sheetGrid ? 'grid grid-cols-3 gap-1.5' : 'flex flex-wrap gap-1.5';
  }

  protected setQuery(f: FilterBarField, q: string): void {
    this.sheetQuery.update((s) => ({ ...s, [f.key]: q }));
  }
}
