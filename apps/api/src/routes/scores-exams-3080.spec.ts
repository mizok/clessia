import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import scoresRoute from './scores';

/**
 * `GET /api/scores/exams`（#3080 考試視角）。`multi-org-db` 不解析 select，列直接帶 embed 形狀；
 * 校內考成績與報名的 embed 由 `withEmbeds` 從考試表推出來（同 scores-overview.spec）。
 * 期間 2027-01-01～2027-03-31。
 */

const ORG = 'org-a';
const CA = '00000000-0000-0000-0000-0000000000ca';
const CB = '00000000-0000-0000-0000-0000000000cb';
const MATH = '00000000-0000-0000-0000-0000000000a1';
const ZH = '00000000-0000-0000-0000-0000000000a2';
const RANGE = '?dateFrom=2027-01-01&dateTo=2027-03-31';

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

const exam = (id: string, examDate: string, over: Row = {}) => ({
  id,
  org_id: ORG,
  campus_id: CA,
  subject_id: MATH,
  subjects: { name: '數學' },
  name: `小考 ${id}`,
  exam_date: examDate,
  total_score: 100,
  pass_score: null,
  academy_exam_classes: [{ class_id: 'c1', classes: { name: '數學 A 班' } }],
  ...over,
});
const aScore = (examId: string, studentId: string, score: string | null, status = 'scored') => ({
  id: `a-${examId}-${studentId}`,
  exam_id: examId,
  student_id: studentId,
  score,
  status,
});
const enr = (classId: string, studentId: string, over: Row = {}) => ({
  id: `e-${classId}-${studentId}`,
  org_id: ORG,
  class_id: classId,
  student_id: studentId,
  status: 'active',
  effective_from: '2000-01-01',
  effective_to: null,
  ...over,
});
const schoolExam = (id: string, examDate: string | null, over: Row = {}) => ({
  id,
  org_id: ORG,
  label: `景美國中 段考 ${id}`,
  exam_date: examDate,
  created_at: '2027-02-10T03:00:00Z',
  school_id: 'sch1',
  schools: { name: '景美國中' },
  ...over,
});
const sScore = (
  examId: string,
  studentId: string,
  subject: [string, string],
  score: number | null,
  opts: { status?: string; grade?: string; campus?: string } = {},
) => ({
  id: `s-${examId}-${studentId}-${subject[1]}`,
  school_exam_id: examId,
  student_id: studentId,
  subject_id: subject[0],
  subjects: { name: subject[1] },
  score,
  status: opts.status ?? 'scored',
  students: { grade: opts.grade ?? 'J2' },
  scope_campus: { enrollments: [{ classes: { campus_id: opts.campus ?? CA } }] },
});
const student = (id: string, campus = CA, over: Row = {}) => ({
  id,
  org_id: ORG,
  school_id: 'sch1',
  is_active: true,
  scope_campus: [{ classes: { campus_id: campus } }],
  ...over,
});

const ZH_: [string, string] = [ZH, '國文'];
const MA_: [string, string] = [MATH, '數學'];

const TABLES: Tables = {
  academy_exams: [
    exam('a1', '2027-03-10', { pass_score: 70 }),
    exam('a2', '2027-02-01', {
      campus_id: CB,
      total_score: 50,
      academy_exam_classes: [{ class_id: 'c2', classes: { name: '數學 B 班' } }],
    }),
    exam('a-out', '2026-12-31'),
    exam('a-foreign', '2027-03-01', { org_id: 'org-b' }),
  ],
  academy_scores: [
    aScore('a1', 's1', '69'), // 及格線 70：不及格
    aScore('a1', 's2', '70'),
    aScore('a1', 's3', '90'),
    aScore('a1', 's4', null, 'absent'),
    aScore('a2', 's5', '29'), // 29/50＝58
    aScore('a2', 's6', '45'), // 90
    aScore('a-out', 's1', '10'),
    aScore('a-foreign', 's1', '0'),
  ],
  enrollments: [
    enr('c1', 's1'),
    enr('c1', 's2'),
    enr('c1', 's3'),
    enr('c1', 's4'),
    enr('c1', 's7'), // 在籍、沒登 → 應登多 1
    enr('c1', 's8', { status: 'void' }), // 作廢不算
    enr('c2', 's5'),
    enr('c2', 's6'),
  ],
  school_exams: [
    schoolExam('se1', '2027-03-05'),
    schoolExam('se2', null), // 沒填日期 → 建立日 2027-02-10，在期間內
    schoolExam('se-out', '2026-06-01'),
  ],
  school_scores: [
    sScore('se1', 's1', ZH_, 55), // 國文不及格
    sScore('se1', 's1', MA_, 80),
    sScore('se1', 's2', ZH_, 90),
    sScore('se1', 's2', MA_, null, { status: 'absent' }),
    sScore('se1', 's9', ZH_, 40, { grade: 'J3', campus: CB }), // 別分校的學生
    sScore('se2', 's1', ZH_, 75),
  ],
  students: [student('s1'), student('s2'), student('s3'), student('s9', CB)],
};

