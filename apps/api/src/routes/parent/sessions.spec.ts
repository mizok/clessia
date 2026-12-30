import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { createChildDb } from '../../lib/child-db';
import { createMultiOrgDb } from '../../test-utils/multi-org-db';
import sessionsRoute from './sessions';

/**
 * #1116 家長端「孩子的課堂」。設計：kb/wiki/architecture/parent-sessions-read.md。
 *
 * 用**真的 `createChildDb` ＋ 會照條件過濾的 multi-org-db** —— 這一支要證明的是範圍條件
 * 真的有下（別的孩子、別的班、在籍區間外），回固定資料的替身證明不了。
 */

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

const CHILD = id(1);
const SIBLING = id(2); // 同一個家長的另一個孩子：在 scope 裡，但不是這次查的那個
const STRANGER = id(3); // 別人家的孩子

const CLASS_A = id(101);
const CLASS_B = id(102);
const CLASS_SIBLING = id(103);
const CLASS_STRANGER = id(104);

const TEACHER_WANG = { display_name: '王老師' };
const TEACHER_LIN = { display_name: '林老師' };

interface SessionSeed {
  id: string;
  class_id: string;
  session_date: string;
  status?: string;
  event_id?: string | null;
  teacher_id?: string | null;
  schedule_teacher_id?: string | null;
  /** 排課時段指定的教室名（#1796） */
  classroom?: string | null;
  schedule_changes?: Record<string, unknown>[];
  /** 班開了個人聯絡簿（#1100 #26） */
  uses_contact_book?: boolean;
}

/** 每個班的分校電話不同：電話跟著哪一堂課出現，就看得出它是不是孩子上課的分校（#1100 #44） */
/** 營業時間（#2677）：只有 CLASS_A 的分校有填 */
const CAMPUS_HOURS: Record<string, string> = { [CLASS_A]: ' 週一至週五 14:00–21:00 ' };
const CAMPUS_PHONE: Record<string, string> = {
  [CLASS_A]: '02-2700-0101',
  [CLASS_B]: '02-2700-0102',
  [CLASS_SIBLING]: '02-2700-0103',
  [CLASS_STRANGER]: '02-2700-0104',
};

function session(seed: SessionSeed) {
  const scheduleTeacherId =
    seed.schedule_teacher_id === undefined ? 't-wang' : seed.schedule_teacher_id;
  const teacherId = seed.teacher_id === undefined ? 't-wang' : seed.teacher_id;
  return {
    id: seed.id,
    class_id: seed.class_id,
    session_date: seed.session_date,
    start_time: '18:00:00',
    end_time: '19:30:00',
    status: seed.status ?? 'scheduled',
    event_id: seed.event_id ?? null,
    teacher_id: teacherId,
    teacher: teacherId === 't-lin' ? TEACHER_LIN : teacherId ? TEACHER_WANG : null,
    schedules: scheduleTeacherId
      ? {
          teacher_id: scheduleTeacherId,
          teacher: scheduleTeacherId === 't-lin' ? TEACHER_LIN : TEACHER_WANG,
          classrooms: seed.classroom ? { name: seed.classroom } : null,
        }
      : null,
    classes: {
      name: `班 ${seed.class_id.slice(-3)}`,
      campus_id: 'campus-xy',
      uses_contact_book: seed.uses_contact_book ?? false,
      campuses: {
        name: '信義校',
        phone: CAMPUS_PHONE[seed.class_id] ?? null,
        business_hours: CAMPUS_HOURS[seed.class_id] ?? null,
      },
      courses: { name: '國中數學' },
    },
    schedule_changes: seed.schedule_changes ?? [],
  };
}

function baseSeed(extra: Record<string, Record<string, unknown>[]> = {}) {
  return {
    enrollments: [
      { student_id: CHILD, class_id: CLASS_A, effective_from: '2026-01-01', effective_to: null },
      {
        student_id: SIBLING,
        class_id: CLASS_SIBLING,
        effective_from: '2026-01-01',
        effective_to: null,
      },
      {
        student_id: STRANGER,
        class_id: CLASS_STRANGER,
        effective_from: '2026-01-01',
        effective_to: null,
      },
    ],
    sessions: [
      session({ id: id(301), class_id: CLASS_A, session_date: '2026-10-05' }),
      session({ id: id(302), class_id: CLASS_SIBLING, session_date: '2026-10-05' }),
      session({ id: id(303), class_id: CLASS_STRANGER, session_date: '2026-10-05' }),
    ],
    academy_exam_classes: [],
    attendance_records: [],
    daily_checkins: [],
    ...extra,
  };
}

