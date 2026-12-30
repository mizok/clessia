import type { Context } from 'hono';

import type { AppEnv } from '../index';
import { logAudit, logAuditMany } from '../utils/audit';
import { assertAttendanceWindow } from './attendance-window-check';
import { getAuth } from './get-auth';
import { getCurrentTaipeiDateString } from './taipei-date';
import { unpaidArrivals, type Arrivals, type TickedArrival } from './unpaid-arrivals';
import { syncLeaveAttendanceForEnrollment } from './enrollment-leave-sync';
import { notifyEnrollmentCompleted } from './notify-events';
import type { ActivatedRow, ChangedRow } from './record-payment';
import { fillActivatedAttendance } from './uncancel-attendance';
import { waitUntilFrom } from './wait-until';

/** 報名轉正式、申請完成之後交易外的事；收款與重開 0 元單（#3296）共用 */
export async function afterActivated(
  c: Context<AppEnv>,
  invoiceId: string,
  r: { activated: readonly ActivatedRow[]; completed: readonly ChangedRow[] },
  via:
    | { via: 'payment'; paymentId: string }
    | { via: 'zero_invoice' }
    | { via: 'refund'; actionId: string }
    | { via: 'withdrawal'; enrollmentId: string }
    | { via: 'class_end_settle'; enrollmentId: string },
): Promise<void> {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const userId = c.get('userId');
  const wu = waitUntilFrom(c);
  // 「這個學生什麼時候轉正式」查得到：報名、申請各自一列
  logAuditMany(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'enrollment',
      action: 'update',
      details: {
        before: { status: 'pending_payment' },
        after: { status: 'active' },
        ...via,
      },
    },
    r.activated.map((e) => ({
      resourceId: e.id,
      resourceName: `${e.studentName}（${e.className}）`,
    })),
    wu,
  );
  logAuditMany(
    supabase,
    {
      orgId,
      userId,
      resourceType: 'enrollment_request',
      action: 'complete',
      details: { ...via, invoice_id: invoiceId },
    },
    r.completed.map((q) => ({
      resourceId: q.id,
      resourceName: `${q.studentName}（${q.className}）`,
    })),
    wu,
  );
  // 轉正式跟手動 PATCH 成 active 同一個副作用：既有整天假回補 `on_leave`（計畫席 10-21）。
  // 再把今天刷過的卡算進還沒下課的課（#3376）。交易外跑，失敗只記 log，收款不回滾
  for (const e of r.activated) {
    const job = syncLeaveAttendanceForEnrollment({
      supabase,
      orgId,
      studentId: e.studentId,
      classId: e.classId,
      effectiveFrom: e.effectiveFrom,
      effectiveTo: e.effectiveTo,
      recordedBy: userId,
    })
      .catch((err: unknown) =>
        console.error('[invoices] 收款轉正式後回補請假出勤失敗（收款已記）:', err),
      )
      .then(() => fillActivatedAttendance(supabase, orgId, e))
      .catch((err: unknown) =>
        console.error('[invoices] 收款轉正式後補刷卡出席失敗（收款已記）:', err),
      );
    if (wu) wu(job);
    else await job;
  }
  // 交易外發（pg-pool-writes rule 7）；失敗只記 log，收款不回滾
  for (const q of r.completed) {
    // 班已經結束才繳清的（#3404）：沒有課可以上了，不發「報名已完成」；申請照樣標完成
    if (q.classEnded) continue;
    const job = notifyEnrollmentCompleted(supabase, {
      orgId,
      requestId: q.id,
      studentId: q.studentId,
      studentName: q.studentName,
      className: q.className,
    });
    if (wu) wu(job);
    else await job;
  }
}

/**
 * 不是收款也轉正式的（少收到 0 元、退班讓同一張付清、改計費方式變 0 元）：沒有視窗可以勾，
 * 繳費前有刷卡的堂回給畫面提醒行政自己補（#3490）。這裡一筆都不寫。讀不到回 null，畫面要說，不能當成沒有
 */
export async function arrivalsToMark(
  c: Context<AppEnv>,
  activated: readonly ActivatedRow[],
): Promise<Arrivals[] | null> {
  if (activated.length === 0) return [];
  try {
    return await unpaidArrivals(getAuth(c).pool!, {
      orgId: c.get('orgId'),
      enrollmentIds: activated.map((e) => e.id),
      paidAt: getCurrentTaipeiDateString(),
    });
  } catch (err) {
    console.error('[unpaid-arrivals] 讀繳費前刷卡的課失敗:', err);
    return null;
  }
}

/** 行政勾的「有來」超過補登期限的，留一筆「窗外」（R6，同點名名單補登） */
export async function auditTickedArrivals(
  c: Context<AppEnv>,
  ticked: readonly TickedArrival[],
): Promise<void> {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  for (const date of new Set(ticked.map((t) => t.date))) {
    const window = await assertAttendanceWindow(supabase, {
      orgId,
      roles: c.get('roles') ?? [],
      eventDate: date,
    });
    if (window.ok && !window.outOfWindowByAdmin) continue;
    for (const t of ticked.filter((x) => x.date === date)) {
      logAudit(
        supabase,
        {
          orgId,
          userId: c.get('userId'),
          resourceType: 'attendance',
          resourceId: t.eventId,
          resourceName: `${t.studentName}（${t.className}）`,
          action: 'retroactive_edit',
          details: { eventDate: date, via: 'payment', enrollmentId: t.enrollmentId },
        },
        waitUntilFrom(c),
      );
    }
  }
}
