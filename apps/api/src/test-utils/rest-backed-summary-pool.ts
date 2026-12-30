/**
 * 課堂摘要（`lib/session-summary.ts`，#2227）、作業台與日到班（#1595 P2 ①）單元測試用的 pg pool 替身。
 *
 * `summariseSessions` 的三支補充讀取改走 pg（`lib/session-list-sql.ts`）。這個替身把那三句 SQL
 * **翻成改寫前的同一條 REST 呼叫鏈**、打在同一個 supabase 替身上，所以既有 spec 對資料與過濾的斷言照樣有意義。
 *
 * 學生名冊那句不逐支翻，直接交給 `loadStudentListViaBuilder`（route 沒有 pool 時用的同一份）。
 *
 * **SQL 本身的語意（org 條件、group by、日期區間）這裡驗不出來**，由
 * `contract/session-summary-2227.contract.ts` 對真 Postgres 驗。認不得的語句直接丟錯。
 */

import { attendanceModes, parseCardPeriods } from '../lib/attendance-mode';
import { LEAVE_WINDOW_COLUMNS } from '../lib/leave-covers-session';
import { ENROLLED_STATUSES } from '../lib/session-roster';
import { SESSION_SUMMARY_SELECT } from '../lib/session-summary';
import { loadStudentListViaBuilder } from '../lib/student-list-builder';
import { STUDENT_LIST_SQL, studentListParamsFromArgs } from '../lib/student-list-sql';
import { TEACHER_ROSTER_SQL } from '../lib/teacher-roster-sql';
import { STUDENT_TODAY_SQL } from '../lib/student-today-sql';
import { WORKBENCH_TODAY_SQL } from '../lib/workbench-today-sql';
import { TODAY_SESSION_SELECT } from '../lib/today-attendance';

type Chain = Record<string, (...args: unknown[]) => Chain> &
  PromiseLike<{ data: unknown; error: unknown }>;

interface SupabaseLike {
  from(table: string): unknown;
}

type Row = Record<string, unknown>;

/** 那天結束時是哪一種（同 `dayModeSql`）；讀不到分校是 null */
const dayModeOf = (campus: Row | null, date: string) =>
  campus
    ? attendanceModes(
        new Map([['c', parseCardPeriods((campus['card_periods'] as string | undefined) ?? '{}')]]),
      ).ofSession('c', { date, endTime: null })
    : null;