function appWith(
  seed: Record<string, readonly Record<string, unknown>[]>,
  opts: {
    roles?: string[];
    scope?: readonly string[] | null;
    /** 攔下每張表收到的 select 字串（替身不解析 select，嵌入少了也照樣綠） */
    selects?: Array<[string, string]>;
  } = {},
) {
  // 報名沒寫狀態的當正式報名（多數測試只在意區間）
  const db = createMultiOrgDb({
    invoices: [],
    ...seed,
    enrollments: (seed['enrollments'] ?? []).map((e) => ({ status: 'active', ...e })),
  });
  if (opts.selects) {
    const client = db.client as unknown as { from: (t: string) => Record<string, unknown> };
    const from = client.from.bind(client);
    client.from = (t: string) => {
      const q = from(t);
      const select = (q['select'] as (...a: unknown[]) => unknown).bind(q);
      q['select'] = (cols: string, ...rest: unknown[]) => {
        opts.selects!.push([t, cols]);
        return select(cols, ...rest);
      };
      return q;
    };
  }
  const scope = opts.scope === undefined ? [CHILD, SIBLING] : opts.scope;
  const app = new Hono();
  app.use('*', async (c, next) => {
    const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
    set('roles', opts.roles ?? ['parent']);
    set('studentScope', scope);
    set('childDb', createChildDb(db.client as never, scope, 'org-1'));
    await next();
  });
  app.route('/', sessionsRoute as unknown as Hono);
  return app;
}

const WINDOW = 'dateFrom=2026-10-01&dateTo=2026-10-31';

async function get(app: Hono, query = `childId=${CHILD}&${WINDOW}`) {
  const res = await app.request(`/?${query}`);
  return { res, body: (await res.json()) as any };
}

