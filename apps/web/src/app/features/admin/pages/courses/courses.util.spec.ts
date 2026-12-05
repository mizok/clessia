import type { Campus } from '@core/campuses.service';
import type { Class } from '@core/classes.service';
import {
  classCountSuffix,
  formCampus,
  interventionReason,
  interventionSentence,
  isEnded,
  isOpen,
} from './courses.util';

/** 課程管理規格 ③ 的名詞（kb/wiki/specs/admin/academic/courses.md）；describe 名＝狀態 ID */
const TODAY = '2026-12-05';
const klass = (o: Partial<Class> = {}): Class =>
  ({
    id: 'k',
    courseId: 'c',
    campusId: 'campus-1',
    name: 'A 班',
    isActive: true,
    endDate: null,
    scheduleCount: 1,
    hasUpcomingSessions: true,
    upcomingCancelledCount: 0,
    upcomingUnassignedCount: 0,
    upcomingClassConflictCount: 0,
    upcomingTeacherConflictCount: 0,
    ...o,
  }) as Class;

describe('已結束／開班中（台北今天，字串比較）', () => {
  it.each([
    [null, false],
    ['2026-12-04', true],
    ['2026-12-05', false],
    ['2026-12-06', false],
    ['2026-12-04T23:59:59', true],
  ])('endDate %s → 已結束 %s', (endDate, ended) => {
    expect(isEnded({ endDate }, TODAY)).toBe(ended);
  });

  it('開班中＝班啟用且沒結束；停用或已結束都不算', () => {
    expect(isOpen(klass(), TODAY)).toBe(true);
    expect(isOpen(klass({ isActive: false }), TODAY)).toBe(false);
    expect(isOpen(klass({ endDate: '2026-12-04' }), TODAY)).toBe(false);
  });

  it('課程停用不影響開班中', () => {
    expect(isOpen(klass({ courseIsActive: false }), TODAY)).toBe(true);
  });
});

describe('C1 需介入原因（一個班只歸一種，依序）', () => {
  it.each<[string, Partial<Class>, ReturnType<typeof interventionReason>]>([
    ['正常', {}, null],
    ['沒有時段', { scheduleCount: 0, hasUpcomingSessions: false }, 'no-schedule'],
    ['沒有未來的課堂', { hasUpcomingSessions: false }, 'no-upcoming'],
    ['未來全停課不算', { hasUpcomingSessions: false, upcomingCancelledCount: 2 }, null],
    ['沒排老師', { upcomingUnassignedCount: 3 }, 'unassigned'],
    ['撞課（班）', { upcomingClassConflictCount: 1 }, 'conflict'],
    ['撞課（老師）', { upcomingTeacherConflictCount: 1 }, 'conflict'],
    ['停用的班不算', { isActive: false, scheduleCount: 0 }, null],
    ['已結束的班不算', { endDate: '2026-12-01', scheduleCount: 0 }, null],
    ['課程停用照算', { courseIsActive: false, scheduleCount: 0 }, 'no-schedule'],
  ])('%s', (_name, o, reason) => {
    expect(interventionReason(klass(o), TODAY)).toBe(reason);
  });

  it('句子：有幾種寫幾種、依序、「；」接、句尾「。」', () => {
    expect(
      interventionSentence(
        [
          klass({ upcomingUnassignedCount: 1 }),
          klass({ scheduleCount: 0 }),
          klass({ scheduleCount: 0 }),
          klass(),
        ],
        TODAY,
      ),
    ).toBe('2 個班還沒有上課時段；1 個班有課堂還沒排老師。');
    expect(
      interventionSentence(
        [klass({ hasUpcomingSessions: false }), klass({ upcomingTeacherConflictCount: 1 })],
        TODAY,
      ),
    ).toBe('1 個班沒有未來的課堂，家長看不到下一堂；1 個班的時段撞到別的課。');
  });

  it('C3 沒有需介入：null（整列不出現）', () => {
    expect(interventionSentence([klass()], TODAY)).toBeNull();
  });
});

describe('D1–D3 班數欄尾巴', () => {
  it.each([
    [0, 0, ''],
    [2, 2, ''],
    [3, 1, '，開班中 1'],
    [2, 0, '，都沒有在開'],
  ])('k=%s j=%s → 「%s」', (k, j, suffix) => {
    expect(classCountSuffix(k, j)).toBe(suffix);
  });
});

describe('F1 新增課程的分校欄', () => {
  const A = { id: 'a', name: '景美分校' } as Campus;
  const B = { id: 'b', name: '文山旗艦校' } as Campus;

  it('F1a 頂欄有分校：鎖住那一間（不是清單第一間）', () => {
    expect(formCampus('b', [A, B])).toEqual({ kind: 'locked', campus: B });
  });

  it('F1b 全部分校（日常頁不會發生）：給選', () => {
    expect(formCampus(null, [A, B])).toEqual({ kind: 'choose', campuses: [A, B] });
  });

  it('沒有分校、或頂欄那間不在清單：不能建', () => {
    expect(formCampus('a', [])).toEqual({ kind: 'none' });
    expect(formCampus('x', [A])).toEqual({ kind: 'none' });
  });
});
