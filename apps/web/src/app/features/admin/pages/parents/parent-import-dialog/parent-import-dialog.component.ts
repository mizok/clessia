import { CommonModule } from '@angular/common';
import { operationErrorMessage } from '@shared/utils/api-error.util';
import { InlineNoticeComponent } from '@shared/components/inline-notice/inline-notice.component';
import {
  SameNameConfirmComponent,
  sameNameMeta,
} from '@shared/components/same-name-confirm/same-name-confirm.component';
import type { SameNameChoice, SameNameList } from '@core/students.service';
import { Component, computed, inject, signal } from '@angular/core';
import { isValid, parseISO } from 'date-fns';
import { finalize, firstValueFrom } from 'rxjs';
import { ButtonModule } from 'primeng/button';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';

import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import { ProgressSpinnerModule } from 'primeng/progressspinner';
import { TableModule } from 'primeng/table';
import { TagModule } from 'primeng/tag';
import { AppVersionService } from '@core/app-version.service';
import { AuthService } from '@core/auth.service';
import { ClassesService, type Class } from '@core/classes.service';
import type { BatchPlan } from '@core/enrollments.service';
import { SelectFieldComponent } from '@shared/components/select-field/select-field.component';
import { SystemClockService } from '@core/system-clock.service';
import { BatchPlanFieldsComponent } from '../../enrollments/batch-plan-fields/batch-plan-fields.component';
import { batchInvoicedText } from '../../enrollments/fee-template-options.util';
import { importFileTooLarge } from '@shared/utils/import-file-limit.util';
/**
 * **`xlsx` 只在真的要解析檔案時才載入。**
 *
 * 靜態 import 的話，`parents.page.ts` 靜態引用這個 dialog → 打開「家長管理」就會下載
 * SheetJS 的 **337 kB（傳輸 96 kB）**，而多數人進這一頁只是看名單，從來不匯入。
 * 見 `kb/wiki/lessons/root-component-pins-the-bundle.md`：靜態可達就是會下載。
 */
type XLSXModule = typeof import('xlsx');
import {
  ParentsService,
  type BatchImportResponse,
  type BatchImportRow,
  type BatchCheckRow,
  type BatchCheckResponse,
} from '@core/parents.service';

/**
 * 家長匯入一次最多幾列（#2540 補償控制，計畫席 11-18 裁）。解析完立刻擋，不進後續對應與預檢。
 */
export const MAX_PARENT_IMPORT_ROWS = 2000;

// 年級對照表
const GRADE_MAP: Record<string, string> = {
  小一: 'P1',
  小二: 'P2',
  小三: 'P3',
  小四: 'P4',
  小五: 'P5',
  小六: 'P6',
  國一: 'J1',
  國二: 'J2',
  國三: 'J3',
  高一: 'S1',
  高二: 'S2',
  高三: 'S3',
};

// 性別對照表
const GENDER_MAP: Record<string, string> = {
  男: 'male',
  女: 'female',
  不提供: 'prefer_not_to_say',
};

const VALID_GRADE_CODES = new Set(Object.values(GRADE_MAP));

interface ParsedRow {
  index: number;
  parentName: string;
  parentPhone: string;
  parentEmail: string;
  parentNotes: string;
  studentName: string;
  studentGrade: string;
  studentSchool: string;
  studentBirthday: string;
  studentGender: string;
  errors: string[];
  warnings: string[];
  mergeNote: string | null;
  skipped: boolean; // 家長+學生皆已存在，無需匯入
  skipReason: string; // skipped = true 時的顯示訊息
  /** #3762：孩子跟系統裡的學生同名（預檢或匯入 409 帶回來），要選了才能匯入 */
  sameName: SameNameList | null;
  sameNameChoice: SameNameChoice | null;
}

