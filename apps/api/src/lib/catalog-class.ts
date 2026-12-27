import { z } from '@hono/zod-openapi';
import type { SupabaseClient } from '@supabase/supabase-js';

import { classGradeLevels } from './class-grade-levels';
import { fetchAllPages } from './fetch-all-pages';
import { isScheduleCurrentOrUpcoming, scheduleRangeOf } from './schedule-effective';
import { CURRENT_ENROLLMENT_STATUSES, currentEnrollmentOr } from './session-roster';
import { getCurrentTaipeiDateString } from './taipei-date';
import { DbUuidSchema } from './validation';

/**
 * 開課班目錄的「班 → 卡片」映射。**家長目錄（#1152）與公開目錄（#1125）共用** ——
 * 時段過濾、費用（停用範本回 null）、名額下限 0 只有一份，兩邊各寫一份遲早會漂。
 *
 * 各自加的東西留在各自的路由：家長目錄加老師名與 `matchesGrade`；公開目錄只回老師**暱稱**、
 * 外加分校聯絡資訊（`campuses(phone, address)` 只有公開目錄用到，家長目錄的映射不取）。
 */

/** 兩邊都要的欄位。老師名只有家長目錄要，所以 `schedules` 的 teacher 由呼叫端決定要不要接 */
export const catalogClassSelect = (scheduleExtra = '') => `
  id, name, grade_levels, max_students, is_active, start_date, end_date, is_recommended,
  is_public_enrollment, is_trial_open,
  courses(id, name, description, is_active, grade_levels, subjects(name)),
  campuses(name, phone, address, photo_path, business_hours),
  schedules(weekday, start_time, end_time, effective_from, effective_to${scheduleExtra}),
  fee_template:fee_templates!default_fee_template_id(amount, billing_mode, session_count, is_active)
`;

export const CatalogClassSchema = z.object({
  classId: DbUuidSchema,
  className: z.string(),
  gradeLevels: z.array(z.string()),
  courseId: z.string().nullable(),
  courseName: z.string().nullable(),
  /** 科目名（`courses.subject_id → subjects.name`） */
  subject: z.string().nullable(),
  courseDescription: z.string().nullable(),
  campusName: z.string().nullable(),
  /** 班的起訖日（擁有者 12-08）；沒設 → null */
  startDate: z.string().nullable(),
  endDate: z.string().nullable(),
  /** 這班開放試聽（`classes.is_trial_open`）。試聽頁只拿開放試聽的班組課程 */
  trialOpen: z.boolean(),
  /** 今天有效與還沒生效的每週時段（1=週一 … 7=週日；已結束的舊段不列，#1100 #22） */
  slots: z.array(
    z.object({
      weekday: z.number().int(),
      startTime: z.string(),
      endTime: z.string(),
      /** 還沒生效的未來時段＝哪天起（畫面標「X 起」）；今天已經有效＝null */
      effectiveFrom: z.string().nullable(),
    }),
  ),
  maxStudents: z.number().int(),
  remainingSeats: z.number().int().min(0),
  /** 目錄參考價（班級的預設範本，#1175）。沒設、或範本已停用 → null（停用的價目表不再對外報價） */
  fee: z
    .object({
      amount: z.number().int(),
      billingMode: z.enum(['monthly', 'period', 'session_pack']),
      /** 堂數包幾堂（#2945，畫面寫「6,000 元／12 堂」）；其他模式 null */
      sessionCount: z.number().int().nullable(),
    })
    .nullable(),
  /** 推薦加選（管理端人工標記，#1118）。家長目錄把推薦的排在最前 */
  isRecommended: z.boolean(),
});

export type Row = Record<string, any>;
export const one = (value: unknown): Row | null =>
  (Array.isArray(value) ? value[0] : value) ?? null;
export const many = (value: unknown): Row[] =>
  Array.isArray(value) ? value : value ? [value as Row] : [];

/**
 * 今天有效、以及還沒生效的未來時段，依星期、開始時間排（#1100 #22：家長報名下個月的班時要看得到下個月的時間）。
 * 已經結束的舊段不列。
 */
export function liveSchedules(row: Row, today: string): Row[] {
  return many(row['schedules'])
    .filter((s) => isScheduleCurrentOrUpcoming(scheduleRangeOf(s), today))
    .sort((a, b) => a['weekday'] - b['weekday'] || a['start_time'].localeCompare(b['start_time']));
}

/**
 * **可報名班**（擁有者 12-08，六處共用：公開目錄、公開試聽、公開報名、家長目錄、家長試聽、家長報名；試聽另加 `isTrialClass`）：
 * 班啟用、還沒結束（`end_date` 當天仍算）、課程沒停用、**有今天以後的時段**（沒排時段的班不列）；
 * 公開端（`publicOnly`）另外要「開放線上報名」`is_public_enrollment`，家長端不看它。
 *
 * row 要帶 `is_active, end_date, is_public_enrollment, courses(is_active), schedules(effective_from, effective_to)`
 * —— 少撈 `schedules` 會被當成沒時段，整班不列（fail-closed）。
 */
export const isEnrollableClass = (row: Row, today: string, publicOnly: boolean): boolean =>
  row['is_active'] === true &&
  (!row['end_date'] || row['end_date'] >= today) &&
  // 課程停用＝正在收掉（不能再開新班，現有的班上到各自結束日），目錄不推它底下的班（#1243）
  one(row['courses'])?.['is_active'] !== false &&
  many(row['schedules']).some((s) => isScheduleCurrentOrUpcoming(scheduleRangeOf(s), today)) &&
  (!publicOnly || row['is_public_enrollment'] === true);

