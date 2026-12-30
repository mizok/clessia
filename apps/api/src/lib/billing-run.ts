/**
 * 每月／每期帳務作業的**規劃**部分 —— 純函式，不碰 DB。
 *
 * ⚠️ **冪等有兩種機制，不能互換。** 這是這支最容易被後人搞混的地方，搞混的後果是
 * 重複收費：
 *
 * | 收費項 | 冪等靠什麼 | 為什麼 |
 * | --- | --- | --- |
 * | **餐費** | 在**來源列**上蓋章（`meal_records.invoice_item_id`） | 來源會被事後修改 —— 「收不收費」是行政可翻的人工開關（meal-rules 規則 3）。不蓋章的話結算後有人翻開關，下次 run 的加總就變了，而沒有人查得出來差在哪 |
 * | **學費** | 查**衍生列**（`invoice_items` 有沒有這個報名 × 這個週期） | 學費沒有「一列來源」，來源是報名 × 週期。這就是 grilling 說的「防重複開帳靠週期雙欄」 |
 *
 * 蓋章式的附帶好處是 meal-rules 明講的：**遲補的舊餐記錄下次自動撈進、不會重複收**。
 */

import { billedSessionsOf, billedTotalOf, type BillableCounts } from './period-sessions';
import {
  notOpenYet,
  prorate,
  sessionsFee,
  type ClassDays,
  type DateRange,
  type ProrationBasis,
} from './proration';
import type { SuspendedCount, Uncounted } from './suspension-misses';

export interface TuitionCandidate {
  enrollmentId: string;
  studentId: string;
  /** 班所在分校 */
  campusId: string;
  /** `agreed_amount` 優先，沒有才用價目表的定價 */
  fullAmount: number;
  /**
   * 談定金額**明確是 0**（`agreed_amount = 0`，不是 null）＝免收生：照樣開 0 元明細，帳本看得到他在上
   * （報名一律開單，擁有者 12-07）。值是寫在明細上的原因（`adjustment_note`）；不是免收生給 `null`
   */
  waivedNote: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  /** 這期的堂的分母、分子（`lib/period-sessions.ts`）。按天的機構也給：金額不看它，但要記在明細上（#3501） */
  sessions: BillableCounts | null;
  /** 停權過的報名才給（`countSuspended`，#3455）：停權沒來的堂不收，整期都停就不開 */
  suspended?: SuspendedCount;
  /** 班級結束日（`classes.end_date`，null＝沒設）。整期都在它之後就不開（R26） */
  classEndDate: string | null;
  /** 班的起訖，按天折算用（`lib/class-days.ts`） */
  classDays: ClassDays | null;
}

/**
 * 班級在這期當中結束（R26）：照原價開，預覽提醒行政「只上幾堂」，由行政決定要不要少收。
 * 結束日＝這期最後一天不算（那是上滿整期）。
 */
export function classEndsWithin(classEndDate: string | null, period: DateRange): boolean {
  return classEndDate !== null && classEndDate >= period.start && classEndDate < period.end;
}

export interface PlannedTuitionItem {
  enrollmentId: string;
  studentId: string;
  /** 班所在分校：一張帳單只屬於一間（#3298） */
  campusId: string;
  amount: number;
  note: string | null;
  /** 因為停權真的扣掉的堂；沒扣是 null */
  suspendedSessionIds: readonly string[] | null;
  /** 這位要上幾堂，記在明細上（#3501） */
  billedSessions: number | null;
  /** 開帳當時這期整班幾堂（`billedSessions` 的分母，課表更正算比例用，#3481） */
  billedTotalSessions: number | null;
  /**
   * 金額受還沒排的課影響（預覽提醒用，#3501）：這班這期幾堂、其中幾堂照固定課表數；
   * `count` null＝照天數算：`total` null 是後面沒有固定課表，0 是這期一堂都沒有。全額的（沒有折算）不受影響，不給
   */
  unscheduled?: { readonly total: number | null; readonly count: number | null };
}

/**
 * 這一輪要開哪些學費明細。
 *
 * `alreadyBilledEnrollmentIds` 是「這個週期已經開過帳的報名」—— 查 `invoice_items`
 * 得到的，就是學費那條冪等機制。
 */
