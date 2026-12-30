import { DialogFrameComponent } from '@shared/components/dialog-frame/dialog-frame.component';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, catchError, of, switchMap } from 'rxjs';

import { InputNumberModule } from 'primeng/inputnumber';
import { InputTextModule } from 'primeng/inputtext';
import { SelectModule } from 'primeng/select';
import { DrawerModule } from 'primeng/drawer';
import { DialogModule } from 'primeng/dialog';
import { MessageService } from 'primeng/api';
import { focusScoreRow, scoreKeyStep } from '../score-keyboard.util';
import { isFailingScore } from '@shared/utils/score-threshold.util';
import { StudentAutocompleteComponent } from '@shared/components/student-autocomplete/student-autocomplete.component';
import { PopupMenuComponent } from '@shared/components/popup-menu/popup-menu.component';
import type { MenuItem } from 'primeng/api';

import {
  AcademyExamsService,
  type AcademyExamDetail,
  type AcademyScore,
  type AcademyScoreStatus,
  type SaveAcademyScoresInput,
} from '@core/academy-exams.service';
import { StudentsService, type Student } from '@core/students.service';
import { EmptyStateComponent } from '@shared/components/empty-state/empty-state.component';

export interface ScoreRow {
  studentId: string;
  studentName: string;
  studentGrade: string | null;
  score: number | null;
  status: AcademyScoreStatus;
  notes: string;
  /** 這名學生在本場考試中所屬的班級，可能多於一個（跨班報名） */
  classIds: string[];
  /** 「加入其他學生」加進來的（不在原名單）。畫面上標「加入」 */
  added?: boolean;
  /** 原始快照，用於 dirty check */
  original: {
    score: number | null;
    status: AcademyScoreStatus;
    notes: string;
  };
}

const STATUS_OPTIONS: Array<{ label: string; value: AcademyScoreStatus }> = [
  { label: '正常', value: 'scored' },
  { label: '缺考', value: 'absent' },
  { label: '補考', value: 'makeup' },
];

