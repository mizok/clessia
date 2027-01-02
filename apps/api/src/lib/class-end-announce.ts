import { z } from '@hono/zod-openapi';
import type { Context } from 'hono';
import type { Pool } from 'pg';

import type { AppEnv } from '../index';
import { logAuditMany } from '../utils/audit';
import {
  ELSEWHERE_NOTE,
  withPackRemaining,
  type ClassEndDone,
  type ClassEndPreview,
} from './class-end';
import type { ClassReopened } from './class-reopen';
import { adminsForCampuses, notify } from './notify';
import { notifyClassEndOnly, queueScheduleChangeNotice } from './notify-schedule';
import { classEndedKey, classSettleUrl } from './class-settle-notice';
import { hasPermission } from './permissions';
import { waitUntilFrom } from './wait-until';

/** 班級結束的回應形狀與收尾（通知、稽核）：單班、批次停用（#3454）、停用課程（#3463）共用 */

/** 一次最多結束幾班：每班約 6 句 SQL、鎖到整批做完，所以比其他批次的 200 小 */
export const CLASS_END_MAX = 50;

export const ClassEndPreviewSchema = z
  .object({
    className: z.string(),
    campusName: z.string(),
    fromDate: z.string().nullable(),
    /** 這次算的結束日（停用＝台北今天） */
    endDate: z.string(),
    sessions: z.object({
      count: z.number(),
      first: z.string().nullable(),
      last: z.string().nullable(),
    }),
    /** 結束日之後、固定課表上該有但還沒產生的課（#3404）：跟取消的課分開寫 */
    unscheduled: z.object({
      count: z.number(),
      first: z.string().nullable(),
      last: z.string().nullable(),
    }),
    /** 結束日以前、照固定課表有課但沒有排的日子：只列 */
    missedDates: z.array(z.string()),
    ending: z.array(z.object({ enrollmentId: z.string(), name: z.string() })),
    meals: z.array(z.object({ enrollmentId: z.string(), name: z.string(), count: z.number() })),
    /** 停用時今天訂了的餐：送出時帶 `cancelMealIds` 才取消（#3459） */
    todayMeals: z.array(z.object({ mealId: z.string(), name: z.string() })),
    /** 之後的餐：這間分校那天沒課了、別校還有課；送出時帶 `cancelMealIds` 才取消（#3468） */
    elsewhereMeals: z.array(
      z.object({
        mealId: z.string(),
        name: z.string(),
        date: z.string(),
        /** 餐訂在哪校 */
        campusName: z.string(),
        /** 那天還有課的分校 */
        campusNames: z.array(z.string()),
      }),
    ),
    /** 來試聽的人那幾天的便當：送出時帶 `cancelMealIds` 才取消；`billed` 的只列（#3765） */
    trialMeals: z.array(
      z.object({
        mealId: z.string(),
        name: z.string(),
        date: z.string(),
        today: z.boolean(),
        campusName: z.string(),
        campusNames: z.array(z.string()),
        billed: z.boolean(),
      }),
    ),
    /** 排在會取消的課上的試聽：只列、不動 */
    trials: z.array(
      z.object({ requestId: z.string(), name: z.string(), dates: z.array(z.string()) }),
    ),
    /** 想報這班、還沒處理的申請：只列、不動。姓名只給有 manage_students 的人（同公開申請頁）；沒有的只看 `requestCount` */
    requests: z.array(z.object({ id: z.string(), name: z.string(), waitlist: z.boolean() })),
    requestCount: z.number(),
    /** 姓名與金額只給有 manage_finance 的人（計畫席 12-26 裁 A）；沒有的是空陣列，只看 `paidAfterCount` */
    paidAfter: z.array(
      z.object({
        enrollmentId: z.string(),
        name: z.string(),
        label: z.string(),
        /** 堂數制剩堂是 null（只寫「還剩 N 堂」） */
        paid: z.number().nullable(),
      }),
    ),
    /** 有已繳之後的錢（含堂數制剩堂）的人數，會通知財務 */
    paidAfterCount: z.number(),
  })
  .openapi('ClassEndPreview');

