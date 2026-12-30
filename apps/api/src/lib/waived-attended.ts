import type { SupabaseClient } from '@supabase/supabase-js';

import { inChunks } from './in-chunks';
import { adminsForCampuses, notify } from './notify';

/**
 * 不收的堂，後來記成「有來」（R22，#3475）：帳單不動，通知那張帳單所在分校有 `manage_finance` 的管理員。
 *
 * 「變成」出席由寫入的那一處判斷，只把這次才變的（或可能才變的）傳進來：上過的課也能退費，
 * 本來就是出席的重存一次不算。這裡再讀一次紀錄，現在真的是出席的才算。
 * 算不收的只有 `session_waivers` 金額大於 0、有記到哪一堂的；0 元是問過照收，補收過的也會改成 0。
 */
export interface AttendanceMark {
  readonly eventId: string;
  readonly studentId: string;
}

export interface WaivedAttended extends AttendanceMark {
  readonly waiverId: string;
  /** 實際上課的那堂（補課就是補課那堂） */
  readonly sessionId: string;
  readonly studentName: string;
  readonly className: string;
  readonly date: string;
  /** 帳單的分校；沒有帳單的用班的分校 */
  readonly campusId: string;
  readonly invoiceId: string | null;
}

interface PresentRow {
  event_id: string;
  student_id: string;
  students: { name: string };
  events: {
    sessions: Array<{
      id: string;
      session_date: string;
      makeup_for_session_id: string | null;
      classes: { name: string; campus_id: string };
    }>;
  };
}

interface WaiverRow {
  id: string;
  session_id: string;
  invoice_id: string | null;
  invoices: { campus_id: string } | null;
  enrollments: { student_id: string; effective_from: string; effective_to: string | null };
}

export async function findWaivedAttended(
  supabase: SupabaseClient,
  orgId: string,
  marks: readonly AttendanceMark[],
): Promise<WaivedAttended[]> {
  if (marks.length === 0) return [];
  const wanted = new Set(marks.map((m) => `${m.eventId}|${m.studentId}`));
  const studentIds = new Set(marks.map((m) => m.studentId));

  const present = await inChunks<PresentRow>(
    [...new Set(marks.map((m) => m.eventId))],
    (part) =>
      supabase
        .from('attendance_records')
        .select(
          'event_id, student_id, students(name), events!inner(sessions!inner(id, session_date, makeup_for_session_id, classes(name, campus_id)))',
        )
        .eq('org_id', orgId)
        .eq('status', 'present')
        .in('event_id', part) as never,
  );
  if (present.error) throw new Error(present.error.message);
  const came = present.data
    .filter((r) => wanted.has(`${r.event_id}|${r.student_id}`))
    .flatMap((r) => [r.events.sessions].flat().map((session) => ({ ...r, session })));
  if (came.length === 0) return [];

  const waivers = await inChunks<WaiverRow>(
    [
      ...new Set(
        came.flatMap(({ session: s }) =>
          s.makeup_for_session_id ? [s.id, s.makeup_for_session_id] : [s.id],
        ),
      ),
    ],
    (part) =>
      supabase
        .from('session_waivers')
        .select(
          'id, session_id, invoice_id, invoices(campus_id), enrollments!inner(student_id, effective_from, effective_to)',
        )
        .eq('org_id', orgId)
        .gt('amount', 0)
        .in('session_id', part) as never,
  );
  if (waivers.error) throw new Error(waivers.error.message);

  return waivers.data
    .filter((w) => studentIds.has(w.enrollments.student_id))
    .flatMap((w) =>
      came
        .filter(
          ({ session: s, student_id }) =>
            student_id === w.enrollments.student_id &&
            (w.session_id === s.id || w.session_id === s.makeup_for_session_id) &&
            // 退班少收之後重報同一班：上課算在新報名，舊報名的不收不相干
            w.enrollments.effective_from <= s.session_date &&
            (w.enrollments.effective_to === null || s.session_date <= w.enrollments.effective_to),
        )
        .map((r) => ({
          waiverId: w.id,
          eventId: r.event_id,
          sessionId: r.session.id,
          studentId: r.student_id,
          studentName: r.students.name,
          className: r.session.classes.name,
          date: r.session.session_date,
          campusId: w.invoices?.campus_id ?? r.session.classes.campus_id,
          invoiceId: w.invoice_id,
        })),
    );
}

const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/**
 * 寫入成功之後呼叫。**不丟例外**：出勤已經存好，通知失敗只記 log。回傳找到的，給行政的提示用。
 * 同一列不收只通知一次（去重 `waived_attended:<不收 id>`）：改回缺席再改成有來不會再發。
 */
export async function noticeWaivedAttended(
  supabase: SupabaseClient,
  orgId: string,
  marks: readonly AttendanceMark[],
): Promise<WaivedAttended[]> {
  try {
    const found = await findWaivedAttended(supabase, orgId, marks);
    for (const campusId of new Set(found.map((f) => f.campusId))) {
      const admins = await adminsForCampuses(supabase, orgId, [campusId], {
        permission: 'manage_finance',
      });
      await notify(
        supabase,
        found
          .filter((f) => f.campusId === campusId)
          .flatMap((f) =>
            admins.map((userId) => ({
              orgId,
              userId,
              role: 'admin' as const,
              kind: 'waived_session_attended' as const,
              dedupeKey: `waived_attended:${f.waiverId}`,
              title: '不收的堂，後來記成有來',
              body: `${f.studentName} · ${f.className} ${monthDay(f.date)} · 這堂之前已經不收，帳單沒有加錢。要不要收由你決定`,
              url: f.invoiceId
                ? `/admin/payments?invoice=${f.invoiceId}`
                : `/admin/students/${f.studentId}`,
            })),
          ),
      );
    }
    return found;
  } catch (err) {
    console.error(
      '[waived-attended] 通知失敗（出勤已寫）:',
      err instanceof Error ? err.message : err,
    );
    return [];
  }
}
