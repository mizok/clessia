import { Component, computed, inject, signal } from '@angular/core';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { ProgressSpinnerModule } from 'primeng/progressspinner';
import { TextareaModule } from 'primeng/textarea';
import { TooltipModule } from 'primeng/tooltip';
import { forkJoin, map, of, switchMap } from 'rxjs';

import { AuthService } from '@core/auth.service';
import { ContactLogsService, type ContactChannel } from '@core/contact-logs.service';
import {
  InvoicesService,
  type Invoice,
  type InvoiceDetail,
  type InvoiceParentContact,
  type InvoicePaymentInfo,
} from '@core/invoices.service';
import { RoutesCatalog } from '@core/smart-enums/routes-catalog';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { LoadFailedComponent } from '@shared/components/load-failed/load-failed.component';
import { shortDate } from '@shared/utils/schedule-effective.util';
import { contactMessage, contactSubject, mailtoHref, smsHref, telHref } from '../contact-links';
import {
  daysOverdue,
  invoicePeriodLabel,
  isOverdue,
  lastContactText,
  outstanding,
  parentReportLine,
} from '../payments.util';

export interface ContactParentDialogData {
  studentId: string;
  studentName: string | null;
  /** 從帳單詳情開的：不放「看帳單詳情」，關掉就回到詳情 */
  fromDetail?: boolean;
  /** 記下已聯絡的當下通知開窗端，列上就地換成「今天聯絡過」（#3219） */
  onContacted?: (studentId: string, at: string) => void;
}

/** 帳單＝要看那一張的詳情；`'leave'`＝去分校設定改匯款資訊（底下的詳情也要關） */
export type ContactParentDialogResult = Invoice | 'leave' | undefined;

/**
 * 聯絡家長（#3596）。**自己查這位學生全部沒繳的帳單**，不靠開窗端傳：帳單列表那一頁只有逾期的，
 * 詳情又會從學生檔案打開，兩邊手上的清單都不完整。
 *
 * 金額一律是還欠多少。家長回報已轉帳、還沒確認的那張照列，但簡訊不催、張數與總數也不含它。
 */
@Component({
  selector: 'app-contact-parent-dialog',
  imports: [
    DecimalPipe,
    DialogFrameComponent,
    FormsModule,
    LoadFailedComponent,
    NgTemplateOutlet,
    ProgressSpinnerModule,
    RouterLink,
    TextareaModule,
    TooltipModule,
  ],
  templateUrl: './contact-parent-dialog.component.html',
})
export class ContactParentDialogComponent {
  private readonly service = inject(InvoicesService);
  private readonly contactLogs = inject(ContactLogsService);
  private readonly messageService = inject(MessageService);
  private readonly auth = inject(AuthService);
  private readonly ref = inject(DynamicDialogRef);
  protected readonly data: ContactParentDialogData = inject(DynamicDialogConfig).data;
  /** 台北日期，理由見 `payments.page.ts` 同名欄位（#467） */
  private readonly today = inject(SystemClockService).todayTaipei;

  protected readonly state = signal<'loading' | 'failed' | 'ready'>('loading');
  /** 還有欠款的，期限早的在前、沒有期限的在最後 */
  protected readonly dues = signal<readonly Invoice[]>([]);
  protected readonly parents = signal<readonly InvoiceParentContact[]>([]);
  private readonly paymentInfo = signal<readonly InvoicePaymentInfo[]>([]);
  /** 各分校帳戶不一樣：簡訊逐張前面寫分校名 */
  private readonly byCampus = signal(false);
  private readonly lastContactAt = signal<string | null | undefined>(undefined);

  protected readonly total = computed(() => sumOutstanding(this.dues()));
  /** 簡訊要催的：家長回報過已轉帳的先等櫃檯確認 */
  protected readonly toRemind = computed(() => this.dues().filter((i) => !i.parentReport));
  protected readonly lastContact = computed(() =>
    lastContactText(this.lastContactAt(), this.today()),
  );

  /** 簡訊的匯款那段從哪來（#2991 第 14 列）；只給改得動的人，門檻同 setting-source 的 payment-info */
  protected readonly canEditPaymentInfo = computed(
    () => this.auth.activeRole() === 'admin' && this.auth.hasPermission('manage_finance'),
  );
  protected readonly paymentInfoHint = computed(() =>
    this.paymentInfo().length > 0
      ? '簡訊內文的匯款資訊來自分校設定，點這裡改'
      : '還沒填匯款資訊，簡訊不會帶；點這裡去填',
  );
  protected readonly campusesPath = RoutesCatalog.ADMIN_CAMPUSES.absolutePath;

  /** 行政改過的字；沒改（null）就用預帶的。簡訊、Email、複製都用同一份 */
  protected readonly messageDraft = signal<string | null>(null);
  private readonly nameInMessage = this.data.studentName ?? '貴子弟';
  protected readonly message = computed(
    () =>
      this.messageDraft() ??
      contactMessage({
        studentName: this.nameInMessage,
        dues: this.toRemind().map((i) => ({
          label: `${this.byCampus() ? `${i.campusName ?? ''} ` : ''}${this.periodOf(i)}`,
          outstanding: outstanding(i),
          dueDate: i.dueDate,
        })),
        paymentInfo: this.paymentInfo(),
      }),
  );