@Component({
  selector: 'app-parent-import-dialog',
  standalone: true,
  imports: [
    DialogFrameComponent,
    CommonModule,
    ButtonModule,
    TableModule,
    TagModule,
    ProgressSpinnerModule,
    InlineNoticeComponent,
    SelectFieldComponent,
    BatchPlanFieldsComponent,
    SameNameConfirmComponent,
  ],
  templateUrl: './parent-import-dialog.component.html',
})
export class ParentImportDialogComponent {
  /** `parseExcelFile` 動態載入後存下來，供 `toBirthdayString` 讀 Excel 的日期序列值 */
  private xlsx: XLSXModule | null = null;

  private readonly ref = inject(DynamicDialogRef);
  /** 頁面傳進來的 `onImported`（#1007）。可選：對話框單獨測試時沒有 */
  private readonly config = inject(DynamicDialogConfig, { optional: true }) as DynamicDialogConfig<{
    onImported?: () => void;
    /** 結果頁點家長名字（#2849）：頁面開家長詳情 */
    openParent?: (parent: { id: string; name: string }) => void;
    /** 結果頁〔登入連結〕：頁面產生 QR／連結 */
    issueLoginLink?: (parent: { id: string; name: string }) => void;
  }> | null;
  private readonly parentsService = inject(ParentsService);
  private readonly version = inject(AppVersionService);

  /**
   * #2849：孩子沒報名就不屬於任何分校 —— 受分校限制的人匯入完自己找不回來，所以他們**一定要選班**
   * （判準同後端：沒有 `all_campuses` 的管理員受限；後端 400 CLASS_REQUIRED 再守一次）。
   * 不受限的人可以不選，孩子在學生頁「未報名」、家長在「孩子未報名」找得到。
   */
  protected readonly classRequired = !inject(AuthService).hasPermission('all_campuses');
  /** '' ＝ 先不報名（只有不受限的人有這個選項） */
  protected readonly classId = signal<string | null>(null);
  protected readonly plan = signal<BatchPlan | null>(null);
  protected readonly invoicedText = batchInvoicedText;
  protected readonly today = inject(SystemClockService).todayTaipei();
  private readonly classes = signal<readonly Class[]>([]);
  protected readonly classOptions = computed(() => [
    ...(this.classRequired ? [] : [{ label: '先不報名，只建家長和孩子', value: '' }]),
    ...this.classes().map((c) => ({
      label:
        [c.courseName, c.name].filter(Boolean).join(' ') +
        (c.campusName ? `（${c.campusName}）` : ''),
      value: c.id,
    })),
  ]);
  /** 還差什麼才能送出；null＝可以送 */
  protected readonly enrollMissing = computed(() => {
    const id = this.classId();
    if (!id) return this.classRequired ? '還沒選班' : null;
    return this.plan() ? null : '還沒填好方案';
  });
  /** 伺服器擋下整批（名額、方案…）的原因，照原文顯示 */
  protected readonly submitError = signal<string | null>(null);
  /** 結果頁：這次匯入到的家長（去重、照 Excel 順序） */
  protected readonly importedParents = computed(() => {
    const result = this.submitResult();
    if (!result) return [];
    const seen = new Map<string, { id: string; name: string; children: string[] }>();
    for (const r of result.results) {
      if (r.status !== 'success' || !r.parentId) continue;
      const row = this.submittedRows()[r.rowIndex];
      const entry = seen.get(r.parentId) ?? {
        id: r.parentId,
        name: row?.parentName ?? '',
        children: [],
      };
      // 重複列回同一位學生，名字只列一次
      if (row && !entry.children.includes(row.studentName)) entry.children.push(row.studentName);
      seen.set(r.parentId, entry);
    }
    return [...seen.values()];
  });
  private readonly submittedRows = signal<BatchImportRow[]>([]);

  constructor() {
    inject(ClassesService)
      .list({ isActive: true, pageSize: 0 })
      .subscribe({ next: (res) => this.classes.set(res.data), error: () => undefined });
  }