function withEmbeds(tables: Tables): Tables {
  const exams = tables['academy_exams'] ?? [];
  const head = (e: Row) => ({
    org_id: e['org_id'],
    exam_date: e['exam_date'],
    campus_id: e['campus_id'],
    subject_id: e['subject_id'],
    name: e['name'],
  });
  return {
    ...tables,
    academy_scores: (tables['academy_scores'] ?? []).map((s) => ({
      ...s,
      academy_exams: head(exams.find((e) => e['id'] === s['exam_id'])!),
    })),
    enrollments: (tables['enrollments'] ?? []).map((r) => ({
      ...r,
      classes: {
        academy_exam_classes: exams
          .filter((e) =>
            (e['academy_exam_classes'] as Array<{ class_id: string }>).some(
              (l) => l.class_id === r['class_id'],
            ),
          )
          .map((e) => ({ academy_exams: head(e) })),
      },
    })),
  };
}

async function exams(
  query = '',
  opts: { roles?: string[]; scope?: string[] | null; tables?: Tables } = {},
) {
  const db = createMultiOrgDb(withEmbeds(opts.tables ?? TABLES));
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'u1');
    set('roles', opts.roles ?? ['admin']);
    set('campusScope', opts.scope ?? null);
    await next();
  });
  app.route('/', scoresRoute as unknown as Hono);
  const res = await app.request(`/exams${query}`);
  return { status: res.status, body: (await res.json()) as any };
}

const byId = (body: any, id: string) => body.data.find((r: any) => r.examId === id);