@Component({
  selector: 'app-academy-score-editor',
  standalone: true,
  imports: [
    EmptyStateComponent,
    DialogFrameComponent,
    FormsModule,
    RouterLink,
    InputNumberModule,
    InputTextModule,
    SelectModule,
    DrawerModule,
    DialogModule,
    StudentAutocompleteComponent,
    PopupMenuComponent,
  ],
  templateUrl: './academy-score-editor.component.html',
  host: { class: 'block' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AcademyScoreEditorComponent implements OnInit {
  private static readonly GRADE_LABELS: Record<string, string> = {
    P1: '小一',
    P2: '小二',
    P3: '小三',
    P4: '小四',
    P5: '小五',
    P6: '小六',
    J1: '國一',
    J2: '國二',
    J3: '國三',
    S1: '高一',
    S2: '高二',
    S3: '高三',
  };

  readonly exam = input.required<AcademyExamDetail>();
  readonly examId = input.required<string>();
  readonly disabled = input(false);
  /**
   * 只列這些班的學生（老師端＝自己任課的班，#3122）；null＝全部。跨班考試裡別班的學生老師
   * 看不到也存不了（API 寫入只收任課班的學生，混進一位就整批 403），所以名單、班級篩選、合計都收在這裡
   */
  readonly onlyClassIds = input<readonly string[] | null>(null);
  /**
   * 能改的班（老師端，#3527）；null＝都能改。一場考試同時有能改、只能看的班時，只能看那班的學生列鎖住，
   * 「其餘標記缺考」也跳過他們 —— 不然送出整批 403，能改那班也存不了
   */
  readonly editableClassIds = input<readonly string[] | null>(null);
  /** 學生名連到管理端學生頁；老師端沒有那頁，false 時是純文字 */
  readonly linkStudents = input(true);

  readonly dirtyChange = output<boolean>();
  readonly savingChange = output<boolean>();
  readonly saved = output<void>();

  private readonly academyExamsService = inject(AcademyExamsService);
  private readonly studentsService = inject(StudentsService);
  private readonly messageService = inject(MessageService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject(ElementRef<HTMLElement>);

  protected readonly statusOptions = STATUS_OPTIONS;
  protected readonly loading = signal(true);
  protected readonly rows = signal<ScoreRow[]>([]);
  protected readonly classFilter = signal<string | null>(null);
  /** 「加入其他學生」對話框開關 —— 觸發鈕在外殼的灰帶工具列（A6 .tbar__act，#1925） */
  readonly addingStudent = signal(false);
  protected readonly studentSuggestions = signal<Student[]>([]);

  // Bottom sheet state
  protected sheetVisible = false;
  protected readonly sheetRow = signal<ScoreRow | null>(null);

  protected readonly classOptions = computed(() => {
    const exam = this.exam();
    const only = this.onlyClassIds();
    const classes = only ? exam?.classes.filter((c) => only.includes(c.classId)) : exam?.classes;
    if (!classes || classes.length <= 1) return [];
    return [
      { label: '全部班級', value: null as string | null },
      ...classes.map((c) => ({ label: c.className, value: c.classId as string | null })),
    ];
  });

  protected readonly filteredRows = computed(() => {
    const filter = this.classFilter();
    const all = this.rows();
    if (!filter) return all;
    // 學生可能跨班，所以用 includes 而不是相等比較 —— 否則跨班學生會在篩選時消失
    return all.filter((row) => row.classIds.includes(filter));
  });

  protected readonly isDirty = computed(() => {
    return this.rows().some((r) => this.isRowDirty(r));
  });

  /** 有幾筆還沒存。急迫性屬於整批，不屬於單一格 —— 外殼的底部儲存列讀它 */
  readonly dirtyCount = computed(() => this.rows().filter((r) => this.isRowDirty(r)).length);

  /**
   * A6 合計一行（#tally），算畫面上看得到的那些列（篩選班級後就只算那班）。
   * 缺考算「已登錄」—— 它是被登錄過的事實（同 #886 對缺考 null 的定義）；
   * 不及格沿用 `isFailing` 的退路（沒設及格線就用總分 60%），缺考不算不及格。
   */
  /** 合計（A6 #tally 與色面的「已登錄（含缺考）」）—— 外殼的灰帶工具列與色面讀它（#1925） */
  readonly tally = computed(() => {
    const rows = this.filteredRows();
    const absent = rows.filter((r) => this.isAbsent(r)).length;
    return {
      total: rows.length,
      logged: rows.filter((r) => !this.isUnrecorded(r)).length,
      absent,
      fail: rows.filter((r) => !this.isAbsent(r) && this.isFailing(r.score)).length,
    };
  });

  /**
   * 色面的平均／最高／最低跟著畫面上的分數走（A6 是即時算，不等存檔）；只算有分數、不是缺考的列。
   * 沒有任何分數時是 null（色面寫「—」）
   */
  readonly liveStats = computed(() => {
    const scores = this.filteredRows()
      .filter((r) => !this.isAbsent(r) && r.score !== null)
      .map((r) => r.score as number);
    if (scores.length === 0) return { average: null, highest: null, lowest: null };
    return {
      average: scores.reduce((a, b) => a + b, 0) / scores.length,
      highest: Math.max(...scores),
      lowest: Math.min(...scores),
    };
  });

  /**
   * 狀態欄（A6 `.dd`：按鈕顯示目前值，點了開選項）。整張表共用一個選單，點哪一列就先記下那一列（#1925）
   */
  protected readonly statusMenuRow = signal<ScoreRow | null>(null);
  protected readonly statusMenuItems = computed<MenuItem[]>(() =>
    STATUS_OPTIONS.map((o) => ({
      label: o.label,
      command: () => {
        const row = this.statusMenuRow();
        if (row) this.onStatusChange(row, o.value);
      },
    })),
  );

  protected openStatusMenu(event: Event, row: ScoreRow, menu: PopupMenuComponent): void {
    this.statusMenuRow.set(row);
    menu.toggle(event);
  }

  protected statusLabel(row: ScoreRow): string {
    return STATUS_OPTIONS.find((o) => o.value === row.status)?.label ?? '正常';
  }

  ngOnInit(): void {
    this.studentQuery$
      .pipe(
        switchMap((query) =>
          query.trim()
            ? this.studentsService
                .list({ search: query, searchScope: 'student_name', pageSize: 20 })
                .pipe(catchError(() => of({ data: [] as Student[] })))
            : of({ data: [] as Student[] }),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((res) => this.studentSuggestions.set(res.data));
    this.loadScores();
  }

  private loadScores(): void {
    this.loading.set(true);
    this.academyExamsService
      .getScores(this.examId())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data }) => {
          this.rows.set(this.toScoreRows(data));
          this.loading.set(false);
        },
        error: () => {
          this.messageService.add({
            severity: 'error',
            summary: '載入失敗',
            detail: '無法載入學生成績名單',
          });
          this.loading.set(false);
        },
      });
  }

  private toScoreRows(scores: AcademyScore[]): ScoreRow[] {
    const only = this.onlyClassIds();
    const visible = only
      ? scores.filter((s) => s.classIds.some((id) => only.includes(id)))
      : scores;
    return visible.map((s) => ({
      studentId: s.studentId,
      studentName: s.studentName,
      studentGrade: s.studentGrade,
      score: s.score,
      status: s.status,
      notes: s.notes ?? '',
      classIds: s.classIds,
      original: {
        score: s.score,
        status: s.status,
        notes: s.notes ?? '',
      },
    }));
  }

  protected onScoreChange(row: ScoreRow, value: number | null): void {
    row.score = value;
    this.notifyRowsChanged();
  }

  /**
   * 這張表長得像試算表，使用者也會這樣用它 —— 所以 `↑` `↓` `Enter` **一律是換列**。
   *
   * PrimeNG 的 `p-inputnumber` 預設拿 `↑` `↓` 加減數值。實走 demo 時我按 `↓` 想跳到
   * 下一列，它把分數從 90 改成 89，**沒有任何提示** —— 使用者以為自己在導覽，
   * 實際在編輯（charter 坑 11）。要加減有右側的 spinner 鈕，那是明確的手勢。
   *
   * 順帶解掉的：原本要按 **3 次 Tab**（分數 → 狀態 → 備註 → 下一列分數）才換一列，
   * 20 人的班就是 60 次。現在 1 次。
   */
  /**
   * 不及格 —— **形狀訊號，不只顏色**。色覺障礙的人看不出 `--error-600` 跟一般文字的差別，
   * 而這一欄的紅色是唯一的訊息。門檻的問題見 `score-threshold.util`。
   */
  protected isFailing(score: number | null): boolean {
    // 有設定及格線就用它，沒有才退回總分的 60%（見 score-threshold.util 的三層退路）
    return isFailingScore(score, {
      passScore: this.exam().passScore,
      totalScore: this.exam().totalScore,
    });
  }

  protected onScoreKeydown(event: KeyboardEvent, index: number): void {
    const step = scoreKeyStep(event);
    if (step === 0) return;
    // 一定要 preventDefault：不擋的話 PrimeNG 會在我們換完焦點之後**還是**改掉原本那格
    event.preventDefault();
    focusScoreRow(
      this.host.nativeElement as HTMLElement,
      index + step,
      step,
      this.filteredRows().length,
    );
  }

  protected onStatusChange(row: ScoreRow, value: AcademyScoreStatus): void {
    row.status = value;
    if (value === 'absent') {
      row.score = null;
    }
    this.notifyRowsChanged();
  }

  protected onNotesChange(row: ScoreRow, value: string): void {
    row.notes = value;
    this.notifyRowsChanged();
  }

  /** Force signal re-evaluation by creating a new array ref */
  private notifyRowsChanged(): void {
    this.rows.set([...this.rows()]);
    this.emitDirty();
  }

  protected openSheet(row: ScoreRow): void {
    this.sheetRow.set(row);
    this.sheetVisible = true;
  }

  protected isAbsent(row: ScoreRow): boolean {
    return row.status === 'absent';
  }

  /** 還沒登：沒分數也沒標缺考（名字退成灰字） */
  protected isUnrecorded(row: ScoreRow): boolean {
    return row.score === null && !this.isAbsent(row);
  }

  protected formatGrade(grade: string | null): string {
    if (!grade) return '—';
    return AcademyScoreEditorComponent.GRADE_LABELS[grade] ?? grade;
  }

  save(): void {
    // **清空的列要送出去，不能濾掉**（#886）。原本這裡多一個
    // `(r.score !== null || r.status !== 'scored')` —— 那正好排除掉
    // 「使用者把分數清空」的列，於是按下儲存**什麼都不會發生**，
    // 而標題上的「N 筆未儲存」與 FAB 都還在。後端收到之後會刪掉那一列。
    const dirtyRows = this.rows().filter((r) => this.isRowDirty(r));

    if (dirtyRows.length === 0) {
      // 原本是靜默 `return`。「完全沒有改動」這條路仍然存在，而沉默跟當掉長得一樣。
      this.messageService.add({
        severity: 'info',
        summary: '沒有需要儲存的變更',
        detail: '這一頁沒有任何改動',
      });
      return;
    }

    const input: SaveAcademyScoresInput[] = dirtyRows.map((r) => ({
      studentId: r.studentId,
      score: r.score,
      status: r.status,
      notes: r.notes.trim() || null,
    }));

    this.savingChange.emit(true);
    this.academyExamsService
      .saveScores(this.examId(), input)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ affected }) => {
          this.messageService.add({
            severity: 'success',
            summary: '儲存成功',
            detail: `已更新 ${affected} 筆成績`,
          });
          // 更新 original 快照。**改完一定要 set 一個新陣列** ——
          // `dirtyCount()` 是 computed，只認 signal 的參照；原地改 `r.original`
          // 不會讓它重算，結果就是存檔成功後「N 筆未儲存」還掛在標題上，
          // 而列首的 dirty 邊框（template 裡的方法呼叫，每輪 CD 都跑）卻清掉了 ——
          // 兩個訊號互相矛盾。實走 demo 抓到的。
          for (const r of this.rows()) {
            r.original = { score: r.score, status: r.status, notes: r.notes };
          }
          this.rows.set([...this.rows()]);
          this.savingChange.emit(false);
          this.emitDirty();
          this.saved.emit();
        },
        error: (err) => {
          this.messageService.add({
            severity: 'error',
            summary: '儲存失敗',
            // 考試日還沒到（頁面開著時日期被改掉）：照 API 說的寫
            detail:
              err?.error?.code === 'EXAM_NOT_HELD' ? err.error.error : '無法儲存成績，請稍後再試',
          });
          this.savingChange.emit(false);
        },
      });
  }

  /**
   * 加入其他學生（A6 data-add，#1314 G4）：不在這個班、但這次一起考的人（插班、補考）。
   * 加進來的列**不算未存變更** —— 還沒輸入分數就沒有東西可以存（存一筆空分數的「已登錄」是假資料）；
   * 輸入分數或標缺考後它才變 dirty、才會送出。API 管理員可寫班外學生、老師限任課班（403）。
   */
  // 打字會連續送查詢；switchMap 讓慢回來的舊結果不會蓋掉新結果（亂序）
  private readonly studentQuery$ = new Subject<string>();

  protected onStudentQuery(query: string): void {
    this.studentQuery$.next(query);
  }

  protected onStudentPicked(value: Student | string | null): void {
    // 打字中間是字串，還不是選定的學生
    if (value === null || typeof value === 'string') return;
    this.addingStudent.set(false);
    this.studentSuggestions.set([]);
    if (this.rows().some((r) => r.studentId === value.id)) {
      this.messageService.add({ severity: 'info', summary: `${value.name} 已經在名單裡` });
      return;
    }
    // 班級篩選用 classIds 比對，班外學生沒有 classIds → 清掉篩選，否則剛加的人會看不到
    this.classFilter.set(null);
    this.rows.set([
      ...this.rows(),
      {
        studentId: value.id,
        studentName: value.name,
        studentGrade: value.grade,
        score: null,
        status: 'scored',
        notes: '',
        classIds: [],
        added: true,
        original: { score: null, status: 'scored', notes: '' },
      },
    ]);
    this.messageService.add({
      severity: 'info',
      summary: `已加入 ${value.name}`,
      detail: '輸入分數或標缺考後才會存',
    });
  }

  /**
   * 其餘標記缺考（A6 data-absent，#1314 G11）：只動「沒分數、沒標缺考、也不是補考」的列 ——
   * 已登分的不該被蓋掉（A6 把「全部」改成「其餘」就是為了這件事）。算畫面上看得到的列，
   * 篩選班級後只動那班。存檔走既有的 status:'absent'＋score:null，不需新欄位。
   */
  /** 這列不能改：整張鎖住，或他只在只能看的班（#3527） */
  protected locked(row: ScoreRow): boolean {
    const editable = this.editableClassIds();
    return (
      this.disabled() || (editable !== null && !row.classIds.some((id) => editable.includes(id)))
    );
  }

  markRestAbsent(): void {
    // 補考列（makeup、還沒分數）是「等他補考」不是「沒來」—— 不能被改成缺考；只能看的列不動（#3527）
    const targets = this.filteredRows().filter(
      (r) => this.isUnrecorded(r) && r.status !== 'makeup' && !this.locked(r),
    );
    if (targets.length === 0) {
      this.messageService.add({ severity: 'info', summary: '每位都已經有分數或標了缺考' });
      return;
    }
    for (const r of targets) {
      r.status = 'absent';
      r.score = null;
    }
    this.notifyRowsChanged();
    this.messageService.add({
      severity: 'info',
      summary: `${targets.length} 位還沒分數的標成缺考（還沒儲存）`,
    });
  }

  /** 復原變更（A6 data-revert）：全部列退回上次儲存的狀態 */
  revert(): void {
    for (const r of this.rows()) {
      r.score = r.original.score;
      r.status = r.original.status;
      r.notes = r.original.notes;
    }
    this.notifyRowsChanged();
    this.messageService.add({ severity: 'info', summary: '已復原到上次儲存的成績' });
  }

  protected isRowDirty(row: ScoreRow): boolean {
    return (
      row.score !== row.original.score ||
      row.status !== row.original.status ||
      row.notes !== row.original.notes
    );
  }

  private emitDirty(): void {
    this.dirtyChange.emit(this.isDirty());
  }
}
