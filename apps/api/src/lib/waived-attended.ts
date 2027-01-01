import type { SupabaseClient } from '@supabase/supabase-js';

import { inChunks } from './in-chunks';
import type { MakeupSwap } from './makeup-session';
import { adminsForCampuses, notify } from './notify';

/**
 * 不收的堂，後來記成「有來」（R22，#3475）：帳單不動，通知那張帳單所在分校有 `manage_finance` 的管理員。
 *
 * 「變成」出席由寫入的那一處判斷，只把這次才變的（或可能才變的）傳進來：上過的課也能退費，
 * 本來就是出席的重存一次不算。這裡再讀一次紀錄，現在真的是出席的才算。
 * 算不收的只有 `session_waivers` 金額大於 0、有記到哪一堂的；0 元是問過照收，補收過的也會改成 0。
 *
 * 開帳時因停權就沒收的堂也通知（計畫席 12-30），文字分開寫：那不是退過費，是沒收過。
 * 記在沒作廢帳單的 `invoice_items.suspended_session_ids`（#3455）；同一堂又退過費的只發不收那則。
 */
export interface AttendanceMark {
  readonly eventId: string;
  readonly studentId: string;
}

export interface WaivedAttended extends AttendanceMark {
  readonly dedupeKey: string;
  /** 開帳時因停權沒收；否則是退費、停課等「不收」 */
  readonly suspended: boolean;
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

interface DeductedRow {
  invoice_id: string;
  enrollment_id: string;
  suspended_session_ids: string[];
  invoices: { campus_id: string };
  enrollments: WaiverRow['enrollments'];
}

export async function findWaivedAttended(
  supabase: SupabaseClient,
  orgId: string,
  marks: readonly AttendanceMark[],
): Promise<WaivedAttended[]> {
  if (marks.length === 0) return [];
  const wanted = new Set(marks.map((m) => `${m.eventId}|${m.studentId}`));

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

  const [waivers, deducted] = await Promise.all([
    inChunks<WaiverRow>(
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
    ),
    // 從學生找：開帳時扣過停權的明細很少，掃碼這條路不必掃整張明細表
    inChunks<DeductedRow>(
      [...new Set(came.map((r) => r.student_id))],
      (part) =>
        supabase
          .from('invoice_items')
          .select(
            'invoice_id, enrollment_id, suspended_session_ids, invoices!inner(campus_id), enrollments!inner(student_id, effective_from, effective_to)',
          )
          .eq('type', 'tuition')
          .not('suspended_session_ids', 'is', null)
          .eq('invoices.org_id', orgId)
          .is('invoices.voided_at', null)
          .in('enrollments.student_id', part) as never,
    ),
  ]);
  if (waivers.error) throw new Error(waivers.error.message);
  if (deducted.error) throw new Error(deducted.error.message);

  return came.flatMap((r) => {
    const s = r.session;
    const isThis = (id: string) => id === s.id || id === s.makeup_for_session_id;
    // 退班少收之後重報同一班：上課算在新報名，舊報名的不收不相干
    const covers = (e: WaiverRow['enrollments']) =>
      e.student_id === r.student_id &&
      e.effective_from <= s.session_date &&
      (e.effective_to === null || s.session_date <= e.effective_to);
    const base = {
      eventId: r.event_id,
      sessionId: s.id,
      studentId: r.student_id,
      studentName: r.students.name,
      className: s.classes.name,
      date: s.session_date,
    };
    const waived = waivers.data
      .filter((w) => isThis(w.session_id) && covers(w.enrollments))
      .map((w) => ({
        ...base,
        dedupeKey: `waived_attended:${w.id}`,
        suspended: false,
        campusId: w.invoices?.campus_id ?? s.classes.campus_id,
        invoiceId: w.invoice_id,
      }));
    if (waived.length > 0) return waived;
    return deducted.data
      .filter((d) => covers(d.enrollments))
      .flatMap((d) =>
        d.suspended_session_ids.filter(isThis).map((id) => ({
          ...base,
          // 帳單作廢重開會換明細，所以不用明細 id
          dedupeKey: `suspended_attended:${d.enrollment_id}:${id}`,
          suspended: true,
          campusId: d.invoices.campus_id,
          invoiceId: d.invoice_id,
        })),
      );
  });
}

/**
 * 補課換補另一堂，新補的那堂已經退過（或沒收過）錢：原本那堂會回停課清單，財務再退就多退一堂（#3471）。
 * 沿用同一種通知，收件人一樣是有 `manage_finance` 的人。發不出去回 false。
 */
export async function noticeRefundTwice(
  supabase: SupabaseClient,
  p: {
    readonly orgId: string;
    readonly campusId: string;
    readonly className: string;
    readonly swap: MakeupSwap;
  },
): Promise<boolean> {
  const { swap } = p;
  if (swap.refundTwice.length === 0) return true;
  try {
    const admins = await adminsForCampuses(supabase, p.orgId, [p.campusId], {
      permission: 'manage_finance',
    });
    await notify(
      supabase,
      swap.refundTwice.flatMap((r) =>
        admins.map((userId) => ({
          orgId: p.orgId,
          userId,
          role: 'admin' as const,
          kind: 'waived_session_attended' as const,
          dedupeKey: `makeup_swap:${swap.changeId}:${r.studentId}`,
          title: `${monthDay(swap.fromDate)} 停課請選「不退」`,
          body: `${r.name} · ${p.className} · ${monthDay(swap.toDate)} ${r.refunded ? '已經退過錢' : '那堂沒收過錢'}。補課換過去後，${monthDay(swap.fromDate)} 會回到「停課沒補課」，那堂請選「不退」，不然${r.refunded ? '會退兩堂' : '等於兩堂都沒收'}`,
          url: '/admin/cancelled-unmade',
        })),
      ),
    );
    return true;
  } catch (err) {
    console.error('[makeup-swap] 通知失敗（名單已存）:', err instanceof Error ? err.message : err);
    return false;
  }
}

const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/**
 * 寫入成功之後呼叫。**不丟例外**：出勤已經存好，通知失敗只記 log。回傳找到的，給行政的提示用。
 * 同一堂不收只通知一次（`dedupeKey`）：改回缺席再改成有來不會再發。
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
              dedupeKey: f.dedupeKey,
              title: f.suspended ? '停權沒收的堂，後來記成有來' : '不收的堂，後來記成有來',
              body: `${f.studentName} · ${f.className} ${monthDay(f.date)} · ${f.suspended ? '這堂因為停權，開帳單時就沒收' : '這堂之前已經不收'}，帳單沒有加錢。要不要收由你決定`,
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