/** **可試聽班**（擁有者 12-08：試聽選班不選課程）：可報名班、且開放試聽（`is_trial_open`） */
export const isTrialClass = (row: Row, today: string, publicOnly: boolean): boolean =>
  row['is_trial_open'] === true && isEnrollableClass(row, today, publicOnly);

/** 判準要的欄位（送出端用；目錄用 `catalogClassSelect` 已涵蓋） */
export const ENROLLABLE_CLASS_SELECT =
  'id, name, course_id, max_students, is_active, end_date, is_public_enrollment, is_trial_open, courses(is_active), schedules(effective_from, effective_to)';

export function toCatalogClass(row: Row, takenSeats: number, today: string) {
  const course = one(row['courses']);
  const feeTemplate = one(row['fee_template']);
  const maxStudents = row['max_students'] as number;
  return {
    classId: row['id'] as string,
    className: row['name'] as string,
    // 班有填用班的、沒填用課程的、都沒填＝不限（擁有者 12-08：公開表單的「適合」標籤同家長端）
    gradeLevels: classGradeLevels(
      row['grade_levels'],
      (course?.['grade_levels'] as string[] | undefined) ?? undefined,
    ),
    courseId: (course?.['id'] as string | undefined) ?? null,
    courseName: (course?.['name'] as string | undefined) ?? null,
    subject: (one(course?.['subjects'])?.['name'] as string | undefined) ?? null,
    courseDescription: (course?.['description'] as string | null | undefined) ?? null,
    campusName: (one(row['campuses'])?.['name'] as string | undefined) ?? null,
    startDate: (row['start_date'] as string | null | undefined) ?? null,
    endDate: (row['end_date'] as string | null | undefined) ?? null,
    trialOpen: row['is_trial_open'] === true,
    slots: liveSchedules(row, today).map((s) => ({
      weekday: s['weekday'] as number,
      startTime: (s['start_time'] as string).slice(0, 5),
      endTime: (s['end_time'] as string).slice(0, 5),
      effectiveFrom: s['effective_from'] > today ? (s['effective_from'] as string) : null,
    })),
    maxStudents,
    remainingSeats: Math.max(0, maxStudents - takenSeats),
    fee: feeTemplate?.['is_active']
      ? {
          amount: Number(feeTemplate['amount']),
          billingMode: feeTemplate['billing_mode'] as 'monthly' | 'period' | 'session_pack',
          sessionCount: (feeTemplate['session_count'] as number | null) ?? null,
        }
      : null,
    isRecommended: row['is_recommended'] === true,
  };
}

/**
 * 各班佔名額人數（目前在班：在籍／待繳費且結束日還沒過，#3360，同 `lib/class-seats.ts`）。
 * **公開目錄顯示的名額與公開申請判定的額滿用同一支**，不然會出現「目錄說還有位子、送出卻變候補」。`enrollment_requests`／`public_applications` 不佔名額。
 */
export async function takenSeats(
  supabase: SupabaseClient,
  orgId: string,
  classIds: readonly string[],
): Promise<{ taken: Map<string, number>; error: unknown }> {
  const taken = new Map<string, number>();
  if (classIds.length === 0) return { taken, error: null };
  const { data, error } = await supabase
    .from('enrollments')
    .select('class_id')
    .eq('org_id', orgId)
    .in('class_id', [...classIds])
    .in('status', CURRENT_ENROLLMENT_STATUSES)
    .or(currentEnrollmentOr(getCurrentTaipeiDateString()));
  for (const row of (data ?? []) as Array<{ class_id: string }>) {
    taken.set(row.class_id, (taken.get(row.class_id) ?? 0) + 1);
  }
  return { taken, error };
}

/**
 * 整個 org 各班的佔名額人數 —— 目錄用（#2437 (3)）。**不帶班 id 清單**：開課班一多（兩百多班）
 * `.in('class_id', …)` 就 414；也分頁撈齊，佔名額的報名破 `max_rows`（1000）時不會被截斷成「還有位子」。
 * 多數的班不在目錄上也照數，呼叫端只拿目錄上那幾班去查。
 *
 * ponytail: O(org 佔名額報名數) 每次呼叫 —— 量大時改成 DB 側聚合（view／RPC）。
 */
export async function orgTakenSeats(
  supabase: SupabaseClient,
  orgId: string,
): Promise<{ taken: Map<string, number>; error: unknown }> {
  const taken = new Map<string, number>();
  const { rows, error } = await fetchAllPages((from, to) =>
    supabase
      .from('enrollments')
      .select('class_id')
      .eq('org_id', orgId)
      .in('status', CURRENT_ENROLLMENT_STATUSES)
      .or(currentEnrollmentOr(getCurrentTaipeiDateString()))
      .order('id')
      .range(from, to),
  );
  for (const row of rows as Array<{ class_id: string }>) {
    taken.set(row.class_id, (taken.get(row.class_id) ?? 0) + 1);
  }
  return { taken, error };
}

/** 課程名 → 班名 */
export const byCourseThenClass = (
  a: { courseName: string | null; className: string },
  b: { courseName: string | null; className: string },
) =>
  (a.courseName ?? '').localeCompare(b.courseName ?? '') || a.className.localeCompare(b.className);