describe('GET /api/scores/exams（#3080 考試視角）', () => {
  it('兩種考試合併、依日期新到舊；期間外與別 org 的不列；沒填日期的段考用建立日', async () => {
    const { status, body } = await exams(RANGE);
    expect(status).toBe(200);
    expect(body.data.map((r: any) => [r.examId, r.examDate])).toEqual([
      ['a1', '2027-03-10'],
      ['se1', '2027-03-05'],
      ['se2', '2027-02-10'],
      ['a2', '2027-02-01'],
    ]);
    expect(body.meta).toEqual({ total: 4, page: 1, pageSize: 20, failingExamCount: 3 });
  });

  it('校內考：100 分制的平均／最高／最低，不及格照該場及格線算人數，應登＝考試日在籍 ∪ 已登', async () => {
    const { body } = await exams(RANGE);
    expect(byId(body, 'a1')).toEqual({
      kind: 'academy',
      examId: 'a1',
      name: '小考 a1',
      examDate: '2027-03-10',
      classId: 'c1',
      targetLabel: '數學 A 班',
      grades: [],
      subjectNames: ['數學'],
      totalScore: 100,
      passScore: 70, // 前端紅字照它，與 failCount 同口徑
      recordedCount: 4, // 缺考也算已登
      expectedCount: 5, // s1–s4、s7；作廢的 s8 不算
      avgScore: 76.3, // (69+70+90)/3，缺考不進
      maxScore: 90,
      minScore: 69,
      failCount: 1,
    });
    // 滿分 50：29→58、45→90
    expect(byId(body, 'a2')).toMatchObject({
      avgScore: 74,
      maxScore: 90,
      minScore: 58,
      failCount: 1,
    });
  });

  it('段考：對象是學校＋登分學生的年級，任一科不及格算一人，應登＝該校在籍', async () => {
    const { body } = await exams(RANGE);
    expect(byId(body, 'se1')).toEqual({
      kind: 'school',
      examId: 'se1',
      name: '景美國中 段考 se1',
      examDate: '2027-03-05',
      classId: null,
      targetLabel: '景美國中',
      grades: ['J2', 'J3'],
      subjectNames: ['國文', '數學'],
      totalScore: null,
      passScore: null, // 段考照 60 分
      recordedCount: 3,
      expectedCount: 4,
      avgScore: 66.3, // (55+80+90+40)/4
      maxScore: 90,
      minScore: 40,
      failCount: 2, // s1（國文 55）、s9（40）
    });
  });

  it('段考同一位學生兩科都不及格：不及格人數只加 1', async () => {
    const tables = {
      ...TABLES,
      school_scores: [
        ...TABLES['school_scores']!,
        sScore('se1', 's3', ZH_, 50),
        sScore('se1', 's3', MA_, 45),
      ],
    };
    const { body } = await exams(RANGE, { tables });
    expect(byId(body, 'se1').failCount).toBe(3); // s1、s9、s3（兩科）—— 照「人」不照「人×科」
  });

  it('分校範圍：只有範圍外學生考、範圍內也沒有該校在籍學生的段考不列', async () => {
    const tables = {
      ...TABLES,
      school_exams: [
        ...TABLES['school_exams']!,
        schoolExam('se-cb', '2027-03-06', { school_id: 'sch2', schools: { name: '興隆國小' } }),
      ],
      school_scores: [...TABLES['school_scores']!, sScore('se-cb', 's10', ZH_, 40, { campus: CB })],
      students: [...TABLES['students']!, student('s10', CB, { school_id: 'sch2' })],
    };
    const all = await exams(RANGE, { tables });
    expect(byId(all.body, 'se-cb')).toMatchObject({ recordedCount: 1, failCount: 1 });
    const scoped = await exams(RANGE, { tables, scope: [CA] });
    expect(scoped.body.data.map((r: any) => r.examId)).not.toContain('se-cb');
    expect(scoped.body.meta.total).toBe(3);
  });

  it('分頁：一頁 20 場；21 場時第 2 頁只回 1 場、total 21', async () => {
    const days = Array.from({ length: 21 }, (_, i) => `2027-01-${String(i + 1).padStart(2, '0')}`);
    const tables: Tables = {
      academy_exams: days.map((d, i) => exam(`p${i + 1}`, d)),
      academy_scores: [],
      enrollments: [],
      school_exams: [],
      school_scores: [],
      students: [],
    };
    const first = await exams(RANGE, { tables });
    expect(first.body.data).toHaveLength(20);
    expect(first.body.meta).toMatchObject({ total: 21, page: 1, pageSize: 20 });
    const second = await exams(`${RANGE}&page=2`, { tables });
    // 新到舊：第 2 頁是最舊的那場（1/1）
    expect(second.body.data.map((r: any) => r.examId)).toEqual(['p1']);
    expect(second.body.meta).toMatchObject({ total: 21, page: 2 });
  });

  it('分校範圍：別分校的校內考不列，段考只算範圍內學生', async () => {
    const { body } = await exams(RANGE, { scope: [CA] });
    expect(body.data.map((r: any) => r.examId)).toEqual(['a1', 'se1', 'se2']);
    expect(byId(body, 'se1')).toMatchObject({
      grades: ['J2'],
      recordedCount: 2,
      expectedCount: 3,
      failCount: 1,
    });
  });

  it('種類、科目、名稱篩選', async () => {
    const academy = await exams(`${RANGE}&kind=academy`);
    expect(academy.body.data.map((r: any) => r.examId)).toEqual(['a1', 'a2']);

    // 段考篩科目只算那一科；校內考只留那科的
    const zh = await exams(`${RANGE}&subjectId=${ZH}`);
    expect(zh.body.data.map((r: any) => r.examId)).toEqual(['se1', 'se2']);
    expect(byId(zh.body, 'se1')).toMatchObject({
      subjectNames: ['國文'],
      failCount: 2,
      avgScore: 61.7,
    });

    const named = await exams(`${RANGE}&search=a1`);
    expect(named.body.data.map((r: any) => r.examId)).toEqual(['a1']);
  });

  it('非管理員 403', async () => {
    const { status } = await exams(RANGE, { roles: ['teacher'] });
    expect(status).toBe(403);
  });
});
