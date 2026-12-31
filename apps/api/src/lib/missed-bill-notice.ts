import type { SupabaseClient } from '@supabase/supabase-js';

import { missedSessions, type MissedSession } from './cancelled-unmade';
import type { Queryable } from './identity-sql';
import { adminsForCampuses, notify } from './notify';

/**
 * 班停過又恢復，帳單少算了課（#3697）：通知帳單那間分校有 `manage_finance` 的管理員，錢由他決定要不要補收。
 * 兩種不重疊——帳單在停著的時候開的，恢復日以後的課在恢復當下發一次；其餘沒算到的（停著那段的課、
 * 按堂在恢復後才開的），排回或排補課時才發。
 *
 * 在寫入的那個交易裡查（`findMissedBills`）：恢復、排回的要在寫入以前（排回了就查不到），排補課的要在寫入以後
 * （該不該付看補課那天，#3743）。寫入成功後才發（`noticeMissedBills`）。
 */
export interface MissedBill {
  readonly campusId: string;
  readonly classId: string;
  readonly className: string;
  readonly periodKey: string;
  readonly periodLabel: string;
  /** 沒算到的那幾堂原本的日期 */
  readonly dates: readonly string[];
  readonly names: readonly string[];
  readonly invoiceIds: readonly string[];
  readonly classEndedOn: string;
}

/** 一班一期一筆（帳單在不同分校的分開） */
export async function findMissedBills(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classIds?: readonly string[];
    readonly sessionIds?: readonly string[];
    /** 剛排好補課：寫入以後查 */
    readonly arranged?: boolean;
    /** 只看這幾筆報名；沒給＝全部 */
    readonly enrollmentIds?: readonly string[];
    /** 排回來的課誰會上（補課記在它補的那一堂）；`students` null＝全班。沒給＝不看 */
    readonly rosters?: ReadonlyArray<{
      readonly sessionId: string;
      readonly students: readonly string[] | null;
    }>;
  },
  kind: 'reopened' | 'back',
): Promise<MissedBill[]> {
  const only = input.enrollmentIds && new Set(input.enrollmentIds);
  const missed = (await missedSessions(db, input, kind)).filter(
    (m) =>
      (!only || only.has(m.enrollmentId)) &&
      (!input.rosters ||
        input.rosters.some(
          (r) => r.sessionId === m.sessionId && (!r.students || r.students.includes(m.studentId)),
        )),
  );
  return missedBillsOf(db, input.orgId, missed);
}

