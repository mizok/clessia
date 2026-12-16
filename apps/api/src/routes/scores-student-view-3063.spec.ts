import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../lib/taipei-date', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/taipei-date')>()),
  getCurrentTaipeiDateString: () => '2027-03-15',
}));

import { createMultiOrgDb } from '../test-utils/multi-org-db';
import scoresRoute from './scores';

/**
 * #3063 成績總覽學生視角要的欄位：
 * - `GET /students?scope=all`：`failingCount`、`meta.examCountByGrade`、可搭 `subjectId`
 * - `GET /student/{id}/summary`：`dateFrom`／`dateTo` 限定各科平均的期間
 */

const ORG = 'org-a';
const MATH = '00000000-0000-0000-0000-0000000000f1';
const ENG = '00000000-0000-0000-0000-0000000000f2';
const S1 = '00000000-0000-0000-0000-0000000000a1';
const S2 = '00000000-0000-0000-0000-0000000000a2';
const S3 = '00000000-0000-0000-0000-0000000000a3';
const STUDENTS: Record<string, { name: string; grade: string | null }> = {
  [S1]: { name: '王一', grade: 'P5' },
  [S2]: { name: '李二', grade: 'P5' },
  [S3]: { name: '陳三', grade: null },
};
const SUBJECT_NAME: Record<string, string> = { [MATH]: '數學', [ENG]: '英文' };

const academy = (
  id: string,
  examId: string,
  studentId: string,
  score: number | null,
  examDate: string,
  over: { subject?: string; pass?: number | null; total?: number; status?: string } = {},
) => ({
  id,
  exam_id: examId,
  student_id: studentId,
  score,
  status: over.status ?? 'scored',
  created_at: '2027-01-01T00:00:00Z',
  academy_exams: {
    name: `考試 ${examId}`,
    exam_date: examDate,
    total_score: over.total ?? 100,
    pass_score: over.pass === undefined ? 60 : over.pass,
    scope_note: null,
    org_id: ORG,
    subject_id: over.subject ?? MATH,
    subjects: { name: SUBJECT_NAME[over.subject ?? MATH] },
    academy_exam_classes: [],
  },
  students: STUDENTS[studentId],
});
const school = (
  id: string,
  examId: string,
  studentId: string,
  score: number | null,
  examDate: string,
  subject = MATH,
) => ({
  id,
  school_exam_id: examId,
  student_id: studentId,
  subject_id: subject,
  score,
  status: score === null ? 'absent' : 'scored',
  created_at: '2027-01-01T00:00:00Z',
  school_exams: {
    label: '段考',
    exam_date: examDate,
    created_at: '2027-01-01T00:00:00Z',
    org_id: ORG,
    academic_year: 115,
    semester: 2,
    exam_type: 'midterm',
    school_id: null,
  },
  subjects: { name: SUBJECT_NAME[subject] },
  students: STUDENTS[studentId],
});

const TABLES = {
  students: Object.entries(STUDENTS).map(([id, s]) => ({
    id,
    org_id: ORG,
    name: s.name,
    grade: s.grade,
    school_id: null,
    enrollments: [],
  })),
  academy_scores: [
    // S1：e1 52（不及格）、e2 74、e3 59（不及格，英文）、e0 40 在期間外（2 月）
    academy('a1', 'e1', S1, 52, '2027-03-10'),
    academy('a2', 'e2', S1, 74, '2027-03-05'),
    academy('a3', 'e3', S1, 59, '2027-03-02', { subject: ENG }),
    academy('a0', 'e0', S1, 40, '2027-02-01'),
    // S2：e1 60 剛好及格線不算；e2 缺考不算不及格
    academy('b1', 'e1', S2, 60, '2027-03-10'),
    academy('b2', 'e2', S2, null, '2027-03-05', { status: 'absent' }),
    // S3：沒年級，一場
    academy('c1', 'e5', S3, 90, '2027-03-07'),
  ],
  school_scores: [
    school('d1', 'x1', S1, 81, '2027-03-08'),
    school('d2', 'x1', S2, 77, '2027-03-08'),
  ],
};

function app(tables: Record<string, unknown[]> = TABLES) {
  const db = createMultiOrgDb(tables as Record<string, Array<Record<string, unknown>>>);
  const hono = new Hono();
  hono.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('supabase', db.client);
    set('orgId', ORG);
    set('userId', 'u1');
    set('roles', ['admin']);
    set('campusScope', null);
    await next();
  });
  hono.route('/', scoresRoute as unknown as Hono);
  return hono;
}