  protected readonly outstanding = outstanding;
  protected readonly parentReportLine = parentReportLine;
  protected readonly telHref = telHref;
  protected readonly isLate = (i: Invoice) => isOverdue(i, this.today());
  protected readonly smsHrefOf = (phone: string) => smsHref(phone, this.message());
  protected readonly mailtoHrefOf = (email: string) =>
    mailtoHref(
      email,
      contactSubject(this.nameInMessage, sumOutstanding(this.toRemind())),
      this.message(),
    );

  // 撥號／簡訊只是連結，撥出去不等於聯絡到 —— 聯絡到了才按「記下已聯絡」（#2651 N-10）。
  // 管道跟著最後點的連結：電話記 phone，簡訊／email 記 other（contact_channel 沒有這兩種）
  private lastChannel: ContactChannel = 'phone';
  protected readonly recording = signal(false);
  protected readonly recordedAt = signal<string | null>(null);
  protected readonly recordFailed = signal(false);
  /** 沒有登記家長、或沒有欠款，就沒有聯絡可記 */
  protected readonly canRecord = computed(
    () =>
      this.state() === 'ready' &&
      this.dues().length > 0 &&
      this.parents().length > 0 &&
      this.recordedAt() === null,
  );

  constructor() {
    this.load();
  }

  protected load(): void {
    this.state.set('loading');
    this.service
      .list({ studentId: this.data.studentId, outstanding: true, pageSize: 200 })
      .pipe(
        map(({ data }) => data.filter((i) => outstanding(i) > 0).sort(byDueDate)),
        switchMap((dues) => {
          // 家長與匯款資訊只有單張 GET 帶。匯款資訊跟分校走（一張帳單只屬於一間，#3298）：每間各讀一張
          const reminding = dues.filter((i) => !i.parentReport);
          const perCampus = new Map(
            (reminding.length > 0 ? reminding : dues.slice(0, 1)).map((i) => [i.campusId, i.id]),
          );
          const details = [...perCampus.values()].map((id) =>
            this.service.get(id).pipe(map((res) => res.data)),
          );
          return (details.length > 0 ? forkJoin(details) : of([])).pipe(
            map((loaded) => ({ dues, loaded })),
          );
        }),
      )
      .subscribe({
        next: ({ dues, loaded }) => {
          this.dues.set(dues);
          this.lastContactAt.set(dues[0]?.lastContactAt);
          this.parents.set(loaded[0]?.parents ?? []);
          const { info, byCampus } = campusPaymentInfo(loaded);
          this.paymentInfo.set(info);
          this.byCampus.set(byCampus);
          this.state.set('ready');
        },
        error: () => this.state.set('failed'),
      });
  }

  /** 期限另外寫，名字裡不再帶一次「· 7/15 到期」 */
  protected periodOf(invoice: Invoice): string {
    return invoicePeriodLabel({ items: invoice.items });
  }

  protected dueText(invoice: Invoice): string {
    if (!invoice.dueDate) return '沒有設期限';
    const due = `期限 ${shortDate(invoice.dueDate)}`;
    const late = daysOverdue(invoice, this.today());
    return late > 0 ? `逾期 ${late} 天（${due}）` : due;
  }

  protected pickChannel(channel: ContactChannel): void {
    this.lastChannel = channel;
  }

  protected recordContact(): void {
    if (this.recording()) return;
    this.recording.set(true);
    this.recordFailed.set(false);
    const { studentId } = this.data;
    this.contactLogs.create({ studentId, channel: this.lastChannel }).subscribe({
      next: ({ data }) => {
        this.lastContactAt.set(data.createdAt);
        this.recordedAt.set(
          new Intl.DateTimeFormat('zh-TW', {
            timeZone: 'Asia/Taipei',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).format(new Date(data.createdAt)),
        );
        this.data.onContacted?.(studentId, data.createdAt);
        this.recording.set(false);
      },
      error: () => {
        this.recordFailed.set(true);
        this.recording.set(false);
      },
    });
  }

  /** 桌機撥不出去（#1625）：一鍵複製號碼或整段內文 */
  protected copy(text: string, what: string): void {
    navigator.clipboard?.writeText(text).then(
      () => this.messageService.add({ severity: 'success', summary: `已複製${what}` }),
      () => this.messageService.add({ severity: 'error', summary: '複製失敗', detail: text }),
    );
  }

  /** 剛記下的聯絡時間一起帶過去，詳情不會還寫舊的 */
  protected openInvoice(invoice: Invoice): void {
    this.close({ ...invoice, lastContactAt: this.lastContactAt() });
  }

  protected close(result?: ContactParentDialogResult): void {
    this.ref.close(result);
  }
}

const sumOutstanding = (invoices: readonly Invoice[]) =>
  invoices.reduce((sum, i) => sum + outstanding(i), 0);

const byDueDate = (a: Invoice, b: Invoice) =>
  (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999');

/**
 * 要催的帳單各分校的匯款資訊。每間都一樣（或只有一間）就寫一次、不標分校；
 * 不一樣就逐間寫、簡訊的每一張也標分校 —— 有一間沒填也算不一樣，不然家長會把那間的錢匯到別間（#3644 二讀）
 */
function campusPaymentInfo(details: readonly InvoiceDetail[]): {
  info: InvoicePaymentInfo[];
  byCampus: boolean;
} {
  const texts = details.map((d) => d.paymentInfo[0]?.text ?? null);
  if (new Set(texts).size > 1) {
    return {
      byCampus: true,
      info: details.map((d, i) => ({
        campusName: d.campusName ?? '',
        text: texts[i] ?? '請洽櫃檯',
      })),
    };
  }
  return { byCampus: false, info: texts[0] ? [{ campusName: null, text: texts[0] }] : [] };
}
