import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { type Session, SessionsService } from '@core/sessions.service';
import type { BusyEntry, TeacherFacts } from '@clessia/schedule-rules';

import { SessionSubstituteDialogComponent } from './session-substitute-dialog.component';

/**
 * #2735 F：代課老師下拉要先知道誰「這個時段有課」，不是送出後才被 API 409 擋。
 * 誰可以排、誰那天哪些時段有課由 `GET /api/sessions/teacher-availability` 給（#3556）；停用的不列、別校與停課怎麼算、
 * 這堂自己不算，由 `teacher-availability-3472.contract.ts` 守。這裡守視窗怎麼用它。
 */
const TARGET = {
  id: 'target',
  classId: 'cls',
  className: '國三數學 A 班',
  courseId: 'course-math',
  campusId: 'wenshan',
  campusName: '文山旗艦校',
  sessionDate: '2026-12-03',
  startTime: '16:00',
  endTime: '17:30',
  teacherId: 't-orig',
  teacherName: '原老師',
  status: 'scheduled',
  assignmentStatus: 'assigned',
} as unknown as Session;

type Busy = BusyEntry & { teacherId: string };

const teacher = (id: string, name: string, over: Partial<TeacherFacts> = {}): TeacherFacts => ({
  id,
  name,
  status: 'active',
  isTeacher: true,
  campusIds: ['wenshan'],
  subjectIds: ['subject-math'],
  ...over,
});

const TEACHERS = [
  teacher('t-free', '空堂老師'),
  teacher('t-here', '本校撞堂'),
  teacher('t-there', '別校撞堂'),
  teacher('t-orig', '原老師'),
  teacher('t-sci', '別科老師', { subjectIds: ['subject-sci'] }),
  teacher('t-away', '別校老師', { campusIds: ['xindian'] }),
];

const busy = (teacherId: string, over: Partial<Busy> = {}): Busy => ({
  teacherId,
  start: '16:00',
  end: '17:30',
  campusId: 'wenshan',
  campusName: '文山旗艦校',
  className: '國二數學',
  sessionId: 's-other',
  ...over,
});

const weekOf = (teacherId: string, n: number) =>
  Array.from({ length: n }, () => ({ ...TARGET, teacherId }));

async function setup(teacherBusy: Busy[], week: Session[] = [], teachers = TEACHERS) {
  const list = vi.fn(() => of({ data: week }));
  const teacherAvailability = vi.fn(() =>
    of({
      targets: [{ ...TARGET, sessionId: TARGET.id, subjectId: 'subject-math' }],
      teachers,
      teacherBusy,
    }),
  );
  await TestBed.configureTestingModule({
    imports: [SessionSubstituteDialogComponent],
    providers: [
      { provide: DynamicDialogConfig, useValue: { data: { session: TARGET } } },
      { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      {
        provide: SessionsService,
        useValue: { list, teacherAvailability, substitute: vi.fn() },
      },
      { provide: MessageService, useValue: { add: vi.fn() } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(SessionSubstituteDialogComponent);
  fixture.detectChanges();
  return {
    el: fixture.nativeElement as HTMLElement,
    list,
    teacherAvailability,
    options: () => fixture.componentInstance.teacherOptions(),
  };
}

describe('SessionSubstituteDialogComponent：撞堂的老師（#2735 F）', () => {
  it('撞堂的鎖住、排最後；標籤寫撞到那堂的時間，別校帶校名、本校不帶；別科、別校、原老師不列', async () => {
    const { options } = await setup([
      busy('t-here', { start: '17:00', end: '18:30' }),
      busy('t-there', {
        campusId: 'xindian',
        campusName: '新店校',
        start: '15:00',
        end: '16:30',
      }),
    ]);

    expect(options().map((o) => [o.displayName, o.disabled, o.lockedLabel])).toEqual([
      ['空堂老師', false, null],
      ['本校撞堂', true, '17:00–18:30 有課'],
      ['別校撞堂', true, '新店校 15:00–16:30 有課'],
    ]);
  });

  it('看不到的分校（沒有班名）：鎖住，只說在別的分校有課，不寫校名與時間（#3556）', async () => {
    const { options } = await setup([
      busy('t-there', {
        campusId: 'xindian',
        campusName: '新店校',
        className: null,
        sessionId: null,
      }),
    ]);

    expect(options().at(-1)).toMatchObject({
      displayName: '別校撞堂',
      disabled: true,
      lockedLabel: '這個時段在別的分校有課',
    });
  });

  // 審核席二讀：只按週堂數排時，撞堂者剛好堂數多就看不出差別 —— 讓撞堂者堂數最少，仍要排最後
  it('撞堂者本週堂數比可選的人少，仍排在最後；可選的人之間照堂數由少到多', async () => {
    const { options } = await setup(
      [busy('t-here', { start: '17:00', end: '18:30' })],
      [...weekOf('t-free', 3), ...weekOf('t-there', 2)],
    );

    expect(options().map((o) => [o.displayName, o.weeklySessionCount, o.disabled])).toEqual([
      ['別校撞堂', 2, false],
      ['空堂老師', 3, false],
      ['本校撞堂', 0, true],
    ]);
  });

  it('問的是這堂那天、這一堂；週堂數帶 pageSize', async () => {
    const { list, teacherAvailability } = await setup([]);
    expect(teacherAvailability).toHaveBeenCalledExactlyOnceWith('2026-12-03', ['target']);
    expect(list).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ campusIds: ['wenshan'], pageSize: 500 }),
    );
  });

  it('接續不算撞', async () => {
    const { options } = await setup([
      busy('t-here', { start: '17:30', end: '19:00' }),
      busy('t-there', { start: '14:30', end: '16:00' }),
    ]);

    expect(options().every((o) => !o.disabled)).toBe(true);
  });

  it('全部都撞：寫「這個時段，符合分校與科目的老師都有課。」；有人沒課就不寫', async () => {
    const all = await setup(['t-free', 't-here', 't-there'].map((t) => busy(t)));
    expect(all.el.querySelector('[data-testid=substitute-all-busy]')?.textContent?.trim()).toBe(
      '這個時段，符合分校與科目的老師都有課。',
    );
    TestBed.resetTestingModule();
    const some = await setup([busy('t-here')]);
    expect(some.el.querySelector('[data-testid=substitute-all-busy]')).toBeNull();
  });

  it('這堂的老師已經停用：排在可選的人後面、鎖住、寫「已停用」；只剩他時仍寫沒有符合的老師（#3556）', async () => {
    const gone = teacher('t-orig', '原老師', { status: 'inactive' });
    const some = await setup([busy('t-here')], [], [gone, ...TEACHERS.slice(0, 2)]);
    expect(some.options().map((o) => [o.displayName, o.disabled, o.lockedLabel])).toEqual([
      ['空堂老師', false, null],
      ['原老師', true, '已停用'],
      ['本校撞堂', true, '16:00–17:30 有課'],
    ]);
    TestBed.resetTestingModule();
    const only = await setup([], [], [gone]);
    expect(only.el.textContent).toContain('目前沒有符合該課堂分校與科目的代課老師。');
  });
});
