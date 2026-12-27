import type { SupabaseClient } from '@supabase/supabase-js';

import { adminsForCampuses, notify } from './notify';

/**
 * 各事件的站內通知（#1693）。每支都**不丟例外**：業務寫入已經成功了，通知是附帶的 ——
 * 查收件人或寫入失敗只記 `[notify]` log。呼叫端用 `waitUntil` 背景跑，不拖慢回應。
 */

/**
 * 公開表單送進來的報名／試聽申請 → 通知申請所指班級或課程所在分校的管理員，
 * **而且要有 `manage_students`**：申請頁（`/admin/applications`）連讀都要這個權限（計畫席 10-16 再裁）。
 * 家長在 App 裡送的申請（#1731）也走這支：`source: 'parent'`，由 `childDb.notifyRequests` 呼叫。
 */
export async function notifyNewApplication(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly applicationId: string;
    /**
     * 申請從哪裡來：公開表單（預設）去重鍵 `application:<id>`；家長 App `parent_request:<kind>:<id>`，
     * 兩種申請是不同的表，id 空間分開（#1731）
     */
    readonly source?: 'public' | 'parent';
    /** 同一次送出的申請筆數：家長端試聽一次多門課是多筆申請，合成一則（計畫席 10-19 Q7 (b)） */
    readonly requestCount?: number;
    readonly kind: 'enrollment' | 'trial';
    readonly studentName: string;
    readonly classIds?: readonly string[];
    readonly courseIds?: readonly string[];
  },
): Promise<void> {
  try {
    const campusIds = new Set<string>();
    // 報名指到班、試聽指到課程；分校取它們自己的（跨分校就是聯集，同管理端的可見判準）
    if (input.classIds?.length) {
      const { data, error } = await supabase
        .from('classes')
        .select('campus_id')
        .eq('org_id', input.orgId)
        .in('id', input.classIds);
      if (error) throw new Error(error.message);
      for (const r of (data ?? []) as Array<{ campus_id: string }>) campusIds.add(r.campus_id);
    }
    if (input.courseIds?.length) {
      const { data, error } = await supabase
        .from('courses')
        .select('campus_id')
        .eq('org_id', input.orgId)
        .in('id', input.courseIds);
      if (error) throw new Error(error.message);
      for (const r of (data ?? []) as Array<{ campus_id: string }>) campusIds.add(r.campus_id);
    }
    if (campusIds.size === 0) return;

    const admins = await adminsForCampuses(supabase, input.orgId, [...campusIds], {
      permission: 'manage_students',
    });
    const label = input.kind === 'enrollment' ? '報名' : '試聽';
    await notify(
      supabase,
      admins.map((userId) => ({
        orgId: input.orgId,
        userId,
        role: 'admin' as const,
        kind: 'application_received' as const,
        dedupeKey:
          input.source === 'parent'
            ? `parent_request:${input.kind}:${input.applicationId}`
            : `application:${input.applicationId}`,
        title: `新的${label}申請`,
        body:
          (input.requestCount ?? 1) > 1
            ? `${input.studentName} 送出 ${input.requestCount} 門${label}申請`
            : `${input.studentName} 送出${label}申請`,
        url: '/admin/applications',
      })),
    );
  } catch (err) {
    console.error('[notify] 申請通知失敗（申請已寫入）:', err instanceof Error ? err.message : err);
  }
}

/**
 * 家長送出續課異動申請（#1122）→ 通知那門課的班所在分校、有 `manage_students` 的管理員（gate Q6 (a)：
 * 處理入口在申請頁，同 `application_received` 的門檻）。不丟例外。
 */
