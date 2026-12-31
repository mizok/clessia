import { AuthService } from '@core/auth.service';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { Router } from '@angular/router';
import { MessageService } from 'primeng/api';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { vi } from 'vitest';

import { AcademyExamsService, type AcademyExam } from '@core/academy-exams.service';
import { ScoresService, type ClassExamStats } from '@core/scores.service';

import { ClassScoresDialogComponent } from './class-scores-dialog.component';

let permissions = ['basic_operations', 'manage_courses', 'manage_org_settings'];
afterEach(() => {
  permissions = ['basic_operations', 'manage_courses', 'manage_org_settings'];
});

describe('ClassScoresDialogComponent', () => {
  let fixture: ComponentFixture<ClassScoresDialogComponent>;
  let component: ClassScoresDialogComponent;

  const listMock = vi.fn();
  const getClassExamStatsMock = vi.fn();
  const navigateMock = vi.fn();
  const closeMock = vi.fn();

  const baseClass = {
    id: 'class-1',
    name: 'A班',
    maxStudents: 20,
    gradeLevels: ['J1'],
    courseId: 'course-1',
    campusId: 'campus-1',
    orgId: 'org-1',
    nextClassId: null,
    isActive: true,
    createdAt: '',
    updatedAt: '',
  };

  const exam: AcademyExam = {
    id: 'exam-1',
    name: '第一次段考',
    examType: 'quiz',
    status: 'active',
    examDate: '2026-04-01',
    totalScore: 100,
    passScore: null,
    scopeNote: null,
    campusId: 'campus-1',
    subjectId: null,
    subjectName: null,
    classCount: 1,
    scoreCount: 0,
    expectedCount: 0,
    createdAt: '',
    updatedAt: '',
  };

  const stats: ClassExamStats = {
    examId: 'exam-1',
    examName: '第一次段考',
    className: 'A班',
    summary: {
      averageScore: 80,
      highestScore: 95,
      lowestScore: 62,
      absentCount: 0,
      recordedCount: 1,
    },
    scores: [
      {
        studentId: 'stu-1',
        studentName: '王小明',
        score: 80,
        status: 'scored',
        notes: null,
      },
    ],
  };

  beforeEach(async () => {
    listMock.mockReset();
    getClassExamStatsMock.mockReset();
    navigateMock.mockReset();
    closeMock.mockReset();
    navigateMock.mockResolvedValue(true);

    await TestBed.configureTestingModule({
      imports: [ClassScoresDialogComponent],
      providers: [
        { provide: AcademyExamsService, useValue: { list: listMock } },
        { provide: ScoresService, useValue: { getClassExamStats: getClassExamStatsMock } },
        { provide: Router, useValue: { navigate: navigateMock } },
        { provide: MessageService, useValue: { add: vi.fn() } },
        { provide: DynamicDialogRef, useValue: { close: closeMock } },
        {
          provide: AuthService,
          useValue: { hasPermission: (p: string) => permissions.includes(p) },
        },
        {
          provide: DynamicDialogConfig,
          useValue: {
            data: {
              class: baseClass,
              campusId: 'campus-1',
              todoOnly: true,
            },
          },
        },
      ],
    }).compileComponents();
  });

  /**
   * **顏色不能是唯一的區分**（WCAG 1.4.1）。
   *
   * 這一頁有兩份渲染：桌機表格與手機卡片。桌機那份的不及格一直有
   * `pi-exclamation-triangle` + `aria-label="不及格"`，而**手機那份只有顏色** ——
   * 兩份手刻的實作改到後來不一樣了，而且沒有任何錯誤。
   *
   * 這條測試釘住的是「兩軌都要有形狀訊號」。修好卻不釘住，它會再漂一次。
   */
  // #2290：共用殼 —— 班名當 h2（可及名稱）、「國一 · 上限 20 人」當副標，按 ✕ 關閉
  it('共用殼：班名 h2＋年級與上限副標，按關閉', async () => {
    listMock.mockReturnValue(of({ data: [exam], meta: { total: 1 } }));
    getClassExamStatsMock.mockReturnValue(of({ data: { ...stats, scores: [] } }));
    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('app-dialog-frame h2')?.textContent?.trim()).toBe('A班');
    expect(el.querySelector('[data-part="dialog-context"]')?.textContent?.trim()).toBe(
      '國一 · 上限 20 人',
    );
    el.querySelector<HTMLButtonElement>('.dialog-header-inline__close')!.click();
    expect(closeMock).toHaveBeenCalled();
  });

  it('不及格有形狀訊號（圖示＋字），不只顏色', async () => {
    listMock.mockReturnValue(of({ data: [exam], meta: { total: 1 } }));
    getClassExamStatsMock.mockReturnValue(
      of({
        data: {
          ...stats,
          scores: [
            { studentId: 'stu-1', studentName: '王小明', score: 42, status: 'scored', notes: null },
          ],
        },
      }),
    );

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    component = fixture.componentInstance;
    component['examScope'].set('all');
    component['selectedExamId'].set('exam-1');
    await fixture.whenStable();

    const icons = fixture.nativeElement.querySelectorAll('[data-part=fail-icon]');

    // A6 版桌機／手機同一份名單（#991 grades G4），只剩一軌 —— 釘住的仍是「有形狀訊號」
    expect(icons.length).toBe(1);
    for (const icon of icons) {
      expect(icon.getAttribute('aria-label')).toBe('不及格');
    }
  });

  // #1280：沒登錄的學生 API 回 pending —— 要顯示中文，不能把英文原值漏到畫面上
  it('沒登錄的學生顯示「還沒登錄」，不是英文 pending、也不是已登錄', async () => {
    listMock.mockReturnValue(of({ data: [exam], meta: { total: 1 } }));
    getClassExamStatsMock.mockReturnValue(
      of({
        data: {
          ...stats,
          scores: [
            {
              studentId: 'stu-1',
              studentName: '王小明',
              score: null,
              status: 'pending',
              notes: null,
            },
          ],
        },
      }),
    );

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    component = fixture.componentInstance;
    component['examScope'].set('all');
    component['selectedExamId'].set('exam-1');
    await fixture.whenStable();

    // 只看名單那一列（彙總列與篩選選項本來就有「已登錄」三個字）
    const row = [...(fixture.nativeElement as HTMLElement).querySelectorAll('li')].find((li) =>
      li.textContent?.includes('王小明'),
    );
    expect(row?.textContent).toContain('還沒登錄');
    expect(row?.textContent).not.toContain('及格');
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('pending');
  });

  // #1314 G7：名單篩選的「待登錄」只在那場有人沒登錄時出現，按了只剩沒登錄的人
  describe('名單的待登錄篩選', () => {
    const rows = [
      { studentId: 's1', studentName: '王小明', score: 80, status: 'scored', notes: null },
      { studentId: 's2', studentName: '李小華', score: null, status: 'pending', notes: null },
      { studentId: 's3', studentName: '陳小美', score: null, status: 'pending', notes: null },
    ];
    const open = async (scores: unknown[]) => {
      listMock.mockReturnValue(of({ data: [exam], meta: { total: 1 } }));
      getClassExamStatsMock.mockReturnValue(of({ data: { ...stats, scores } }));
      fixture = TestBed.createComponent(ClassScoresDialogComponent);
      fixture.componentInstance['examScope'].set('all');
      fixture.componentInstance['selectedExamId'].set('exam-1');
      await fixture.whenStable();
      return fixture.nativeElement as HTMLElement;
    };
    const chip = (host: HTMLElement) =>
      [...host.querySelectorAll('[aria-label="名單"] button')].find((b) =>
        b.textContent?.includes('待登錄'),
      ) as HTMLButtonElement | undefined;

    it('有人沒登錄：出現「待登錄 2」，按下只剩他們兩位，CTA 寫還差 2 人', async () => {
      const host = await open(rows);
      expect(chip(host)?.textContent?.replace(/\s+/g, ' ').trim()).toBe('待登錄 2');
      chip(host)!.click();
      fixture.detectChanges();
      const names = [...host.querySelectorAll('[data-part="rec"]')].map((li) => li.textContent);
      expect(names).toHaveLength(2);
      expect(names.join('')).not.toContain('王小明');
      expect(host.textContent).toContain('登錄這場成績（還差 2 人）');
    });

    it('「班級詳情」進得去班級頁的人才有（#3705）', async () => {
      const has = (host: HTMLElement) => host.textContent!.includes('班級詳情');
      expect(has(await open(rows))).toBe(true);
      permissions = ['basic_operations'];
      expect(has(await open(rows))).toBe(false);
    });

    it('都登錄完：沒有「待登錄」籌碼，CTA 改「看這場的成績登錄」', async () => {
      const host = await open([rows[0]]);
      expect(chip(host)).toBeUndefined();
      expect(host.textContent).toContain('看這場的成績登錄');
    });
  });

  it('不及格門檻改用該場考試的總分比例，不再是跟裸 60 比大小', async () => {
    const smallTotalExam: AcademyExam = { ...exam, id: 'exam-2', totalScore: 50, passScore: null };
    listMock.mockReturnValue(of({ data: [smallTotalExam], meta: { total: 1 } }));
    getClassExamStatsMock.mockReturnValue(
      of({
        data: {
          ...stats,
          examId: 'exam-2',
          scores: [
            { studentId: 'stu-1', studentName: '王小明', score: 40, status: 'scored', notes: null },
          ],
        },
      }),
    );

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    component = fixture.componentInstance;
    component['examScope'].set('all');
    component['selectedExamId'].set('exam-2');
    await fixture.whenStable();

    // 總分 50 的六成是 30，40 分及格——跟裸 60 比大小的舊邏輯會誤判成不及格
    expect(component['isFailing'](40)).toBe(false);
    expect(fixture.nativeElement.querySelectorAll('[data-part=fail-icon]').length).toBe(0);
  });

  it('有設定及格線時優先用它，而不是總分的六成', () => {
    const examWithPassScore: AcademyExam = {
      ...exam,
      id: 'exam-3',
      totalScore: 100,
      passScore: 70,
    };
    listMock.mockReturnValue(of({ data: [examWithPassScore], meta: { total: 1 } }));
    getClassExamStatsMock.mockReturnValue(of({ data: stats }));

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
    component['selectedExamId'].set('exam-3');

    expect(component['isFailing'](65)).toBe(true);
    expect(component['isFailing'](70)).toBe(false);
  });

  it('todoOnly: true 時，應以 todo 參數載入考試列表', () => {
    listMock.mockReturnValue(
      of({
        data: [exam],
        meta: { total: 1, page: 1, pageSize: 200 },
      }),
    );
    getClassExamStatsMock.mockReturnValue(of({ data: stats }));

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();

    expect(listMock).toHaveBeenCalledWith({
      classId: 'class-1',
      todo: true,
      order: 'date_asc',
      pageSize: 200,
    });
    expect(getClassExamStatsMock).not.toHaveBeenCalled();
    expect(component['selectedExamId']()).toBeNull();
  });

  it('todoOnly 模式且無資料時，應顯示待登錄空狀態並隱藏 selector', () => {
    listMock.mockReturnValue(
      of({
        data: [],
        meta: { total: 0, page: 1, pageSize: 200 },
      }),
    );
    getClassExamStatsMock.mockReturnValue(of({ data: stats }));

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    fixture.detectChanges();

    const host = fixture.nativeElement as HTMLElement;
    expect(host.textContent).toContain('此班級沒有待登錄的考試');
    expect(
      (host as HTMLElement)
        .querySelector('[data-testid="empty-state-illustration"]')
        ?.getAttribute('src'),
    ).toBe('/illustrations/empty/all-clear-256.png');
    expect(host.querySelector('[data-part=exam-selector]')).toBeNull();
  });

  it('切換到全部後，應重新打 API 且不帶 todo 參數', () => {
    listMock
      .mockReturnValueOnce(
        of({
          data: [],
          meta: { total: 0, page: 1, pageSize: 200 },
        }),
      )
      .mockReturnValueOnce(
        of({
          data: [exam],
          meta: { total: 1, page: 1, pageSize: 200 },
        }),
      );
    getClassExamStatsMock.mockReturnValue(of({ data: stats }));

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();

    component['onExamScopeChange']('all');

    expect(listMock).toHaveBeenNthCalledWith(2, {
      classId: 'class-1',
      pageSize: 200,
    });
    expect(component['selectedExamId']()).toBe('exam-1');
  });

  it('點待登錄列應導向成績登錄頁並關閉 dialog', () => {
    listMock.mockReturnValue(
      of({
        data: [exam],
        meta: { total: 1, page: 1, pageSize: 200 },
      }),
    );
    getClassExamStatsMock.mockReturnValue(of({ data: stats }));

    fixture = TestBed.createComponent(ClassScoresDialogComponent);
    fixture.detectChanges();

    const todoRow = fixture.nativeElement.querySelector(
      '[data-part=todo-row]',
    ) as HTMLButtonElement;
    todoRow.click();

    expect(navigateMock).toHaveBeenCalledWith([
      '/admin/grades/exams',
      'academy',
      'exam-1',
      'scores',
    ]);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });
});
