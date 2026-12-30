import { describe, expect, it, vi } from 'vitest';

const notify = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('./notify-events', () => ({ notifyEnrollmentCompleted: notify }));
vi.mock('../utils/audit', () => ({ logAuditMany: vi.fn() }));
vi.mock('./wait-until', () => ({ waitUntilFrom: () => undefined }));

import { afterActivated } from './after-activated';

describe('afterActivated', () => {
  it('班已經結束才繳清的不發「報名已完成」，其他的照發（#3404）', async () => {
    const q = (id: string, classEnded: boolean) => ({
      id,
      studentId: 's',
      studentName: '小明',
      className: '國二英文',
      classEnded,
    });
    await afterActivated(
      { get: () => 'x' } as never,
      'inv',
      { activated: [], completed: [q('ended', true), q('going', false)] },
      { via: 'payment', paymentId: 'p' },
    );
    expect(notify.mock.calls.map((c) => (c as unknown[])[1])).toMatchObject([
      { requestId: 'going' },
    ]);
  });
});
