import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';
import { vi } from 'vitest';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { SessionsService } from '@core/sessions.service';
import type { BusyEntry, TeacherFacts } from '@clessia/schedule-rules';

import { SessionAssignDialogComponent } from './session-assign-dialog.component';

const SESSION = {
  id: 'target',
  classId: 'cls',
  className: '測試班級',
  courseId: 'course-math',
  campusId: 'campus-a',
  sessionDate: '2026-03-08',
  startTime: '09:00',
  endTime: '11:00',
  teacherId: null,
  teacherName: null,
  status: 'scheduled',
  assignmentStatus: 'unassigned',
};

const teacher = (id: string, name: string, over: Partial<TeacherFacts> = {}): TeacherFacts => ({
  id,
  name,
  status: 'active',
  isTeacher: true,
  campusIds: ['campus-a'],
  subjectIds: ['subject-math'],
  ...over,
});
const TEACHERS = [
  teacher('t-here', '本校撞堂'),
  teacher('t-there', '別校撞堂'),
  teacher('t-hidden', '看不到的分校撞堂'),
  teacher('t-free', '空堂老師'),
  teacher('t-sci', '別科老師', { subjectIds: ['subject-sci'] }),
  teacher('t-away', '別校老師', { campusIds: ['campus-b'] }),
];
const busy = (teacherId: string, over: Partial<BusyEntry> = {}) => ({
  teacherId,
  start: '10:00',
  end: '12:00',
  campusId: 'campus-a',
  campusName: '本校',
  className: '國二數學',
  sessionId: 's-other',
  ...over,
});
const AWAY = { campusId: 'campus-b', campusName: '新店校' };

describe('SessionAssignDialogComponent', () => {
  let component: SessionAssignDialogComponent;
  let fixture: ComponentFixture<SessionAssignDialogComponent>;
  const teacherAvailability = vi.fn();

  const render = async (teacherBusy: Array<ReturnType<typeof busy>>) => {
    teacherAvailability.mockReset().mockReturnValue(
      of({
        targets: [{ ...SESSION, sessionId: SESSION.id, subjectId: 'subject-math' }],
        teachers: TEACHERS,
        teacherBusy,
      }),
    );
    TestBed.resetTestingModule();
    await TestBed.configureTestingModule({
      imports: [SessionAssignDialogComponent],
      providers: [
        { provide: DynamicDialogConfig, useValue: { data: { session: SESSION } } },
        { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
        {
          provide: SessionsService,
          useValue: { teacherAvailability, batchAssignTeacher: vi.fn() },
        },
        { provide: MessageService, useValue: { add: vi.fn() } },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(SessionAssignDialogComponent);
    component = fixture.componentInstance;
    fixture.detectChanges();
  };
  const allBusy = () =>
    (fixture.nativeElement as HTMLElement).querySelector('[data-testid=assign-all-busy]');

  beforeEach(() => render([]));

  it('問的是這堂那天、這一堂；只列符合分校與科目的老師', () => {
    expect(teacherAvailability).toHaveBeenCalledExactlyOnceWith('2026-03-08', ['target']);
    expect(component.teachers().map((t) => t.id)).toEqual([
      't-here',
      't-there',
      't-hidden',
      't-free',
    ]);
  });

  it('撞堂的鎖住、排最後，寫撞到哪一堂；看不到的分校只說在別的分校有課；接續不算（#3556）', async () => {
    await render([
      busy('t-here'),
      busy('t-there', AWAY),
      busy('t-hidden', { ...AWAY, className: null, sessionId: null }),
      busy('t-free', { start: '11:00', end: '12:00' }),
    ]);
    expect(component.teachers().map((t) => [t.displayName, t.disabled, t.busyLabel])).toEqual([
      ['空堂老師', false, null],
      ['本校撞堂', true, '10:00–12:00 有課'],
      ['別校撞堂', true, '新店校 10:00–12:00 有課'],
      ['看不到的分校撞堂', true, '這個時段在別的分校有課'],
    ]);
    expect(allBusy()).toBeNull();
  });

  it('全部都撞：寫「這個時段，符合分校與科目的老師都有課。」', async () => {
    await render(['t-here', 't-there', 't-hidden', 't-free'].map((t) => busy(t)));
    expect(allBusy()?.textContent?.trim()).toBe('這個時段，符合分校與科目的老師都有課。');
  });

  // #2646 二讀：指派失敗寫原因（沒權限講找誰）
  it('指派送出 403：表單上方寫「你沒有指派老師的權限，請找有權限的管理員。」', () => {
    const sessions = TestBed.inject(SessionsService) as unknown as {
      batchAssignTeacher: ReturnType<typeof vi.fn>;
    };
    sessions.batchAssignTeacher.mockReturnValue(
      throwError(() => ({ status: 403, error: { error: 'Forbidden' } })),
    );
    component['form'].patchValue({ teacherId: 'teacher-1' });
    (component as unknown as { submit: () => void }).submit();
    fixture.detectChanges();
    expect(component['submitError']()).toBe('你沒有指派老師的權限，請找有權限的管理員。');
    expect((fixture.nativeElement as HTMLElement).textContent).toContain(
      '你沒有指派老師的權限，請找有權限的管理員。',
    );
  });
});
