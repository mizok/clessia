import {
  addMinutes,
  availability,
  busyText,
  nearNote,
  overlaps,
  staticReason,
  type BusyEntry,
  type TeacherFacts,
} from '@clessia/schedule-rules';
import { describe, expect, it } from 'vitest';

// #3472 安排補課的時間判斷（packages/schedule-rules）。前端即時算、後端存檔重驗用的是同一份，
// 這裡守它說的話跟定稿一致。
const HOME = 'campus-home';
const target = { campusId: HOME, subjectId: 'eng', subjectName: '英文', originalTeacherId: 'lin' };
const teacher = (over: Partial<TeacherFacts> = {}): TeacherFacts => ({
  id: 'wang',
  name: '王老師',
  status: 'active',
  isTeacher: true,
  campusIds: [HOME],
  subjectIds: ['eng'],
  ...over,
});
const busy = (start: string, end: string, over: Partial<BusyEntry> = {}): BusyEntry => ({
  start,
  end,
  campusId: HOME,
  campusName: '本校',
  className: '高一英文 B 班',
  sessionId: 's1',
  ...over,
});
const at = (start: string) => ({ start, end: addMinutes(start, 90) });

describe('schedule-rules', () => {
  it('頭尾相接不算撞', () => {
    expect(overlaps(at('19:00'), { start: '17:30', end: '19:00' })).toBe(false);
    expect(overlaps(at('19:00'), { start: '20:29', end: '21:00' })).toBe(true);
    expect(addMinutes('20:30', 90)).toBe('22:00');
  });

  it('原本的老師只看在不在職，不看科目與分校', () => {
    const lin = teacher({ id: 'lin', name: '林老師', campusIds: [], subjectIds: [] });
    expect(staticReason(lin, target)).toBeNull();
    expect(staticReason({ ...lin, status: 'inactive' }, target)).toBe('林老師已停用');
  });

  it('換人才驗全套，原因指路', () => {
    expect(staticReason(teacher({ subjectIds: ['math'] }), target)).toBe(
      '沒有設定英文，請到人員管理加',
    );
    expect(staticReason(teacher({ campusIds: ['xindian'] }), target)).toBe(
      '沒有設定這間分校，請到人員管理加',
    );
    expect(staticReason(teacher({ isTeacher: false }), target)).toBe(
      '不是任課老師，請到人員管理加',
    );
    expect(staticReason(teacher({ status: 'archived' }), target)).toBe('王老師已停用');
  });

  it('撞課的說法：同分校寫班名、別的分校只寫校名、看不到班名寫有課', () => {
    expect(busyText(busy('19:00', '20:30'), HOME)).toBe('19:00 有高一英文 B 班');
    expect(
      busyText(
        busy('19:00:00', '20:00', { campusId: 'x', campusName: '新店校', className: null }),
        HOME,
      ),
    ).toBe('19:00 在新店校有課');
    expect(busyText(busy('19:00', '20:30', { className: null }), HOME)).toBe('19:00 有課');
  });

  it('前後堂在別的分校、中間不到 60 分鐘只提醒；同分校不提醒', () => {
    const x = { campusId: 'x', campusName: '新店校', className: null, sessionId: null };
    expect(nearNote([busy('19:00', '20:00', x)], at('20:30'), HOME)).toBe('20:00 才在新店校下課');
    expect(nearNote([busy('22:30', '23:00', x)], at('20:30'), HOME)).toBe('22:30 要到新店校上課');
    expect(nearNote([busy('18:00', '19:30', x)], at('20:30'), HOME)).toBeNull();
    expect(nearNote([busy('19:00', '20:00')], at('20:30'), HOME)).toBeNull();
  });

  it('能不能來：先看人、再看時間；能來的才看要不要提醒', () => {
    const x = { campusId: 'x', campusName: '新店校', className: null, sessionId: null };
    expect(availability(teacher(), target, at('19:00'), [busy('19:00', '20:30')])).toEqual({
      ok: false,
      reason: '19:00 有高一英文 B 班',
      near: null,
    });
    expect(availability(teacher(), target, at('20:30'), [busy('19:00', '20:00', x)])).toEqual({
      ok: true,
      reason: null,
      near: '20:00 才在新店校下課',
    });
    expect(
      availability(teacher({ campusIds: [] }), target, at('20:30'), [busy('20:30', '22:00')])
        .reason,
    ).toBe('沒有設定這間分校，請到人員管理加');
  });
});
