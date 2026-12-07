import { Component, OnInit, computed, effect, inject, input, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { catchError, forkJoin, of } from 'rxjs';

import { ChildScopeService } from '@core/child-scope.service';
import { ParentSessionsService } from '@core/parent-sessions.service';
import { RoutesCatalog, type RouteObj } from '@core/smart-enums/routes-catalog';
import { SystemClockService, addDaysToDateString } from '@core/system-clock.service';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { PageOpenComponent } from '@shared/components/page-open/page-open.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { ChildScopeGateComponent } from '../../shared/child-scope-gate/child-scope-gate.component';
import { ChildSwitcherComponent } from '../../shared/child-switcher/child-switcher.component';
import { dayLabel } from '../meals/meals.util';
import { CONTACT_BOOK_DAYS, contactBookDays, type ContactBookDay } from './contact-book.util';

/**
 * 作業／聯絡簿（學生帳號 v1，計畫席 12-08）：最近 30 天依日期分組，每列班名＋摘要，點列到課表那天的詳情。
 * 資料同首頁「最新聯絡簿」卡（教務日誌的作業＋個人聯絡簿）。學生放主選單、家長在「更多」。
 * 簽收在課表那天的詳情裡做（家長）；這頁只看。
 */
@Component({
  selector: 'app-contact-book-page',
  imports: [
    RouterLink,
    PageOpenComponent,
    ChildSwitcherComponent,
    ChildScopeGateComponent,
    LoadFailedComponent,
    SkeletonComponent,
  ],
  templateUrl: './contact-book.page.html',
})
export class ContactBookPage implements OnInit {
  readonly page = input.required<RouteObj>();

  protected readonly childScope = inject(ChildScopeService);
  private readonly sessions = inject(ParentSessionsService);
  private readonly today = inject(SystemClockService).todayTaipei();

  /** null＝載入中 */
  protected readonly days = signal<ContactBookDay[] | null>(null);
  protected readonly failed = signal(false);
  private readonly reload = signal(0);

  protected readonly scheduleRoute = RoutesCatalog.PARENT_SCHEDULE.absolutePath;
  protected readonly dayLabel = dayLabel;
  protected readonly title = computed(() =>
    this.childScope.isSelf() ? '我的作業與聯絡簿' : `${this.childScope.bandName()}的作業與聯絡簿`,
  );

  constructor() {
    effect(() => {
      const childId = this.childScope.activeChildId();
      this.reload();
      if (childId) this.load(childId);
    });
  }

  ngOnInit(): void {
    this.childScope.load();
  }

  protected retry(): void {
    this.reload.update((n) => n + 1);
  }

  private load(childId: string): void {
    this.days.set(null);
    this.failed.set(false);
    const from = addDaysToDateString(this.today, -(CONTACT_BOOK_DAYS - 1));
    forkJoin({
      logs: this.sessions.homework(childId, from, this.today).pipe(catchError(() => of(null))),
      book: this.sessions.contactBook(childId, from, this.today).pipe(catchError(() => of(null))),
    }).subscribe(({ logs, book }) => {
      // 換孩子很快時，舊孩子的回應不蓋新的
      if (this.childScope.activeChildId() !== childId) return;
      // 任一支讀不到就說讀不到：少一半的清單看起來跟「老師沒寫」一樣
      if (!logs || !book) {
        this.failed.set(true);
        this.days.set([]);
        return;
      }
      this.days.set(contactBookDays(logs.data, book.data));
    });
  }
}
