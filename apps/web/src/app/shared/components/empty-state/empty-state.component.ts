import { Component, booleanAttribute, input } from '@angular/core';
import { CampusScopeNoteComponent } from '@shared/components/campus-scope-note/campus-scope-note.component';

@Component({
  selector: 'app-empty-state',
  standalone: true,
  imports: [CampusScopeNoteComponent],
  templateUrl: './empty-state.component.html',
})
export class EmptyStateComponent {
  readonly icon = input<string>('pi pi-inbox');
  /** 插圖檔名（不含尺寸與副檔名，位於 /illustrations/empty/）；有給就取代 icon 圓底（#2701） */
  readonly illustration = input<string>();
  /** 插圖固定 72（對話框、抽屜內；頁面上寬版是 96）（#3074） */
  readonly small = input(false, { transform: booleanAttribute });
  readonly title = input.required<string>();
  readonly description = input<string>();
  /** 標題的 heading 層級；預設 3，頁面 h1 後直接接空狀態的頁傳 2（C-40） */
  readonly headingLevel = input<2 | 3>(3);
  /** 這個空狀態的範圍受頂欄分校影響（#1138）：選了分校時多一句「目前只看 X」 */
  readonly campusScoped = input(false, { transform: booleanAttribute });
}
