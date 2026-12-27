import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { DatePipe, formatDate } from '@angular/common';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ButtonModule } from 'primeng/button';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AttendanceService, type RosterStudent } from '@core/attendance.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { SkeletonComponent } from '@shared/components/skeleton/skeleton.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';

/** 「他到了」之後能按「復原」的秒數（#2651 N-14） */
const UNDO_SECONDS = 10;

const with_ = (set: ReadonlySet<string>, id: string): ReadonlySet<string> => new Set([...set, id]);
const without = (set: ReadonlySet<string>, id: string): ReadonlySet<string> =>
  new Set([...set].filter((x) => x !== id));

/** 開到班名單需要的資料 —— 課堂卡上都有 */
export interface ArrivalRosterInput {
  readonly eventId: string;
  readonly className: string;
  readonly campusName: string | null;
  readonly eventDate: string;
  readonly startTime: string | null;
  /** 今天的課才能記「他到了」（依據是「人就在我面前」，後端也只收當天） */
  readonly isToday: boolean;
  /** 行政負責點名：只看名單，不給「他到了」（後端同樣 403） */
  readonly readOnly: boolean;
}

/**
 * 日到班的「到班名單」（#1314 TS3，A6 `t-schedule.html` 的 roster daily 分支）。
 *
 * **不是點名面板的一個模式** —— 兩型是兩條資料：這裡讀到班打卡（`checkedInAt`），點名面板寫
 * 逐堂紀錄。日到班沒有逐堂點名，掃碼就算當天的課都到了；老師能做的只有替沒掃碼的人記到班。
 */
