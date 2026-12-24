import { describe, expect, it } from 'vitest';

import { planBatchUpdateTime } from './batch-update-time-planner';

describe('planBatchUpdateTime', () => {
  it('should detect class conflicts within the same batch plan', () => {
    const result = planBatchUpdateTime({
      newStartTime: '10:00:00',
      newEndTime: '12:00:00',
      targetSessions: [
        {
          id: 'session-1',
          classId: 'class-1',
          teacherId: null,
          sessionDate: '2026-03-23',
          status: 'scheduled',
          held: false,
        },
        {
          id: 'session-2',
          classId: 'class-1',
          teacherId: null,
          sessionDate: '2026-03-23',
          status: 'scheduled',
          held: false,
        },
      ],
      existingClassPeers: [],
      existingTeacherPeers: [],
    });

    expect(result.processableIds).toEqual(['session-1']);
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        sessionId: 'session-2',
        reason: 'class_conflict',
        conflictingSessionId: 'session-1',
      }),
    ]);
  });

  it('should detect teacher conflicts within the same batch plan', () => {
    const result = planBatchUpdateTime({
      newStartTime: '10:00:00',
      newEndTime: '12:00:00',
      targetSessions: [
        {
          id: 'session-1',
          classId: 'class-1',
          teacherId: 'teacher-1',
          sessionDate: '2026-03-23',
          status: 'scheduled',
          held: false,
        },
        {
          id: 'session-2',
          classId: 'class-2',
          teacherId: 'teacher-1',
          sessionDate: '2026-03-23',
          status: 'scheduled',
          held: false,
        },
      ],
      existingClassPeers: [],
      existingTeacherPeers: [],
    });

    expect(result.processableIds).toEqual(['session-1']);
    expect(result.conflicts).toEqual([
      expect.objectContaining({
        sessionId: 'session-2',
        reason: 'teacher_conflict',
        conflictingSessionId: 'session-1',
      }),
    ]);
  });

  // #3238：已上完且點過名不能改；completed 但還沒下課的照樣能改；停課不能改
  it('已上完點過名、停課列進衝突，completed 但還沒下課的可以改', () => {
    const target = { classId: 'c', teacherId: null, sessionDate: '2026-03-23' };
    const result = planBatchUpdateTime({
      targetSessions: [
        { ...target, id: 'held', status: 'completed', held: true },
        { ...target, id: 'cancelled', status: 'cancelled', held: false },
        { ...target, id: 'open', status: 'completed', held: false },
      ],
      newStartTime: '10:00',
      newEndTime: '11:00',
      existingClassPeers: [],
      existingTeacherPeers: [],
    });
    expect(result.processableIds).toEqual(['open']);
    expect(result.conflicts.map((c) => [c.sessionId, c.reason])).toEqual([
      ['held', 'already_held'],
      ['cancelled', 'status_not_editable'],
    ]);
  });
});
