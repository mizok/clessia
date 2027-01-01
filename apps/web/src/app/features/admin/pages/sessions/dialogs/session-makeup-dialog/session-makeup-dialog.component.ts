import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { SelectModule } from 'primeng/select';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { format, parseISO } from 'date-fns';
import { type Observable, map } from 'rxjs';

import {
  type MakeupAttendee,
  type MakeupAttendees,
  type MakeupCandidate,
  type Session,
  SessionsService,
} from '@core/sessions.service';

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { SystemClockService, taipeiWallClock } from '@core/system-clock.service';
import { hasSessionEnded } from '@shared/utils/session-time.util';
import { MakeupRosterListComponent } from '../makeup-roster-list.component';
import { shortDate } from '@shared/utils/schedule-effective.util';
import { type RosterChange, callLines, makeupRoster, rosterEffects } from '../makeup-roster';

/**
 * 這堂補課補的是哪一堂停課、誰要來（#592、#3471）。只有單獨加開的課能指定。
 * 沒換補哪一堂就是改名單，只通知有變的人；換了才重新指定。
 */
@Component({
  selector: 'app-session-makeup-dialog',
  imports: [DialogFrameComponent, FormsModule, SelectModule, MakeupRosterListComponent],
  // 沒有自己的 SCSS —— 版面全部用全域的 `session-op-form`（`styles.css:1424`），
  // 跟其他課堂操作對話框一致。空的 SCSS 檔留著只會變成孤兒。
  templateUrl: './session-makeup-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionMakeupDialogComponent implements OnInit {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessionsService = inject(SessionsService);
  private readonly messageService = inject(MessageService);
  private readonly clock = inject(SystemClockService);

  protected readonly session = signal<Session | null>(null);
  protected readonly candidates = signal<MakeupCandidate[]>([]);
  protected readonly loading = signal(false);
  protected readonly loadFailed = signal(false);
  protected readonly submitting = signal(false);
  protected readonly selectedId = signal<string | null>(null);
  protected readonly roster = makeupRoster();

  /** 已經指定過的話，對話框變成「改指定或解除」 */
  protected readonly existingLink = computed(() => this.session()?.makeupFor ?? null);

  protected readonly options = computed(() => {
    const link = this.existingLink();
    // 已經在補的那堂不在可補清單裡，自己補上
    const current = link
      ? [{ label: `${format(parseISO(link.sessionDate), 'MM/dd')}（現在補這堂）`, value: link.id }]
      : [];
    return [
      ...current,
      ...this.candidates().map((c) => ({ label: this.describe(c), value: c.id })),
    ];
  });

  /** 現在的名單；`null`＝這堂還沒有名單，`undefined`＝還沒讀到 */
  private readonly current = signal<MakeupAttendees | null | undefined>(undefined);
  protected readonly currentFailed = signal(false);
  protected readonly ready = computed(() => this.current() !== undefined);
  private readonly before = computed(() => {
    const list = this.current();
    return list ? new Set(list.data.filter((p) => p.checked).map((p) => p.studentId)) : null;
  });
  /** 沒換補哪一堂：只改名單 */
  protected readonly editing = computed(
    () => !!this.current() && this.selectedId() === (this.existingLink()?.id ?? null),
  );
  /** 現在補的是哪一天 */
  protected readonly madeUp = computed(() => {
    const day = this.existingLink()?.sessionDate;
    return day ? shortDate(day) : '';
  });
  protected readonly ended = signal(false);
  /** 上完才第一次指定：名單只有出席的 */
  protected readonly afterClass = computed(() => this.ended() && this.current() === null);

  /** 換補另一堂的兩個日期；第一次指定、只改名單＝null */
  private readonly swap = computed(() => {
    const from = this.existingLink()?.sessionDate;
    const to = this.candidates().find((c) => c.id === this.selectedId())?.sessionDate;
    return from && to ? { from, to } : null;
  });

  private readonly change = computed((): RosterChange => ({
    people: this.roster.people(),
    isOn: this.roster.isOn,
    kind: this.editing() ? 'edit' : 'assign',
    before: this.before(),
    date: this.session()?.sessionDate ?? '',
    today: this.clock.todayTaipei(),
    ended: this.ended(),
    swap: this.swap(),
  }));
  protected readonly effects = computed(() => {
    const lines = rosterEffects(this.change());
    return this.editing() && !this.changed() ? [...lines, '名單還沒有改。'] : lines;
  });
  private readonly changed = computed(() => {
    const before = this.before();
    return !this.roster
      .people()
      .every((p) => this.roster.isOn(p) === (before?.has(p.studentId) ?? false));
  });
  protected readonly canSubmit = computed(
    () =>
      !this.submitting() &&
      this.roster.attendeeIds().length > 0 &&
      (this.editing() ? this.changed() : !!this.selectedId()),
  );

  ngOnInit(): void {
    const s = this.config.data?.session as Session | undefined;
    if (!s) return;
    this.session.set(s);
    this.ended.set(
      hasSessionEnded(
        { date: s.sessionDate, startTime: s.startTime, endTime: s.endTime },
        taipeiWallClock(this.clock.nowEpochMs()),
      ),
    );
    this.loadCurrent(s.makeupFor?.id ?? null);
    this.loadCandidates(s.id);
  }

  /** 先知道現在的名單，才分得出是改名單還是第一次指定 */
  private loadCurrent(selected: string | null): void {
    const s = this.session();
    if (!s) return;
    this.sessionsService.listAttendees(s.id).subscribe({
      next: (list) => {
        this.currentFailed.set(false);
        this.current.set(list.data.length > 0 ? list : null);
        this.select(selected);
      },
      error: () => this.currentFailed.set(true),
    });
  }

  protected select(cancelledId: string | null): void {
    this.selectedId.set(cancelledId);
    const sessionId = this.session()?.id;
    const current = this.current();
    if (current && this.editing()) this.roster.show(current);
    else this.roster.load(cancelledId && sessionId ? { cancelledId, query: { sessionId } } : null);
  }

  /**
   * 清單**不再自己過濾一次**。
   *
   * 「還沒被補過」的排除條件在後端，而後端是重用 `mapSessionMakeup` 得到的——
   * 跟 DB 那道 partial unique index 是同一份判定。前端再寫一份就是第三個載體，
   * 而那支 migration 正上方寫著這三者漂移的後果：
   * **清單會列出一個索引會拒絕的選項，或藏起一個其實補得成的。**
   */
  private loadCandidates(sessionId: string): void {
    this.loading.set(true);
    this.loadFailed.set(false);
    this.sessionsService.listMakeupCandidates(sessionId).subscribe({
      next: (res) => {
        this.candidates.set(res.data);
        this.loading.set(false);
      },
      error: () => {
        this.candidates.set([]);
        this.loadFailed.set(true);
        this.loading.set(false);
      },
    });
  }

  protected describe(c: MakeupCandidate): string {
    const day = format(parseISO(c.sessionDate), 'MM/dd');
    return `${day} ${c.startTime}–${c.endTime}`;
  }

  protected closeDialog(): void {
    this.ref.close();
  }

  protected submit(): void {
    const s = this.session();
    if (!s || !this.canSubmit()) return;
    const attendeeIds = this.roster.attendeeIds();
    const call = callLines(this.change());
    if (this.editing()) {
      const saved = this.sessionsService
        .updateAttendees(s.id, attendeeIds)
        .pipe(map(({ data }) => data));
      this.save(s.id, saved, '補課名單已儲存', call);
      return;
    }
    this.save(
      s.id,
      this.sessionsService.setMakeup(s.id, this.selectedId()!, attendeeIds),
      '已指定補課',
      call,
    );
  }

  /** 「不算補課」＝解除連結 —— 後端把 `null` 當成清除，且**不寫流水**（舊的那筆就是歷史） */
  protected clearLink(): void {
    const s = this.session();
    if (!s) return;
    this.save(s.id, this.sessionsService.clearMakeup(s.id), '這堂已經不算補課了');
  }

  /** `call`＝收不到通知的人要打電話說什麼；存好再提醒一次 */
  private save(
    sessionId: string,
    request: Observable<unknown>,
    successDetail: string,
    call: readonly string[] = [],
  ): void {
    this.submitting.set(true);
    request.subscribe({
      next: (res) => {
        this.messageService.add({ severity: 'success', summary: '成功', detail: successDetail });
        if (call.length > 0) {
          this.messageService.add({
            severity: 'warn',
            summary: '補課名單已經存好，還要打電話',
            detail: call.join(''),
            life: 10000,
          });
        }
        if ((res as { notified?: boolean } | null)?.notified === false) {
          this.messageService.add({
            severity: 'warn',
            summary: '通知沒有發出去',
            detail: '名單已經存好了，請自己告訴有變動的學生。',
            life: 6000,
          });
        }
        if ((res as { financeNotified?: boolean } | null)?.financeNotified === false) {
          this.messageService.add({
            severity: 'warn',
            summary: '財務沒有收到通知',
            detail: '補課已經換好了，請自己告訴財務：原本那堂停課要選「不退」。',
            life: 6000,
          });
        }
        this.ref.close('refresh');
      },
      error: (error: { status?: number; error?: { error?: string; code?: string } }) => {
        this.submitting.set(false);

        // **409 在正常流程裡看起來永遠不會發生，但它不是死碼。**
        //
        // 清單已經隱藏了「已經被補過的」，所以使用者選不到那種選項 ——
        // 那正是這個分支看起來進不去的原因。它防的是**時間差**：
        // 兩個人同時對同一堂停課指定補課，兩邊的清單都顯示它可補（取清單的那一刻
        // 都還沒被補），先送出的成功、**後送出的撞上 DB 的 partial unique index**。
        //
        // 1:1 是**資料層**強制的，清單只是「取的那一刻」的快照 ——
        // 所以這個訊息必須承接後端的 409，**不能由前端自己判斷**（前端判斷不出來）。
        // 重新載入清單，讓那個已經被別人補走的選項消失。
        if (error.error?.code === 'MAKEUP_TARGET_ALREADY_COVERED') {
          this.messageService.add({
            severity: 'warn',
            summary: '這堂停課已經有補課了',
            detail: '可能是其他人剛剛指定的。清單已更新，請重新選擇。',
            life: 6000,
          });
          this.loadCurrent(null);
          this.loadCandidates(sessionId);
          return;
        }

        this.messageService.add({
          severity: 'error',
          summary: '沒能設定補課',
          detail: operationErrorMessage(error, '設定補課'),
        });
        // 名單可能在這段時間變了（有人退班、退費），重讀才不會一直送同一份
        this.loadCurrent(this.selectedId());
      },
    });
  }
}
