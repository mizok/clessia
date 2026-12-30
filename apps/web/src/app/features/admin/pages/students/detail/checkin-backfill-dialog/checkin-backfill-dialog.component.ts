import { HttpErrorResponse } from '@angular/common/http';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { firstValueFrom } from 'rxjs';

import { DailyCheckinsService } from '@core/daily-checkins.service';
import type { StudentAttendanceDays } from '@core/students.service';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';

export interface CheckinBackfillData {
  readonly student: { readonly id: string; readonly name: string };
  /** 學生頁已經讀好的到班資料（最早報名日～今天＋21）：那天有哪些課從這裡列，不另打 API */
  readonly attendance: StudentAttendanceDays;
}

/** 補登成功：關窗回這個，學生頁寫提示、重讀到班格 */
export interface CheckinBackfillResult {
  readonly date: string;
  /** 補登的課裡已經不收的（#3475），班名 */
  readonly waived?: readonly string[];
}

interface CampusGroup {
  readonly campusId: string;
  readonly name: string;
  /** 那天這校已經有到班（再送只會補記勾的堂，已有紀錄的不覆蓋） */
  readonly came: boolean;
  readonly sessions: ReadonlyArray<{
    readonly sessionId: string;
    readonly label: string;
    /** 已有人工紀錄（#3294）：補登不會改它，標出來、不給勾 */
    readonly note: string | null;
  }>;
}

/** 已有人工出勤紀錄的堂旁邊那句（#3294）：補登不覆蓋人工紀錄（#3227），要改得到點名 */
const RECORDED_NOTE: Record<'present' | 'absent' | 'on_leave', string> = {
  absent: '老師記了缺席，要改請到點名',
  present: '已出席',
  on_leave: '已請假',
};

/**
 * 行政補登到班（#3283，走查六 R1／R6）：選一天（不能選未來）、列那天他在日到班分校的課、預設全勾，
 * 沒上的取消勾選就不記出席。一校一張卡：每校各送一次 `POST /api/daily-checkins`（帶勾的 `sessionIds`，#3227）。
 * 超過補登期限照寫，稽核標窗外（#3261，伺服器端）。
 */
@Component({
  selector: 'app-checkin-backfill-dialog',
  imports: [DialogFrameComponent],
  templateUrl: './checkin-backfill-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CheckinBackfillDialogComponent {
  private readonly ref = inject(DynamicDialogRef, { optional: true });
  private readonly data = inject(DynamicDialogConfig).data as CheckinBackfillData;
  private readonly checkins = inject(DailyCheckinsService);
  protected readonly today = inject(SystemClockService).todayTaipei;

  protected readonly student = this.data.student;
  /** 預設：最近一天他有課卻沒到班的（補登最常見的就是這種）；沒有就今天 */
  protected readonly date = signal(
    this.data.attendance.days
      .filter((d) => d.date <= this.today() && d.state === 'absent')
      .map((d) => d.date)
      .sort()
      .at(-1) ?? this.today(),
  );

  protected readonly groups = computed<CampusGroup[]>(() =>
    this.data.attendance.campuses.flatMap((c) => {
      // 未來的日子不列課（只留「不能補登未來的日期」那一行）
      if (c.mode !== 'daily_checkin' || this.date() > this.today()) return [];
      const day = c.days.find((d) => d.date === this.date());
      const sessions = (day?.sessions ?? [])
        .filter((s) => s.status !== 'cancelled')
        .sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''))
        .map((s) => ({
          sessionId: s.sessionId,
          label: [s.startTime, s.className].filter(Boolean).join(' '),
          note: s.attendance ? RECORDED_NOTE[s.attendance] : null,
        }));
      return sessions.length > 0
        ? [{ campusId: c.campusId, name: c.name, came: day?.state === 'came', sessions }]
        : [];
    }),
  );
  /** 換日期就回到全勾（已有人工紀錄的除外，#3294） */
  protected readonly picked = linkedSignal<ReadonlySet<string>>(
    () =>
      new Set(
        this.groups().flatMap((g) => g.sessions.filter((s) => !s.note).map((s) => s.sessionId)),
      ),
  );

  protected readonly saving = signal(false);
  protected readonly errorMessage = signal<string | null>(null);
  protected readonly missingHint = computed(() => {
    if (!this.date()) return '選他到班的那天';
    if (this.date() > this.today()) return '不能補登未來的日期';
    if (this.groups().length === 0) return '那天沒有他在日到班分校的課';
    if (this.groups().every((g) => g.sessions.every((s) => s.note)))
      return '那天的課都已經有出勤紀錄，要改請到點名';
    if (this.picked().size === 0) return '至少勾一堂';
    return null;
  });

  protected setDate(value: string): void {
    this.date.set(value);
    this.errorMessage.set(null);
  }

  protected toggle(sessionId: string, on: boolean): void {
    const next = new Set(this.picked());
    if (on) next.add(sessionId);
    else next.delete(sessionId);
    this.picked.set(next);
  }

  protected cancel(): void {
    this.ref?.close(null);
  }

  protected async submit(): Promise<void> {
    if (this.missingHint() || this.saving()) return;
    this.saving.set(true);
    this.errorMessage.set(null);
    const date = this.date();
    const waived: string[] = [];
    try {
      // 一校一張卡；同一張卡重送是冪等的（卡不重建、已有的出勤不覆蓋），中途失敗再按一次就好
      for (const g of this.groups()) {
        const sessionIds = g.sessions.map((s) => s.sessionId).filter((id) => this.picked().has(id));
        if (sessionIds.length === 0) continue;
        const res = await firstValueFrom(
          this.checkins.checkIn({
            studentId: this.student.id,
            campusId: g.campusId,
            checkinDate: date,
            source: 'manual',
            sessionIds,
          }),
        );
        waived.push(
          ...(res.todaySessions ?? [])
            .filter(
              (s) =>
                sessionIds.includes(s.sessionId) && res.waivedSessionIds?.includes(s.sessionId),
            )
            .map((s) => s.className),
        );
      }
      this.ref?.close({
        date,
        ...(waived.length > 0 && { waived }),
      } satisfies CheckinBackfillResult);
    } catch (err) {
      const code = err instanceof HttpErrorResponse ? err.error?.code : null;
      this.errorMessage.set(
        code === 'FUTURE_DATE'
          ? '不能補登未來的日期'
          : err instanceof HttpErrorResponse && err.status === 403
            ? '沒有這個分校的權限'
            : '沒有補登成功，可能是連線問題，請再試一次',
      );
    } finally {
      this.saving.set(false);
    }
  }
}