async function aggregates(query: string) {
  const res = await app().request(`/students?scope=all${query}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    data: Array<Record<string, any>>;
    meta: { examCountByGrade: Record<string, number> };
  };
  return {
    rows: Object.fromEntries(body.data.map((r) => [r['studentId'], r])),
    meta: body.meta,
  };
}

const MARCH = '&dateFrom=2027-03-01&dateTo=2027-03-31';

describe('GET /scores/students?scope=all —— failingCount（#3063）', () => {
  it('期間內不及格的場數：校內考照各場及格線；剛好及格線、缺考不算', async () => {
    const { rows } = await aggregates(MARCH);
    expect(rows[S1]!['failingCount']).toBe(2); // e1、e3；2 月的 e0 在期間外
    expect(rows[S2]!['failingCount']).toBe(0);
    expect(rows[S3]!['failingCount']).toBe(0);
  });

  it('不帶期間：範圍內全部（含 2 月那場）', async () => {
    const { rows } = await aggregates('');
    expect(rows[S1]!['failingCount']).toBe(3);
  });

  it('段考也算，照 60 分（段考沒有總分與及格線）：59 算、60 不算', async () => {
    const tables = {
      ...TABLES,
      school_scores: [
        school('d1', 'x1', S1, 59, '2027-03-08'),
        school('d2', 'x1', S2, 60, '2027-03-08'),
      ],
    };
    const res = await app(tables).request(`/students?scope=all${MARCH}`);
    const body = (await res.json()) as { data: Array<Record<string, any>> };
    const rows = Object.fromEntries(body.data.map((r) => [r['studentId'], r]));
    expect(rows[S1]!['failingCount']).toBe(3); // e1、e3＋段考 59
    expect(rows[S2]!['failingCount']).toBe(0);
  });
});

describe('GET /scores/students?scope=all —— meta.examCountByGrade（#3063）', () => {
  it('每個年級範圍內的考試場數（校內考＋段考，同一場多人只算一次）；沒年級的鍵是 none', async () => {
    const { meta } = await aggregates(MARCH);
    // P5：e1、e2、e3、段考 x1 → 4；e0 在期間外
    expect(meta.examCountByGrade).toEqual({ P5: 4, none: 1 });
  });

  it('不受姓名搜尋影響的分頁：pageSize=1 時 meta 照樣是全部', async () => {
    const { meta } = await aggregates(`${MARCH}&pageSize=1`);
    expect(meta.examCountByGrade).toEqual({ P5: 4, none: 1 });
  });
});

describe('GET /scores/students?scope=all —— subjectId（#3063）', () => {
  it('scope=all 可以搭 subjectId：只算那一科（校內考與段考）', async () => {
    const { rows, meta } = await aggregates(`${MARCH}&subjectId=${ENG}`);
    expect(Object.keys(rows)).toEqual([S1]);
    expect(rows[S1]).toMatchObject({ failingCount: 1, academySum: 59, academyTotalSum: 100 });
    expect(meta.examCountByGrade).toEqual({ P5: 1 });
  });
});

describe('GET /scores/student/{id}/summary —— dateFrom／dateTo（#3063）', () => {
  // 摘要另加兩場數學段考：3/03 的 61（三月內）、2/15 的 50（三月外）—— 只有一場段考時
  // 「期間內全算」跟「只認最近一場」算出來一樣，驗不出差別
  const SUMMARY_TABLES = {
    ...TABLES,
    school_scores: [
      ...TABLES.school_scores,
      school('d3', 'x2', S1, 61, '2027-03-03'),
      school('d4', 'x3', S1, 50, '2027-02-15'),
    ],
  };
  const subjects = async (query = '') => {
    const res = await app(SUMMARY_TABLES).request(`/student/${S1}/summary${query}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: {
        subjects: Array<{
          subjectName: string;
          academySum: number | null;
          schoolAvg: number | null;
        }>;
      };
    };
    return Object.fromEntries(body.data.subjects.map((s) => [s.subjectName, s]));
  };

  it('帶期間：各科只算期間內的考試（2 月那場不進數學）；段考算期間內全部場次（81、61 → 71，2 月的 50 不算）', async () => {
    const bySubject = await subjects(`?${MARCH.slice(1)}`);
    expect(bySubject['數學']).toMatchObject({ academySum: 126, schoolAvg: 71 });
    expect(bySubject['英文']).toMatchObject({ academySum: 59 });
  });

  it('起迄含當天：dateFrom＝dateTo＝3/10 → 只有 3/10 那場校內考（52）', async () => {
    const bySubject = await subjects('?dateFrom=2027-03-10&dateTo=2027-03-10');
    expect(Object.keys(bySubject)).toEqual(['數學']);
    expect(bySubject['數學']).toMatchObject({ academySum: 52, schoolAvg: null });
  });

  it('只帶 dateTo 也算有期間：2/28 以前 → 校內考 40、段考 50', async () => {
    const bySubject = await subjects('?dateTo=2027-02-28');
    expect(Object.keys(bySubject)).toEqual(['數學']);
    expect(bySubject['數學']).toMatchObject({ academySum: 40, schoolAvg: 50 });
  });

  it('期間外沒有任何考試的科目不出現', async () => {
    const bySubject = await subjects('?dateFrom=2027-03-06&dateTo=2027-03-31');
    expect(Object.keys(bySubject)).toEqual(['數學']);
    expect(bySubject['數學']).toMatchObject({ academySum: 52 });
  });

  it('不帶期間：口徑不變（最近段考 3/8 之後的校內考）', async () => {
    const bySubject = await subjects();
    expect(bySubject['數學']).toMatchObject({ academySum: 52, schoolAvg: 81 });
  });
});

describe('GET /scores/students?scope=all —— latestAny（#3063）', () => {
  it('校內考比較新 → 取校內考，帶總分與及格判斷', async () => {
    const { rows } = await aggregates(MARCH);
    expect(rows[S1]!['latestAny']).toEqual({
      type: 'academy',
      score: 52,
      totalScore: 100,
      examName: '考試 e1',
      examDate: '2027-03-10',
      failing: true,
    });
  });

  it('只有段考（或段考比較新）→ 取段考：總分 null、照 60 分判；latest（只算校內考）仍是 null', async () => {
    const { rows } = await aggregates('&dateFrom=2027-03-08&dateTo=2027-03-09');
    expect(rows[S2]!['latest']).toBeNull();
    expect(rows[S2]!['latestAny']).toEqual({
      type: 'school',
      score: 77,
      totalScore: null,
      examName: '段考',
      examDate: '2027-03-08',
      failing: false,
    });
  });

  it('缺考不算「最近一次」：期間內只有缺考 → null', async () => {
    const { rows } = await aggregates('&dateFrom=2027-03-05&dateTo=2027-03-05');
    expect(rows[S2]!['latestAny']).toBeNull();
  });
});
