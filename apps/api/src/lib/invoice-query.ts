import { deriveInvoiceStatus, invoiceTotals } from './invoice-status';

/**
 * 帳單的 select 字串與 row→回應的映射 —— **唯一定義**，`routes/invoices.ts`（admin）
 * 與 `routes/parent/billing.ts`（家長）共用，形狀照 `lib/session-summary.ts` 的先例
 * （檔頭原話：查詢條件可以不一樣，形狀不行，兩邊各長一份的話加欄位時總有一邊被忘記）。
 *
 * 家長端不是直接回這裡的形狀 —— 它再包一層 allowlist 砍掉 `note` / `recordedBy` /
 * `proofPath`（見 kb/wiki/architecture/parent-read-endpoints.md），但撈資料與推導
 * 狀態的邏輯是同一份。
 */
export const INVOICE_SELECT =
  'id, org_id, campus_id, campuses(name), invoice_no, student_id, issued_at, due_date, note, created_by, created_at, updated_at,' +
  ' voided_at, voided_by, void_reason,' +
  ' students(name, grade),' +
  ' invoice_items(id, type, enrollment_id, amount, billing_period_id, period_month, note, created_at, waiver_role, original_period_label, moved_opens_on, enrollments(status, classes(name)), billing_periods(name)),' +
  ' payment_records(id, kind, amount, method, paid_at, proof_path, receipt_no, note, recorded_by, created_at)';

type ItemType = 'tuition' | 'meal' | 'session_pack' | 'misc' | 'adjustment' | 'trial';
type EnrollmentStatus = 'pending_payment' | 'active' | 'suspended' | 'withdrawal' | 'void';
type PaymentKind = 'payment' | 'refund';
type PaymentMethod = 'cash' | 'transfer' | 'class_transfer';

/** postgrest 的 numeric 回來是字串，加總前一定要 Number() */
function num(value: unknown): number {
  return Number(value ?? 0);
}

export function toInvoiceResponse(row: Record<string, unknown>) {
  const rawItems = (row['invoice_items'] as Record<string, unknown>[] | null) ?? [];
  const rawPayments = (row['payment_records'] as Record<string, unknown>[] | null) ?? [];

  const items = rawItems.map((item) => ({
    id: item['id'] as string,
    type: item['type'] as ItemType,
    enrollmentId: (item['enrollment_id'] as string | null) ?? null,
    amount: num(item['amount']),
    billingPeriodId: (item['billing_period_id'] as string | null) ?? null,
    periodMonth: (item['period_month'] as string | null) ?? null,
    note: (item['note'] as string | null) ?? null,
    // 明細的班名（#2924 A16）：同一張兩班學費「學費 4,800 · 2026-11-01」一模一樣，靠班名分；沒報名的 null
    className:
      (item['enrollments'] as { classes?: { name?: string } | null } | null)?.classes?.name ?? null,
    /** 明細所屬報名的狀態：收款框靠它寫「收到第一筆，哪幾班可以開始上課」（#3295） */
    enrollmentStatus: (item['enrollments'] as { status?: EnrollmentStatus } | null)?.status ?? null,
    // 期繳明細的期名（12-11 帳單詳情重排）：說明欄寫期名，不寫期間 id；月繳、餐費等 null
    billingPeriodName: (item['billing_periods'] as { name?: string } | null)?.name ?? null,
    /** 班延期改過期的學費（#3529）：原本哪期、班哪天開課 */
    movedFrom: item['original_period_label']
      ? {
          label: item['original_period_label'] as string,
          opensOn: item['moved_opens_on'] as string,
        }
      : null,
    // 少收、補收寫的明細（#3434）：作廢重開時照抄、不能改金額，所以重開視窗只列不給改
    waiverRole: (item['waiver_role'] as 'waive' | 'recharge' | null) ?? null,
  }));

  const payments = rawPayments.map((payment) => ({
    id: payment['id'] as string,
    kind: payment['kind'] as PaymentKind,
    amount: num(payment['amount']),
    method: payment['method'] as PaymentMethod,
    paidAt: payment['paid_at'] as string,
    proofPath: (payment['proof_path'] as string | null) ?? null,
    receiptNo: (payment['receipt_no'] as number | null) ?? null,
    note: (payment['note'] as string | null) ?? null,
    recordedBy: (payment['recorded_by'] as string | null) ?? null,
  }));

  const { total, net } = invoiceTotals(items, payments);
  const student = row['students'] as { name?: string; grade?: string | null } | null;
  const voidedAt = (row['voided_at'] as string | null) ?? null;

  return {
    id: row['id'] as string,
    /** INV-YYMM-NNN（#1459）。null 只會是回填前的舊單 */
    invoiceNo: (row['invoice_no'] as string | null) ?? null,
    orgId: row['org_id'] as string,
    /** 這張帳單屬於哪間分校（一張只屬於一間，#3298） */
    campusId: row['campus_id'] as string,
    campusName: (row['campuses'] as { name?: string } | null)?.name ?? null,
    studentId: row['student_id'] as string,
    studentName: student?.name ?? null,
    /** 帳單列表的年級欄（#1314 帳單視覺對齊 (a)） */
    studentGrade: student?.grade ?? null,
    issuedAt: row['issued_at'] as string,
    dueDate: (row['due_date'] as string | null) ?? null,
    note: (row['note'] as string | null) ?? null,
    status: deriveInvoiceStatus(items, payments, voidedAt !== null),
    total,
    netPaid: net,
    // #898。家長端不帶 voidReason（跟 note 一樣是行政內部）
    voidedAt,
    voidedBy: (row['voided_by'] as string | null) ?? null,
    voidReason: (row['void_reason'] as string | null) ?? null,
    items,
    payments,
    createdAt: row['created_at'] as string,
    updatedAt: row['updated_at'] as string,
  };
}

export type InvoiceResponse = ReturnType<typeof toInvoiceResponse>;