@Component({
  selector: 'app-arrival-roster-sheet',
  imports: [DialogFrameComponent, SkeletonComponent, ButtonModule, DatePipe, LoadFailedComponent],
  templateUrl: './arrival-roster-sheet.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ArrivalRosterSheetComponent {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly attendance = inject(AttendanceService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly input = this.config.data as ArrivalRosterInput;

  /** 內容區第一行（#2396：A6 副標的 `M/d 開始 班名 · 分校`；說明句「日到班：…」刪） */
  protected readonly context = [
    `${formatDate(this.input.eventDate, 'M/d', 'en-US')} ${this.input.startTime ?? ''} ${this.input.className}`,
    this.input.campusName,
  ]
    .filter(Boolean)
    .join(' · ');

  protected readonly loading = signal(true);
  protected readonly loadError = signal(false);
  protected readonly students = signal<RosterStudent[]>([]);
  /** 這次在名單上被老師記到班的人 —— 小字要說「老師標記」，不能說成掃碼 */
  protected readonly markedByMe = signal<ReadonlySet<string>>(new Set());
  /** 送出中的列（#2651 N-14：各列各自 loading、互不阻擋；同一列不送第二次） */
  protected readonly marking = signal<ReadonlySet<string>>(new Set());
  /** 剛標好、還能「復原」的列（10 秒內；伺服器只限當天＋自己標的，秒數是畫面的事） */
  protected readonly undoable = signal<ReadonlySet<string>>(new Set());
  protected readonly undoing = signal<ReadonlySet<string>>(new Set());
  /** 讀屏念的那一句（role=status） */
  protected readonly announce = signal('');
  private readonly undoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  protected readonly markError = signal<string | null>(null);

  protected readonly summary = computed(() => {
    const list = this.students();
    return {
      // 讀出勤紀錄，不拿卡推（#3227）：跟課表卡的「已掃碼到班」同一個數
      arrived: list.filter((s) => s.status === 'present').length,
      // 停權、繳費前的不算應到；行政補登有來的才算（#3402）
      total: list.filter((s) => !s.pause || s.status === 'present').length,
      onLeave: list.filter((s) => this.onLeave(s)).length,
    };
  });

  constructor() {
    this.load();
    this.destroyRef.onDestroy(() => this.undoTimers.forEach((t) => clearTimeout(t)));
  }

  protected load(): void {
    this.loadError.set(false);
    this.loading.set(true);
    this.attendance
      .roster(this.input.eventId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.students.set(res.students);
          this.loading.set(false);
        },
        error: () => {
          this.loadError.set(true);
          this.loading.set(false);
        },
      });
  }

  /** 有假（紀錄上寫了請假，或有假單蓋到這堂）—— 跟點名面板同兩個來源；停權、繳費前的不看（#3402） */
  protected onLeave(s: RosterStudent): boolean {
    if (s.pause) return false;
    return s.status === 'on_leave' || (s.hasLeaveRequest && s.status !== 'present');
  }

  /**
   * 到班時間後面的小字（#1100 #52，specs/teacher/schedule.md）：來源由伺服器記下 ——
   * 掃碼＝「掃碼到」、人工標記＝「到班（人工標記）」（行政在儀表板標的也是這種）；
   * 這次是我在名單上按的＝「到班（老師標記）」；來源不明（欄位出現之前的舊紀錄）＝只寫時間，不猜
   */
  protected arrivalLabel(s: RosterStudent): string {
    if (this.markedByMe().has(s.studentId)) return ' 到班（老師標記）';
    if (s.checkInSource === 'scan') return ' 掃碼到';
    if (s.checkInSource === 'manual') return ' 到班（人工標記）';
    return '';
  }

  protected canMark(s: RosterStudent): boolean {
    return (
      this.input.isToday &&
      !this.input.readOnly &&
      !s.checkedInAt &&
      s.status === null &&
      !s.pause &&
      !this.onLeave(s)
    );
  }

  protected markArrived(s: RosterStudent): void {
    if (this.marking().has(s.studentId)) return;
    this.marking.update((set) => with_(set, s.studentId));
    this.markError.set(null);
    this.attendance
      .checkIn(this.input.eventId, s.studentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.marking.update((set) => without(set, s.studentId));
          // 剛好在這之前掃了卡：照實顯示那一筆，不說成老師標記（也沒有東西可復原）
          if (!res.alreadyCheckedIn) {
            this.markedByMe.update((set) => with_(set, s.studentId));
            this.openUndo(s);
          }
          this.students.update((list) =>
            list.map((row) =>
              row.studentId === s.studentId
                ? {
                    ...row,
                    status: 'present',
                    checkedInAt: res.checkedInAt,
                    checkInSource: res.checkInSource ?? null,
                  }
                : row,
            ),
          );
        },
        error: (err) => {
          this.marking.update((set) => without(set, s.studentId));
          this.markError.set(
            err?.error?.code === 'SESSION_CANCELLED'
              ? `沒記到 ${s.studentName} 的到班：${err.error.error}。`
              : `沒記到 ${s.studentName} 的到班，請再按一次。`,
          );
        },
      });
  }

  private openUndo(s: RosterStudent): void {
    clearTimeout(this.undoTimers.get(s.studentId));
    this.undoable.update((set) => with_(set, s.studentId));
    this.announce.set(`已記 ${s.studentName} 到班，${UNDO_SECONDS} 秒內可復原`);
    this.undoTimers.set(
      s.studentId,
      setTimeout(() => this.closeUndo(s.studentId), UNDO_SECONDS * 1000),
    );
  }

  private closeUndo(id: string): void {
    clearTimeout(this.undoTimers.get(id));
    this.undoTimers.delete(id);
    this.undoable.update((set) => without(set, id));
  }

  /** 「他到了」按錯了：撤回那一筆，列回「還沒到」＋「他到了」 */
  protected undo(s: RosterStudent): void {
    if (this.undoing().has(s.studentId)) return;
    this.undoing.update((set) => with_(set, s.studentId));
    this.markError.set(null);
    this.attendance
      .undoCheckIn(this.input.eventId, s.studentId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.undoing.update((set) => without(set, s.studentId));
          this.closeUndo(s.studentId);
          this.markedByMe.update((set) => without(set, s.studentId));
          this.students.update((list) =>
            list.map((row) =>
              row.studentId === s.studentId
                ? { ...row, status: null, checkedInAt: null, checkInSource: null }
                : row,
            ),
          );
          this.announce.set(`已復原 ${s.studentName} 的到班`);
        },
        error: () => {
          this.undoing.update((set) => without(set, s.studentId));
          this.closeUndo(s.studentId);
          this.markError.set(`${s.studentName}：沒復原成功，請找行政更正。`);
        },
      });
  }

  protected close(): void {
    this.ref.close(this.markedByMe().size > 0);
  }
}