  /** 殼的標題：開窗端的 header（開窗端 `showHeader: false`） */
  protected readonly title = this.config?.header ?? '匯入學生與家長';
  protected readonly step = signal<1 | 2 | 3 | 4>(1);
  protected readonly rows = signal<ParsedRow[]>([]);
  protected readonly submitting = signal(false);
  protected readonly submitResult = signal<BatchImportResponse | null>(null);
  protected readonly dragging = signal(false);
  /** 選檔那一步擋下來的原因（檔案太大、列數太多）；null＝沒擋 */
  protected readonly fileError = signal<string | null>(null);
  // 記錄每筆送出行對應的原始 Excel 序號（1-based），用於結果頁顯示
  protected readonly submittedIndexes = signal<number[]>([]);

  /** #3762：要匯入、孩子同名、還沒選的列 */
  protected readonly sameNameRows = computed(() =>
    this.rows().filter((row) => row.errors.length === 0 && !row.skipped && row.sameName),
  );
  protected readonly sameNamePending = computed(() =>
    this.sameNameRows().filter((row) => !row.sameNameChoice),
  );
  protected chooseSameName(index: number, choice: SameNameChoice | null): void {
    this.rows.update((rows) =>
      rows.map((row) => (row.index === index ? { ...row, sameNameChoice: choice } : row)),
    );
  }
  /** 選好的那一列縮成一行：「王小明是這位：國二 · 景美國中 · 編號 3F2A」或「王小明是另一位，照樣新增」 */
  protected sameNameChosenText(row: ParsedRow): string {
    const c = row.sameNameChoice;
    if (!c || c === 'new') return `${row.studentName}是另一位，照樣新增`;
    const s = row.sameName?.students.find((x) => x.studentId === c.studentId);
    return s ? `${row.studentName}是這位：${sameNameMeta(s)}` : `${row.studentName}是原本那位`;
  }
  /** 結果頁：掛到原本學生的列（沒建、沒報名、沒開帳單） */
  protected readonly linkedRows = computed(() =>
    (this.submitResult()?.results ?? [])
      .filter((r) => r.linkedExisting)
      .map((r) => ({
        index: this.submittedIndexes()[r.rowIndex],
        name: this.submittedRows()[r.rowIndex]?.studentName ?? '',
        parent: this.submittedRows()[r.rowIndex]?.parentName ?? '',
      })),
  );
  /** 送出時有沒有選班（結果頁的說法不一樣） */
  protected readonly submittedWithEnroll = signal(false);

  protected readonly hasErrors = computed(() => this.rows().some((row) => row.errors.length > 0));
  protected readonly importableCount = computed(
    () => this.rows().filter((row) => row.errors.length === 0 && !row.skipped).length,
  );
  protected readonly parentsCount = computed(() =>
    this.countDistinctParents(this.rows().filter((r) => r.errors.length === 0 && !r.skipped)),
  );
  protected readonly failedCount = computed(() => {
    const result = this.submitResult();
    if (!result) return 0;
    return result.results.filter((item) => item.status === 'failed').length;
  });

  protected onFileChange(event: Event): void {
    const target = event.target as HTMLInputElement;
    const file = target.files?.[0];
    if (!file) return;
    void this.processFile(file); // processFile 自己 try/catch，錯誤顯示在 fileError／退回選檔
    target.value = '';
  }

  protected onDragOver(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.dragging.set(true);
  }

  protected onDragLeave(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.dragging.set(false);
  }

  protected onDrop(event: DragEvent): void {
    event.preventDefault();
    event.stopPropagation();
    this.dragging.set(false);
    const file = event.dataTransfer?.files?.[0];
    if (!file) return;
    void this.processFile(file); // processFile 自己 try/catch，錯誤顯示在 fileError／退回選檔
  }