export const md = (d: string) => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** 姓名與金額只給看得到錢的人，其他人只有人數（計畫席 12-26 裁 A）。單班與批次共用 */
export const paidAfterPublic = (p: ClassEndPreview, permissions: readonly string[]) => ({
  paidAfter: hasPermission(permissions, 'manage_finance')
    ? p.paidAfter.map(({ campusId: _, ...rest }) => rest)
    : [],
  paidAfterCount: new Set(p.paidAfter.map((x) => x.enrollmentId)).size,
});

/** 提前結束／停用沒做成：視窗會直接顯示 `error`，所以給固定字，原文只進 log（#3454） */
export const classEndCrashed = (c: Context<AppEnv>, err: unknown) => {
  console.error('[class-end] 沒做成:', err);
  return c.json({ error: '系統出錯，請稍後再試', code: 'DB_ERROR' }, 500);
};

/** COMMIT 之後算剩堂：班已經結束，算不出來只記 log、照樣通知與寫稽核，不回 500（計畫席 12-26） */
export const packsAfterCommit = (
  pool: Pool,
  input: Parameters<typeof withPackRemaining>[1],
  p: ClassEndPreview,
) =>
  withPackRemaining(pool, input, p).catch((err: unknown) => {
    console.error(
      '[class-end] 算剩堂失敗（班級已結束，通知不含剩堂）:',
      err instanceof Error ? err.message : err,
    );
    return p;
  });

/**
 * 班級結束之後（交易外）：通知家長、通知財務、寫稽核。單班與批次停用（#3454）共用。
 * 每一步各自接住、只記 log，不回滾、不拖累後面——稽核一定要寫（pg-pool-writes rule 7）。**預覽絕不能呼叫這支**。
 */
