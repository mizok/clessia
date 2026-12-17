import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import schoolExamsRoute from './school-exams';

/**
 * `GET /api/school-exams/{id}` 的 `summary.byClass`（#3080 考試視角「各班比較」）：
 * 有成績的學生歸到**考試那天在籍**的每個班（作廢、考後才進、考前已退的不算；範圍外分校的班不算），班 × 科一列。
 */

const ORG = 'org-a';
const EXAM = '00000000-0000-0000-0000-00000000e001';
const CA = '00000000-0000-0000-0000-0000000000ca';
const CB = '00000000-0000-0000-0000-0000000000cb';
const ZH = '00000000-0000-0000-0000-0000000000a2';
const MA = '00000000-0000-0000-0000-0000000000a1';

const e = (classId: string, name: string, over: Record<string, unknown> = {}) => ({
  class_id: classId,
  status: 'active',
  effective_from: '2026-09-01',
  effective_to: null,
  classes: { name, campus_id: CA },
  ...over,
});
const A = e('ca', '數學 A 班');
const B = e('cb', '英文 B 班');

const score = (
  studentId: string,
  subjectId: string,
  value: number | null,
  enrollments: unknown[],
  status = 'scored',
) => ({
  id: `sc-${studentId}-${subjectId}`,
  school_exam_id: EXAM,
  student_id: studentId,
  subject_id: subjectId,
  score: value,
  status,
  subjects: { id: subjectId, name: subjectId === ZH ? '國文' : '數學' },
  cls: { enrollments },
  scope_campus: { enrollments: [{ classes: { campus_id: CA } }] },
});

const TABLES = {
  school_exams: [
    {
      id: EXAM,
      org_id: ORG,
      academic_year: 115,
      semester: 1,
      exam_type: 'midterm',
      subject_id: null,
      name: null,
      label: '景美國中 第二次段考',
      exam_date: '2026-12-10',
      status: 'active',
      school_id: 'sch1',
      schools: { id: 'sch1', name: '景美國中' },
      subjects: null,
      created_at: '2026-11-01T00:00:00Z',
      updated_at: '2026-11-01T00:00:00Z',
    },
  ],
  school_scores: [
    score('s1', ZH, 55, [A, B]), // 兩班都算
    score('s2', ZH, 90, [A]),
    score('s3', ZH, null, [A], 'absent'), // 算人數、不進平均
    score('s1', MA, 80, [A, B]),
    score('s4', ZH, 70, [
      e('cv', '作廢班', { status: 'void' }),
      e('cl', '考後才進', { effective_from: '2026-12-11' }),
      e('cq', '考前已退', { effective_to: '2026-12-09' }),
      e('cx', '別分校', { classes: { name: '別分校', campus_id: CB } }),
    ]),
    {
      ...score('s9', ZH, 40, [e('cx', '別分校', { classes: { name: '別分校', campus_id: CB } })]),
      scope_campus: { enrollments: [{ classes: { campus_id: CB } }] },
    },
  ],
};

function appWith(opts: { scope?: string[] | null } = {}) {
  const db = createMultiOrgDb(TABLES);
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'u1');
    set('roles', ['admin']);
    set('campusScope', opts.scope ?? null);
    await next();
  });
  app.route('/', schoolExamsRoute as unknown as Hono);
  return app;
}

async function detail(opts: { scope?: string[] | null } = {}) {
  const res = await appWith(opts).request(`/${EXAM}`);
  return { status: res.status, body: (await res.json()) as any };
}

describe('GET /api/school-exams/{id} summary.byClass（#3080）', () => {
  it('班 × 科：平均只算 scored、人數含缺考、不及格照 60；考試那天不在籍的班不算；依班名（筆畫）排', async () => {
    const { status, body } = await detail();
    expect(status).toBe(200);
    expect(body.data.summary.byClass.filter((r: any) => r.classId !== 'cx')).toEqual([
      {
        classId: 'cb',
        className: '英文 B 班',
        subjectId: MA,
        averageScore: 80,
        recordedCount: 1,
        failCount: 0,
      },
      {
        classId: 'cb',
        className: '英文 B 班',
        subjectId: ZH,
        averageScore: 55,
        recordedCount: 1,
        failCount: 1,
      },
      {
        classId: 'ca',
        className: '數學 A 班',
        subjectId: MA,
        averageScore: 80,
        recordedCount: 1,
        failCount: 0,
      },
      {
        classId: 'ca',
        className: '數學 A 班',
        subjectId: ZH,
        averageScore: 72.5,
        recordedCount: 3,
        failCount: 1,
      },
    ]);
  });

  it('分校範圍：範圍外分校的班不列', async () => {
    const all = await detail();
    expect(all.body.data.summary.byClass.map((r: any) => r.classId)).toContain('cx');
    const { body } = await detail({ scope: [CA] });
    expect(body.data.summary.byClass.map((r: any) => r.classId)).not.toContain('cx');
  });
});

describe('GET /api/school-exams/{id}/scores?campusId（#3080 考試視角名單跟頂欄分校）', () => {
  const ids = async (path: string, scope: string[] | null = null) => {
    const res = await appWith({ scope }).request(path);
    expect(res.status).toBe(200);
    return [...new Set(((await res.json()) as any).data.map((r: any) => r.studentId))].sort();
  };

  it('不受限：不帶全部分校；帶 campusId 只剩那一校的學生', async () => {
    expect(await ids(`/${EXAM}/scores`)).toEqual(['s1', 's2', 's3', 's4', 's9']);
    expect(await ids(`/${EXAM}/scores?campusId=${CB}`)).toEqual(['s9']);
  });

  it('受限一校指名別校：路由本身交集為空、回空名單（正式 app 先被分校守衛 403，見契約）', async () => {
    expect(await ids(`/${EXAM}/scores?campusId=${CB}`, [CA])).toEqual([]);
  });
});