  /**
   * 跟系統既有家長的衝突預檢沒做成（#2232）。原本失敗被吞成「沒有衝突」：預覽不標同名家長、
   * 已存在的學生，畫面卻看不出少了這一步。現在照樣讓人看預覽，但上方明說、可以重新檢查
   */
  protected readonly dbCheckFailed = signal(false);
  protected readonly dbCheckReason = signal('');
  private lastFile: File | null = null;

  /** 重新跑一次（從同一個檔案重新解析＋預檢） */
  protected async recheck(): Promise<void> {
    if (this.lastFile) await this.processFile(this.lastFile);
  }

  private async processFile(file: File): Promise<void> {
    this.lastFile = file;
    this.fileError.set(null);
    const tooLarge = importFileTooLarge(file);
    if (tooLarge) {
      this.fileError.set(tooLarge);
      return;
    }
    try {
      const sheetRows = await this.parseExcelFile(file);
      const sheetData = this.dataRowsAfterHeader(sheetRows);
      if (!sheetData) {
        this.fileError.set(
          '找不到標題列：「家長姓名」要在第 1 欄、「學生姓名」要在第 5 欄。請照範本的欄位順序補上標題列再匯入。',
        );
        this.rows.set([]);
        this.step.set(1);
        return;
      }
      const dataRowCount = sheetData.length;
      if (dataRowCount > MAX_PARENT_IMPORT_ROWS) {
        this.fileError.set(
          `一次最多匯入 ${MAX_PARENT_IMPORT_ROWS} 列，這份檔案有 ${dataRowCount} 列，請分批匯入`,
        );
        this.rows.set([]);
        this.step.set(1);
        return;
      }
      const parsedRows = this.parseRows(sheetData);

      // DB 衝突預檢（靜默降級：API 失敗不阻擋流程）
      const checkableRows = parsedRows
        .map((row, originalIndex) => ({ row, originalIndex }))
        .filter(({ row }) => row.errors.length === 0);
      const checkRows: BatchCheckRow[] = checkableRows.map(({ row }) => ({
        parentName: row.parentName,
        parentPhone: row.parentPhone || undefined,
        parentEmail: row.parentEmail || undefined,
        studentName: row.studentName || undefined,
        rowNumber: row.index,
        studentGrade: this.toGradeCode(row.studentGrade) ?? undefined,
        studentSchool: row.studentSchool || undefined,
        studentBirthday: row.studentBirthday || undefined,
        studentGender: this.toGenderCode(row.studentGender) ?? undefined,
      }));

      const checked: BatchCheckResponse | null =
        checkRows.length > 0
          ? await firstValueFrom(this.parentsService.batchCheck(checkRows)).catch((err) => {
              // 沒檢查成的原因照實說（#2924 A4：403 原本也寫成「連線出了問題」）
              this.dbCheckReason.set(operationErrorMessage(err, '檢查重複'));
              return null;
            })
          : { warnings: [], errors: [] };
      this.dbCheckFailed.set(checked === null);
      const dbResult: BatchCheckResponse = checked ?? { warnings: [], errors: [] };

      for (const w of dbResult.warnings) {
        const mappedRowIndex = checkableRows[w.rowIndex]?.originalIndex;
        if (mappedRowIndex === undefined || !parsedRows[mappedRowIndex]) continue;

        if (w.type === 'student_already_exists' || w.type === 'duplicate_in_file') {
          parsedRows[mappedRowIndex].skipped = true;
          parsedRows[mappedRowIndex].skipReason = w.message;
          parsedRows[mappedRowIndex].warnings.push(w.message);
        } else {
          parsedRows[mappedRowIndex].warnings.push(w.message);
        }
      }
      for (const m of dbResult.sameName ?? []) {
        const row = parsedRows[checkableRows[m.rowIndex]?.originalIndex ?? -1];
        if (!row) continue;
        row.sameName = { students: m.students, hiddenElsewhere: m.hiddenElsewhere };
        // 要併進的家長本來就有這位孩子：就是他，不用問
        row.sameNameChoice = m.existingChildId ? { studentId: m.existingChildId } : null;
      }
      for (const e of dbResult.errors) {
        const mappedRowIndex = checkableRows[e.rowIndex]?.originalIndex;
        if (mappedRowIndex === undefined) continue;
        parsedRows[mappedRowIndex]?.errors.push(e.message);
      }

      this.rows.set(parsedRows);
      this.submitResult.set(null);
      this.step.set(2);
    } catch (error: unknown) {
      // 舊分頁要不到 xlsx 的 chunk（#1718）：亮新版提示條；畫面一樣退回選檔那一步
      if (!this.version.recoverFromImportFailure(error)) console.error('解析 Excel 失敗:', error);
      this.rows.set([]);
      this.step.set(1);
    }
  }

