import type { ChildDb } from './child-db';
import type { ClassDays } from './proration';

/**
 * 家長續課頁列哪些班、每列用哪一期（#3528、#3470；規則見 specs/parent/renewal.md）。
 * 續課預覽與送異動申請共用：沒列出來的就不能送。只決定「列不列、哪一期、開單了沒」，不算錢。
 */

type Row = Record<string, any>;
const one = (value: unknown): Row | null => (Array.isArray(value) ? value[0] : value) ?? null;
const many = (value: unknown): Row[] =>
  Array.isArray(value) ? value : value ? [value as Row] : [];

// ⚠️ 下一期的班要用**欄位名** `next_class_id(...)` 嵌入（多對一、回物件或 null）。
// 寫成 `classes!next_class_id(...)` 會被 PostgREST 讀成**反向**（「誰把我當下一班」，回陣列）——
// 本機實打抓到的（#1121），替身不會告訴你方向反了。
const SCHEDULE_SELECT =
  'schedules(weekday, start_time, end_time, effective_from, effective_to, teacher:staff!teacher_id(display_name, org_id))';
export const CLASS_SELECT = `
  id, name, end_date, course_id,
  courses(name),
  ${SCHEDULE_SELECT},
  next_class:next_class_id(
    id, name, org_id, end_date, course_id, is_active,
    ${SCHEDULE_SELECT},
    fee_template:fee_templates!default_fee_template_id(amount, is_active, billing_mode, calendar_id)
  )
`;
const ENROLLMENT_SELECT = `
  id, class_id, status, billing_mode, billable_from, effective_to, last_day_until, created_at, agreed_amount,
  classes(course_id, end_date),
  fee_templates(amount, calendar_id),
  enrollment_end_snapshots(status, effective_to, last_day_until)
`;

export interface RenewalPeriod {
  readonly id: string;
  readonly calendarId: string;
  readonly name: string;
  readonly startDate: string;
  readonly endDate: string;
}

export interface RenewalRow {
  /** 跟著班結束的，結束日已換回收班前原本的 */
  readonly enrollment: Row;
  /** 現在的班（`CLASS_SELECT`） */
  readonly current: Row;
  /** 升班時是下一班，否則同 `current` */
  readonly target: Row;
  readonly upgraded: boolean;
  readonly period: RenewalPeriod;
  /** 這筆報名在這一期已經有沒作廢的學費帳單 */
  readonly billed: boolean;
  /** 待繳費：列出來給家長看，但不能申請異動 */
  readonly pendingPayment: boolean;
}

