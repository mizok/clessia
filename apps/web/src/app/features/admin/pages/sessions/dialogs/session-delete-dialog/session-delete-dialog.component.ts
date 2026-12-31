import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { AuthService } from '@core/auth.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import {
  SessionsService,
  type Session,
  type SessionDeleteBlock,
  type SessionDeleteCheck,
  type SessionFixMeal,
  type SessionFixRow,
} from '@core/sessions.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { extractErrorMessage } from '@shared/utils/api-error.util';

/** 擋下來的原因，照給完全不懂系統的人看的話寫（#3481）；`undecided` 要帶人數，另外組 */
const BLOCK_TEXT: Record<Exclude<SessionDeleteBlock, 'undecided'>, string> = {
  started: '已經開始上課了',
  taken: '已經點過名',
  attendance: '有學生的出勤紀錄',
  leave: '有人請假',
  checkin: '那天有學生刷卡到班',
  trial: '有人排了這堂試聽',
  makeup: '跟補課連在一起（補別堂，或有補課補這堂）',
  waiver: '停課名單已經決定過退不退',
  notified: '家長收過這堂的異動通知（加開、調課、代課、改時間）',
  class_end: '是收班時取消的',
  class_log: '老師寫過這天的聯絡簿',
};

const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
const money = (n: number | undefined) => (n ?? 0).toLocaleString('en-US');

/**
 * 刪除一堂（排錯了，#3481；擁有者 12-30 定案）：先問伺服器能不能刪、要更正什麼。
 * 能刪：會通知家長「課表更正」；照堂數折算的人列出少收（系統算的，財務只能〔改〕多）；改過金額的送出前再確認一次（送出後不能收回）；那天有訂餐、沒有別的課的孩子逐人選取消或保留。
 * 有人要少收時，沒有財務管理權限不能刪；已開帳的餐沒財務權限只能保留。
 * 不能刪：列原因，請改用停課。送出時才被擋、或名單變了，照樣列原因或重新載入。
 */