  protected onSubmit(): void {
    const importableRows = this.rows().filter((row) => row.errors.length === 0 && !row.skipped);
    const batchRows: BatchImportRow[] = importableRows.map((row) => {
      const gradeCode = this.toGradeCode(row.studentGrade) ?? row.studentGrade;
      const genderCode = this.toGenderCode(row.studentGender);
      return {
        parentName: row.parentName,
        parentPhone: row.parentPhone || undefined,
        parentEmail: row.parentEmail || undefined,
        parentNotes: row.parentNotes || undefined,
        studentName: row.studentName,
        studentGrade: gradeCode,
        studentSchool: row.studentSchool,
        studentBirthday: row.studentBirthday || undefined,
        studentGender: genderCode ?? undefined,
        rowNumber: row.index,
        ...(row.sameNameChoice ? { sameName: row.sameNameChoice } : {}),
      };
    });
    this.submittedIndexes.set(importableRows.map((row) => row.index));
    this.submittedRows.set(batchRows);

    if (batchRows.length === 0 || this.enrollMissing() || this.sameNamePending().length) return;
    const classId = this.classId();
    const plan = this.plan();
    const enroll = classId && plan ? { classId, ...plan } : undefined;

    this.submitting.set(true);
    this.submitError.set(null);
    this.submittedWithEnroll.set(!!enroll);
    this.step.set(3);

    this.parentsService
      .batchImport(batchRows, enroll)
      .pipe(finalize(() => this.submitting.set(false)))
      .subscribe({
        next: (result) => {
          console.log('[batch-import] result:', result);
          const failed = result.results.filter((r) => r.status === 'failed');
          if (failed.length > 0) {
            console.error('[batch-import] failed rows:', failed);
          }
          this.submitResult.set(result);
          this.step.set(4);
          // #1007：有任何一筆成功就請頁面立刻刷新 —— 不等「完成」，因為 X 不經過它
          if (result.results.some((r) => r.status !== 'failed')) {
            this.config?.data?.onImported?.();
          }
        },
        error: (error: unknown) => {
          console.error('[batch-import] HTTP error:', error);
          // 預檢之後才有人新增了同名的學生：把名單放回那幾列，請人選完再送
          const sameRows = (
            error as {
              error?: { code?: string; rows?: Array<SameNameList & { rowIndex: number }> };
            }
          )?.error;
          if (sameRows?.code === 'SAME_NAME_STUDENTS' && sameRows.rows) {
            const byIndex = new Map(
              sameRows.rows.map((r) => [importableRows[r.rowIndex]?.index, r] as const),
            );
            this.rows.update((rows) =>
              rows.map((row) => {
                const hit = byIndex.get(row.index);
                return hit
                  ? {
                      ...row,
                      sameName: { students: hit.students, hiddenElsewhere: hit.hiddenElsewhere },
                      sameNameChoice: null,
                    }
                  : row;
              }),
            );
            this.submitError.set('有孩子跟系統裡的學生同名，請在上面逐列確認是不是同一位。');
            this.step.set(2);
            return;
          }
          // 整批沒建（名額不夠、方案不符…）：伺服器的原因照原文，對話框留在名單這一步
          const message = (error as { error?: { error?: string } })?.error?.error;
          this.submitError.set(message ?? '匯入沒有完成，請再試一次');
          this.step.set(2);
        },
      });
  }

