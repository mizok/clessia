import { Component, computed, inject, signal } from '@angular/core';
import { injectViewTransition } from '@shared/utils/view-transition.util';
import { DecimalPipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { format, parseISO } from 'date-fns';

import { ButtonModule } from 'primeng/button';
import { DatePickerModule } from 'primeng/datepicker';
import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { MessageService } from 'primeng/api';
import { SystemClockService } from '@core/system-clock.service';
import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { DynamicDialogRef } from 'primeng/dynamicdialog';

import {
  INVOICE_ITEM_TYPE_LABELS,
  InvoicesService,
  type CreateInvoiceItemInput,
  type InvoiceItemType,
} from '@core/invoices.service';
import { StudentsService, type Student } from '@core/students.service';
import { CampusContextService } from '@core/campus-context.service';
import { StudentAutocompleteComponent } from '@shared/components/student-autocomplete/student-autocomplete.component';
import {
  SettingSourceComponent,
  dueSourceValue,
} from '@shared/components/setting-source/setting-source.component';
import { OrgSettingsService } from '@core/org-settings.service';

interface DraftItem {
  /**
   * 前端用的穩定 key（#1641 項 5）：`@for` 用它 track，刪中間一列時被移掉的才是那一列。
   * 不能 track 物件本身 —— `updateItem` 每次輸入都換新物件，會讓輸入框重建而失焦。不送 API。
   */
  key: number;
  kind: ItemKind;
  /** 一律正數；折扣送出時才變負 */
  amount: number;
  note: string;
}

/**
 * 下拉的選項（擁有者 12-08）：DB 的「調整」拆成「折扣」（存負數）與「補收」（存正數），使用者只填正數。
 * 試聽不在這裡 —— 試聽單只由安排試聽開（④；API 也不收）。
 */
type ItemKind = Exclude<InvoiceItemType, 'adjustment' | 'trial'> | 'discount' | 'surcharge';
const ITEM_KIND_OPTIONS: { value: ItemKind; label: string }[] = [
  { value: 'tuition', label: INVOICE_ITEM_TYPE_LABELS.tuition },
  { value: 'meal', label: INVOICE_ITEM_TYPE_LABELS.meal },
  { value: 'session_pack', label: INVOICE_ITEM_TYPE_LABELS.session_pack },
  { value: 'misc', label: INVOICE_ITEM_TYPE_LABELS.misc },
  { value: 'discount', label: '折扣' },
  { value: 'surcharge', label: '補收' },
];

/** 送 API 的類型與帶正負的金額 */
function toApiItem(item: DraftItem): { type: InvoiceItemType; amount: number } {
  const amount = Math.round(item.amount || 0);
  if (item.kind === 'discount') return { type: 'adjustment', amount: -amount };
  if (item.kind === 'surcharge') return { type: 'adjustment', amount };
  return { type: item.kind, amount };
}

/**
 * 手動開帳。
 *
 * **這是行政的例外路徑**，不是主要路徑 —— 月繳/期繳的批次開帳走 run（A3）。
 * 手動開帳處理的是 run 涵蓋不到的個案：補開、雜項、折扣、補收。
 *
 * `dueDate` 不填就由後端用 org 的 `invoice_due_days` 算（預設 14 天，對齊
 * 「發袋後兩三週沒回音才催」的節奏）。這裡刻意不預先算好顯示 ——
 * 前端算一次、後端算一次，兩邊的預設值遲早會不一樣。
 */
@Component({
  selector: 'app-invoice-form-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    DecimalPipe,
    FormsModule,
    ButtonModule,
    DatePickerModule,
    InputNumberModule,
    InputTextModule,
    SelectModule,
    StudentAutocompleteComponent,
    SettingSourceComponent,
  ],
  templateUrl: './invoice-form-dialog.component.html',
})
export class InvoiceFormDialogComponent {
  private readonly service = inject(InvoicesService);
  /** 列表增刪的頁內 VT（#1641 項 5）：新列淡入、刪掉的淡出、其餘補位 */
  private readonly viewTransition = injectViewTransition();
  private readonly studentsService = inject(StudentsService);
  private readonly messageService = inject(MessageService);
  private readonly ref = inject(DynamicDialogRef);
  private readonly clock = inject(SystemClockService);
  private readonly orgSettings = inject(OrgSettingsService);
  private readonly campusCtx = inject(CampusContextService);

  protected readonly saving = signal(false);

  protected readonly student = signal<Student | string | null>(null);
  protected readonly studentSuggestions = signal<Student[]>([]);

  /** 開立日最晚今天、繳費期限最早開立日（#3368，API 也擋） */
  protected readonly today = parseISO(this.clock.todayTaipei());
  protected readonly issuedAt = signal(this.today);
  /** null = 交給後端用 org 設定算 */
  protected readonly dueDate = signal<Date | null>(null);
  /**
   * 期限留白時的「依設定：開立日起 N 天」（#2991 第 10 列）。只寫天數、不算日期（上面說的：日期只由後端算）；
   * 讀不到設定（沒有財務權限時 API 不給這個 key）就寫設定名
   */
  protected readonly dueSource = computed(() =>
    dueSourceValue(this.orgSettings.settings()?.invoiceDueDays),
  );