export function restBackedSummaryPool(client: SupabaseLike) {
  const from = (table: string) => client.from(table) as Chain;
  const settle = async (q: PromiseLike<{ data: unknown; error: unknown }>) => {
    const { data, error } = await q;
    if (error) throw Object.assign(new Error('fake pool：REST 替身回錯'), { cause: error });
    return (data ?? []) as Row[];
  };
  const result = (rows: unknown[]) => ({ rows: [{ result: rows }] });

  const query = async (sql: string, params: unknown[] = []) => {
    // 沒有刷卡資料的日子（#3281）：真 SQL 由 contract/no-card-data-3281 驗
    if (sql.includes('as "campusName"') && sql.includes('daily_checkins k')) return { rows: [] };
    // 「請假、不用到」的材料（`excusedMaterialViaSql`，#2962 第 15 列）：放最前面，兩句都會撞到下面的通用分支
    if (sql.includes("ar.status in ('on_leave', 'present')")) {
      const [orgId, eventIds] = params as [string, string[]];
      const data = await settle(
        from('attendance_records')['select']!('event_id, student_id, status')['eq']!(
          'org_id',
          orgId,
        )['in']!('event_id', eventIds),
      );
      return result(
        data
          .filter((r) => r['status'] === 'on_leave' || r['status'] === 'present')
          .map((r) => ({
            eventId: r['event_id'],
            studentId: r['student_id'],
            status: r['status'],
          })),
      );
    }
    if (sql.includes('from public.leave_requests lr') && sql.includes("'bound'")) {
      const [orgId, studentIds, dateFrom, dateTo] = params as [string, string[], string, string];
      const data = await settle(
        from('leave_requests')['select']!(`student_id, ${LEAVE_WINDOW_COLUMNS}`)['eq']!(
          'org_id',
          orgId,
        )['in']!('student_id', studentIds)['lte']!('start_date', dateTo)['gte']!(
          'end_date',
          dateFrom,
        ),
      );
      return result(
        data.map((r) => {
          const bound = (r['leave_request_sessions'] ?? []) as Array<{
            session_id: string;
            sessions: { session_date: string } | Array<{ session_date: string }> | null;
          }>;
          return {
            studentId: r['student_id'],
            startDate: r['start_date'],
            endDate: r['end_date'],
            startTime: r['start_time'] ?? null,
            endTime: r['end_time'] ?? null,
            bound: bound.map((b) => ({
              sessionId: b.session_id,
              date: (Array.isArray(b.sessions) ? b.sessions[0] : b.sessions)?.session_date ?? '',
            })),
          };
        }),
      );
    }
    // 學生名冊（`lib/student-list-sql.ts`，#1595 P2 ②）：同一組參數交給 builder 版（`lib/student-list-builder.ts`），
    // 就是改寫前的那條 REST 鏈。參數順序見 `STUDENT_LIST_SQL` 的註解
    // 名冊的老師範圍前置（`lib/teacher-roster-sql.ts`，刀 2）：翻回改寫前的三支 REST
    // （本人 staff → 任課時段，同 `loadTenure` → 這些班 active／pending 的報名）
    // 名冊今日到班的前置（`lib/student-today-sql.ts`，刀 2）：模式＋當天課堂，翻回改寫前的 REST
    if (sql === STUDENT_TODAY_SQL) {
      const [orgId, date, campusIds, classIds, singleCampus] = params as [
        string,
        string,
        string[] | null,
        string[] | null,
        string | null,
      ];
      const single = async (q: Chain) =>
        ((await (q['maybeSingle']!() as unknown as PromiseLike<{ data: Row | null }>)).data ??
          null) as Row | null;
      const campus = singleCampus
        ? await single(
            from('campuses')['select']!('card_periods')['eq']!('id', singleCampus)['eq']!(
              'org_id',
              orgId,
            ),
          )
        : null;
      let q = from('sessions')['select']!(TODAY_SESSION_SELECT)['eq']!('org_id', orgId)['eq']!(
        'session_date',
        date,
      );
      if (campusIds) q = q['in']!('classes.campus_id', campusIds);
      if (classIds)
        q = q['in']!(
          'class_id',
          classIds.length > 0 ? classIds : ['00000000-0000-0000-0000-000000000000'],
        );
      const sessions = await settle(q);
      let cq = from('campuses')['select']!('id, card_periods')['eq']!('org_id', orgId);
      if (campusIds) cq = cq['in']!('id', campusIds);
      const campuses = ((await settle(cq)) as Row[] | null) ?? [];
      return {
        rows: [
          {
            result: {
              campusMode: dayModeOf(campus, date),
              campuses: campuses.map((ca) => ({
                id: ca['id'],
                mode: dayModeOf(ca, date),
              })),
              sessions,
            },
          },
        ],
      };
    }
    if (sql === TEACHER_ROSTER_SQL) {
      const [orgId, userId] = params as [string, string];
      const { data: me, error } = await (from('staff')['select']!('id')['eq']!('user_id', userId)[
        'eq'
      ]!('org_id', orgId)['maybeSingle']!() as unknown as PromiseLike<{
        data: Row | null;
        error: unknown;
      }>);
      if (error) throw Object.assign(new Error('fake pool：REST 替身回錯'), { cause: error });
      const staffId = (me?.['id'] as string | undefined) ?? null;
      const schedules = staffId
        ? await settle(
            from('schedules')['select']!(
              'class_id, effective_from, effective_to, classes!inner(org_id, end_date)',
            )['eq']!('classes.org_id', orgId)['eq']!('teacher_id', staffId),
          )
        : [];
      const classIds = [...new Set(schedules.map((r) => r['class_id'] as string))];
      const enrollments = (
        classIds.length
          ? await settle(
              from('enrollments')['select']!(
                'student_id, class_id, status, effective_to, classes(end_date), enrollment_end_snapshots(status)',
              )['eq']!('org_id', orgId)['in']!('class_id', classIds)['in']!('status', [
                'active',
                'pending_payment',
                'withdrawal',
              ]),
            )
          : []
      ).map((e) => ({
        student_id: e['student_id'],
        class_id: e['class_id'],
        status: e['status'],
        effective_to: e['effective_to'] ?? null,
        class_end_date: (e['classes'] as Row | null)?.['end_date'] ?? null,
        snapshot_status: (e['enrollment_end_snapshots'] as Row | null)?.['status'] ?? null,
      }));
      return { rows: [{ result: { staffId, schedules, enrollments } }] };
    }
    if (sql === STUDENT_LIST_SQL) {
      const result = await loadStudentListViaBuilder(
        client as never,
        studentListParamsFromArgs(params),
      );
      return { rows: [{ result }] };
    }
    // 新的兩支放最前面：日到班的 SQL 含 `from public.enrollments en`，會被下面摘要的 `enrollments e` 分支誤認
    // 作業台第一波（`lib/workbench-today-sql.ts`，#1595 P2 ①）：點名模式＋當天課堂。翻成改寫前的三支 REST
    if (sql === WORKBENCH_TODAY_SQL) {
      const [orgId, date, campusIds, singleCampus] = params as [
        string,
        string,
        string[] | null,
        string | null,
      ];
      // `.maybeSingle()` 回單一物件
      const single = async (q: Chain) => {
        const { data, error } = await (q['maybeSingle']!() as unknown as PromiseLike<{
          data: Row | null;
          error: unknown;
        }>);
        if (error) throw Object.assign(new Error('fake pool：REST 替身回錯'), { cause: error });
        return data;
      };
      const campus = singleCampus
        ? await single(
            from('campuses')['select']!('card_periods')['eq']!('id', singleCampus)['eq']!(
              'org_id',
              orgId,
            ),
          )
        : null;
      let cq = from('campuses')['select']!('id, card_periods')['eq']!('org_id', orgId);
      if (campusIds) cq = cq['in']!('id', campusIds);
      const campuses = ((await settle(cq)) as Row[] | null) ?? [];
      let q = from('sessions')['select']!(SESSION_SUMMARY_SELECT)['eq']!('org_id', orgId)['eq']!(
        'session_date',
        date,
      )['order']!('start_time', { ascending: true });
      if (campusIds) q = q['in']!('classes.campus_id', campusIds);
      return {
        rows: [
          {
            result: {
              campusMode: dayModeOf(campus, date),
              campuses: campuses.map((ca) => ({
                id: ca['id'],
                mode: dayModeOf(ca, date),
              })),
              sessions: await settle(q),
            },
          },
        ],
      };
    }
    // 日到班的原料（`lib/today-attendance.ts` 的 DAILY_ATTENDANCE_SQL，#1595 P2 ①）：在籍、打卡、出席、請假
    if (sql.includes('from public.daily_checkins dc')) {
      const [orgId, date, campusIds, classIds] = params as [
        string,
        string,
        string[] | null,
        string[] | null,
      ];
      let en = from('enrollments')['select']!(
        'id, student_id, class_id, students(name, grade), classes!inner(sessions!inner(session_date, status))',
      )['eq']!('org_id', orgId)['in']!('status', ENROLLED_STATUSES)['eq']!(
        'classes.sessions.session_date',
        date,
      )['neq']!('classes.sessions.status', 'cancelled')['lte']!('effective_from', date)['or']!(
        `effective_to.is.null,effective_to.gte.${date}`,
      );
      if (campusIds) en = en['in']!('classes.campus_id', campusIds);
      if (classIds)
        en = en['in']!(
          'class_id',
          classIds.length > 0 ? classIds : ['00000000-0000-0000-0000-000000000000'],
        );
      const checkins = await settle(
        // 形狀與排序照 DAILY_ATTENDANCE_SQL：帶 campus_id、依打卡時間再依 id（一人一校一天一筆，12-06）
        from('daily_checkins')['select']!('id, student_id, checked_in_at, campus_id')['eq']!(
          'org_id',
          orgId,
        )['eq']!('checkin_date', date)['order']!('checked_in_at')['order']!('id'),
      );
      const leaves = await settle(
        from('leave_requests')['select']!(
          `student_id, submitted_by_role, reason, ${LEAVE_WINDOW_COLUMNS}`,
        )['eq']!('org_id', orgId)['lte']!('start_date', date)['gte']!('end_date', date),
      );
      // 今天記出席的人（#3227）。替身只認狀態與機構；日期、停課、分校由契約對真 DB 驗
      const records = await settle(
        from('attendance_records')['select']!('student_id, status')['eq']!('org_id', orgId),
      );
      const present = records.filter((r) => r['status'] === 'present').map((r) => r['student_id']);
      return {
        rows: [
          {
            result: {
              enrollments: await settle(en['order']!('id')),
              trials: [], // 試聽生由契約 trial-attendance-3230 對真 DB 驗
              checkins,
              present,
              leaves,
            },
          },
        ],
      };
    }
    // 作業台的點名缺席名單（`routes/workbench.ts` absentByEvent，#2758）：翻成 REST＋學生 embed
    if (sql.includes('from public.attendance_records ar') && sql.includes("ar.status = 'absent'")) {
      const [orgId, eventIds] = params as [string, string[]];
      const data = await settle(
        from('attendance_records')['select']!(
          'event_id, student_id, status, students(name, grade, org_id)',
        )['eq']!('org_id', orgId)['in']!('event_id', eventIds),
      );
      return {
        rows: data.flatMap((r) => {
          const st = r['students'] as Row | null;
          if (r['status'] !== 'absent' || !st || st['org_id'] !== orgId) return [];
          return [
            {
              event_id: r['event_id'],
              student_id: r['student_id'],
              name: st['name'],
              grade: st['grade'] ?? null,
            },
          ];
        }),
      };
    }
    if (sql.includes('from public.attendance_records ar')) {
      const [orgId, eventIds] = params as [string, string[]];
      const data = await settle(
        from('attendance_records')['select']!('event_id, status')['eq']!('org_id', orgId)['in']!(
          'event_id',
          eventIds,
        ),
      );
      const counts = new Map<string, { eventId: string; status: string; count: number }>();
      for (const r of data) {
        const key = `${r['event_id']}|${r['status']}`;
        const hit = counts.get(key);
        if (hit) hit.count += 1;
        else
          counts.set(key, {
            eventId: r['event_id'] as string,
            status: r['status'] as string,
            count: 1,
          });
      }
      return result([...counts.values()]);
    }
    // 試聽人數（④ `trialCountsViaSql`）：翻成 REST 撈 trial_sessions × 申請，在這裡數（狀態照 SQL 的條件濾）
    if (sql.includes('from public.trial_sessions ts') && !sql.includes('attendance_records')) {
      const [orgId, sessionIds] = params as [string, string[]];
      const rows = await settle(
        from('trial_sessions')['select']!(
          'session_id, trial_requests!inner(student_id, status, org_id)',
        )['in']!('session_id', sessionIds)['eq']!('trial_requests.org_id', orgId),
      );
      const bySession = new Map<string, Set<string>>();
      for (const r of rows) {
        const tr = r['trial_requests'] as Row | null;
        if (!tr || !['scheduled', 'completed'].includes(tr['status'] as string)) continue;
        const key = r['session_id'] as string;
        bySession.set(key, (bySession.get(key) ?? new Set()).add(tr['student_id'] as string));
      }
      return result([...bySession].map(([sessionId, ids]) => ({ sessionId, count: ids.size })));
    }
    if (sql.includes('from public.enrollments e')) {
      const [orgId, classIds] = params as [string, string[]];
      return result(
        await settle(
          from('enrollments')['select']!('class_id, effective_from, effective_to')['eq']!(
            'org_id',
            orgId,
          )['eq']!('status', 'active')['in']!('class_id', classIds),
        ),
      );
    }
    if (sql.includes('from public.academy_exam_classes aec')) {
      const [orgId, classIds, start, end] = params as [string, string[], string, string];
      const data = await settle(
        from('academy_exam_classes')['select']!('class_id, academy_exams!inner(exam_date, org_id)')[
          'eq'
        ]!('academy_exams.org_id', orgId)['in']!('class_id', classIds)['gte']!(
          'academy_exams.exam_date',
          start,
        )['lte']!('academy_exams.exam_date', end),
      );
      return result(
        data.map((r) => {
          const exam = (
            Array.isArray(r['academy_exams']) ? r['academy_exams'][0] : r['academy_exams']
          ) as { exam_date?: string } | null;
          return { class_id: r['class_id'], exam_date: exam?.exam_date ?? '' };
        }),
      );
    }
    // 工作台（`routes/workbench.ts`，#2230 ③）：主要家長＋電話、今日最近聯絡。翻成改寫前的 REST 鏈
    if (sql.includes('from public.parent_student_relations r')) {
      const [orgId, studentIds] = params as [string, string[]];
      const rels = await settle(
        from('parent_student_relations')['select']!(
          'student_id, relation, is_primary, parents!inner(name, user_id, org_id)',
        )['in']!('student_id', studentIds)['eq']!('parents.org_id', orgId),
      );
      const userIds = rels.flatMap((r) => {
        const p = r['parents'] as Row | null;
        return p?.['user_id'] ? [p['user_id'] as string] : [];
      });
      const users =
        userIds.length === 0
          ? []
          : await settle(from('ba_user')['select']!('id, phone')['in']!('id', userIds));
      const phone = new Map(users.map((u) => [u['id'], u['phone'] ?? null]));
      return {
        rows: rels.map((r) => {
          const p = (r['parents'] as Row | null) ?? {};
          return {
            student_id: r['student_id'],
            relation: r['relation'] ?? null,
            is_primary: r['is_primary'] ?? null,
            name: p['name'] ?? null,
            phone: p['user_id'] ? (phone.get(p['user_id']) ?? null) : null,
          };
        }),
      };
    }
    if (sql.includes('from public.contact_logs c')) {
      const [orgId, studentIds, from_, to] = params as [string, string[], string, string];
      const logs = await settle(
        from('contact_logs')['select']!('student_id, channel, created_at')['eq']!('org_id', orgId)[
          'in'
        ]!('student_id', studentIds)['gte']!('created_at', from_)['lt']!('created_at', to)[
          'order'
        ]!('created_at', { ascending: false }),
      );
      const seen = new Set<unknown>();
      return {
        rows: logs.filter((r) => !seen.has(r['student_id']) && seen.add(r['student_id'])),
      };
    }
    throw new Error(`fake pool：認不得的語句：${sql.trim().slice(0, 80)}`);
  };

  return { query, connect: async () => ({ query, release: () => undefined }) };
}