export async function announceClassEnd(
  c: Context<AppEnv>,
  input: {
    readonly orgId: string;
    readonly deactivate: boolean;
    readonly batchId: string;
    readonly classes: readonly ClassEndDone[];
  },
): Promise<void> {
  const supabase = c.get('supabase');
  const { orgId, deactivate, batchId, classes } = input;
  // 家長：照停課發（R46 #3399 會讓它馬上推、不能關）。收件人直接給這次結束的報名（含停權、待繳費、已排退班但最後一天
  // 在後面的）：報名剛收到結束日，看各堂日期就沒人了；整班結束都要知道（計畫席 12-26）。
  // 整批同一個 batch_id，通知那邊照班分、一班一則；同一批取消的餐併進那一班那則（#3459）
  const notifying = classes.filter((x) => x.sessionIds.length > 0);
  if (notifying.length > 0) {
    await queueScheduleChangeNotice(
      c,
      notifying
        .flatMap((x) => x.sessionIds)
        .map((sessionId) => ({
          session_id: sessionId,
          change_type: 'cancellation' as const,
          batch_id: batchId,
        })),
      {
        recipients: new Set(notifying.flatMap((x) => x.preview.ending.map((e) => e.enrollmentId))),
        cancelledMeals: new Map(notifying.map((x) => [x.classId, x.cancelledMeals])),
      },
    ).catch((err: unknown) =>
      console.error(
        '[notify] 班級結束通知家長失敗（班級已結束）:',
        err instanceof Error ? err.message : err,
      ),
    );
  }
  // 沒有課被取消：另發一則「國三衝刺班 1/30 結束」＋取消的餐（#3459）。課還沒排完就收班的（#3404）
  // 全班家長都要知道後面不上了；他們沒看過那幾堂，只寫上到哪天、不寫堂數
  const quiet = classes.filter(
    (x) =>
      x.sessionIds.length === 0 && (x.cancelledMeals.size > 0 || x.preview.unscheduled.count > 0),
  );
  if (quiet.length > 0) {
    const job = Promise.all(
      quiet.map(({ classId, preview, cancelledMeals }) =>
        notifyClassEndOnly(supabase, {
          orgId,
          actorUserId: c.get('userId'),
          batchId,
          classId,
          title: `${preview.className} ${md(preview.endDate)} 結束`,
          ...(preview.unscheduled.count > 0
            ? {
                ended: {
                  studentIds: preview.ending.map((e) => e.studentId),
                  sentence: `${preview.className}上到 ${md(preview.endDate)} 為止，之後不再上課`,
                },
              }
            : {}),
          cancelledMeals,
        }).catch((err: unknown) =>
          console.error(
            '[notify] 班級結束（沒有課被取消）的通知失敗（班級已結束）:',
            err instanceof Error ? err.message : err,
          ),
        ),
      ),
    );
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;
  }
  // 財務：有人已繳之後的錢才發（R29：不自動退，由有財務權限的人決定退費或轉班），一班一則；這則就是 R49 那則（#3404）
  const owing = classes.filter((x) => x.preview.paidAfter.length > 0);
  if (owing.length > 0) {
    const job = (async () => {
      // 一間分校查一次收件人，不是一班一次。收件人看**帳單**的分校（#3468）：批次停用時，本校的餐可能
      // 列在分校的班底下，要通知的是看得到那張帳單的本校財務；每個人只看到自己分校的那幾位
      const byCampus = new Map<string, string[]>();
      for (const campusId of new Set(
        owing.flatMap((x) => [x.preview.campusId, ...x.preview.paidAfter.map((p) => p.campusId)]),
      )) {
        byCampus.set(
          campusId,
          await adminsForCampuses(supabase, orgId, [campusId], { permission: 'manage_finance' }),
        );
      }
      const sees = (userId: string, campusId: string) =>
        (byCampus.get(campusId) ?? []).includes(userId);
      await notify(
        supabase,
        owing.flatMap(({ classId, runId, preview, sessionIds }) => {
          const unscheduledLine =
            preview.unscheduled.count === 0
              ? ''
              : `${sessionIds.length > 0 ? `取消 ${sessionIds.length} 堂，` : ''}另外 ${preview.unscheduled.count} 堂還沒排、也不上了。`;
          const recipients = new Set(
            preview.paidAfter.flatMap((p) => byCampus.get(p.campusId) ?? []),
          );
          return [...recipients].map((recipient) => {
            const paid = preview.paidAfter.filter((p) => sees(recipient, p.campusId));
            // 人數用報名算（同名的兩位學生要算兩位，跟畫面的 paidAfterCount 一致）；名字照列
            const payerCount = new Set(paid.map((p) => p.enrollmentId)).size;
            const payers = [...new Set(paid.map((p) => p.name))];
            return {
              orgId,
              userId: recipient,
              role: 'admin' as const,
              kind: 'class_ended' as const,
              dedupeKey: classEndedKey(runId),
              title: `${preview.className} ${md(preview.endDate)} 結束，還有 ${payerCount} 位的錢要處理`,
              body: `${payers.join('、')}已繳結束日之後的學費、餐費或還有剩堂，不會自動退，請決定退費或轉班。${
                paid.some((p) => p.label.endsWith(ELSEWHERE_NOTE))
                  ? '有餐費那幾天別校還有課，先確認要不要留。'
                  : ''
              }${unscheduledLine}`,
              url: classSettleUrl(classId),
            };
          });
        }),
      );
    })().catch((err: unknown) =>
      console.error(
        '[notify] 班級結束通知財務失敗（班級已結束）:',
        err instanceof Error ? err.message : err,
      ),
    );
    const wu = waitUntilFrom(c);
    if (wu) wu(job);
    else await job;
  }

  logAuditMany(
    supabase,
    { orgId, userId: c.get('userId'), resourceType: 'class', action: 'end_class' },
    classes.map(
      ({ classId, preview, sessionIds: cancelled, cancelledMeals, trialMealsCancelled }) => ({
        resourceId: classId,
        resourceName: preview.className,
        details: {
          endDate: preview.endDate,
          fromDate: preview.fromDate,
          deactivate,
          cancelledSessions: cancelled.length,
          unscheduledSessions: preview.unscheduled.count,
          endedEnrollments: preview.ending.length,
          cancelledMeals: [...cancelledMeals.values()].reduce(
            (n, dates) => n + dates.length,
            trialMealsCancelled,
          ),
          paidAfter: preview.paidAfter.length,
          batchId,
        },
      }),
    ),
    waitUntilFrom(c),
  );
}