export async function notifyRenewalRequest(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly requestId: string;
    readonly studentName: string;
    readonly campusId: string;
    readonly className: string;
  },
): Promise<void> {
  try {
    const admins = await adminsForCampuses(supabase, input.orgId, [input.campusId], {
      permission: 'manage_students',
    });
    await notify(
      supabase,
      admins.map((userId) => ({
        orgId: input.orgId,
        userId,
        role: 'admin' as const,
        kind: 'renewal_request_received' as const,
        dedupeKey: `renewal_request:${input.requestId}`,
        title: '新的續課異動申請',
        body: `${input.studentName} 申請異動 ${input.className}，下期自動開單已暫停`,
        url: '/admin/applications',
      })),
    );
  } catch (err) {
    console.error(
      '[notify] 續課異動通知失敗（申請已寫入）:',
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * 這個學生在本 org 的家長帳號：`parent_student_relations` 指到學生、`parents` 在本 org、`status = 'active'`
 * （家長一定有帳號，`user_id` NOT NULL）。關聯表沒有 org 欄，org 由 `parents.org_id` 把關（c1）。查詢失敗丟例外。
 */
async function activeParentUserIds(
  supabase: SupabaseClient,
  orgId: string,
  studentId: string,
): Promise<string[]> {
  const { data: links, error: linkError } = await supabase
    .from('parent_student_relations')
    .select('parent_id')
    .eq('student_id', studentId);
  if (linkError) throw new Error(linkError.message);
  const parentIds = [...new Set((links ?? []).map((r) => (r as { parent_id: string }).parent_id))];
  if (parentIds.length === 0) return [];

  const { data: parents, error: parentError } = await supabase
    .from('parents')
    .select('user_id')
    .eq('org_id', orgId)
    .eq('status', 'active')
    .in('id', parentIds);
  if (parentError) throw new Error(parentError.message);
  return [...new Set(((parents ?? []) as Array<{ user_id: string }>).map((p) => p.user_id))];
}

/**
 * 報名申請核准（#1726，使用者 10-21 裁 Q1 (b)：站內＋推播）→ **這個學生在本 org 的家長**每人一則。
 *
 * - 收件人見 `activeParentUserIds`。
 * - 寫成 `role: 'parent'`、`push_status` 用欄位預設（pending）—— 推播由排程（`lib/push-run.ts`）送，
 *   沒訂閱或這類偏好關掉在那裡 skip；通知中心照樣看得到（#1626）。所以這裡不走 `notify()`（那支寫死教職員不推播）。
 * - 去重鍵 `enrollment_approved:<申請 id>`：一筆申請只會核准一次，重送不重複。
 * - **不丟例外**：核准已經成功了，通知是附帶的。
 */
export async function notifyEnrollmentApproved(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly requestId: string;
    readonly studentId: string;
    readonly studentName: string;
    readonly className: string;
    readonly amount: number;
    readonly dueDate: string;
  },
): Promise<void> {
  try {
    const userIds = await activeParentUserIds(supabase, input.orgId, input.studentId);
    if (userIds.length === 0) return;

    const [, m, d] = input.dueDate.split('-');
    const { error } = await supabase.from('notifications').upsert(
      userIds.map((userId) => ({
        org_id: input.orgId,
        user_id: userId,
        role: 'parent',
        kind: 'enrollment_approved',
        dedupe_key: `enrollment_approved:${input.requestId}`,
        payload: {
          title: '報名已核准',
          // 0 元單（免收）沒有要繳的錢，不叫家長繳 0 元
          body:
            input.amount === 0
              ? `${input.studentName} 報名 ${input.className} 已核准，這期不用繳費，可以開始上課`
              : `${input.studentName} 報名 ${input.className} 已核准，請在 ${Number(m)}/${Number(d)} 前繳 ${input.amount.toLocaleString('zh-TW')} 元`,
          url: `/parent/enrollment?child=${input.studentId}#records`,
        },
      })),
      { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true },
    );
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error('[notify] 核准通知失敗（核准已成功）:', err instanceof Error ? err.message : err);
  }
}

/**
 * 報名申請完成（#1778，使用者 10-21 裁 Q5 (b)：站內＋推播）→ 這個學生在本 org 的家長每人一則。
 * 帳單繳清、或行政手動把報名轉正式（拆單 2），申請轉 `completed` 時發；直接報名沒有申請，不發。
 * 寫法同 `notifyEnrollmentApproved`（家長、推播走排程、去重鍵 `enrollment_completed:<申請 id>`、不丟例外）。
 */
export async function notifyEnrollmentCompleted(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly requestId: string;
    readonly studentId: string;
    readonly studentName: string;
    readonly className: string;
  },
): Promise<void> {
  try {
    const userIds = await activeParentUserIds(supabase, input.orgId, input.studentId);
    if (userIds.length === 0) return;

    const { error } = await supabase.from('notifications').upsert(
      userIds.map((userId) => ({
        org_id: input.orgId,
        user_id: userId,
        role: 'parent',
        kind: 'enrollment_completed',
        dedupe_key: `enrollment_completed:${input.requestId}`,
        payload: {
          title: '報名已完成',
          body: `${input.studentName} 報名 ${input.className} 已完成`,
          url: `/parent/enrollment?child=${input.studentId}#records`,
        },
      })),
      { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true },
    );
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error('[notify] 完成通知失敗（收款已記）:', err instanceof Error ? err.message : err);
  }
}

/** 繳費通知寫給家長（R25，#3352）：同報名核准，role parent、推播走排程（PUSH_MATRIX 可關）、不丟例外 */
async function notifyStudentParents(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly studentId: string;
    readonly kind: 'payment_confirmed' | 'payment_dismissed' | 'refund_recorded' | 'refund_revoked';
    readonly dedupeKey: string;
    readonly title: string;
    readonly body: string;
  },
): Promise<void> {
  try {
    const userIds = await activeParentUserIds(supabase, input.orgId, input.studentId);
    if (userIds.length === 0) return;
    const { error } = await supabase.from('notifications').upsert(
      userIds.map((userId) => ({
        org_id: input.orgId,
        user_id: userId,
        role: 'parent',
        kind: input.kind,
        dedupe_key: input.dedupeKey,
        payload: {
          title: input.title,
          body: input.body,
          url: `/parent/payments?child=${input.studentId}`,
        },
      })),
      { onConflict: 'user_id,dedupe_key', ignoreDuplicates: true },
    );
    if (error) throw new Error(error.message);
  } catch (err) {
    console.error('[notify] 繳費通知失敗（寫入已成功）:', err instanceof Error ? err.message : err);
  }
}

