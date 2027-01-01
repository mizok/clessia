import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import type { SupabaseClient } from '@supabase/supabase-js';
import { waitUntilFrom } from '../lib/wait-until';
import type { AppEnv } from '../index';
import {
  enrolledClassIdsOn,
  hasMakeupAfterClassEnd,
  isInSession,
  type ScopedEnrollment,
} from '../lib/enrolled-events';
import { ENROLLMENT_RANGE_COLUMNS } from '../lib/session-roster';
import { isCancelledSession } from '../lib/cancelled-session';
import { removeDailyCheckin, writeDailyCheckin } from '../lib/daily-checkin-write';
import { queueArrivalCancel, queueArrivalNotice } from '../lib/notify-arrival';
import { assertAttendanceWindow } from '../lib/attendance-window-check';
import { logAudit } from '../utils/audit';
import { getCampusScope, isCampusAllowed, type CampusScope } from '../lib/campus-scope';
import {
  resourceCampusAllowed,
  studentWriteScope,
  type WriteScope,
} from '../lib/campus-write-guard';
import { trialSessionsOfStudentOn } from '../lib/trial-roster';
import { isCardBlockedOn } from '../lib/withdraw-enrollment';
import { DbUuidSchema } from '../lib/validation';
import { loadAttendanceModes } from '../lib/attendance-mode';
import { getCurrentTaipeiDateString } from '../lib/taipei-date';
import { findWaivedAttended } from '../lib/waived-attended';
import { normalizeCardCode } from '../lib/checkin-cards';

const DailyCheckinSchema = z
  .object({
    id: DbUuidSchema,
    orgId: DbUuidSchema,
    studentId: DbUuidSchema,
    campusId: DbUuidSchema.nullable(),
    checkinDate: z.string(),
    checkedInAt: z.string(),
    createdAt: z.string(),
  })
  .openapi('DailyCheckin');

/** #1127：機台掃完給學生看的確認資訊 —— 只有剛打卡的那一位 */
const CheckinConfirmationSchema = DailyCheckinSchema.extend({
  student: z.object({ name: z.string() }),
  /** 這次是同校重掃（今天已在這一校打過）—— 不是錯誤，畫面講第一次的時間（`checkedInAt` 就是那一次）。
   * 在別校打過再來這一校是新的一筆，不算重掃（一人一校一天一筆，12-06） */
  alreadyCheckedIn: z.boolean(),
  /** 老師先標了到班、這次掃碼把它改成掃碼紀錄（#2708）；此時 `alreadyCheckedIn` 是 false，`checkedInAt` 仍是老師標的那一刻 */
  upgradedFromManual: z.boolean(),
  /** 掃碼的人在這個範圍有待繳費、已經開始的報名（R38，#3376）：畫面請他上課前到櫃檯。行政選人時一律 false */
  seeCounter: z.boolean(),
  /** 這次打卡套用的出勤模式（分校層級）。課堂模式只記到班，出席由老師點名 */
  attendanceMode: z.enum(['daily_checkin', 'per_session']),
  todaySessions: z.array(
    z.object({
      sessionId: DbUuidSchema,
      className: z.string(),
      startTime: z.string(),
      endTime: z.string(),
      /** 有假單蓋到這堂（跟點名名單同一個判準 `leaveCoversSession`） */
      onLeave: z.boolean(),
      /** 寫完之後這堂**實際**的出勤紀錄；沒有就是 null（課堂模式、或當天 event 還沒生成） */
      attendance: z.enum(['present', 'absent', 'on_leave']).nullable(),
    }),
  ),
  /** 記成有來、但已經不收的堂（#3475）：只給行政選人登記，掃碼（學生看得到畫面）不帶 */
  waivedSessionIds: z.array(DbUuidSchema).optional(),
}).openapi('DailyCheckinConfirmation');