  protected openParent(parent: { id: string; name: string }): void {
    this.config?.data?.openParent?.(parent);
  }

  protected issueLoginLink(parent: { id: string; name: string }): void {
    this.config?.data?.issueLoginLink?.(parent);
  }

  protected onClose(): void {
    this.ref.close();
  }

  protected onDone(): void {
    this.ref.close('imported');
  }

  private async parseExcelFile(file: File): Promise<unknown[][]> {
    const isCsv = file.name.toLowerCase().endsWith('.csv');
    // 使用者已經選了檔案才走到這裡 —— 這時候載入是安全的，也是唯一需要它的時刻
    const XLSX: XLSXModule = await import('xlsx');
    // `toBirthdayString` 在對應每一列時要用 `SSF`，而它在解析之後才會跑到。
    // 存起來而不是再 import 一次 —— 動態 import 有快取，但語意上這是同一次解析。
    this.xlsx = XLSX;

    return new Promise<unknown[][]>((resolve, reject) => {
      const reader = new FileReader();

      reader.onload = () => {
        try {
          const result = reader.result;
          let workbook: ReturnType<XLSXModule['read']>;

          if (isCsv) {
            if (typeof result !== 'string') {
              reject(new Error('CSV 內容讀取失敗'));
              return;
            }
            // **`raw: true` 不能拿掉。** CSV 沒有型別，xlsx 預設會替你推斷 ——
            // `0987654321` 會變成數字 `987654321`，前導零消失，然後電話驗證
            // report「需為 09 開頭 10 碼」。行政看著自己檔案裡明明正確的號碼，
            // 而錯誤訊息指著一個他沒寫過的值。
            workbook = XLSX.read(result, { type: 'string', raw: true });
          } else {
            if (!(result instanceof ArrayBuffer)) {
              reject(new Error('Excel 內容讀取失敗'));
              return;
            }
            workbook = XLSX.read(result, { type: 'array' });
          }

          const firstSheetName = workbook.SheetNames[0];
          if (!firstSheetName) {
            resolve([]);
            return;
          }

          const firstSheet = workbook.Sheets[firstSheetName];
          const rawRows = XLSX.utils.sheet_to_json<unknown[]>(firstSheet, {
            header: 1,
            defval: '',
          });
          resolve(rawRows as unknown[][]);
        } catch (error) {
          reject(error);
        }
      };

      reader.onerror = () => {
        reject(reader.error ?? new Error('檔案讀取錯誤'));
      };

      if (isCsv) {
        reader.readAsText(file, 'UTF-8');
      } else {
        reader.readAsArrayBuffer(file);
      }
    });
  }

  /**
   * 標題列用內容認（#3301）：原本固定跳過前兩列，少了標題列的檔案第一位學生就無聲消失。
   * 欄位照位置讀，所以兩個姓名欄要在對的位置才算標題列。範本的說明列（「必填」）有就跳過。
   * 認不出標題列回 null；空檔案不算。
   */
  private dataRowsAfterHeader(sheetRows: unknown[][]): unknown[][] | null {
    const first = sheetRows.findIndex((row) => this.hasAnyData(row));
    if (first === -1) return [];
    const header = sheetRows[first]!;
    const isHeader =
      this.readText(header[0]).startsWith('家長姓名') &&
      this.readText(header[4]).startsWith('學生姓名');
    if (!isHeader) return null;
    const rest = sheetRows.slice(first + 1);
    return this.readText(rest[0]?.[0]) === '必填' ? rest.slice(1) : rest;
  }

  private parseRows(sheetRows: unknown[][]): ParsedRow[] {
    const dataRows = sheetRows.filter((row) => this.hasAnyData(row));
    const parsedRows = dataRows.map((row, index) => this.parseSingleRow(row, index + 1));

    this.applySameNameWarnings(parsedRows);
    this.applyMergeNotes(parsedRows);

    return parsedRows;
  }