export async function renewalRows(
  childDb: ChildDb,
  input: { readonly orgId: string; readonly childId: string; readonly today: string },
): Promise<{ rows: RenewalRow[]; days: Map<string, ClassDays>; error: unknown }> {
  const { orgId, childId, today } = input;
  const failed = (error: unknown) => ({ rows: [], days: new Map<string, ClassDays>(), error });

  // scope 是這個家長的所有孩子 —— eq 這一個（charter 1155 §一）。
  // 不篩狀態：報過下一班又取消的，也要拿來判斷舊班要不要列
  const [enrollmentRes, invoiceRes] = await Promise.all([
    childDb.from('enrollments', 'student_id').select(ENROLLMENT_SELECT).eq('student_id', childId),
    childDb
      .from('invoices', 'student_id')
      .select('id, invoice_items(type, enrollment_id, billing_period_id)')
      .eq('student_id', childId)
      .is('voided_at', null),
  ]);
  if (enrollmentRes.error || invoiceRes.error)
    return failed(enrollmentRes.error ?? invoiceRes.error);
  const all = (enrollmentRes.data ?? []) as unknown as Row[];

  const candidates = all.flatMap((row) => {
    // 沒有方案、方案沒掛期制的，整批開帳本來就不會收
    if (row['billing_mode'] !== 'period' || !one(row['fee_templates'])?.['calendar_id']) return [];
    if (row['status'] === 'active' || row['status'] === 'pending_payment') return [row];
    // 跟著班結束、原本在籍的（#3476）：結束日是收班寫的，換回原本的來判斷
    const before = row['status'] === 'withdrawal' ? one(row['enrollment_end_snapshots']) : null;
    return before?.['status'] === 'active'
      ? [
          {
            ...row,
            effective_to: before['effective_to'],
            last_day_until: before['last_day_until'],
          },
        ]
      : [];
  });
  if (candidates.length === 0) return { rows: [], days: new Map(), error: null };

  const [periodRes, classRes] = await Promise.all([
    childDb
      .orgRef('billing_periods')
      .select('id, calendar_id, name, start_date, end_date')
      .in('calendar_id', [
        ...new Set(candidates.map((e) => one(e['fee_templates'])!['calendar_id'] as string)),
      ])
      .order('start_date', { ascending: true }),
    childDb
      .orgRef('classes')
      .select(CLASS_SELECT)
      .in('id', [...new Set(candidates.map((e) => e['class_id'] as string))]),
  ]);
  if (periodRes.error || classRes.error) return failed(periodRes.error ?? classRes.error);
  const periods = ((periodRes.data ?? []) as unknown as Row[]).map((p): RenewalPeriod => ({
    id: p['id'],
    calendarId: p['calendar_id'],
    name: p['name'],
    startDate: p['start_date'],
    endDate: p['end_date'],
  }));
  const classById = new Map(
    ((classRes.data ?? []) as unknown as Row[]).map((row) => [row['id'] as string, row]),
  );
  const nextOf = (current: Row): Row | null => {
    // 嵌入的那一層不經 orgRef 的 org 過濾 —— FK 不保證 next_class_id 指到同一個機構的班
    // （reviewer 二讀）。別的機構的班當作沒有下一班，不把它的名稱、時段、參考價給家長
    const next = one(current['next_class']);
    return next && next['org_id'] === orgId && next['is_active'] ? next : null;
  };
  const { days, error: daysError } = await childDb.classDaysOf([
    ...new Set(
      [...classById.values()].flatMap((c) => [
        c['id'] as string,
        ...(nextOf(c) ? [nextOf(c)!['id'] as string] : []),
      ]),
    ),
  ]);
  if (daysError) return failed(daysError);

  const billed = new Set(
    ((invoiceRes.data ?? []) as unknown as Row[])
      .flatMap((i) => many(i['invoice_items']))
      .filter((it) => it['type'] === 'tuition')
      .map((it) => `${it['enrollment_id']}|${it['billing_period_id']}`),
  );
  /** 涵蓋那天的那期；落在兩期之間的空檔，用之後的第一期 */
  const periodAt = (calendar: string, date: string) =>
    periods.find((p) => p.calendarId === calendar && p.endDate >= date);
  const periodAfter = (calendar: string, date: string) =>
    periods.find((p) => p.calendarId === calendar && p.startDate > date);

  /** 舊班因為報了別班才收起來的，那幾筆報名（待繳費的要靠這個列出來，不然整頁空白） */
  const replacements = new Set<string>();

  const rows = candidates.flatMap((enrollment): RenewalRow[] => {
    const current = classById.get(enrollment['class_id'] as string);
    if (!current) return [];
    const calendar = one(enrollment['fee_templates'])!['calendar_id'] as string;
    const opensOn = days.get(current['id'])?.opensOn ?? null;
    const period =
      opensOn && opensOn > today ? periodAt(calendar, opensOn) : periodAfter(calendar, today);
    const classEnd = (current['end_date'] as string | null) ?? null;
    const ownEnd = (enrollment['effective_to'] as string | null) ?? null;
    const pendingPayment = enrollment['status'] === 'pending_payment';

    // 1. 班上到下期：續原班。跟著班結束的，原班已經收了，不會續
    if (!classEnd || (period && classEnd >= period.startDate)) {
      if (!period || enrollment['status'] === 'withdrawal') return [];
      if (ownEnd && ownEnd < period.startDate) return [];
      return [
        {
          enrollment,
          current,
          target: current,
          upgraded: false,
          period,
          billed: billed.has(`${enrollment['id']}|${period.id}`),
          pendingPayment,
        },
      ];
    }

    // 2. 班在下期前就結束：有可用的下一班才列「A → B」
    const next = nextOf(current);
    if (!next || pendingPayment || (ownEnd && ownEnd < classEnd)) return [];
    // B 比 A 早開課（常態班）或不知道哪天開課：看 A 結束後開始的第一期
    const nextOpens = days.get(next['id'])?.opensOn ?? null;
    const opens = nextOpens && nextOpens > classEnd ? nextOpens : null;
    const nextPeriod = opens ? periodAt(calendar, opens) : periodAfter(calendar, classEnd);
    if (!nextPeriod || (opens ?? nextPeriod.startDate) <= today) return [];
    if (next['end_date'] && next['end_date'] < nextPeriod.startDate) return [];
    const taken = all.filter((other) => replaces(other, enrollment, current, next));
    if (taken.length) {
      for (const t of taken) replacements.add(t['id'] as string);
      return [];
    }
    return [
      {
        enrollment,
        current,
        target: next,
        upgraded: true,
        period: nextPeriod,
        // 下一班還沒報名，沒有帳單；A 在同一期的帳單是 A 的
        billed: false,
        pendingPayment: false,
      },
    ];
  });

  return {
    rows: rows.filter(
      (r) => !r.pendingPayment || r.billed || replacements.has(r.enrollment['id'] as string),
    ),
    days,
    error: null,
  };
}

/** 孩子報了 `other`，舊班 A 就不用再列（下一班取消了也不回來） */
function replaces(other: Row, enrollment: Row, current: Row, next: Row): boolean {
  // 兩個都是 PostgREST 回的 timestamptz（同一個時區寫法），直接比字串，保留到微秒
  const later = other['created_at'] > enrollment['created_at'];
  if (other['class_id'] === next['id']) {
    // 去年讀過 B 又退掉的，不算今年報了 B
    return later || ['active', 'suspended', 'pending_payment'].includes(other['status']);
  }
  if (other['class_id'] === current['id'] || !later) return false;
  const klass = one(other['classes']);
  return (
    [current['course_id'], next['course_id']].includes(klass?.['course_id']) &&
    (!klass?.['end_date'] || klass['end_date'] > current['end_date'])
  );
}
