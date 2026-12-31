import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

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
const money = (n: number) => n.toLocaleString('en-US');

/**
 * 刪除一堂（排錯了，#3481；擁有者 12-30 定案）：先問伺服器能不能刪、要更正什麼。
 * 能刪：會通知家長「課表更正」；照堂數折算的人列出少收（系統算的，財務只能〔改〕多）；改過金額的送出前再確認一次（送出後不能收回）；那天有訂餐、沒有別的課的孩子逐人選取消或保留。
 * 只有課程管理＋財務管理兩個都有的人看得到入口（擁有者 12-31，#3705；伺服器也擋），所以這裡不分權限。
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
  /** 〔看帳單〕：收費頁帶 `?invoice=` 直接開那張（同全站搜尋） */
  protected readonly invoiceUrl = (id: string) =>
    `${RoutesCatalog.ADMIN_PAYMENTS.absolutePath}?invoice=${encodeURIComponent(id)}`;
  /** 少收那句的「3 月」「這一期」：照那張帳單（月繳就是那堂所在的月，擁有者 12-31「月份照實際帶」） */
  protected readonly termLabel = (r: SessionFixRow) =>
    r.term ? '這一期' : ` ${Number(this.check()!.sessionDate.slice(5, 7))} 月`;
  /** 每格第一句寫照堂數算的真正原因（擁有者 01-01，#3481）；原因由後端判，畫面不看報名日期猜 */
  protected readonly fixLead = (r: SessionFixRow) => {
    const p = this.termLabel(r);
    switch (r.reason?.kind) {
      case 'joined':
        return `${r.studentName}是${p}中途加入的，所以${p}的學費照堂數算，這堂課也算進去了。`;
      case 'leaving':
        return `${r.studentName}只上到 ${md(r.reason.until)}，所以${p}的學費照堂數算，這堂課也算進去了。`;
      case 'other':
        return `${r.studentName}${p}的學費是照堂數算的，這堂課也算進去了。`;
      default:
        return `${r.studentName}${p}的學費，已經把這堂課算進去了。`;
    }
  };
  /** 有人要少收或有人工填的：名單下面寫「其他同學」、只有便當的那格加一句（討論席 01-01） */
  private readonly someTuition = computed(() => this.rows().length > 0 || this.manual().length > 0);
  private readonly manualIds = computed(() => new Set(this.manual().map((m) => m.studentId)));
  /** 名單下面一直看得到的那句（擁有者 01-01）；排在人工填的格子後面 */
  protected readonly othersLine = computed(() =>
    this.someTuition() ? '其他同學的學費不用改。' : '大家的學費都不用改。',
  );
  /** 只有便當、沒有要少收的那格第一行「學費不用改，只要選便當。」：人工填的不寫（他的學費要看），大家都不用改時也不寫 */
  protected readonly mealOnlyNote = (s: { studentId: string; row?: SessionFixRow }) =>
    !s.row && this.someTuition() && !this.manualIds().has(s.studentId);
  /** 〔為什麼？〕點開的那句：照天數折算的機構優先；再看這班月繳、期繳、混著（擁有者 01-01，討論席） */
  protected readonly whyLine = computed(() => {
    const fix = this.check()?.fix;
    if (fix?.basis === 'days') return '學費是照天數算的，不看堂數，少這一堂，金額也一樣。';
    if (fix?.billing === 'period')
      return '整期都有上的同學，繳的是這一期固定的學費，少這一堂，金額也一樣。';
    if (fix?.billing === 'mixed')
      return '從頭到尾都有上的同學，繳的是固定的學費，少這一堂，金額也一樣。';
    return '整個月都有上的同學，繳的是固定的月費，少這一堂，金額也一樣。';
  });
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
  protected readonly amountOf = (r: SessionFixRow) => this.amounts()[r.enrollmentId] ?? r.suggested;
  /** 只能改多、不能改少：系統算的到剩的學費之間（擁有者 12-30） */
  protected readonly badAmount = (r: SessionFixRow) => {
    const n = this.amountOf(r);
    return !Number.isInteger(n) || n < r.suggested || n > r.left;
  };
  /** 系統算的已經是剩的學費：不能再改 */
  protected readonly editable = (r: SessionFixRow) => r.suggested < r.left;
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
      this.rows().every((r) => !this.badAmount(r)) &&
      this.meals().every((m) => !!this.mealChoice()[m.studentId]),
  );

  /** 按不下去時寫還差什麼（擁有者 12-31） */
  protected readonly missing = computed(() => {
    if (!this.check() || this.reasons().length > 0 || this.ready()) return '';
    const meals = this.meals().filter((m) => !this.mealChoice()[m.studentId]).length;
    const bad = this.rows().filter((r) => this.badAmount(r)).length;
    return [
      meals > 0 ? `還有 ${meals} 位的便當沒有選` : '',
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
          expected: r.expected,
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