describe('GET /api/me/sessions', () => {
  describe('範圍', () => {
    it('不是家長身分：403 NOT_PARENT', async () => {
      const { res, body } = await get(appWith(baseSeed(), { roles: ['teacher'] }));
      expect(res.status).toBe(403);
      expect(body.code).toBe('NOT_PARENT');
    });

    it('childId 不在 scope：403（指名越權回 403，不回空）', async () => {
      const { res, body } = await get(appWith(baseSeed()), `childId=${STRANGER}&${WINDOW}`);
      expect(res.status).toBe(403);
      expect(body.code).toBe('CHILD_OUT_OF_SCOPE');
    });

    it('dateFrom／dateTo 缺一或區間超過 42 天：400', async () => {
      const app = appWith(baseSeed());
      expect((await get(app, `childId=${CHILD}&dateFrom=2026-10-01`)).res.status).toBe(400);
      expect((await get(app, `childId=${CHILD}&dateTo=2026-10-31`)).res.status).toBe(400);
      const tooLong = await get(app, `childId=${CHILD}&dateFrom=2026-10-01&dateTo=2026-11-13`);
      expect(tooLong.res.status).toBe(400);
      expect(tooLong.body.code).toBe('INVALID_DATE_RANGE');
      const reversed = await get(app, `childId=${CHILD}&dateFrom=2026-10-31&dateTo=2026-10-01`);
      expect(reversed.res.status).toBe(400);
      // 剛好 42 天放行（月曆一頁 6 週）
      expect(
        (await get(app, `childId=${CHILD}&dateFrom=2026-10-01&dateTo=2026-11-12`)).res.status,
      ).toBe(200);
    });

    it('只回這個孩子報名過的班的堂；兄弟姊妹、別人家孩子的班不出現，窗外的堂不出現', async () => {
      const seed = baseSeed();
      seed.sessions.push(session({ id: id(304), class_id: CLASS_A, session_date: '2026-11-05' }));
      const { res, body } = await get(appWith(seed));
      expect(res.status).toBe(200);
      expect(body.data.map((s: { sessionId: string }) => s.sessionId)).toEqual([id(301)]);
    });

    it('轉班：A 班在 effective_to 之後、B 班在 effective_from 之前的堂不出現（countEnrolledOn）', async () => {
      const seed = baseSeed({
        enrollments: [
          {
            student_id: CHILD,
            class_id: CLASS_A,
            effective_from: '2026-01-01',
            effective_to: '2026-10-14',
          },
          {
            student_id: CHILD,
            class_id: CLASS_B,
            effective_from: '2026-10-15',
            effective_to: null,
          },
        ],
        sessions: [
          session({ id: id(311), class_id: CLASS_A, session_date: '2026-10-07' }), // 在籍
          session({ id: id(312), class_id: CLASS_A, session_date: '2026-10-21' }), // 已轉出
          session({ id: id(313), class_id: CLASS_B, session_date: '2026-10-08' }), // 還沒加入
          session({ id: id(314), class_id: CLASS_B, session_date: '2026-10-22' }), // 在籍
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data.map((s: { sessionId: string }) => s.sessionId)).toEqual([id(311), id(314)]);
    });

    it('孩子沒有任何報名：回空陣列', async () => {
      const { res, body } = await get(appWith(baseSeed({ enrollments: [] })));
      expect(res.status).toBe(200);
      expect(body.data).toEqual([]);
    });
  });

  // R37（#3375）：待繳費的課照列；停權日起的課不列、改回提示；作廢的不算
  describe('報名狀態', () => {
    const enrolled = (over: Record<string, unknown>) => ({
      id: id(501),
      student_id: CHILD,
      class_id: CLASS_A,
      effective_from: '2026-01-01',
      effective_to: null,
      classes: { name: '國三數學 A 班' },
      ...over,
    });
    const seedOf = (
      enrollments: Record<string, unknown>[],
      invoices: Record<string, unknown>[] = [],
    ) =>
      baseSeed({
        enrollments,
        invoices,
        sessions: [
          session({ id: id(321), class_id: CLASS_A, session_date: '2026-10-05' }),
          session({ id: id(322), class_id: CLASS_A, session_date: '2026-10-12' }),
        ],
      });
    const invoice = (n: number, over: Record<string, unknown> = {}) => ({
      id: id(n),
      student_id: CHILD,
      created_at: '2026-10-01T00:00:00Z',
      voided_at: null,
      invoice_items: [{ id: id(n + 50), type: 'tuition', enrollment_id: id(501), amount: 3000 }],
      payment_records: [],
      ...over,
    });
    const STOPPED = [{ kind: 'suspended', started_at: '2026-09-30T16:00:00Z', ended_at: null }];
    const paymentOf = (body: any) => body.data.map((s: any) => s.pendingPayment);

    it('待繳費：課照列，帶最早開、還沒繳清、有這筆報名的那張帳單（作廢、別筆的不算）', async () => {
      const { body } = await get(
        appWith(
          seedOf(
            [enrolled({ status: 'pending_payment' })],
            [
              invoice(601, { created_at: '2026-10-03T00:00:00Z' }),
              invoice(602, { voided_at: '2026-10-02T00:00:00Z' }),
              invoice(603, {
                invoice_items: [{ id: 'x', type: 'tuition', enrollment_id: id(599), amount: 1 }],
              }),
              invoice(604, { created_at: '2026-10-02T00:00:00Z' }),
            ],
          ),
        ),
      );
      expect(paymentOf(body)).toEqual([{ invoiceId: id(604) }, { invoiceId: id(604) }]);
      expect(body.notices).toEqual([]);
    });

    it('待繳費但還沒開帳單、或學生本人在看：標待繳費、不帶帳單', async () => {
      const pending = [enrolled({ status: 'pending_payment' })];
      const noBill = await get(appWith(seedOf(pending)));
      expect(paymentOf(noBill.body)).toEqual([{ invoiceId: null }, { invoiceId: null }]);
      const self = await get(appWith(seedOf(pending, [invoice(601)]), { roles: ['student'] }));
      expect(paymentOf(self.body)).toEqual([{ invoiceId: null }, { invoiceId: null }]);
    });

    it('停權：停權日之前的課照列、當天起不列，回停權提示；停權前的日期窗沒有提示', async () => {
      const app = appWith(
        seedOf([
          enrolled({
            status: 'suspended',
            enrollment_pauses: [
              { kind: 'suspended', started_at: '2026-10-11T16:00:00Z', ended_at: null },
            ],
          }),
        ]),
      );
      const { body } = await get(app);
      expect(body.data.map((s: any) => s.sessionId)).toEqual([id(321)]);
      expect(paymentOf(body)).toEqual([null]);
      expect(body.notices).toEqual([
        { type: 'suspended', classId: CLASS_A, className: '國三數學 A 班', since: '2026-10-12' },
      ]);
      const before = await get(app, `childId=${CHILD}&dateFrom=2026-10-01&dateTo=2026-10-11`);
      expect(before.body.notices).toEqual([]);
    });

    it('同班停權後重報：照新報名列，不回停權提示', async () => {
      const { body } = await get(
        appWith(
          seedOf([
            enrolled({ status: 'suspended', enrollment_pauses: STOPPED }),
            enrolled({ id: id(502), status: 'active' }),
          ]),
        ),
      );
      expect(body.data).toHaveLength(2);
      expect(body.notices).toEqual([]);
    });

    it('同班停權後重報、還沒繳費：課照列、標待繳費（#3402）', async () => {
      const { body } = await get(
        appWith(
          seedOf([
            enrolled({ status: 'suspended', enrollment_pauses: STOPPED }),
            enrolled({ id: id(502), status: 'pending_payment' }),
          ]),
        ),
      );
      expect(paymentOf(body)).toEqual([{ invoiceId: null }, { invoiceId: null }]);
      expect(body.notices).toEqual([]);
    });

    it('作廢的報名：課不列，也沒有提示', async () => {
      const { body } = await get(appWith(seedOf([enrolled({ status: 'void' })])));
      expect(body).toEqual({ data: [], notices: [] });
    });
  });

  // #1100 #44（使用者 10-23 裁定）：家長看得到孩子上課分校的電話，只限有報名的分校
  describe('分校電話', () => {
    it('孩子這堂課的分校電話跟著回；兄弟姊妹、別人的班的分校電話不出現', async () => {
      const { body } = await get(appWith(baseSeed()));
      expect(body.data.map((s: { campusPhone: string | null }) => s.campusPhone)).toEqual([
        CAMPUS_PHONE[CLASS_A],
      ]);
      const raw = JSON.stringify(body);
      expect(raw).not.toContain(CAMPUS_PHONE[CLASS_SIBLING]!);
      expect(raw).not.toContain(CAMPUS_PHONE[CLASS_STRANGER]!);
    });

    // 替身不解析 select：嵌入裡漏了 phone 照樣綠（第二審核席 @b917e80b）。直接守 select 字串
    it('sessions 的 select 有嵌入 campuses(name, phone, business_hours)', async () => {
      const selects: Array<[string, string]> = [];
      await get(appWith(baseSeed(), { selects }));
      const sessionSelects = selects.filter(([t]) => t === 'sessions').map(([, cols]) => cols);
      expect(
        sessionSelects.some((cols) =>
          /campuses\(\s*name,\s*phone,\s*business_hours\s*\)/.test(cols),
        ),
      ).toBe(true);
    });
  });

  describe('內容', () => {
    it('帶課程名、班名、分校名、上課老師；不是代課時 isSubstitute = false、原任課老師 null', async () => {
      const { body } = await get(appWith(baseSeed()));
      expect(body.data[0]).toEqual({
        sessionId: id(301),
        date: '2026-10-05',
        startTime: '18:00',
        endTime: '19:30',
        status: 'scheduled',
        trial: false,
        pendingPayment: null,
        classId: CLASS_A,
        className: '班 101',
        courseName: '國中數學',
        campusId: 'campus-xy',
        campusName: '信義校',
        dailyCheckin: false,
        usesContactBook: false,
        campusPhone: CAMPUS_PHONE[CLASS_A],
        campusBusinessHours: '週一至週五 14:00–21:00',
        classroomName: null,
        teacherName: '王老師',
        isSubstitute: false,
        originalTeacherName: null,
        examCount: 0,
        examNames: [],
        changes: [],
        attendance: null,
      });
    });

    it('刷卡的課 dailyCheckin = true：看那堂的下課時刻，切換後的課不算（#3493）', async () => {
      const at = (n: number, date: string) =>
        session({ id: id(n), class_id: CLASS_A, session_date: date });
      const seed = baseSeed({
        sessions: [at(301, '2026-10-05'), at(302, '2026-10-06')],
        campuses: [
          {
            id: 'campus-xy',
            org_id: 'org-1',
            card_periods: '{("2000-01-01 00:00:00+08","2026-10-05 19:30:00+08"]}',
          },
        ],
      });
      const { body } = await get(appWith(seed));
      expect(
        body.data.map((r: { date: string; dailyCheckin: boolean }) => [r.date, r.dailyCheckin]),
      ).toEqual([
        ['2026-10-05', true],
        ['2026-10-06', false],
      ]);
    });

    it('#1100 #26 班開了個人聯絡簿 → usesContactBook = true；select 真的有那一欄', async () => {
      const selects: Array<[string, string]> = [];
      const seed = baseSeed({
        sessions: [
          session({
            id: id(301),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            uses_contact_book: true,
          }),
        ],
      });
      const { body } = await get(appWith(seed, { selects }));
      expect(body.data[0].usesContactBook).toBe(true);
      const sessionSelect = selects.find(([t]) => t === 'sessions')?.[1] ?? '';
      expect(sessionSelect.replace(/\s+/g, '')).toContain(
        'classes!inner(name,campus_id,uses_contact_book,',
      );
    });

    it('課堂查詢真的嵌了時段的教室（classrooms(name)）—— 替身不解析 select，要直接看字串', async () => {
      const selects: Array<[string, string]> = [];
      await get(appWith(baseSeed(), { selects }));
      const sessionSelect = selects.find(([t]) => t === 'sessions')?.[1] ?? '';
      expect(sessionSelect.replace(/\s+/g, '')).toMatch(
        /schedules!schedule_id\(.*classrooms\(name\)\),classes!inner/,
      );
    });

    // #1835 二讀：替身不解析 select，拿掉 name 時 examNames 會在正式 DB 變成 [undefined]，測試卻全綠
    it('校內考查詢真的選了考試名稱（academy_exams!inner(exam_date, name)）—— 要直接看字串', async () => {
      const selects: Array<[string, string]> = [];
      await get(appWith(baseSeed(), { selects }));
      const examSelect = selects.find(([t]) => t === 'academy_exam_classes')?.[1] ?? '';
      expect(examSelect.replace(/\s+/g, '')).toContain('academy_exams!inner(exam_date,name)');
    });

    it('時段指定了教室：帶教室名（A6 p-schedule「分校 · 教室」）；沒有時段的堂（手動加、補課）是 null', async () => {
      const seed = baseSeed({
        sessions: [
          session({
            id: id(301),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            classroom: 'A 教室',
          }),
          session({
            id: id(302),
            class_id: CLASS_A,
            session_date: '2026-10-06',
            schedule_teacher_id: null,
          }),
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data.map((s: { classroomName: string | null }) => s.classroomName)).toEqual([
        'A 教室',
        null,
      ]);
    });

    it('代課：露實際上課的老師，isSubstitute = true 並帶原任課老師', async () => {
      const seed = baseSeed({
        sessions: [
          session({
            id: id(301),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            teacher_id: 't-lin',
          }),
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data[0]).toMatchObject({
        teacherName: '林老師',
        isSubstitute: true,
        originalTeacherName: '王老師',
      });
    });

    it('同班同日有校內考：examCount 為場數、examNames 為名稱；別天、別班的不算', async () => {
      const seed = baseSeed({
        academy_exam_classes: [
          { class_id: CLASS_A, academy_exams: { exam_date: '2026-10-05', name: '第四次小考' } },
          { class_id: CLASS_A, academy_exams: { exam_date: '2026-10-05', name: '單字測驗' } },
          { class_id: CLASS_A, academy_exams: { exam_date: '2026-10-06', name: '別天' } },
          { class_id: CLASS_SIBLING, academy_exams: { exam_date: '2026-10-05', name: '別班' } },
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data[0].examCount).toBe(2);
      expect(body.data[0].examNames).toEqual(['第四次小考', '單字測驗']);
    });

    it('有課務異動：changes[] 帶改期的新舊時間；改期的原因與經手人不回', async () => {
      const seed = baseSeed({
        sessions: [
          session({
            id: id(301),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            schedule_changes: [
              {
                change_type: 'reschedule',
                original_session_date: '2026-10-04',
                original_start_time: '10:00:00',
                original_end_time: '11:30:00',
                new_session_date: '2026-10-05',
                new_start_time: '18:00:00',
                new_end_time: '19:30:00',
                reason: '老師家裡有事',
                created_by_name: '行政小美',
                created_at: '2026-10-01T00:00:00Z',
              },
            ],
          }),
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data[0].changes).toEqual([
        {
          changeType: 'reschedule',
          originalDate: '2026-10-04',
          originalStartTime: '10:00',
          originalEndTime: '11:30',
          newDate: '2026-10-05',
          newStartTime: '18:00',
          newEndTime: '19:30',
          reason: null,
        },
      ]);
      expect(JSON.stringify(body)).not.toContain('老師家裡有事');
      expect(JSON.stringify(body)).not.toContain('行政小美');
    });

    // #1100 #46（使用者 10-23 裁定）：只給停課原因。改期、代課的原因照舊看不到，經手人一律看不到
    it('停課 → changes[] 帶停課原因；同一堂的代課原因與經手人照舊不回', async () => {
      const seed = baseSeed({
        sessions: [
          session({
            id: id(301),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            status: 'cancelled',
            schedule_changes: [
              {
                change_type: 'substitute',
                reason: '原任老師私事',
                created_by_name: '行政小美',
                created_at: '2026-09-30T00:00:00Z',
              },
              {
                change_type: 'cancellation',
                reason: '颱風停課',
                created_by_name: '行政小美',
                created_at: '2026-10-01T00:00:00Z',
              },
            ],
          }),
        ],
      });
      const { body } = await get(appWith(seed));
      const changes = body.data[0].changes as Array<{ changeType: string; reason: string | null }>;
      expect(changes.map((c) => [c.changeType, c.reason])).toEqual([
        ['substitute', null],
        ['cancellation', '颱風停課'],
      ]);
      expect(JSON.stringify(body)).not.toContain('原任老師私事');
      expect(JSON.stringify(body)).not.toContain('行政小美');
    });

    // #2750：改時間、補課照回給家長。creation 只在行政手動加開時寫，#2924 P5 起也回（標「加開」、帶原因）
    it('changes[]：time_change、makeup、creation 照回；creation 帶原因，其他（非停課）不帶', async () => {
      const seed = baseSeed({
        sessions: [
          session({
            id: id(303),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            schedule_changes: [
              {
                change_type: 'creation',
                reason: '段考前加開一堂總複習',
                created_at: '2026-09-01T00:00:00Z',
              },
              {
                change_type: 'time_change',
                original_start_time: '17:00:00',
                new_start_time: '18:00:00',
                reason: '老師的私事',
                created_at: '2026-09-02T00:00:00Z',
              },
              { change_type: 'makeup', created_at: '2026-09-03T00:00:00Z' },
            ],
          }),
        ],
      });
      const { body } = await get(appWith(seed));
      const changes = body.data[0].changes as Array<{ changeType: string; reason: string | null }>;
      expect(changes.map((c) => [c.changeType, c.reason])).toEqual([
        ['creation', '段考前加開一堂總複習'],
        ['time_change', null],
        ['makeup', null],
      ]);
    });

    // #2749 審核席：「以最後一筆停課／恢復為準」整個靠這裡依 created_at 排序 —— PostgREST 的嵌入不保證順序
    it('changes[] 依建立時間排序：替身故意亂序（後建的恢復上課排在前面），回應是停課在前、恢復在後', async () => {
      const seed = baseSeed({
        sessions: [
          session({
            id: id(302),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            schedule_changes: [
              { change_type: 'uncancel', reason: null, created_at: '2026-10-02T00:00:00Z' },
              {
                change_type: 'cancellation',
                reason: '颱風停課',
                created_at: '2026-10-01T00:00:00Z',
              },
            ],
          }),
        ],
      });
      const { body } = await get(appWith(seed));
      const changes = body.data[0].changes as Array<{ changeType: string }>;
      expect(changes.map((c) => c.changeType)).toEqual(['cancellation', 'uncancel']);
    });

    it('停課的堂照樣回，status = cancelled', async () => {
      const seed = baseSeed({
        sessions: [
          session({
            id: id(301),
            class_id: CLASS_A,
            session_date: '2026-10-05',
            status: 'cancelled',
          }),
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data).toHaveLength(1);
      expect(body.data[0].status).toBe('cancelled');
    });

    it('attendance 只是這個孩子的那一筆（含到班時間）；沒點名的堂 attendance = null', async () => {
      const seed = baseSeed({
        sessions: [
          session({ id: id(301), class_id: CLASS_A, session_date: '2026-10-05', event_id: 'ev-1' }),
          session({ id: id(305), class_id: CLASS_A, session_date: '2026-10-12', event_id: 'ev-2' }),
        ],
        attendance_records: [
          { student_id: SIBLING, event_id: 'ev-1', status: 'absent' },
          { student_id: CHILD, event_id: 'ev-1', status: 'present' },
          { student_id: SIBLING, event_id: 'ev-2', status: 'present' },
        ],
        daily_checkins: [
          {
            student_id: SIBLING,
            checkin_date: '2026-10-05',
            checked_in_at: '2026-10-05T09:00:00Z',
          },
          { student_id: CHILD, checkin_date: '2026-10-05', checked_in_at: '2026-10-05T09:50:00Z' },
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data[0].attendance).toEqual({
        status: 'present',
        checkedInAt: '2026-10-05T09:50:00Z',
      });
      expect(body.data[1].attendance).toBeNull();
    });

    // 一人一校一天一筆（12-06）：一天兩張卡 → 這堂的到班時間取蓋得到它（同校或不限分校）的那張
    it('同一天別校一張、這堂分校一張 → checkedInAt 是這堂分校那張；只有別校的 → null', async () => {
      const at = async (cards: Array<Record<string, unknown>>) => {
        const seed = baseSeed({
          sessions: [
            session({
              id: id(301),
              class_id: CLASS_A,
              session_date: '2026-10-05',
              event_id: 'ev-1',
            }),
          ],
          attendance_records: [{ student_id: CHILD, event_id: 'ev-1', status: 'present' }],
          daily_checkins: cards.map((card) => ({
            student_id: CHILD,
            checkin_date: '2026-10-05',
            ...card,
          })),
        });
        const { body } = await get(appWith(seed));
        return body.data[0].attendance.checkedInAt;
      };
      const other = { campus_id: 'campus-zz', checked_in_at: '2026-10-05T08:00:00Z' };
      expect(
        await at([other, { campus_id: 'campus-xy', checked_in_at: '2026-10-05T09:50:00Z' }]),
      ).toBe('2026-10-05T09:50:00Z');
      expect(await at([other, { campus_id: null, checked_in_at: '2026-10-05T09:50:00Z' }])).toBe(
        '2026-10-05T09:50:00Z',
      );
      expect(await at([other])).toBeNull();
      // 審核席 PS2：兩張都蓋得到 → 取最早，跟讀回的順序無關
      expect(
        await at([
          { campus_id: 'campus-xy', checked_in_at: '2026-10-05T09:50:00Z' },
          { campus_id: null, checked_in_at: '2026-10-05T09:00:00Z' },
        ]),
      ).toBe('2026-10-05T09:00:00Z');
    });

    it('#2693 還沒點名但有假單蓋到 → on_leave（跟出缺席頁同判準）；停課不推；已有紀錄照紀錄；別的孩子的假不算', async () => {
      const seed = baseSeed({
        sessions: [
          session({ id: id(331), class_id: CLASS_A, session_date: '2026-10-05', event_id: 'ev-1' }),
          session({ id: id(332), class_id: CLASS_A, session_date: '2026-10-06' }),
          session({
            id: id(333),
            class_id: CLASS_A,
            session_date: '2026-10-07',
            status: 'cancelled',
          }),
          session({ id: id(334), class_id: CLASS_A, session_date: '2026-10-08' }),
          session({ id: id(335), class_id: CLASS_A, session_date: '2026-10-09' }),
        ],
        attendance_records: [{ student_id: CHILD, event_id: 'ev-1', status: 'present' }],
        leave_requests: [
          { student_id: CHILD, start_date: '2026-10-05', end_date: '2026-10-07' },
          { student_id: SIBLING, start_date: '2026-10-08', end_date: '2026-10-08' },
        ],
      });
      const { body } = await get(appWith(seed));
      const byId = (n: number) =>
        body.data.find((s: { sessionId: string }) => s.sessionId === id(n));
      expect(byId(331).attendance.status).toBe('present');
      expect(byId(332).attendance).toEqual({ status: 'on_leave', checkedInAt: null });
      expect(byId(333).attendance).toBeNull();
      expect(byId(334).attendance).toBeNull();
      expect(byId(335).attendance).toBeNull();
    });

    it('依日期、開始時間排序', async () => {
      const seed = baseSeed({
        sessions: [
          session({ id: id(321), class_id: CLASS_A, session_date: '2026-10-12' }),
          session({ id: id(322), class_id: CLASS_A, session_date: '2026-10-05' }),
        ],
      });
      const { body } = await get(appWith(seed));
      expect(body.data.map((s: { sessionId: string }) => s.sessionId)).toEqual([id(322), id(321)]);
    });

    it('回應不含全班人數、老師 id、其他學生的任何資料', async () => {
      const { body } = await get(appWith(baseSeed()));
      const keys = Object.keys(body.data[0]);
      for (const leaked of ['enrolledCount', 'attendanceTally', 'teacherId', 'eventId', 'note']) {
        expect(keys).not.toContain(leaked);
      }
    });
  });
});

// ④（計畫席 12-08）：孩子試聽的堂上課表、標試聽；試聽生多半還沒報名
describe('GET /api/me/sessions —— 試聽的堂', () => {
  const CLASS_T = '00000000-0000-0000-0000-000000000777';
  const trialReq = (status: string, sessions: Record<string, unknown>[]) => ({
    student_id: CHILD,
    status,
    trial_sessions: sessions.map((se) => ({ sessions: se })),
  });
  const tA = session({ id: id(901), class_id: CLASS_T, session_date: '2026-10-07' });
  const tB = session({ id: id(902), class_id: CLASS_T, session_date: '2026-10-09' });
  const outside = session({ id: id(903), class_id: CLASS_T, session_date: '2026-11-20' });

  it('沒報名也看得到試聽的堂：標 trial、窗外的不回、當天有假也不推請假', async () => {
    const { body } = await get(
      appWith(
        baseSeed({
          enrollments: [],
          trial_requests: [trialReq('scheduled', [tB, tA, outside])],
          leave_requests: [{ student_id: CHILD, start_date: '2026-10-07', end_date: '2026-10-07' }],
        }),
      ),
    );
    expect(body.data.map((d: any) => [d.sessionId, d.trial, d.attendance])).toEqual([
      [id(901), true, null],
      [id(902), true, null],
    ]);
  });

  it('取消、退回待處理的試聽不上課表', async () => {
    const { body } = await get(
      appWith(
        baseSeed({
          enrollments: [],
          trial_requests: [trialReq('cancelled', [tA]), trialReq('pending', [tB])],
        }),
      ),
    );
    expect(body.data).toEqual([]);
  });

  it('在籍的堂同時是試聽：只出現一次、照在籍（不標試聽）', async () => {
    const enrolled = session({ id: id(301), class_id: CLASS_A, session_date: '2026-10-05' });
    const { body } = await get(
      appWith(baseSeed({ trial_requests: [trialReq('completed', [enrolled, tA])] })),
    );
    expect(body.data.map((d: any) => [d.sessionId, d.trial])).toEqual([
      [id(301), false],
      [id(901), true],
    ]);
  });
});