  constructor() {
    if (this.orgSettings.status() === 'unloaded') this.orgSettings.load();
  }
  protected readonly note = signal('');

  private nextItemKey = 0;
  protected readonly items = signal<DraftItem[]>([this.newItem()]);

  protected readonly itemTypeOptions = ITEM_KIND_OPTIONS;

  /** 折扣列算負的 */
  protected readonly total = computed(() =>
    this.items().reduce((sum, item) => sum + toApiItem(item).amount, 0),
  );

  protected readonly selectedStudent = computed(() => {
    const value = this.student();
    return typeof value === 'string' || value === null ? null : value;
  });

  /**
   * 算哪間分校（#3298）：沒改過就是學生唯一上課的那間，兩校都上或沒報名的看頂欄。
   * 只有一間分校可選時不出下拉，照樣送。
   */
  protected readonly campuses = this.campusCtx.campuses;
  protected readonly pickedCampusId = signal<string | null>(null);
  protected readonly campusId = computed(() => {
    const picked = this.pickedCampusId();
    if (picked) return picked;
    const names = this.selectedStudent()?.campusNames ?? [];
    const own = this.campuses().filter((c) => names.includes(c.name));
    return own.length === 1 && names.length === 1 ? own[0]!.id : this.campusCtx.id();
  });
  private readonly campusName = computed(
    () => this.campuses().find((c) => c.id === this.campusId())?.name,
  );

  protected onStudentQuery(query: string): void {
    if (!query.trim()) {
      this.studentSuggestions.set([]);
      return;
    }

    this.studentsService
      .list({ search: query, searchScope: 'student_name', pageSize: 20 })
      .subscribe({
        next: (res) => this.studentSuggestions.set(res.data),
        error: () => this.studentSuggestions.set([]),
      });
  }

  private newItem(): DraftItem {
    return { key: this.nextItemKey++, kind: 'tuition', amount: 0, note: '' };
  }

  protected addItem(): void {
    this.viewTransition(() => this.items.update((list) => [...list, this.newItem()]), {
      rows: true,
    });
  }

  protected removeItem(index: number): void {
    this.viewTransition(() => this.items.update((list) => list.filter((_, i) => i !== index)), {
      rows: true,
    });
  }

  protected updateItem<K extends keyof DraftItem>(
    index: number,
    field: K,
    value: DraftItem[K],
  ): void {
    this.items.update((list) =>
      list.map((item, i) => (i === index ? { ...item, [field]: value } : item)),
    );
  }

  protected save(): void {
    const student = this.selectedStudent();
    if (!student) {
      this.messageService.add({
        severity: 'warn',
        summary: '請選擇學生',
        detail: '輸入姓名後從清單挑一位 —— 帳單一定屬於某個學生',
      });
      return;
    }

    // 金額 0 的列是使用者按了「新增明細」卻沒填 —— 丟掉比開出一張含 0 元列的帳單好
    const items: CreateInvoiceItemInput[] = this.items()
      .filter((item) => Math.round(item.amount || 0) !== 0)
      .map((item) => ({ ...toApiItem(item), note: item.note.trim() || undefined }));

    if (items.length === 0) {
      this.messageService.add({
        severity: 'warn',
        summary: '請至少填一筆明細',
        detail: '沒有明細的帳單金額是 0，收不到錢也印不出收費袋',
      });
      return;
    }

    const dueDate = this.dueDate();
    // 先填期限、再把開立日往後改，日曆擋不到
    if (dueDate && dueDate < this.issuedAt()) {
      this.messageService.add({
        severity: 'warn',
        summary: '繳費期限早於開立日',
        detail: `期限最早是 ${format(this.issuedAt(), 'yyyy/M/d')}`,
      });
      return;
    }
    this.saving.set(true);
    this.service
      .create({
        studentId: student.id,
        campusId: this.campusId() ?? undefined,
        issuedAt: format(this.issuedAt(), 'yyyy-MM-dd'),
        // 不給 dueDate 後端才會套 org 設定；給 null 是「這張沒有到期日」
        ...(dueDate ? { dueDate: format(dueDate, 'yyyy-MM-dd') } : {}),
        note: this.note().trim() || undefined,
        items,
      })
      .subscribe({
        next: (res) => {
          this.messageService.add({
            severity: 'success',
            summary: '已開立帳單',
            // 開在別校時，頂欄這校的清單看不到它，所以寫出來
            detail: [
              student.name,
              this.campuses().length > 1 ? this.campusName() : undefined,
              `${this.total().toLocaleString('zh-TW')} 元`,
            ]
              .filter(Boolean)
              .join(' · '),
          });
          this.ref.close(res.data);
        },
        error: (err) => {
          this.messageService.add({
            severity: 'error',
            summary: '開立失敗',
            detail: err.error?.error || '請稍後再試',
          });
          this.saving.set(false);
        },
      });
  }

  protected cancel(): void {
    this.ref.close();
  }
}