  private parseSingleRow(row: unknown[], index: number): ParsedRow {
    const parentName = this.readText(row[0]);
    const parentPhone = this.normalizePhone(this.readText(row[1]));
    const parentEmail = this.normalizeEmail(this.readText(row[2]));
    const parentNotes = this.readText(row[3]);
    const studentName = this.readText(row[4]);
    const studentGrade = this.readText(row[5]);
    const studentSchool = this.readText(row[6]);
    const studentBirthday = this.toBirthdayString(row[7]);
    const studentGender = this.readText(row[8]);

    const errors: string[] = [];

    if (!parentName) errors.push('家長姓名不可空白');
    if (!studentName) errors.push('學生姓名不可空白');
    if (!this.toGradeCode(studentGrade)) errors.push('學生年級格式不正確');
    if (!studentSchool) errors.push('學生就讀學校不可空白');
    if (!parentEmail && !parentPhone) errors.push('家長電話與 Email 不可同時空白');
    if (parentPhone && !/^09\d{8}$/.test(parentPhone))
      errors.push('家長電話格式錯誤（需為 09 開頭 10 碼）');
    if (parentEmail && !this.isValidEmail(parentEmail)) errors.push('家長 Email 格式錯誤');
    // 2/30 這種不存在的日子也要在這一列標出來：送出去後端會整批擋下（#3356）
    if (
      studentBirthday &&
      !(/^\d{4}-\d{2}-\d{2}$/.test(studentBirthday) && isValid(parseISO(studentBirthday)))
    )
      errors.push('學生生日格式錯誤（需為 YYYY-MM-DD，如 2010-05-20）');

    return {
      index,
      parentName,
      parentPhone,
      parentEmail,
      parentNotes,
      studentName,
      studentGrade,
      studentSchool,
      studentBirthday,
      studentGender,
      errors,
      warnings: [],
      mergeNote: null,
      skipped: false,
      skipReason: '',
      sameName: null,
      sameNameChoice: null,
    };
  }

  private applySameNameWarnings(rows: ParsedRow[]): void {
    const rowsByName = new Map<string, ParsedRow[]>();

    for (const row of rows) {
      const nameKey = row.parentName.trim();
      if (!nameKey) continue;
      const bucket = rowsByName.get(nameKey) ?? [];
      bucket.push(row);
      rowsByName.set(nameKey, bucket);
    }

    for (const sameNameRows of rowsByName.values()) {
      if (sameNameRows.length <= 1) continue;

      for (let i = 0; i < sameNameRows.length; i += 1) {
        const current = sameNameRows[i];
        let hasConflict = false;

        for (let j = 0; j < sameNameRows.length; j += 1) {
          if (i === j) continue;
          if (this.hasDifferentContacts(current, sameNameRows[j])) {
            hasConflict = true;
            break;
          }
        }

        if (hasConflict) {
          current.warnings.push('同名家長但聯絡資訊不同');
        }
      }
    }
  }

  private applyMergeNotes(rows: ParsedRow[]): void {
    const phoneFirstRowMap = new Map<string, number>();
    const emailFirstRowMap = new Map<string, number>();

    for (const row of rows) {
      const mergeTargets: number[] = [];

      if (row.parentPhone && phoneFirstRowMap.has(row.parentPhone)) {
        mergeTargets.push(phoneFirstRowMap.get(row.parentPhone) as number);
      }
      if (row.parentEmail && emailFirstRowMap.has(row.parentEmail)) {
        mergeTargets.push(emailFirstRowMap.get(row.parentEmail) as number);
      }

      const mergeTargetRow = mergeTargets.length > 0 ? Math.min(...mergeTargets) : null;
      if (mergeTargetRow !== null) {
        row.mergeNote = `將與第 ${mergeTargetRow} 行合併至同一家長帳號`;
      }

      const baseRow = mergeTargetRow ?? row.index;
      if (row.parentPhone && !phoneFirstRowMap.has(row.parentPhone)) {
        phoneFirstRowMap.set(row.parentPhone, baseRow);
      }
      if (row.parentEmail && !emailFirstRowMap.has(row.parentEmail)) {
        emailFirstRowMap.set(row.parentEmail, baseRow);
      }
    }
  }