/** 沒算到的堂併成一班一期一筆。寫入以前先查 `missedSessions`、寫完才知道誰會上的，篩好再給這支 */
export async function missedBillsOf(
  db: Queryable,
  orgId: string,
  missed: readonly MissedSession[],
): Promise<MissedBill[]> {
  if (missed.length === 0) return [];
  const { rows } = await db.query(
    `select i.id, i.campus_id, s.name as student, c.id as class_id, c.name as class_name
       from public.invoices i
       join public.students s on s.id = i.student_id
       join public.classes c on c.org_id = i.org_id and c.id = any($3::uuid[])
      where i.org_id = $1::uuid and i.id = any($2::uuid[])`,
    [orgId, [...new Set(missed.map((m) => m.invoiceId))], missed.map((m) => m.classId)],
  );
  const info = new Map(
    (
      rows as Array<{
        id: string;
        campus_id: string;
        student: string;
        class_id: string;
        class_name: string;
      }>
    ).map((r) => [`${r.id}|${r.class_id}`, r]),
  );
  const groups = new Map<string, MissedSession[]>();
  for (const m of missed) {
    const key = `${m.classId}|${m.periodKey}|${info.get(`${m.invoiceId}|${m.classId}`)!.campus_id}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  return [...groups.values()].map((group) => {
    const first = group[0]!;
    const { campus_id, class_name } = info.get(`${first.invoiceId}|${first.classId}`)!;
    // 一位一個名字：同名的也要各算一位
    const people = new Map(
      group.map((m) => [m.enrollmentId, info.get(`${m.invoiceId}|${m.classId}`)!.student]),
    );
    return {
      campusId: campus_id,
      classId: first.classId,
      className: class_name,
      periodKey: first.periodKey,
      periodLabel: first.periodLabel,
      dates: [...new Set(group.map((m) => m.date))].sort(),
      names: [...people.values()].sort((a, b) => a.localeCompare(b, 'zh-Hant')),
      invoiceIds: [...new Set(group.map((m) => m.invoiceId))],
      classEndedOn: first.classEndedOn,
    };
  });
}

/**
 * 班恢復當下，勾回來的人有哪些課沒收到（#3697、#3729）。`since`＝報名 → 他離開的那次收班什麼時候恢復（毫秒）；
 * 一直在班上的＝這次。在那之前就恢復的收班，他當時跟著回來、已經通知過，不再算。
 * 以前就恢復過的，課可能早就排回了，所以照常要上的也看；他回來以前的不算
 */
export async function findReturningBills(
  db: Queryable,
  input: {
    readonly orgId: string;
    readonly classId: string;
    readonly since: ReadonlyMap<string, number>;
    readonly at: Date;
    readonly today: string;
  },
): Promise<MissedBill[]> {
  const { orgId, since, today } = input;
  const now = input.at.getTime();
  const taught = [...since.values()].some((ms) => ms < now);
  const missed = await missedSessions(db, { orgId, classIds: [input.classId], taught }, 'reopened');
  return missedBillsOf(
    db,
    orgId,
    missed.filter((m) => {
      const left = since.get(m.enrollmentId);
      if (left === undefined || m.reopenedMs === null || m.reopenedMs < left) return false;
      // 這次才停的人只看停課沒補的；照常要上的、看不看今天以後，都只對以前那次離開的人
      if (left === now) return m.actualDate === null;
      return (m.actualDate ?? (m.date > m.sessionDate ? m.date : m.sessionDate)) >= today;
    }),
  );
}

const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;
const people = (names: readonly string[]) =>
  names.length <= 3 ? names.join('、') : `${names.slice(0, 2).join('、')}等 ${names.length} 位`;

/** 恢復當下：帳單在停著的時候開的 */
export const reopenedText =
  (reopenedOn: string) =>
  (b: MissedBill): { title: string; body: string } => ({
    title: `${b.className}恢復上課：${b.periodLabel}學費只算到 ${monthDay(b.classEndedOn)}`,
    body: `${b.periodLabel}帳單是停課期間開的，${monthDay(reopenedOn)} 恢復以後的課沒算進去，系統不會加錢。要不要補收，請到帳單看：${people(b.names)}`,
  });

/** 沒算到的課後來排回或排了補課 */
export const backText =
  (how: '排回來了' | '排了補課') =>
  (b: MissedBill): { title: string; body: string } => ({
    title: `${b.className}有 ${b.dates.length} 堂沒算進 ${b.periodLabel}學費`,
    body: `${b.className} ${b.dates.map(monthDay).join('、')} 的課${how}。${people(b.names)}的 ${b.periodLabel}學費開帳時沒算到這 ${b.dates.length} 堂，系統不會加錢。要不要補收，請到帳單看。`,
  });

/** 寫入成功之後呼叫。**不丟例外**：課與班已經存好，通知失敗只記 log。`operation`＝這次操作，同一次不重發 */
export async function noticeMissedBills(
  supabase: SupabaseClient,
  orgId: string,
  bills: readonly MissedBill[],
  operation: string,
  text: (bill: MissedBill) => { title: string; body: string },
): Promise<void> {
  try {
    for (const b of bills) {
      const admins = await adminsForCampuses(supabase, orgId, [b.campusId], {
        permission: 'manage_finance',
      });
      await notify(
        supabase,
        admins.map((userId) => ({
          orgId,
          userId,
          role: 'admin' as const,
          kind: 'waived_session_attended' as const,
          dedupeKey: `missed_bill:${operation}:${b.classId}:${b.periodKey}:${b.campusId}`,
          ...text(b),
          url:
            b.invoiceIds.length === 1
              ? `/admin/payments?invoice=${b.invoiceIds[0]}`
              : '/admin/payments',
        })),
      );
    }
  } catch (err) {
    console.error(
      '[missed-bill] 通知失敗（課已經存好）:',
      err instanceof Error ? err.message : err,
    );
  }
}