const yuan = (n: number) => `${n.toLocaleString('zh-TW')} 元`;

/**
 * R25 ①（擁有者 12-25，#3352）：家長按「我已轉帳」→ 這張帳單所在分校有 `manage_finance` 的管理員
 * （含不限分校的總管理者，收件人以 user_roles 為準）。分校＝有班的明細落在哪幾校；只有餐費等沒班的明細時，
 * 用學生報名的分校 —— 跟受限管理員看得到這張帳單的判準同一條（`invoice-campus-scope.ts`）。
 * 教職員只進通知中心（`notify()`）。去重 `payment_reported:<回報 id>`。
 */
export async function notifyPaymentReported(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly invoiceId: string;
    readonly reportId: string;
    readonly studentId: string;
    readonly studentName: string;
    readonly amount: number | null;
    readonly last5: string | null;
  },
): Promise<void> {
  try {
    const campusOf = (rows: unknown[] | null) =>
      ((rows ?? []) as Array<{ enrollments: { classes: { campus_id: string } | null } | null }>)
        .map((r) => r.enrollments?.classes?.campus_id)
        .filter((id): id is string => !!id);
    const items = await supabase
      .from('invoice_items')
      .select('enrollments(classes(campus_id))')
      .eq('invoice_id', input.invoiceId);
    if (items.error) throw new Error(items.error.message);
    let campusIds = campusOf(items.data);
    if (campusIds.length === 0) {
      const own = await supabase
        .from('enrollments')
        .select('classes(campus_id)')
        .eq('org_id', input.orgId)
        .eq('student_id', input.studentId);
      if (own.error) throw new Error(own.error.message);
      campusIds = campusOf((own.data ?? []).map((e) => ({ enrollments: e })));
    }
    if (campusIds.length === 0) return;

    const admins = await adminsForCampuses(supabase, input.orgId, [...new Set(campusIds)], {
      permission: 'manage_finance',
    });
    const parts = [
      `${input.studentName} 的家長回報已轉帳${input.amount === null ? '' : ` ${yuan(input.amount)}`}`,
      ...(input.last5 ? [`末五碼 ${input.last5}`] : []),
    ];
    await notify(
      supabase,
      admins.map((userId) => ({
        orgId: input.orgId,
        userId,
        role: 'admin' as const,
        kind: 'payment_reported' as const,
        dedupeKey: `payment_reported:${input.reportId}`,
        title: '家長回報已轉帳',
        body: parts.join(' · '),
        url: `/admin/payments?invoice=${input.invoiceId}`,
      })),
    );
  } catch (err) {
    console.error(
      '[notify] 轉帳回報通知失敗（回報已寫）:',
      err instanceof Error ? err.message : err,
    );
  }
}