const CreateDailyCheckinSchema = z
  .object({
    /**
     * 跟 `cardCode` 二擇一：**只給行政在名單上選人（manual）**。掃碼（機台或 `source=scan`）帶它
     * 一律 409 `LEGACY_CARD` —— 那是舊版卡（QR＝學生 id），過渡期已結束（#2053）
     */
    studentId: DbUuidSchema.optional(),
    /**
     * 到班卡代碼（#1100 #42）：`CK1-`＋16 碼，分組的連字號、大小寫都收（卡面可手打）。
     * 查不到 404、已作廢 409 `CARD_REVOKED`
     */
    cardCode: z.string().max(40).optional(),
    campusId: DbUuidSchema.optional(),
    checkinDate: z.string().date(),
    /**
     * 到班來源（#1100 #52）：行政的掃碼站帶 `scan`。**沒帶當 manual**（沒有證據說是掃碼，就不寫掃碼）。
     * 機台帳號不看這個參數，一律 scan
     */
    source: z.enum(['scan', 'manual']).optional(),
    /**
     * 補登時勾的堂次（#3227）：只有這幾堂寫出席。只給行政人工登記，掃碼帶它 400。
     * 沒帶：今天只算還沒下課的課，過去日期整天都算
     */
    sessionIds: z.array(DbUuidSchema).max(50).optional(),
  })
  .openapi('CreateDailyCheckin');

const app = new OpenAPIHono<AppEnv>();

/** 純機台帳號（#1127）：kiosk 角色、沒有同時是管理員 */
const isKioskOnly = (roles: readonly string[] | undefined) =>
  (roles ?? []).includes('kiosk') && !(roles ?? []).includes('admin');

/**
 * 打卡的分校範圍：看報名之外，**那天在自己分校有試聽**也算（#3341）—— 還沒報名的試聽生推不出分校。
 * 只有打卡用；請假、成績、聯絡簿照舊只看報名（`studentWriteScope`）。讀試聽失敗＝不放行
 */
async function checkinScope(
  supabase: SupabaseClient,
  orgId: string,
  scope: CampusScope,
  studentId: string,
  date: string,
): Promise<WriteScope> {
  const scoped = await studentWriteScope(supabase, orgId, scope, studentId);
  if (scoped !== 'out-of-scope') return scoped;
  const trials = await trialSessionsOfStudentOn(supabase, orgId, studentId, date);
  return trials.data.some((t) => !isCancelledSession(t) && resourceCampusAllowed(scope, t.campusId))
    ? 'ok'
    : 'out-of-scope';
}

/**
 * #1127：掃碼機台是放在門口、誰都摸得到的平板 —— **只能打卡**。這支 route 的讀（當日名單）
 * 與刪除都不開給它。掛載層（`index.ts`）只看角色，分不出方法，所以在這裡擋。
 */
app.use('*', async (c, next) => {
  if (
    isKioskOnly(c.get('roles')) &&
    !(c.req.method === 'POST' && c.req.path.endsWith('/daily-checkins'))
  ) {
    return c.json({ error: '到班機台只能打卡', code: 'FORBIDDEN' }, 403);
  }
  return next();
});