/**
 * 班恢復、延長之後（交易外）的通知（#3469）。家長收過「上到 1/15 為止，之後不再上課」，所以有排回任何一堂就一定發
 * 「繼續上到 2/28」，真的停過課的再加寫哪天恢復；只有補建的不寫恢復（家長沒看過那些課）。學生本人也發。只延日期看 `notifyParents`。
 * 有補課名單的課另外發給名單上的人（含這次沒勾回來的）；勾到、不在名單上的不會收到那堂。
 */
export async function announceClassReopen(
  c: Context<AppEnv>,
  classId: string,
  { preview, batchId, students, sessions }: ClassReopened,
  notifyParents: boolean,
): Promise<void> {
  const supabase = c.get('supabase');
  const orgId = c.get('orgId');
  const failed = (err: unknown) =>
    console.error(
      '[notify] 班級恢復通知失敗（班級已恢復）:',
      err instanceof Error ? err.message : err,
    );
  const row = (s: { readonly sessionId: string }) => ({
    session_id: s.sessionId,
    change_type: 'uncancel' as const,
    batch_id: batchId,
  });
  const open = sessions.filter((s) => s.attendees === null);

  // 老師、管理員照恢復上課發；家長那則下面自己寫，這裡不發給家長
  if (open.length > 0) {
    await queueScheduleChangeNotice(c, open.map(row), { recipients: new Set() }).catch(failed);
  }
  // ponytail: 有名單的補課一堂一則；一次恢復很多堂補課時再併
  for (const s of sessions.filter((x) => x.attendees !== null)) {
    const listed = new Set(
      preview.students.filter((p) => s.attendees!.includes(p.studentId)).map((p) => p.enrollmentId),
    );
    await queueScheduleChangeNotice(c, [row(s)], { recipients: listed }).catch(failed);
  }

  if (sessions.length === 0 && !notifyParents) return;
  // 逐日列要列得完整：混了補建的、有沒排回的、或太多堂，就只寫從哪天起，不寫堂數（反方席：會寫少）
  const days = open.map((s) => s.date).sort();
  const complete =
    days.length <= 5 &&
    open.every((s) => !s.unscheduled) &&
    preview.sessions.length === sessions.length;
  const back = open.every((s) => s.unscheduled)
    ? ''
    : complete
      ? `，${days.map(md).join('、')} 恢復上課`
      : `，${md(days[0]!)} 起恢復上課，哪幾天請看課表`;
  const goesOn = preview.endDate
    ? `${preview.className}繼續上到 ${md(preview.endDate)}`
    : `${preview.className}繼續上課`;
  const job = notifyClassEndOnly(supabase, {
    orgId,
    actorUserId: c.get('userId'),
    batchId,
    classId,
    title: goesOn,
    ended: {
      studentIds: students.map((s) => s.studentId),
      reopened: true,
      sentence: `${goesOn}${back}`,
    },
    cancelledMeals: new Map(),
  })
    // 上面那次沒發給家長，課務異動記成通知 0 位；這裡補上真的通知幾位
    .then(async (count) => {
      const { error } = await supabase
        .from('schedule_changes')
        .update({ notified_count: count })
        .eq('org_id', orgId)
        .eq('batch_id', batchId)
        .eq('notified_count', 0);
      if (error) throw new Error(error.message);
    })
    .catch(failed);
  const wu = waitUntilFrom(c);
  if (wu) wu(job);
  else await job;
}