/** R25 ②：回報被確認（帶入收款，或收到繳清自動結掉）→ 家長：實收多少；沒繳清寫還差多少。去重 `payment_confirmed:<回報 id>` */
export function notifyPaymentConfirmed(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly reportId: string;
    readonly studentId: string;
    readonly studentName: string;
    readonly amount: number;
    readonly outstanding: number;
  },
): Promise<void> {
  return notifyStudentParents(supabase, {
    orgId: input.orgId,
    studentId: input.studentId,
    kind: 'payment_confirmed',
    dedupeKey: `payment_confirmed:${input.reportId}`,
    title: '已收到繳費',
    body:
      `已收到 ${input.studentName} 的 ${yuan(input.amount)}，` +
      (input.outstanding > 0 ? `這張還差 ${yuan(input.outstanding)}` : '這張已繳清'),
  });
}

/** R25 ③：櫃檯標「沒收到」→ 家長再回報一次。日期是回報那天（台北）。去重 `payment_dismissed:<回報 id>` */
export function notifyPaymentDismissed(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly reportId: string;
    readonly studentId: string;
    readonly studentName: string;
    readonly amount: number | null;
    readonly reportedAt: string;
  },
): Promise<void> {
  // 台北日期：+8 小時後取 UTC 的月日
  const taipei = new Date(new Date(input.reportedAt).getTime() + 8 * 3600_000);
  const day = `${taipei.getUTCMonth() + 1}/${taipei.getUTCDate()}`;
  const what = input.amount === null ? '' : ` ${yuan(input.amount)}`;
  return notifyStudentParents(supabase, {
    orgId: input.orgId,
    studentId: input.studentId,
    kind: 'payment_dismissed',
    dedupeKey: `payment_dismissed:${input.reportId}`,
    title: '櫃檯沒有對到轉帳',
    body: `櫃檯沒有對到 ${input.studentName} ${day} 回報的${what}轉帳，確認後可以再回報一次`,
  });
}

/**
 * 退到錢（擁有者 12-27，#3519 改 R25）：不寫金額，請家長點開看。收錯了全退、帳單又沒繳清的加一句。
 * 只有少收（沒退到錢）不發，由呼叫端擋。去重 `refund_recorded:<退費動作 id>`。
 */
export function notifyRefundRecorded(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly actionId: string;
    readonly studentId: string;
    readonly studentName: string;
    readonly unpaid: boolean;
  },
): Promise<void> {
  return notifyStudentParents(supabase, {
    orgId: input.orgId,
    studentId: input.studentId,
    kind: 'refund_recorded',
    dedupeKey: `refund_recorded:${input.actionId}`,
    title: '有一筆退費',
    body:
      `${input.studentName}有一筆退費，請點開看金額；沒收到或金額不對，請聯絡分校。` +
      (input.unpaid ? '這張帳單還沒繳清。' : ''),
  });
}

/**
 * 撤回或補收後帳單又要繳（#3519 定案）：退過錢的寫「退費已撤回」（記退費那天，台北）；沒退過錢的
 * （只有少收的撤回、補收）寫「帳單有更正」，不提退費。都不寫金額、都寫孩子名字。
 * 去重 `refund_revoked:<退費動作 id>`（撤回）／`refund_revoked:<補收明細 id>`（補收）。
 */
export function notifyBillOwedAgain(
  supabase: SupabaseClient,
  input: {
    readonly orgId: string;
    readonly dedupeId: string;
    readonly studentId: string;
    readonly studentName: string;
    /** 有值＝退過錢的撤回，帶記退費那天 M/D */
    readonly refundedOn: string | null;
  },
): Promise<void> {
  const tail = '這張帳單還有錢要繳，請看帳單或聯絡分校。';
  return notifyStudentParents(supabase, {
    orgId: input.orgId,
    studentId: input.studentId,
    kind: 'refund_revoked',
    dedupeKey: `refund_revoked:${input.dedupeId}`,
    title: input.refundedOn ? '退費已撤回' : '帳單有更正',
    body: input.refundedOn
      ? `${input.studentName} ${input.refundedOn} 的退費已撤回，${tail}`
      : `${input.studentName}有一張帳單更正了，還有錢要繳，請看帳單或聯絡分校。`,
  });
}
