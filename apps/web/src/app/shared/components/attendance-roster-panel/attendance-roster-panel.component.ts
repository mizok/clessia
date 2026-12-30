import { DatePipe } from '@angular/common';
import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  AttendanceService,
  type AttendanceRoster,
  type RosterStudent,
} from '@core/attendance.service';
import { MessageService } from 'primeng/api';
import { ButtonModule } from 'primeng/button';
import { ProgressSpinnerModule } from 'primeng/progressspinner';
import { DialogService, DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { GRADE_LEVEL_LABELS } from '@core/students.service';
import {
  ConfirmDialogComponent,
  type ConfirmDialogData,
} from '@shared/components/confirm-dialog/confirm-dialog.component';
import {
  InlineNoticeComponent,
  type InlineNoticeSeverity,
} from '@shared/components/inline-notice/inline-notice.component';
import { DataChipComponent } from '@shared/components/status/data-chip/data-chip.component';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';
import { waivedHint } from '@shared/utils/waived-hint.util';

export interface RosterPanelSession {
  eventId: string;
  className: string;
  eventDate: string;
  /**
   * 選填的時間區間（`19:00–21:00`）。同一個班同一天可能有兩堂課，只有日期分不出是哪一堂。
   *
   * 刻意**不收**出勤統計與課程／分校名：呼叫端的列表上就有那些（`session-list` 的
   * 「到 N ・ 請 N ・ 缺 N」），而且開啟時抓的統計在編輯過程中不會更新 ——
   * 一個不同步的數字擺在正在編輯的畫面上，比沒有更糟。
   */
  timeRange?: string;
  /**
   * 只看不點（#920）：機構由行政負責點名（`attendance_responsible = 'admin'`）時，老師端仍要看得到
   * 自己課堂的名單與到／假／缺，但不給出席／缺席切換、「他來了」與儲存。
   * **這是畫面上的唯讀，不是授權** —— API 的寫入端點在那種機構對老師一律 403。
   */
  readOnly?: boolean;
  /** 行政：停權期間、繳費前的人真的有來，可以補登「有來」（R47，#3402；老師的 API 一律擋） */
  canMakeUp?: boolean;
}

const PAUSE_LABELS = { suspended: '停權', unpaid: '繳費前' } as const;

@Component({
  selector: 'app-attendance-roster-panel',
  standalone: true,
  imports: [
    DatePipe,
    EmptyStateComponent,
    DialogFrameComponent,
    DataChipComponent,
    ButtonModule,
    ProgressSpinnerModule,
    InlineNoticeComponent,
  ],
  templateUrl: './attendance-roster-panel.component.html',
  providers: [DialogService],
})
export class AttendanceRosterPanelComponent implements OnInit {
  private readonly attendanceService = inject(AttendanceService);
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly dialogService = inject(DialogService);
  private readonly messageService = inject(MessageService);
  /** 開啟時載入的初始狀態快照，用來判斷有沒有還沒存檔的改動 */
  private initialStatus = new Map<string, 'present' | 'absent'>();

  protected readonly session = this.config.data as RosterPanelSession;
  /** 內容區第一行：日期 · 時段（#2396 B） */
  protected readonly context = [this.session.eventDate, this.session.timeRange]
    .filter(Boolean)
    .join(' · ');

  protected readonly loading = signal(false);
  protected readonly saving = signal(false);
  protected readonly roster = signal<AttendanceRoster | null>(null);
  /**
   * 只放**老師實際標過**的人。沒有出現在這個 Map 裡就是「還沒標」。
   *
   * 原本這裡把沒有紀錄的人預設成 `absent`，而「缺席」在畫面上是實心（選中態）——
   * 面板一打開，全班看起來已經被標成缺席，直接按儲存就是全班記缺席。
   * 那是把「我還沒點」跟「我點了，他沒來」混成同一件事，而預設倒向了指控。
   */
  protected readonly localStatus = signal<Map<string, 'present' | 'absent'>>(new Map());
  protected readonly notice = signal<{ severity: InlineNoticeSeverity; detail: string } | null>(
    null,
  );

  ngOnInit(): void {
    this.loadRoster();
  }

  private loadRoster(): void {
    this.loading.set(true);
    this.attendanceService.roster(this.session.eventId).subscribe({
      next: (data) => {
        this.roster.set(data);
        // 只帶出**已經有紀錄**的狀態；沒紀錄的留白，不要幫他決定
        // 請假、停著的列只帶「有來」（present）：舊的 absent 不帶，請假的人不顯示成選中缺席（#2735）
        const map = new Map<string, 'present' | 'absent'>();
        for (const s of data.students) {
          if (s.status === 'present' || (s.status === 'absent' && !this.exempt(s))) {
            map.set(s.studentId, s.status);
          }
        }
        this.localStatus.set(map);
        this.initialStatus = new Map(map);
        this.loading.set(false);
      },
      error: () => {
        this.notice.set({ severity: 'error', detail: '無法載入點名名單' });
        this.loading.set(false);
      },
    });
  }

  /**
   * 這個學生這一堂請假了：紀錄是 `on_leave`，或有假單蓋到（紀錄還沒套用，例如先請假、後生成 event）。
   * 兩種一樣處理 —— 差別不是老師該學的實作細節。
   *
   * 請假列（#2735）：**「缺席」停用**（請假的人被記缺席只會是誤操作，存下去還會蓋掉請假），
   * **「出席」改成「有來」** —— 只把這一堂記成 present，假單不動（可能還蓋別堂；
   * rules §4.5：請了假又來的那天不算請假日）。整張假撤銷走管理端請假頁。
   *
   * 以前這裡只鎖 `on_leave`、不鎖推導值，理由是「鎖了沒有出口」；「有來」就是那個出口，
   * 所以兩種請假現在一起鎖缺席。
   */
  protected hasLeave(student: RosterStudent): boolean {
    return student.status === 'on_leave' || student.hasLeaveRequest;
  }

  /** 這堂在停權期間、或在繳費前：寫哪一種（#3402） */
  protected pauseLabel(student: RosterStudent): string | null {
    return student.pause ? PAUSE_LABELS[student.pause] : null;
  }

  /** 不必標記的列：請假、停著。只有「有來」，沒有「缺席」 */
  protected exempt(student: RosterStudent): boolean {
    return this.hasLeave(student) || !!student.pause;
  }

  protected exemptHint(student: RosterStudent): string {
    const pause = this.pauseLabel(student);
    if (!pause) return '請假中，不記缺席；人來了按「有來」';
    return this.session.canMakeUp
      ? `${pause}，不算缺席；真的有來上課才按「有來」`
      : `${pause}，不算缺席；有來上的請行政補登`;
  }

  /** 按得了「有來」：請假的誰點名都行，停著的只有行政 */
  protected canCome(student: RosterStudent): boolean {
    return !student.pause || !!this.session.canMakeUp;
  }

  /** 請假、停著的人按了「有來」 */
  protected came(student: RosterStudent): boolean {
    return this.exempt(student) && this.getStatus(student.studentId) === 'present';
  }

  /** 「有來」是開關：再按一次回到請假（不送，後端照舊補 on_leave）或停著（送 null 清掉紀錄） */
  protected toggleCame(studentId: string): void {
    const map = new Map(this.localStatus());
    if (map.get(studentId) === 'present') map.delete(studentId);
    else map.set(studentId, 'present');
    this.localStatus.set(map);
  }

  /** `null` = 還沒標。呼叫端要能分辨「沒標」與「標了缺席」 */
  protected getStatus(studentId: string): 'present' | 'absent' | null {
    return this.localStatus().get(studentId) ?? null;
  }

  /**
   * 一鍵全到。最常見的情況是全班都來了，而逐一點過去是 N 次點擊 ——
   * 沒有這顆的話，最常見的情況剛好是最貴的操作。
   *
   * **請假的人不動** —— 那是行政登記的狀態，一鍵到課不該把它蓋掉。
   */
  protected markAllPresent(): void {
    const roster = this.roster();
    if (!roster) return;
    const map = new Map(this.localStatus());
    for (const s of roster.students) {
      // 有請假的一律跳過（含紀錄還沒套用的）—— 一鍵到課不該覆蓋掉請假；停著的也不是「全部」的一員
      if (!this.exempt(s)) map.set(s.studentId, 'present');
    }
    this.localStatus.set(map);
  }

  /** 標過的人數（請假的人只有按了「有來」才算） */
  protected markedCount(): number {
    return this.localStatus().size;
  }

  /**
   * 還沒標記的人數。**請假的兩種都不算** —— 見下。
   *
   * 這道守衛從 `session-attendance-dialog` 帶過來（#135），理由是後端的行為：
   * `PATCH /api/attendance/batch` 只要收到任何一次批次就會蓋上 `attendance_taken_at`
   * （`apps/api/src/routes/attendance.ts:696`，`if (!ev.attendance_taken_at)`，**不看筆數**）。
   * 半途存下去的話那堂課從此算「已點名」，沒點到的人不會有紀錄、
   * **也不會再出現在漏點名清單裡** —— 比預選缺席更難發現的沉默。
   *
   * **請假的兩種（`on_leave` 紀錄、只有假單）都豁免**：他們沒有「該標」的東西，
   * 要嘛不動（後端補 on_leave），要嘛按「有來」。
   *
   * 代價是 `hasLeaveRequest` 誤判時會漏掉一個人。**接受這個代價的理由是可見性**：
   * 誤判長成「一個明明來上課的學生掛著請假 chip」，就在老師眼前那一列；
   * 而被迫填的那筆假出席寫進 DB 之後跟真的一模一樣，沒有任何地方看得出來。
   */
  protected readonly pendingCount = computed(() => {
    const roster = this.roster();
    if (!roster) return 0;
    const marked = this.localStatus();
    return roster.students.filter((s) => !this.exempt(s) && !marked.has(s.studentId)).length;
  });

  /**
   * 名單是空的（班上一個學生都沒有）。
   *
   * **「零人」跟「零個待標記」是兩件事** —— 不分開的話，空名單會落進「全部標記完成」
   * 跟「都在請假中」這兩句，而兩句都是空話：他沒有標完任何東西，也沒有人請假。
   */
  protected readonly rosterEmpty = computed(() => (this.roster()?.students.length ?? 0) === 0);
  /** 名單頭（④，計畫席 12-08）：有試聽生才寫「在籍 12 · 試聽 1」—— 試聽不算在籍；停權、繳費前同理（#3402） */
  protected readonly headcount = computed(() => {
    const students = this.roster()?.students ?? [];
    const trial = students.filter((s) => s.trial).length;
    const off = (['suspended', 'unpaid'] as const).map((pause) => ({
      label: PAUSE_LABELS[pause],
      n: students.filter((s) => s.pause === pause).length,
    }));
    const others = [{ label: '試聽', n: trial }, ...off].filter((x) => x.n > 0);
    if (others.length === 0) return null;
    const enrolled = students.length - others.reduce((sum, x) => sum + x.n, 0);
    return [{ label: '在籍', n: enrolled }, ...others].map((x) => `${x.label} ${x.n}`).join(' · ');
  });

  private readonly exempted = computed(
    () => this.roster()?.students.filter((s) => this.exempt(s) && !this.came(s)) ?? [],
  );
  /** 不需要標記的人，「2 人請假、1 人停權」—— 講出來，讓豁免的結果在按鈕旁邊而不是只躺在列表裡 */
  protected readonly exemptText = computed(() => {
    const count = new Map<string, number>();
    for (const s of this.exempted()) {
      const label = this.pauseLabel(s) ?? '請假';
      count.set(label, (count.get(label) ?? 0) + 1);
    }
    return [...count].map(([label, n]) => `${n} 人${label}`).join('、');
  });

  protected setStatus(studentId: string, status: 'present' | 'absent'): void {
    const map = new Map(this.localStatus());
    map.set(studentId, status);
    this.localStatus.set(map);
  }

  protected gradeLabel(grade: string | null): string {
    if (!grade) return '';
    return GRADE_LEVEL_LABELS[grade as keyof typeof GRADE_LEVEL_LABELS] ?? grade;
  }

  protected save(): void {
    const roster = this.roster();
    if (!roster) return;

    if (this.rosterEmpty()) {
      this.notice.set({
        severity: 'info',
        detail: '這堂課沒有學生，沒有出缺席可以記錄。',
      });
      return;
    }

    const pending = this.pendingCount();
    if (pending > 0) {
      this.notice.set({
        severity: 'warning',
        detail: `還有 ${pending} 人沒有標記。存檔會讓這堂課算成已點名，沒標到的人不會有紀錄，也不會再出現在漏點名清單裡。`,
      });
      return;
    }

    this.saving.set(true);

    // 只送標過的人。未標記的不寫入 —— 「還沒點到他」不該變成一筆缺席紀錄
    // 請假列在 localStatus 裡只可能是「有來」（present）；沒按的不送，後端補 on_leave。
    // 例外：上次存過「有來」（載入時是 present）這次取消的，**明確送 on_leave** 改回請假 ——
    // 不送的話，全班只剩請假者時 updates 是空的、根本不打 API，紀錄停在出席而畫面說「請假」（#2751 審核席）。
    const updates = roster.students
      .map((s) => {
        // 老師動不了停著的人：行政補登過「有來」的也不送，一送整張就被退回（#3402）
        if (!this.canCome(s)) return null;
        const status = this.getStatus(s.studentId);
        if (status) return { studentId: s.studentId, status };
        const revert = this.exempt(s) && this.initialStatus.get(s.studentId) === 'present';
        // 停著的沒有請假可回，清掉那筆紀錄（#3402）
        return revert
          ? { studentId: s.studentId, status: s.pause ? null : ('on_leave' as const) }
          : null;
      })
      .filter((u) => u !== null);

    // 走到這裡 pendingCount 已經是 0，所以「沒東西可送」只剩一種可能：全班都在請假（而且沒人要改回）。
    // 說「還沒標記任何學生」會變成指責老師漏做 —— 他沒有東西可標。
    if (updates.length === 0) {
      this.saving.set(false);
      this.notice.set({
        severity: 'info',
        detail: [this.exemptText(), '沒有出缺席需要記錄。'].filter(Boolean).join('，'),
      });
      return;
    }

    this.attendanceService.batchUpdate({ eventId: this.session.eventId, updates }).subscribe({
      next: (res) => {
        this.saving.set(false);
        const onLeaveCount = this.exempted().filter((s) => !s.pause).length;
        // 行政補登過的老師沒送，但一樣算到
        const presentCount = roster.students.filter(
          (s) => this.getStatus(s.studentId) === 'present',
        ).length;
        const absentCount = updates.filter((u) => u.status === 'absent').length;
        this.ref.close({
          eventId: this.session.eventId,
          takenAt: res.takenAt,
          presentCount,
          absentCount,
          onLeaveCount,
        });
        // 收不收不是老師處理的，只有行政開的才寫（#3475）
        if (this.session.canMakeUp && res.waivedNames?.length) {
          this.messageService.add({
            severity: 'warn',
            summary: '這堂已經不收',
            detail: waivedHint(res.waivedNames),
          });
        }
      },
      error: (err) => {
        this.saving.set(false);
        // 開著名單時被停課：再試也不會過，照 API 的原因寫（#3229）
        const cancelled = err?.error?.code === 'SESSION_CANCELLED';
        this.notice.set({
          severity: 'error',
          detail: cancelled ? err.error.error : '儲存失敗，請稍後再試',
        });
      },
    });
  }

  /**
   * 有沒有還沒存檔的點名改動。**跟載入時的快照比，不是跟「有沒有標過」比**——
   * 已經存過的紀錄本來就會出現在 `localStatus` 裡，不能把它們也算成「未儲存」。
   */
  protected isDirty(): boolean {
    const current = this.localStatus();
    if (current.size !== this.initialStatus.size) return true;
    for (const [studentId, status] of current) {
      if (this.initialStatus.get(studentId) !== status) return true;
    }
    return false;
  }

  protected close(): void {
    if (!this.isDirty()) {
      this.ref.close();
      return;
    }

    const dialogRef = this.dialogService.open(ConfirmDialogComponent, {
      header: '有未儲存的點名紀錄',
      width: 'var(--dlg-w-md)',
      modal: true,
      showHeader: false,
      appendTo: 'body',
      data: {
        message: '關閉後這些改動不會存檔，確定要離開嗎？',
        acceptLabel: '離開，不儲存',
        rejectLabel: '返回',
        acceptSeverity: 'danger',
      } satisfies ConfirmDialogData,
    });

    dialogRef?.onClose.subscribe((confirmed) => {
      if (confirmed) this.ref.close();
    });
  }
}
