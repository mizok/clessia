import { Component, input, output } from '@angular/core';

export const UNASSIGNED_TEACHER_ID = '__unassigned__';

// 課堂狀態的詞彙住在 `shared/utils/session-status.ts`（單一來源，#640）。
// 這裡 re-export 是為了不動既有的 import 路徑。
export {
  ALL_SESSION_STATUSES,
  DEFAULT_STATUSES,
  SESSION_STATUS_OPTIONS,
  statusesAreFiltering,
} from '@shared/utils/session-status';

@Component({
  selector: 'app-session-filters',
  templateUrl: './session-filters.component.html',
})
export class SessionFiltersComponent {
  readonly hasActiveFilters = input(false);
  readonly clearFilters = output<void>();
}