export const BatchClassEndSchema = z
  .object({
    /** 台北今天＝這幾班的結束日（早就結束的班除外，看各班的 endDate） */
    endDate: z.string(),
    classes: z.array(
      z.object({
        classId: z.string(),
        className: z.string(),
        campusName: z.string(),
        /** 班早就結束了就是原結束日，不往後改 */
        endDate: z.string(),
        sessionCount: z.number(),
        /** 還沒排、也不上了的課；結束日以前漏排的日子 */
        unscheduledCount: z.number(),
        missedDates: ClassEndPreviewSchema.shape.missedDates,
        endingCount: z.number(),
        /** 只列、不動：試聽、還沒處理的申請（只有筆數） */
        trials: ClassEndPreviewSchema.shape.trials,
        requestCount: ClassEndPreviewSchema.shape.requestCount,
        paidAfter: ClassEndPreviewSchema.shape.paidAfter,
        paidAfterCount: ClassEndPreviewSchema.shape.paidAfterCount,
      }),
    ),
    /** 整批合計、一位一列：一份餐可能同時跟兩班有關，不分班列 */
    meals: z.array(z.object({ studentId: z.string(), name: z.string(), count: z.number() })),
    /** 整批的今天的餐、別校還有課的餐：送出時帶 `cancelMealIds` 才取消 */
    todayMeals: ClassEndPreviewSchema.shape.todayMeals,
    elsewhereMeals: ClassEndPreviewSchema.shape.elsewhereMeals,
    trialMeals: ClassEndPreviewSchema.shape.trialMeals,
  })
  .openapi('BatchClassEnd');

export const batchClassEndPublic = (
  endDate: string,
  classes: readonly ClassEndDone[],
  permissions: readonly string[],
) => {
  const meals = new Map<string, { studentId: string; name: string; count: number }>();
  for (const m of classes.flatMap((x) => x.preview.meals)) {
    const seen = meals.get(m.studentId);
    if (seen) seen.count += m.count;
    else meals.set(m.studentId, { studentId: m.studentId, name: m.name, count: m.count });
  }
  return {
    endDate,
    classes: classes.map(({ classId, preview: p }) => ({
      classId,
      className: p.className,
      campusName: p.campusName,
      endDate: p.endDate,
      sessionCount: p.sessions.count,
      unscheduledCount: p.unscheduled.count,
      missedDates: [...p.missedDates],
      endingCount: p.ending.length,
      trials: p.trials.map((t) => ({ ...t, dates: [...t.dates] })),
      requestCount: p.requests.length,
      ...paidAfterPublic(p, permissions),
    })),
    meals: [...meals.values()],
    // 一份餐只在一班處理（`ClassEndInput.batch`），不會重複
    todayMeals: classes.flatMap((x) => x.preview.todayMeals),
    elsewhereMeals: classes
      .flatMap((x) => x.preview.elsewhereMeals)
      .map((m) => ({ ...m, campusNames: [...m.campusNames] })),
    trialMeals: classes
      .flatMap((x) => x.preview.trialMeals)
      .map((m) => ({ ...m, campusNames: [...m.campusNames] })),
  };
};

/** 剩堂不受這次取消影響，出了交易再算（單班、批次、停用課程同一支） */
export const withPacks = (
  pool: Pool,
  input: { readonly orgId: string; readonly today: string },
  classes: readonly ClassEndDone[],
  { preview }: { readonly preview: boolean },
): Promise<ClassEndDone[]> =>
  Promise.all(
    classes.map(async (x) => ({
      ...x,
      preview: await (preview ? withPackRemaining : packsAfterCommit)(
        pool,
        { ...input, classId: x.classId },
        x.preview,
      ),
    })),
  );