export function planTuitionItems(
  candidates: TuitionCandidate[],
  alreadyBilledEnrollmentIds: Set<string>,
  period: DateRange,
  basis: ProrationBasis = 'days',
): PlannedTuitionItem[] {
  const planned: PlannedTuitionItem[] = [];

  for (const candidate of candidates) {
    if (alreadyBilledEnrollmentIds.has(candidate.enrollmentId)) continue;
    // R26（擁有者 12-25）：整個月（期繳是整期）都在班級結束日之後 → 不開，免收生也一樣。
    // 報名本身可能還是 active（班結束了沒人去退），只看報名的話會一直開下去
    if (candidate.classEndDate !== null && candidate.classEndDate < period.start) continue;
    // 開課前先收的新生（#3529）：第一張已經開在開課那期，之前的期都不開，免收生也一樣
    if (notOpenYet(candidate.classDays, period)) continue;
    const { payable = 0, misses = [], uncounted = null } = candidate.suspended ?? {};
    const missed = misses.length;
    if (uncounted === 'whole' || (missed > 0 && missed >= payable)) continue;
    if (candidate.waivedNote !== null) {
      // 這期完全沒讀（同 prorate 的 from > to）就不開
      const from = candidate.effectiveFrom > period.start ? candidate.effectiveFrom : period.start;
      const to =
        candidate.effectiveTo && candidate.effectiveTo < period.end
          ? candidate.effectiveTo
          : period.end;
      if (from > to) continue;
      planned.push({
        enrollmentId: candidate.enrollmentId,
        studentId: candidate.studentId,
        campusId: candidate.campusId,
        amount: 0,
        note: candidate.waivedNote,
        suspendedSessionIds: null,
        billedSessions: billedSessionsOf(candidate.sessions),
        billedTotalSessions: billedTotalOf(candidate.sessions),
      });
      continue;
    }
    // 沒設價目表也沒談定金額（agreed_amount null、方案 0 元或沒方案）—— 那不是免收生，
    // 開一列 0 元只會讓帳單多一行看不懂的東西
    if (candidate.fullAmount <= 0) continue;

    const prorated = prorate(
      basis,
      candidate.fullAmount,
      period,
      { from: candidate.effectiveFrom, to: candidate.effectiveTo },
      candidate.sessions,
      candidate.classDays,
    );
    const { amount, note } = missed > 0 ? withoutMissed(prorated, payable, missed) : prorated;
    const flagged = uncounted === null ? null : UNCOUNTED_NOTE[uncounted];

    if (amount <= 0) continue;

    planned.push({
      enrollmentId: candidate.enrollmentId,
      studentId: candidate.studentId,
      campusId: candidate.campusId,
      amount,
      note: flagged && note ? `${note}；${flagged}` : (flagged ?? note),
      suspendedSessionIds: idsOf(misses),
      billedSessions: billedSessionsOf(candidate.sessions),
      billedTotalSessions: billedTotalOf(candidate.sessions),
      unscheduled:
        basis === 'sessions' && note !== null ? unscheduledOf(candidate.sessions) : undefined,
    });
  }

  return planned;
}

/** 數不出停幾堂、先沒扣的：寫在明細上，之後打開帳單還看得到（計畫席 12-27） */
const UNCOUNTED_NOTE: Record<Uncounted, string> = {
  none_scheduled: '停權過，這期還沒排課，停權沒上的堂先沒扣',
  open_ended: '停權過，後面的課還沒排，停權沒上的堂先沒扣',
};

/** 原本這期要收的 ×（要上的堂 − 停權沒來的）÷ 要上的堂；按堂、按天、插班同一條（#3455 定案） */
function withoutMissed(
  full: { readonly amount: number; readonly note: string | null },
  payable: number,
  missed: number,
): { amount: number; note: string } {
  const amount = sessionsFee(full.amount, payable - missed, payable);
  const formula = `停權沒上的 ${missed} 堂不收：${full.amount.toLocaleString('en-US')} × ${payable - missed} ÷ ${payable} ＝ ${amount.toLocaleString('en-US')}`;
  return { amount, note: full.note ? `${full.note}；${formula}` : formula };
}

/** 還沒產生的課沒有 id，扣了也記不進去（#3501） */
function idsOf(misses: SuspendedCount['misses']): string[] | null {
  const ids = misses.flatMap((m) => m.sessionId ?? []);
  return ids.length > 0 ? ids : null;
}

function unscheduledOf(sessions: BillableCounts | null): PlannedTuitionItem['unscheduled'] {
  if (sessions?.openEnded) return { total: null, count: null };
  if (!sessions || sessions.total === 0) return { total: 0, count: null };
  return sessions.unscheduled ? { total: sessions.total, count: sessions.unscheduled } : undefined;
}

/** 一張要開的帳單：一位學生 × 一間分校（#3298，走查六 R24 B） */
export interface PlannedBill {
  readonly studentId: string;
  readonly campusId: string;
  readonly tuition: PlannedTuitionItem[];
  /** 這位學生在這間分校有待開餐費 */
  readonly withMeal: boolean;
}