@Component({
  selector: 'app-session-delete-dialog',
  imports: [DialogFrameComponent],
  templateUrl: './session-delete-dialog.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SessionDeleteDialogComponent {
  private readonly config = inject(DynamicDialogConfig);
  private readonly ref = inject(DynamicDialogRef);
  private readonly sessionsService = inject(SessionsService);

  protected readonly canFinance = inject(AuthService).hasPermission('manage_finance');
  protected readonly session = signal<Session | null>(this.config.data?.session ?? null);
  protected readonly check = signal<SessionDeleteCheck | null>(null);
  protected readonly loadError = signal<string | null>(null);
  protected readonly submitError = signal<string | null>(null);
  protected readonly submitting = signal(false);
  /** 少收金額（報名 id → 金額）；〔改〕過的才跟建議不同 */
  protected readonly amounts = signal<Record<string, number>>({});
  /** 正在〔改〕的那位 */
  protected readonly editing = signal<string | null>(null);
  /** 改過金額、按了送出：先寫系統算多少、改成多少、送出後不能收回，再按一次才送 */
  protected readonly confirming = signal(false);
  /** 餐：學生 id → 取消或保留；沒有預設，要選完才能送 */
  protected readonly mealChoice = signal<Record<string, 'cancel' | 'keep'>>({});

  protected readonly money = money;
  protected readonly mealOptions = [
    { value: 'cancel', label: '取消這份餐' },
    { value: 'keep', label: '保留' },
  ] as const;
  /** 學生檔案開新分頁：視窗裡填到一半的不會不見（擁有者 12-31） */
  protected readonly studentUrl = (id: string) =>
    RoutesCatalog.ADMIN_STUDENT_DETAIL.absolutePath.replace(':id', id);
  protected readonly when = computed(() => {
    const c = this.check();
    return c ? `${md(c.sessionDate)} ${c.startTime}–${c.endTime}` : '';
  });
  protected readonly reasons = computed(() => {
    const c = this.check();
    return (c?.blocks ?? []).map((b) =>
      b === 'undecided'
        ? `停課名單上還有 ${c!.undecided} 位沒決定退不退，請先到停課名單決定`
        : BLOCK_TEXT[b],
    );
  });
  /** 只因為還沒決定退不退而擋：那堂已經停課了，不叫人改用停課 */
  protected readonly onlyUndecided = computed(() => {
    const b = this.check()?.blocks ?? [];
    return b.length > 0 && b.every((x) => x === 'undecided');
  });
  protected readonly rows = computed(() => this.check()?.fix.rows ?? []);
  protected readonly meals = computed(() => this.check()?.fix.meals ?? []);
  protected readonly manual = computed(() => this.check()?.fix.manual ?? []);
  /**
   * 一位學生一格：學費少收和那天的便當都有的放同一格（擁有者 12-31）。
   * 同一班同一位可能有兩筆要少收（退班後又報回來：唯一索引不含 withdrawal），便當只掛第一格
   */
  protected readonly students = computed(() => {
    const meals = new Map(this.meals().map((m) => [m.studentId, m]));
    const out: {
      key: string;
      studentId: string;
      name: string;
      row?: SessionFixRow;
      meal?: SessionFixMeal;
    }[] = this.rows().map((r) => {
      const meal = meals.get(r.studentId);
      meals.delete(r.studentId);
      return { key: r.enrollmentId, studentId: r.studentId, name: r.studentName, row: r, meal };
    });
    for (const m of meals.values())
      out.push({ key: m.studentId, studentId: m.studentId, name: m.name, meal: m });
    return out;
  });
  protected readonly fixTitle = computed(() =>
    this.rows().length > 0 && this.meals().length > 0
      ? '要少收學費、或那天訂了便當的學生：'
      : this.rows().length > 0
        ? '照堂數算學費的，要少收：'
        : '那天訂了便當、沒有別的課：',
  );
  /** 有人要少收卻沒有財務權限：不給刪 */
  protected readonly financeBlocked = computed(() => this.rows().length > 0 && !this.canFinance);
  protected readonly amountOf = (r: SessionFixRow) =>
    this.amounts()[r.enrollmentId] ?? r.suggested ?? 0;
  /** 只能改多、不能改少：系統算的到剩的學費之間（擁有者 12-30） */
  protected readonly badAmount = (r: SessionFixRow) => {
    const n = this.amountOf(r);
    return !Number.isInteger(n) || n < (r.suggested ?? 0) || n > (r.left ?? 0);
  };
  /** 系統算的已經是剩的學費：不能再改 */
  protected readonly editable = (r: SessionFixRow) =>
    this.canFinance && (r.suggested ?? 0) < (r.left ?? 0);
  protected readonly changed = computed(() =>
    this.rows().filter((r) => this.amountOf(r) !== r.suggested),
  );
  protected readonly corrects = computed(
    () =>
      this.rows().length > 0 ||
      this.meals().some((m) => this.mealChoice()[m.studentId] === 'cancel'),
  );
  protected readonly ready = computed(
    () =>
      !!this.check() &&
      this.reasons().length === 0 &&
      !this.financeBlocked() &&
      this.rows().every((r) => !this.badAmount(r)) &&
      this.meals().every((m) => !!this.mealChoice()[m.studentId]),
  );

  /** 按不下去時寫還差什麼（擁有者 12-31） */
  protected readonly missing = computed(() => {
    if (!this.check() || this.reasons().length > 0 || this.financeBlocked() || this.ready())
      return '';
    const meals = this.meals().filter((m) => !this.mealChoice()[m.studentId]).length;
    const bad = this.rows().filter((r) => this.badAmount(r)).length;
    return [
      meals > 0 ? `還有 ${meals} 份餐沒選` : '',
      bad > 0 ? `${bad} 位的少收金額不在範圍內` : '',
    ]
      .filter(Boolean)
      .join('、');
  });

  constructor() {
    this.load();
  }

  private load(): void {
    const s = this.session();
    if (!s) return;
    this.sessionsService.deleteCheck(s.id).subscribe({
      next: (c) => {
        this.check.set(c);
        this.amounts.set({});
        this.editing.set(null);
        this.mealChoice.set({});
        this.confirming.set(false);
      },
      error: (err: unknown) => this.loadError.set(extractErrorMessage(err, '讀不到這堂課')),
    });
  }

  protected close(): void {
    this.ref.close();
  }

  protected setAmount(r: SessionFixRow, value: string): void {
    this.amounts.update((a) => ({ ...a, [r.enrollmentId]: Number(value) }));
    this.confirming.set(false);
  }

  protected chooseMeal(studentId: string, choice: 'cancel' | 'keep'): void {
    this.mealChoice.update((m) => ({ ...m, [studentId]: choice }));
  }

  protected submit(): void {
    const s = this.session();
    const c = this.check();
    if (!s || !c || !this.ready() || this.submitting()) return;
    if (this.changed().length > 0 && !this.confirming()) {
      this.confirming.set(true);
      return;
    }
    this.submitting.set(true);
    this.submitError.set(null);
    this.sessionsService
      .deleteSession(s.id, {
        rows: this.rows().map((r) => ({
          enrollmentId: r.enrollmentId,
          amount: this.amountOf(r),
          expected: r.expected!,
        })),
        meals: this.meals().map((m) => ({
          studentId: m.studentId,
          cancel: this.mealChoice()[m.studentId] === 'cancel',
        })),
      })
      .subscribe({
        next: () => this.ref.close({ result: 'refresh', session: s }),
        error: (err: unknown) => {
          this.submitting.set(false);
          const body = err instanceof HttpErrorResponse ? err.error : undefined;
          if (Array.isArray(body?.blocks) && body.blocks.length > 0) {
            this.check.set({ ...c, blocks: body.blocks });
            return;
          }
          if (body?.code === 'FIX_STALE') {
            this.submitError.set('名單或帳單剛被改過，已經重新載入，請再看一次。');
            this.load();
            return;
          }
          this.submitError.set(extractErrorMessage(err, '刪除失敗') || '刪除失敗');
        },
      });
  }
}
