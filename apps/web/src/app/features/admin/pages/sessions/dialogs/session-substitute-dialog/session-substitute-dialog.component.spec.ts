import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { vi } from 'vitest';
import { DynamicDialogConfig, DynamicDialogRef } from 'primeng/dynamicdialog';
import { MessageService } from 'primeng/api';
import { type Session, SessionsService } from '@core/sessions.service';
import { StaffService } from '@core/staff.service';
import { CoursesService } from '@core/courses.service';

import { SessionSubstituteDialogComponent } from './session-substitute-dialog.component';

/**
 * #2735 F：代課老師下拉要先知道誰「這個時段有課」，不是送出後才被 API 409 擋。
 * 口徑同 API substitute 的 TEACHER_CONFLICT：同一天、佔用中、不是這堂、時間重疊（接續不算）、不分分校。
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

const teacher = (id: string, displayName: string) => ({
  id,
  displayName,
  campusIds: ['wenshan'],
  subjectIds: ['subject-math'],
});

const peer = (over: Partial<Session>): Session =>
  ({
    ...TARGET,
    id: 'peer-' + Math.random(),
    campusId: 'wenshan',
    campusName: '文山旗艦校',
    ...over,
  }) as Session;

async function setup(day: Session[], week: Session[] = []) {
  const list = vi.fn((p: { campusIds?: string[] }) => of({ data: p.campusIds ? week : day }));
  await TestBed.configureTestingModule({
    imports: [SessionSubstituteDialogComponent],
    providers: [
      { provide: DynamicDialogConfig, useValue: { data: { session: TARGET } } },
      { provide: DynamicDialogRef, useValue: { close: vi.fn() } },
      { provide: SessionsService, useValue: { list, substitute: vi.fn() } },
      {
        provide: StaffService,
        useValue: {
          list: () =>
            of({
              data: [
                teacher('t-free', '空堂老師'),
                teacher('t-here', '本校撞堂'),
                teacher('t-there', '別校撞堂'),
                teacher('t-orig', '原老師'),
              ],
            }),
        },
      },
      {
        provide: CoursesService,
        useValue: { get: () => of({ data: { subjectId: 'subject-math' } }) },
      },
      { provide: MessageService, useValue: { add: vi.fn() } },
    ],
  }).compileComponents();
  const fixture = TestBed.createComponent(SessionSubstituteDialogComponent);
  fixture.detectChanges();
  return { fixture, list, options: () => fixture.componentInstance.teacherOptions() };
}

describe('SessionSubstituteDialogComponent：撞堂的老師（#2735 F）', () => {
  it('撞堂的鎖住、排最後；標籤寫撞到那堂的時間，別校帶校名、本校不帶', async () => {
    const { options } = await setup([
      peer({ teacherId: 't-here', startTime: '17:00', endTime: '18:30' }),
      peer({
        teacherId: 't-there',
        campusId: 'xindian',
        campusName: '新店校',
        startTime: '15:00',
        endTime: '16:30',
      }),
    ]);

    expect(options().map((o) => [o.displayName, o.disabled, o.busyLabel])).toEqual([
      ['空堂老師', false, null],
      ['本校撞堂', true, '17:00–18:30 有課'],
      ['別校撞堂', true, '新店校 15:00–16:30 有課'],
    ]);
  });

  // 審核席二讀：只按週堂數排時，撞堂者剛好堂數多就看不出差別 —— 讓撞堂者堂數最少，仍要排最後
  it('撞堂者本週堂數比可選的人少，仍排在最後；可選的人之間照堂數由少到多', async () => {
    const week = (teacherId: string, n: number) =>
      Array.from({ length: n }, (_, i) => peer({ teacherId, sessionDate: `2026-12-0${i + 1}` }));
    const { options } = await setup(
      [peer({ teacherId: 't-here', startTime: '17:00', endTime: '18:30' })],
      [...week('t-free', 3), ...week('t-there', 2)],
    );

    expect(options().map((o) => [o.displayName, o.weeklySessionCount, o.disabled])).toEqual([
      ['別校撞堂', 2, false],
      ['空堂老師', 3, false],
      ['本校撞堂', 0, true],
    ]);
  });

  it('當天的課不帶分校另拉一次（別校的課才看得到），週堂數帶 pageSize', async () => {
    const { list } = await setup([]);
    const calls = list.mock.calls.map((c) => c[0] as Record<string, unknown>);
    const day = calls.find((c) => c['from'] === '2026-12-03' && c['to'] === '2026-12-03');
    expect(day?.['campusIds']).toBeUndefined();
    expect(calls.every((c) => c['pageSize'] === 500)).toBe(true);
  });

  it('接續不算撞、停課不算撞、這堂自己不算撞、別天不算撞', async () => {
    const { options } = await setup([
      peer({ teacherId: 't-here', startTime: '17:30', endTime: '19:00' }),
      peer({ teacherId: 't-there', status: 'cancelled' }),
      peer({ id: 'target', teacherId: 't-free' }),
      peer({ teacherId: 't-free', sessionDate: '2026-12-04' }),
    ]);

    expect(options().every((o) => !o.disabled)).toBe(true);
  });

  it('全部都撞：寫「這個時段，符合分校與科目的老師都有課。」', async () => {
    const { fixture } = await setup(
      ['t-free', 't-here', 't-there'].map((t) => peer({ teacherId: t })),
    );
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;

    expect(el.querySelector('[data-testid=substitute-all-busy]')?.textContent?.trim()).toBe(
      '這個時段，符合分校與科目的老師都有課。',
    );
  });

  it('有人有空：不寫「都有課」', async () => {
    const { fixture } = await setup([peer({ teacherId: 't-here' })]);
    fixture.detectChanges();

    expect(
      (fixture.nativeElement as HTMLElement).querySelector('[data-testid=substitute-all-busy]'),
    ).toBeNull();
  });
});