  private countDistinctParents(rows: ParsedRow[]): number {
    const nodeParent = new Map<string, string>();
    let rowsWithoutContact = 0;

    const ensureNode = (node: string): void => {
      if (!nodeParent.has(node)) nodeParent.set(node, node);
    };

    const findRoot = (node: string): string => {
      let root = node;
      while (nodeParent.get(root) !== root) {
        root = nodeParent.get(root) as string;
      }

      let current = node;
      while (nodeParent.get(current) !== current) {
        const next = nodeParent.get(current) as string;
        nodeParent.set(current, root);
        current = next;
      }

      return root;
    };

    const unionNode = (a: string, b: string): void => {
      const rootA = findRoot(a);
      const rootB = findRoot(b);
      if (rootA !== rootB) {
        nodeParent.set(rootB, rootA);
      }
    };

    for (const row of rows) {
      const contacts: string[] = [];
      if (row.parentPhone) contacts.push(`phone:${row.parentPhone}`);
      if (row.parentEmail) contacts.push(`email:${row.parentEmail}`);

      if (contacts.length === 0) {
        rowsWithoutContact += 1;
        continue;
      }

      for (const contact of contacts) ensureNode(contact);
      for (let i = 1; i < contacts.length; i += 1) {
        unionNode(contacts[0], contacts[i]);
      }
    }

    const roots = new Set<string>();
    for (const node of nodeParent.keys()) {
      roots.add(findRoot(node));
    }

    return roots.size + rowsWithoutContact;
  }

  private hasAnyData(row: unknown[]): boolean {
    return row.some((cell) => this.readText(cell) !== '');
  }

  private toGradeCode(value: string): string | null {
    if (!value) return null;
    if (GRADE_MAP[value]) return GRADE_MAP[value];

    const normalized = value.toUpperCase();
    if (VALID_GRADE_CODES.has(normalized)) return normalized;

    return null;
  }

  private toGenderCode(value: string): string | null {
    if (!value) return null;
    return GENDER_MAP[value] ?? null;
  }

  private hasDifferentContacts(a: ParsedRow, b: ParsedRow): boolean {
    return a.parentPhone !== b.parentPhone && a.parentEmail !== b.parentEmail;
  }

  private normalizePhone(value: string): string {
    return value.replace(/\s+/g, '');
  }

  private normalizeEmail(value: string): string {
    return value.trim().toLowerCase();
  }

  private readText(value: unknown): string {
    if (value === null || value === undefined) return '';
    return String(value).trim();
  }

  private toBirthdayString(value: unknown): string {
    if (typeof value === 'number' && this.xlsx) {
      const parsed = this.xlsx.SSF.parse_date_code(value);
      if (parsed) {
        const year = String(parsed.y).padStart(4, '0');
        const month = String(parsed.m).padStart(2, '0');
        const day = String(parsed.d).padStart(2, '0');
        return `${year}-${month}-${day}`;
      }
    }

    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      const year = String(value.getFullYear()).padStart(4, '0');
      const month = String(value.getMonth() + 1).padStart(2, '0');
      const day = String(value.getDate()).padStart(2, '0');
      return `${year}-${month}-${day}`;
    }

    const text = this.readText(value);
    if (!text) return '';

    const slashDateMatch = text.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
    if (slashDateMatch) {
      const [, y, m, d] = slashDateMatch;
      return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }

    return text;
  }

  private isValidEmail(value: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
  }
}