// POST /api/daily-checkins
app.openapi(
  createRoute({
    method: 'post',
    path: '/',
    tags: ['DailyCheckins'],
    summary: '日到班打卡（批次建立當日出勤紀錄）',
    request: {
      body: { content: { 'application/json': { schema: CreateDailyCheckinSchema } } },
    },
    responses: {
      201: {
        description: '打卡紀錄＋確認資訊（學生名、今日課堂）',
        content: { 'application/json': { schema: CheckinConfirmationSchema } },
      },
      400: {
        description:
          'studentId 與 cardCode 要剛好給一個、掃碼不能帶堂次（BAD_REQUEST）／未來的日期（FUTURE_DATE）',
      },
      403: {
        description:
          '沒有這個分校的權限、已超過補登期限，或在這個分校沒有還在讀的班（CARD_BLOCKED）',
      },
      404: { description: '學生不存在／認不得這張卡（CARD_NOT_FOUND）' },
      409: {
        description:
          '學生已停用（STUDENT_INACTIVE）／卡已作廢（CARD_REVOKED）／舊版卡（QR＝學生 id）已停用（LEGACY_CARD）',
      },
      500: { description: '伺服器錯誤' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const userId = c.get('userId');
    const { cardCode, studentId: givenStudentId, ...rest } = c.req.valid('json');
    if ((cardCode === undefined) === (givenStudentId === undefined)) {
      return c.json({ error: 'studentId 與 cardCode 要剛好給一個', code: 'BAD_REQUEST' }, 400);
    }
    const scanned = isKioskOnly(c.get('roles')) || rest.source === 'scan';

    if (scanned && rest.sessionIds) {
      return c.json({ error: '刷卡不能指定堂次', code: 'BAD_REQUEST' }, 400);
    }

    // 舊版卡（QR＝學生 id）停用（#2053：#2055 上線 30 天過渡期已過）。同一句話給兩條路：
    // 掃碼帶 studentId（還沒重載的舊頁面）、以及舊 QR 被當成代碼送進來（UUID）
    const legacyCard = () =>
      c.json({ error: '舊版卡片已停用，請找櫃台發新卡', code: 'LEGACY_CARD' }, 409);

    let studentId: string;
    if (cardCode !== undefined) {
      // 到班卡（#1100 #42）：代碼查卡 → 學生，接回下面同一條流程（分校、日期、寫入都一樣）
      const code = normalizeCardCode(cardCode);
      if (!code && DbUuidSchema.safeParse(cardCode.trim()).success) return legacyCard();
      const { data: card, error } = code
        ? await supabase
            .from('checkin_cards')
            .select('student_id, revoked_at')
            .eq('org_id', orgId)
            .eq('code', code)
            .maybeSingle()
        : { data: null, error: null };
      if (error) return c.json({ error: '讀取到班卡失敗', message: error.message }, 500);
      if (!card) return c.json({ error: '認不得這張卡', code: 'CARD_NOT_FOUND' }, 404);
      const row = card as { student_id: string; revoked_at: string | null };
      if (row.revoked_at) {
        return c.json({ error: '這張卡已作廢，請找櫃台補發', code: 'CARD_REVOKED' }, 409);
      }
      studentId = row.student_id;
    } else {
      // studentId 只給行政在名單上選人（manual）—— 掃碼帶學生 id 就是舊版卡
      if (scanned) return legacyCard();
      studentId = givenStudentId!;
    }
    const body = { ...rest, studentId };

    // 停用學生（#2706）：卡或名單選人都一樣不打卡、不寫出席。在任何寫入之前擋；
    // 不存在的學生放行給下面的範圍檢查回 404。
    const { data: studentRow, error: studentError } = await supabase
      .from('students')
      .select('is_active')
      .eq('org_id', orgId)
      .eq('id', studentId)
      .maybeSingle();
    if (studentError) return c.json({ error: '讀取學生失敗', message: studentError.message }, 500);
    if (studentRow && !(studentRow as { is_active: boolean }).is_active) {
      return c.json({ error: '這位學生已停用，請找櫃台', code: 'STUDENT_INACTIVE' }, 409);
    }

    // #1127：機台的分校是帳號綁的那一個、日期是台北今天。body 給別的就拒絕 ——
    // 默默改掉會讓「機台設定錯了」看起來像打卡成功。
    if (isKioskOnly(c.get('roles'))) {
      const scope = getCampusScope(c);
      if (!scope || scope.length !== 1) {
        return c.json({ error: '機台帳號要綁定剛好一個分校', code: 'FORBIDDEN' }, 403);
      }
      const [kioskCampus] = scope;
      if (body.campusId !== undefined && body.campusId !== kioskCampus) {
        return c.json({ error: '機台只能替自己的分校打卡', code: 'FORBIDDEN' }, 403);
      }
      if (body.checkinDate !== getCurrentTaipeiDateString()) {
        // 自己的 code：畫面要講「裝置時間不對」，不能講成別分校的學生（#3212）
        return c.json({ error: '機台只能打今天的卡', code: 'KIOSK_DATE_MISMATCH' }, 403);
      }
      body.campusId = kioskCampus;
    }

    // **body 帶的分校要自己驗。** 全域的 `campusRequestGuard` 只看 query string ——
    // 它讀不到 body（middleware 讀 body 會跟 zod-openapi 的驗證器搶同一個 stream）。
    // 少了這一段，只管 A 校的人可以替 B 校的學生打卡。
    if (!isCampusAllowed(getCampusScope(c), body.campusId)) {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }
    // 打卡分校填自己的、學生卻是別校的 —— 上面那道擋不到（#966）
    const scoped = await checkinScope(
      supabase,
      orgId,
      getCampusScope(c),
      body.studentId,
      body.checkinDate,
    );
    if (scoped === 'not-found') {
      return c.json({ error: '學生不存在', code: 'NOT_FOUND' }, 404);
    }
    if (scoped === 'out-of-scope') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    // 到班是已經發生的事：未來的日期不收。過去的日期行政可以補登，超過補登期限照寫、稽核標窗外（#3237）
    const today = getCurrentTaipeiDateString();
    if (body.checkinDate > today) {
      return c.json({ error: '不能打未來日期的卡', code: 'FUTURE_DATE' }, 400);
    }
    const window = await assertAttendanceWindow(supabase, {
      orgId,
      roles: c.get('roles') ?? [],
      eventDate: body.checkinDate,
    });
    if (!window.ok) {
      return c.json({ error: '已超過補登期限，請聯繫管理員' }, 403);
    }

    // 已經不讀的人不收卡（擁有者 2026-12-24 R15、R38 #3277、R18 #3280），判準見 `isCardBlockedOn`。
    // 當天有試聽照收。只擋掃碼：櫃台在名單上標到班是人認得他，不擋
    let seeCounter = false;
    if (scanned) {
      const campusIds = body.campusId ? [body.campusId] : getCampusScope(c);
      const { data: enrolled, error: enrolledError } = await supabase
        .from('enrollments')
        .select(`class_id, ${ENROLLMENT_RANGE_COLUMNS}, classes!inner(campus_id)`)
        .eq('org_id', orgId)
        .eq('student_id', studentId);
      if (enrolledError) {
        return c.json({ error: '讀取報名失敗', message: enrolledError.message }, 500);
      }
      // 還沒開始的報名不提醒：下一期先報名的人，這一期每次刷卡都會被叫去櫃檯
      seeCounter = ((enrolled ?? []) as Array<Record<string, any>>).some(
        (row) =>
          row['status'] === 'pending_payment' &&
          row['effective_from'] <= body.checkinDate &&
          (row['effective_to'] === null || row['effective_to'] >= body.checkinDate) &&
          (!campusIds || campusIds.includes(row['classes'].campus_id)),
      );
      const blocked = isCardBlockedOn(
        ((enrolled ?? []) as Array<Record<string, any>>).map((row) => ({
          status: row['status'],
          effective_to: row['effective_to'],
          last_day_until: row['last_day_until'],
          campusId: row['classes'].campus_id,
        })),
        body.checkinDate,
        campusIds,
      );
      if (blocked) {
        const trials = await trialSessionsOfStudentOn(supabase, orgId, studentId, body.checkinDate);
        if (trials.error) {
          return c.json({ error: '讀取試聽失敗', message: trials.error.message }, 500);
        }
        const hasTrial = trials.data.some(
          (t) => !isCancelledSession(t) && (!campusIds || campusIds.includes(t.campusId ?? '')),
        );
        // 班結束後的補課有勾他，也收（#3471）
        const makeup = hasTrial
          ? { data: false, error: null }
          : await hasMakeupAfterClassEnd(supabase, orgId, studentId, body.checkinDate, {
              enrollments: (enrolled ?? []) as unknown as ScopedEnrollment[],
              campusIds,
            });
        if (makeup.error) {
          return c.json({ error: '讀取補課失敗', message: makeup.error.message }, 500);
        }
        if (!hasTrial && !makeup.data) {
          return c.json({ error: '這張卡目前不能刷，請洽櫃檯', code: 'CARD_BLOCKED' }, 403);
        }
      }
    }

    // 0. 點名方式（#1099）。**在任何寫入之前讀** —— 讀不到就不知道該不該替課堂寫出勤，
    //    停在這裡比「到班寫了、課堂出勤猜一個」好。打卡帶了分校只讀那間；
    //    沒帶（行政掃碼站）就讀全機構的分校。每堂課各看各的（#3493）。
    const { modes, error: modeError } = await loadAttendanceModes(
      supabase,
      orgId,
      body.campusId ? [body.campusId] : undefined,
    );
    if (modeError) {
      return c.json({ error: '讀取出勤模式失敗', message: modeError.message }, 500);
    }

    // 1–2. 打卡紀錄＋日到班的課堂出勤（共用 lib：老師「他到了」也走它，#1314 TS3）
    // 行政的「這堂已經不收」只提示這次才記成有來的（#3475）：先記下本來就是出席的。
    // 不能看打卡那步寫了幾筆：當天才建 event 的課，出席是建 event 時先補的
    const tellsWaived = body.source !== 'scan' && !isKioskOnly(c.get('roles'));
    const { data: before } = tellsWaived
      ? await supabase
          .from('attendance_records')
          .select('event_id, events!inner(event_date)')
          .eq('org_id', orgId)
          .eq('student_id', body.studentId)
          .eq('status', 'present')
          .eq('events.event_date', body.checkinDate)
      : { data: [] };
    const presentBefore = new Set((before ?? []).map((r) => r.event_id as string));

    const written = await writeDailyCheckin(supabase, {
      orgId,
      userId,
      studentId: body.studentId,
      campusId: body.campusId,
      checkinDate: body.checkinDate,
      campusScope: getCampusScope(c),
      modes,
      source: isKioskOnly(c.get('roles')) ? 'scan' : (body.source ?? 'manual'),
      sessionIds: body.sessionIds,
    });
    if (written.error) {
      return c.json({ error: '打卡失敗', message: written.error.message }, 500);
    }
    const {
      checkin,
      alreadyCheckedIn,
      upgradedFromManual,
      enrollmentRows,
      trialSessions,
      coveredByLeave,
      eventIds,
    } = written;
    // 到班通知（#3276）：新卡才發；升級（先前人工標記）那張已經發過
    if (!alreadyCheckedIn && !upgradedFromManual) {
      queueArrivalNotice(c, {
        id: (checkin as { id: string }).id,
        studentId: body.studentId,
        campusId: body.campusId ?? null,
        checkinDate: body.checkinDate,
      });
    }

    // 取消打卡（DELETE）一直有稽核，建立卻沒有 —— 於是「這個人今天被標成到班過」
    // 在 `audit_logs` 上只留得下後半段（#919）。`details` 帶衍生出勤列的筆數，
    // 跟 `cancel_checkin` 的 `attendanceRecordsRemoved` 對得起來。
    logAudit(
      supabase,
      {
        orgId,
        userId,
        resourceType: 'attendance',
        resourceId: (checkin as any).id,
        resourceName: null,
        action: 'checkin',
        details: {
          studentId: body.studentId,
          checkinDate: body.checkinDate,
          attendanceRecordsCreated: eventIds.length,
          upgradedFromManual,
          outOfWindowByAdmin: window.outOfWindowByAdmin,
        },
      },
      waitUntilFrom(c),
    );

    // 確認資訊（#1127）。課堂讀 `sessions` 不讀 `events`：events 是讀取時才補建的，
    // 當天還沒人開過課表時它不存在。分校條件跟寫出勤同一組（指名分校，或呼叫者的範圍）。
    const enrolledClassIds = enrolledClassIdsOn(enrollmentRows, body.checkinDate);
    const inSession = (row: Record<string, any>) =>
      isInSession(enrollmentRows, body.studentId, row, body.checkinDate, {
        startTime: row['start_time'] as string | null,
        endTime: row['end_time'] as string | null,
      });
    const trialIds = new Set(trialSessions.map((t) => t.sessionId));
    const classIds = [...new Set([...enrolledClassIds, ...trialSessions.map((t) => t.classId)])];
    const confirmationScope = body.campusId ? [body.campusId] : getCampusScope(c);
    let sessionsQuery = supabase
      .from('sessions')
      .select(
        'id, class_id, event_id, start_time, end_time, status, attendee_ids, classes!inner(name, campus_id)',
      )
      .eq('org_id', orgId)
      .eq('session_date', body.checkinDate)
      .in('class_id', classIds);
    if (confirmationScope !== null) {
      sessionsQuery = sessionsQuery.in('classes.campus_id', [...confirmationScope]);
    }
    const [{ data: student }, { data: sessionRows }] = await Promise.all([
      supabase
        .from('students')
        .select('name')
        .eq('org_id', orgId)
        .eq('id', body.studentId)
        .maybeSingle(),
      classIds.length > 0 ? sessionsQuery : Promise.resolve({ data: [] }),
    ]);
    const liveSessions = ((sessionRows ?? []) as Array<Record<string, any>>).filter(
      (row) =>
        !isCancelledSession(row) &&
        // 只試聽的班，同一天的別堂不是他的課；退班當天「不上了」的，只列他上過的那幾堂；補課只列名單上的人
        (inSession(row) || trialIds.has(row['id'] as string)),
    );
    // 寫完之後讀回實際紀錄 —— 畫面講「已記出席／請假」要講真的，不是猜這次寫了什麼
    const sessionEventIds = liveSessions
      .map((row) => row['event_id'] as string | null)
      .filter((id): id is string => !!id);
    const { data: recordRows } =
      sessionEventIds.length > 0
        ? await supabase
            .from('attendance_records')
            .select('event_id, status')
            .eq('org_id', orgId)
            .eq('student_id', body.studentId)
            .in('event_id', sessionEventIds)
        : { data: [] };
    const statusByEvent = new Map(
      ((recordRows ?? []) as Array<{ event_id: string; status: string }>).map((r) => [
        r.event_id,
        r.status,
      ]),
    );
    const todaySessions = liveSessions
      .map((row) => {
        const klass = Array.isArray(row['classes']) ? row['classes'][0] : row['classes'];
        const startTime = row['start_time'] as string;
        const endTime = row['end_time'] as string;
        const sessionId = row['id'] as string;
        const eventId = row['event_id'] as string | null;
        return {
          sessionId,
          className: (klass?.name as string | undefined) ?? '',
          startTime,
          endTime,
          // 試聽不能請假（specs/admin/enrollment/trials.md 顯示第 2 點）
          onLeave:
            inSession(row) &&
            coveredByLeave({ sessionId, date: body.checkinDate, startTime, endTime }),
          attendance: ((eventId && statusByEvent.get(eventId)) || null) as
            'present' | 'absent' | 'on_leave' | null,
        };
      })
      .sort((a, b) => a.startTime.localeCompare(b.startTime));

    // 這次打卡套用的點名方式：那天的課有一堂是刷卡的就是刷卡；沒有課就看那間分校那天是哪一種
    const campusOfSession = (row: Record<string, any>) =>
      (Array.isArray(row['classes']) ? row['classes'][0] : row['classes'])?.campus_id as
        string | undefined;
    const date = body.checkinDate;
    const attendanceMode =
      liveSessions.length === 0
        ? modes.ofSession(body.campusId, { date, endTime: null })
        : liveSessions.some(
              (row) =>
                modes.ofSession(campusOfSession(row), {
                  date,
                  endTime: (row['end_time'] as string | null) ?? null,
                }) === 'daily_checkin',
            )
          ? 'daily_checkin'
          : 'per_session';

    // 通知在寫出勤那裡發過了；這裡只給行政的提示。讀不到就不提示，卡與出勤已經寫好
    const waived = tellsWaived
      ? await findWaivedAttended(
          supabase,
          orgId,
          sessionEventIds
            .filter((eventId) => !presentBefore.has(eventId))
            .map((eventId) => ({ eventId, studentId: body.studentId! })),
        ).catch((err: unknown) => {
          console.error('[daily-checkins] 讀不收的堂失敗:', err);
          return [];
        })
      : [];

    return c.json(
      {
        ...(waived.length > 0 && {
          waivedSessionIds: [...new Set(waived.map((w) => w.sessionId))],
        }),
        student: { name: ((student as { name?: string } | null)?.name as string) ?? '' },
        alreadyCheckedIn,
        upgradedFromManual,
        seeCounter,
        attendanceMode,
        todaySessions,
        id: (checkin as any).id,
        orgId: (checkin as any).org_id,
        studentId: (checkin as any).student_id,
        campusId: (checkin as any).campus_id ?? null,
        checkinDate: (checkin as any).checkin_date,
        checkedInAt: (checkin as any).checked_in_at,
        createdAt: (checkin as any).created_at,
      },
      201,
    );
  },
);

// DELETE /api/daily-checkins/:id —— 取消打卡
//
// **走既有的 `assertAttendanceWindow`**：另寫一套的話，同一間補習班對
// 「昨天的紀錄還能不能改」會有兩個答案，而那兩個答案會出現在不同的畫面上。
//
// 衍生的出勤紀錄**刪掉，不改成 `absent`** —— `attendance-rules.md` 第 6 節：
// 沒有紀錄 ≠ 缺席，而假的缺席會流進扣課與月結。取消打卡之後那幾堂回到
// 「還沒點名」，也就是可標記狀態。
app.openapi(
  createRoute({
    method: 'delete',
    path: '/{id}',
    tags: ['DailyCheckins'],
    summary: '取消打卡（連同它寫出來的出勤紀錄一起刪）',
    request: { params: z.object({ id: DbUuidSchema }) },
    responses: {
      200: {
        description: '已取消',
        content: {
          'application/json': {
            schema: z.object({ attendanceRecordsRemoved: z.number().int().nonnegative() }),
          },
        },
      },
      403: { description: '已超過補登期限' },
      404: { description: '找不到打卡紀錄' },
    },
  }),
  async (c) => {
    const supabase = c.get('supabase');
    const orgId = c.get('orgId');
    const { id } = c.req.valid('param');

    const { data: checkin } = await supabase
      .from('daily_checkins')
      .select('id, student_id, checkin_date, campus_id')
      .eq('id', id)
      .eq('org_id', orgId)
      .maybeSingle();

    if (!checkin) return c.json({ error: '找不到打卡紀錄' }, 404);

    const row = checkin as Record<string, unknown>;
    const checkinDate = row['checkin_date'] as string;
    const studentId = row['student_id'] as string;

    // 分校範圍（#966）：打卡有記分校就看它；沒記（舊資料、不指名的打卡）退回學生的分校
    const checkinCampusId = (row['campus_id'] as string | null) ?? null;
    const scope = getCampusScope(c);
    const scoped = checkinCampusId
      ? resourceCampusAllowed(scope, checkinCampusId)
        ? 'ok'
        : 'out-of-scope'
      : await checkinScope(supabase, orgId, scope, studentId, checkinDate);
    if (scoped === 'not-found') {
      return c.json({ error: '學生不存在', code: 'NOT_FOUND' }, 404);
    }
    if (scoped === 'out-of-scope') {
      return c.json({ error: '沒有這個分校的權限', code: 'FORBIDDEN' }, 403);
    }

    const window = await assertAttendanceWindow(supabase, {
      orgId,
      roles: c.get('roles') ?? [],
      eventDate: checkinDate,
    });
    if (!window.ok) {
      return c.json({ error: '已超過補登期限，請聯繫管理員' }, 403);
    }

    // 取消＝這個學生當天的卡全部拿掉（#3212）：只刪一張的話另一張還蓋著，人照樣是「到」。
    // 受限管理員只刪自己分校的（沒記分校的那張跟著學生走，同上面的判準）
    const { data: otherRows, error: otherError } = await supabase
      .from('daily_checkins')
      .select('id, campus_id')
      .eq('org_id', orgId)
      .eq('student_id', studentId)
      .eq('checkin_date', checkinDate)
      .neq('id', id);
    if (otherError) return c.json({ error: '讀取打卡紀錄失敗' }, 500);
    const others = (otherRows ?? []) as Array<{ id: string; campus_id: string | null }>;
    const nullAllowed =
      others.some((card) => !card.campus_id) &&
      (await checkinScope(supabase, orgId, scope, studentId, checkinDate)) === 'ok';
    const cards = [
      ...others.filter((card) =>
        card.campus_id ? resourceCampusAllowed(scope, card.campus_id) : nullAllowed,
      ),
      { id, campus_id: checkinCampusId },
    ];

    // 刪法（只刪打卡推算出來的出勤、再刪打卡）與老師端「復原」共用一支（#2651 N-14）。
    // 要一張一張依序刪：每一張都看「剩下的卡還蓋著哪些課」
    let attendanceRecordsRemoved = 0;
    for (const card of cards) {
      const removed = await removeDailyCheckin(supabase, {
        orgId,
        id: card.id,
        studentId,
        checkinDate,
        campusId: card.campus_id ?? null,
      });
      attendanceRecordsRemoved += removed.attendanceRecordsRemoved;
      queueArrivalCancel(c, { studentId, checkinDate, campusId: card.campus_id ?? null });
    }

    logAudit(
      supabase,
      {
        orgId,
        userId: c.get('userId'),
        resourceType: 'attendance',
        resourceId: id,
        resourceName: null,
        action: 'cancel_checkin',
        details: {
          studentId,
          checkinDate,
          attendanceRecordsRemoved,
          cardsRemoved: cards.length,
          outOfWindowByAdmin: window.outOfWindowByAdmin,
        },
      },
      waitUntilFrom(c),
    );

    return c.json({ attendanceRecordsRemoved }, 200);
  },
);

export default app;