/**
 * 學費與待開餐費 → 要開哪幾張帳單。跨校學生每校各一張；沒有任何明細的組合根本不在回傳裡，
 * 所以**不會開出空帳單**。
 */
export function planBills(
  tuition: readonly PlannedTuitionItem[],
  meals: ReadonlyArray<{ readonly studentId: string; readonly campusId: string }>,
): PlannedBill[] {
  const bills = new Map<string, { -readonly [K in keyof PlannedBill]: PlannedBill[K] }>();
  const billOf = ({ studentId, campusId }: { studentId: string; campusId: string }) => {
    const key = `${studentId}|${campusId}`;
    const bill = bills.get(key) ?? { studentId, campusId, tuition: [], withMeal: false };
    bills.set(key, bill);
    return bill;
  };
  for (const item of tuition) billOf(item).tuition.push(item);
  for (const meal of meals) billOf(meal).withMeal = true;
  return [...bills.values()];
}

export interface MealItemCheck {
  invoiceItemId: string;
  itemAmount: number;
  /** 蓋了這個 item 的餐記錄金額總和 */
  stampedTotal: number;
}

export interface MealItemAnomaly extends MealItemCheck {
  expectedAmount: number;
}

/**
 * 餐費 item 的金額對不對得上它蓋章的餐記錄。
 *
 * **這是三步式月結的安全網。** 月結是「開 0 元 item → 蓋章並 RETURNING 金額 →
 * 回填 item 金額」三步（supabase-js 走 HTTP，一次呼叫一個交易，做不到 meal-rules
 * 講的「同一 transaction」）。死在第 2 步之後、第 3 步之前，就會留下金額 0 但已蓋章
 * 的 item —— **少收，永遠不會重複收**（蓋章才是閘門），而且**查得到**。
 *
 * 「查得到」必須是系統性的：這個偵測是 run 回應的一部分，也有可重跑的修補端點，
 * 不是文件裡的一句「記得去查」。
 *
 * 兩個方向都算異常 —— item 多於蓋章總額通常代表有人手動改過金額。
 */
export interface EnrollmentBillingModeCheck {
  id: string;
  studentId: string;
  classId: string;
  /** `enrollments.billing_mode` —— **nullable 且無預設**（查 information_schema 確認） */
  billingMode: string | null;
}

/**
 * **active 但沒有計費模式的報名** —— 少收錢的那一半的「查得到」。
 *
 * 機制（2026-09-07 逐段開檔驗，issue #638）：
 *
 * | 段 | 事實 |
 * | --- | --- |
 * | 學生詳情頁「加入班級」 | `student-detail.page.ts:233` 只送 `classId`/`studentId`，**零計費欄位** |
 * | API | `enrollments.ts:631` — `billing_mode: body.billingMode ?? null` → **存 NULL** |
 * | 月結批次 | `billing-runs.ts` — `.eq('billing_mode', isMonthRun ? 'monthly' : 'period')`，**NULL 兩種都不匹配** |
 *
 * **所以那筆報名永遠不進任何 run，而且在此之前沒有任何掃描會發現它。**
 * 學生確實進了班，課表／點名／成績全部正常 —— **只有帳單那一側是空的**。
 *
 * 這一支的形狀刻意抄 `detectMealItemAnomalies`，理由寫在那支的檔頭：
 * **少收、永遠不會重複收，而且查得到** —— 這裡少的就是「查得到」那一半。
 *
 * ---
 *
 * ⚠️ **只抓「沒有計費模式」，不抓「還沒開帳」。**
 *
 * `enrollment-rules` 6.2：管理員「決定是否**立即**開帳」——
 * **不開帳是合法的暫時狀態**，而沒有計費模式是一筆永遠收不到錢的報名。
 *
 * 把前者也報成異常的代價不是雜訊：行政每建一筆正常的延後開帳報名都會看到警告，
 * **一週之內就會學會忽略它，那時候它連原本能提醒的事都提醒不了。**
 *
 * ℹ️ `session_pack` **不算異常** —— 它本來就永遠不進 run（買包時開帳），
 * 那是有模式的，只是那個模式不走批次。
 */
export function detectEnrollmentsWithoutBillingMode(
  rows: readonly EnrollmentBillingModeCheck[],
): EnrollmentBillingModeCheck[] {
  return rows.filter((row) => !row.billingMode);
}

export function detectMealItemAnomalies(checks: MealItemCheck[]): MealItemAnomaly[] {
  return checks
    .filter((check) => check.itemAmount !== check.stampedTotal)
    .map((check) => ({ ...check, expectedAmount: check.stampedTotal }));
}
