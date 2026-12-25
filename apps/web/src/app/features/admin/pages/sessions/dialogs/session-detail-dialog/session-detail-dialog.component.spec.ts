import { ComponentFixture, TestBed } from '@angular/core/testing';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { SessionsService, type Session, type SessionHistoryEntry } from '@core/sessions.service';
import { OverlayContainerService } from '@core/overlay-container.service';

import { SessionDetailDialogComponent } from './session-detail-dialog.component';

describe('SessionDetailDialogComponent', () => {
  let fixture: ComponentFixture<SessionDetailDialogComponent>;
  let component: SessionDetailDialogComponent;
  let dialogConfigValue: {
    data: {
      session: Session;
      changes: SessionHistoryEntry[];
      loadingChanges: boolean;
    };
  };
  const getChangesSpy = vi.fn(() => of({ data: [] as SessionHistoryEntry[] }));

  const session: Session = {
    id: 'session-1',
    classId: 'class-1',
    className: '國文 A',
    courseId: 'course-1',
    courseName: '國文班',
    campusId: 'campus-1',
    campusName: '示範分校',
    sessionDate: '2099-03-10',
    startTime: '09:00',
    endTime: '11:00',
    teacherId: 'teacher-2',
    teacherName: '李老師',
    status: 'scheduled',
    assignmentStatus: 'assigned',
    hasChanges: true,
  };

  const changes: SessionHistoryEntry[] = [
    {
      id: 'session-create-1',
      changeType: 'creation',
      originalSessionDate: null,
      originalStartTime: null,
      originalEndTime: null,
      newSessionDate: null,
      newStartTime: null,
      newEndTime: null,
      originalTeacherId: null,
      originalTeacherName: null,
      substituteTeacherId: null,
      substituteTeacherName: null,
      operationSource: null,
      reason: null,
      createdByName: null,
      createdAt: '2026-03-01T08:00:00.000Z',
    },
    {
      id: 'change-1',
      changeType: 'substitute',
      originalSessionDate: null,
      originalStartTime: null,
      originalEndTime: null,
      newSessionDate: null,
      newStartTime: null,
      newEndTime: null,
      originalTeacherId: 'teacher-1',
      originalTeacherName: '王老師',
      substituteTeacherId: 'teacher-2',
      substituteTeacherName: '李老師',
      operationSource: 'single',
      reason: '老師請假',
      createdByName: '教務主任',
      createdAt: '2026-03-10T08:00:00.000Z',
    },
    {
      id: 'change-2',
      changeType: 'reschedule',
      originalSessionDate: '2099-03-10',
      originalStartTime: '09:00',
      originalEndTime: '11:00',
      newSessionDate: '2099-03-17',
      newStartTime: '10:00',
      newEndTime: '12:00',
      originalTeacherId: null,
      originalTeacherName: null,
      substituteTeacherId: null,
      substituteTeacherName: null,
      operationSource: 'batch',
      reason: '配合模擬考調整',
      createdByName: '排課系統',
      createdAt: '2026-03-09T08:00:00.000Z',
    },
  ];

  beforeEach(async () => {
    dialogConfigValue = {
      data: {
        session,
        changes,
        loadingChanges: false,
      },
    };
    getChangesSpy.mockReset();
    getChangesSpy.mockReturnValue(of({ data: [] }));

    await TestBed.configureTestingModule({
      imports: [SessionDetailDialogComponent],
      providers: [
        {
          provide: DynamicDialogConfig,
          useValue: dialogConfigValue,
        },
        {
          provide: DynamicDialogRef,
          useValue: { close: vi.fn() },
        },
        {
          provide: SessionsService,
          useValue: {
            getChanges: getChangesSpy,
          },
        },
        {
          provide: OverlayContainerService,
          useValue: {},
        },
      ],
    }).compileComponents();
  });

  function createComponent(): void {
    fixture = TestBed.createComponent(SessionDetailDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  }

  it('異動時間固定寫台灣時間（R34，#3371）', () => {
    dialogConfigValue.data.changes = [{ ...changes[0], createdAt: '2026-12-31T16:30:00Z' }];
    createComponent();
    const at = fixture.nativeElement.querySelector('.session-detail__timestamp');
    expect(at.textContent.trim()).toBe('01/01 00:30');
  });

  it('共用殼（#2290）：只有一個 h2「課堂異動紀錄」（不叫操作紀錄，#448），課名是 h3；關閉在底部列', () => {
    createComponent();
    const el = fixture.nativeElement as HTMLElement;
    const h2s = [...el.querySelectorAll('h2')].map((h) => h.textContent?.trim());

    expect(h2s).toEqual(['課堂異動紀錄']);
    expect(el.querySelector('h3.session-detail__title')).not.toBeNull();
    const close = [...el.querySelectorAll('.form-dialog__footer button')].find(
      (b) => b.textContent?.trim() === '關閉',
    );
    expect(close).toBeTruthy();
  });

  it('creates with history changes carrying original teacher and operation source metadata', () => {
    createComponent();
    expect(component).toBeTruthy();
    expect(
      (component as unknown as { historyEntries: () => SessionHistoryEntry[] }).historyEntries(),
    ).toEqual(changes);
  });

  it('renders history dialog with session creation, actor and batch source details', () => {
    createComponent();

    const text = fixture.nativeElement.textContent as string;

    // 「課堂異動紀錄」原本在內容區有一行 eyebrow，跟會渲染的 dialog header
    // 疊成兩個標題（#448）。標題現在只有一個，斷言搬到開啟端
    // （sessions.page.spec.ts 的 `header: '課堂異動紀錄'`）
    expect(text).toContain('時間線');
    expect(text).toContain('課堂建立');
    expect(text).toContain('建立者：系統排程');
    expect(text).toContain('王老師 → 李老師');
    expect(text).toContain('03/10 09:00 - 11:00 -> 03/17 10:00 - 12:00');
    expect(text).toContain('批次操作');
  });

  it('renders an error state when loading changes fails', () => {
    dialogConfigValue.data.changes = [];
    dialogConfigValue.data.loadingChanges = true;
    getChangesSpy.mockReturnValue(throwError(() => new Error('load failed')));
    createComponent();

    const text = fixture.nativeElement.textContent as string;

    expect(text).toContain('異動紀錄載入失敗');
  });

  it('renders session creation history returned from API as the minimum non-empty timeline', () => {
    dialogConfigValue.data.changes = [];
    dialogConfigValue.data.loadingChanges = true;
    getChangesSpy.mockReturnValue(of({ data: [changes[0]] }));
    createComponent();

    const text = fixture.nativeElement.textContent as string;

    expect(text).toContain('課堂建立');
    expect(text).toContain('建立者：系統排程');
  });
});
