import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';

/**
 * #3225：老師登校內考成績，學生要在「自己任課、**而且是這場的參加班**」的班上。
 * 原本只看任課班——老師教 A、B 兩班，考試只考 B，A 班的學生也登得進去。
 * 任課範圍替身成 A、B 兩班；enrollments 走替身 DB 真的過濾。
 */

const A = '00000000-0000-0000-0000-0000000000a1';
const B = '00000000-0000-0000-0000-0000000000b1';
vi.mock('../lib/teacher-scope', async (orig) => ({
  ...(await orig<typeof import('../lib/teacher-scope')>()),
  loadTeachingScope: async () => ({ teacherStaffId: 'staff-t' }),
  loadTenure: async () => ({ current: [A, B], past: new Map() }),
  taughtClassIds: async () => [A, B],
}));
vi.mock('../lib/get-auth', () => ({ getAuth: () => ({ pool: {} }) }));
const write = vi.hoisted(() => vi.fn(async () => ({ status: 'done' })));
vi.mock('../lib/exam-scores-write', () => ({ writeExamScores: write }));

const { default: academyRoute } = await import('./academy-exams');

const ORG = '00000000-0000-0000-0000-00000000000a';
const EXAM = '00000000-0000-0000-0000-000000000e01';
const IN_A = '00000000-0000-0000-0000-0000000005a1';
const IN_B = '00000000-0000-0000-0000-0000000005b1';

async function post(studentId: string) {
  const db = createMultiOrgDb({
    academy_exams: [
      {
        id: EXAM,
        org_id: ORG,
        name: '第三次小考',
        status: 'open',
        created_by: null,
        total_score: 100,
        exam_date: '2026-10-20',
      },
    ],
    academy_exam_classes: [{ exam_id: EXAM, class_id: B }],
    enrollments: [
      { org_id: ORG, class_id: A, student_id: IN_A },
      { org_id: ORG, class_id: B, student_id: IN_B },
    ],
    students: [
      { id: IN_A, org_id: ORG },
      { id: IN_B, org_id: ORG },
    ],
    ba_user: [],
    audit_logs: [],
  });
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'teacher-u');
    set('roles', ['teacher']);
    set('permissions', []);
    set('campusScope', null);
    await next();
  });
  app.route('/', academyRoute);
  const res = await app.request(
    `/${EXAM}/scores`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scores: [{ studentId, score: 85, status: 'scored' }] }),
    },
    {},
    { waitUntil: () => {}, passThroughOnException: () => {} } as never,
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

describe('老師登校內考成績：學生要在這場的參加班（#3225）', () => {
  beforeEach(() => write.mockClear());

  it('任課班 A 的學生、考試只考 B → 403 STUDENT_OUT_OF_SCOPE，不寫', async () => {
    const r = await post(IN_A);
    expect(r.status).toBe(403);
    expect(r.body['code']).toBe('STUDENT_OUT_OF_SCOPE');
    expect(write).not.toHaveBeenCalled();
  });

  it('參加班 B 的學生照常寫', async () => {
    const r = await post(IN_B);
    expect(r.status).toBe(200);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
