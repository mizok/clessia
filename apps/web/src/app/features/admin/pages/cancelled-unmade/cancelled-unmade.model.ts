import { moneySplit, type MoneySplit } from '@clessia/refund-rules';
import type {
  DecidedPerson,
  DecidedSession,
  MemberSummary,
  RefundDecisionRow,
  UnmadeMoney,
  UnmadeRecharge,
  UnmadeRow,
} from '@core/cancelled-unmade.service';

/**
 * 停課沒補課頁（#3472）的資料整理與規則，全是純函式。畫面規則出自 #3472 的前端契約
 * （第二十～二十三版：issuecomment-8112166402、8113472493、8113528046、8114032300、8114167880、8114278298、
 * 8114311869）。元件只管狀態與畫面，判斷都在這裡，spec 直接打這些函式。
 */

const WEEK = ['日', '一', '二', '三', '四', '五', '六'];

/** '2026-12-03' → '12/3' */
export const shortDay = (d: string): string => `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;

/** '2026-12-03' → '12/3（四）' */
export const dayLabel = (d: string): string =>
  `${shortDay(d)}（${WEEK[new Date(`${d}T00:00:00Z`).getUTCDay()]}）`;

export const yuan = (n: number): string => `${n.toLocaleString('en-US')} 元`;

/** 名字超過 3 位寫「某某等 N 位」 */
export const namesText = (names: readonly string[]): string =>
  names.length > 3 ? `${names[0]}等 ${names.length} 位` : names.join('、');

// ============================================================
// 清單：一堂一列
// ============================================================

export interface SessionItem {
  readonly sessionId: string;
  readonly className: string;
  readonly sessionDate: string;
  /** 這堂還沒決定的人數 */
  readonly count: number;
}

/** 照 API 的順序（停課日期由舊到新、同一天照班名），一堂一列 */
export function sessionItems(rows: readonly UnmadeRow[]): SessionItem[] {
  const map = new Map<string, { item: SessionItem; n: number }>();
  for (const r of rows) {
    const hit = map.get(r.sessionId);
    if (hit) hit.n++;
    else
      map.set(r.sessionId, {
        item: {
          sessionId: r.sessionId,
          className: r.className,
          sessionDate: r.sessionDate,
          count: 0,
        },
        n: 1,
      });
  }
  return [...map.values()].map(({ item, n }) => ({ ...item, count: n }));
}

// ============================================================
// 另外補收過的人（#3723）：一位一位看，批次一律跳過
// ============================================================

/** 哪幾堂開帳時沒收、之後另外收過他哪幾筆 */
export interface MaybePaid {
  readonly dates: readonly string[];
  readonly recharges: readonly UnmadeRecharge[];
}

/** 沒有要一位一位看的堂＝null。兩期的學費單各自列到同一張補收時只留一次 */
export function maybePaidOf(
  rows: readonly UnmadeRow[],
  money: readonly UnmadeMoney[],
): MaybePaid | null {
  const mine = rows.filter((r) => r.maybePaid);
  if (!mine.length) return null;
  const recharges: UnmadeRecharge[] = [];
  for (const m of money) {
    if (!mine.some((r) => r.invoiceId === m.invoiceId && r.enrollmentId === m.enrollmentId))
      continue;
    const seen = new Set(recharges.map((x) => x.invoiceId));
    recharges.push(...m.recharges.filter((x) => !seen.has(x.invoiceId)));
  }
  return { dates: mine.map((r) => r.sessionDate).sort(), recharges };
}

/** 名單上方那句（討論席定版）；都看過了就不寫 */
export const oneByOneText = (n: number): string | null =>
  n ? `有 ${n} 位同學要一位一位看，不會跟著大家一起處理。` : null;

// ============================================================
// 退錢頁
// ============================================================

export type PayStatus = 'none' | 'paid' | 'partial' | 'unpaid';

/** 一位學生在一張帳單（一期）上的這幾堂 */
export interface Member {
  /** enrollmentId|periodKey：跨月時同一位有兩列 */
  readonly key: string;
  readonly enrollmentId: string;
  readonly studentName: string;
  readonly invoiceId: string | null;
  readonly billingMode: 'monthly' | 'period';
  readonly sessionIds: readonly string[];
  readonly dates: readonly string[];
  readonly money: UnmadeMoney | null;
  readonly pay: PayStatus;
  /** 要一位一位看的（#3723）；一般的＝null */
  readonly maybe: MaybePaid | null;
}

/** 同班、同計費、同一期、同學費、同一批停課的人一組（契約第 1 點：組的順序只算一份） */
export interface RefundGroup {
  readonly key: string;
  readonly classId: string;
  readonly title: string;
  readonly billingMode: 'monthly' | 'period';
  readonly tuition: number | null;
  readonly dates: readonly string[];
  readonly members: readonly Member[];
}

export const payStatus = (invoiceId: string | null, m: UnmadeMoney | null): PayStatus => {
  if (!invoiceId || !m) return 'none';
  if (m.netPaid >= m.total) return 'paid';
  return m.netPaid > 0 ? 'partial' : 'unpaid';
};

export const PAY_LABEL: Record<PayStatus, string> = {
  none: '帳單還沒開',
  paid: '已繳',
  partial: '繳一部分',
  unpaid: '還沒繳',
};

/** 填的金額拆成少收（還沒繳的先抵）和退：跟後端退費同一份（#3572 第 3 項，錢的算法兩份遲早漂） */
export { moneySplit, type MoneySplit };

/**
 * 點某位的灰框：這期幾堂、上過／請假／缺席；停課沒補哪幾天、還沒上（#3572 第 2 項）。
 * 列不出這期的堂（`unavailable`）就不寫，灰框只留帳單上有的。
 */
export function memberLines(r: MemberSummary | null): string[] {
  const s = r?.summary;
  if (!s) return [];
  const cancelled = s.cancelled.length
    ? `停課沒補 ${s.cancelled.length} 堂（${s.cancelled.map(shortDay).join('、')}）`
    : '';
  return [
    `這期 ${s.sessions} 堂：上過 ${s.attended}、請假 ${s.onLeave}、缺席 ${s.absent}`,
    [cancelled, `還沒上 ${s.future} 堂`].filter(Boolean).join('；'),
  ];
}

/**
 * 已經選過的一堂那句話（v19-01b）：「退 3 位、不退 8 位（家長同意看錄影，林主任 12/4 選的）」。
 * 同一種選法的人原因、誰、哪天都一樣才寫括號；不一樣的點改選看每一位（#3472 ①）。
 */
export function decidedLine(s: DecidedSession): string {
  const part = (choice: 'refund' | 'keep', word: string) => {
    const ps = s.people.filter((p) => p.choice === choice);
    if (!ps.length) return '';
    const who = new Set(ps.map((p) => `${p.reason}|${p.decidedBy ?? ''}|${p.decidedOn}`));
    const p = ps[0]!;
    const by = `${p.decidedBy ?? ''} ${shortDay(p.decidedOn)} 選的`.trim();
    return `${word} ${ps.length} 位${who.size === 1 ? `（${p.reason}，${by}）` : ''}`;
  };
  return [part('refund', '退'), part('keep', '不退')].filter(Boolean).join('、');
}

/** 改選對話框的一位（#3472 定案：先撤回、回到上面重選） */
export interface ReviseRow {
  readonly person: DecidedPerson;
  /** 能勾＝能撤回；不能的寫 lock（甲：寫在名字下面） */
  readonly lock: string | null;
  readonly lines: readonly string[];
  /** 撤回後家長要再繳多少：只有待退清單上的錢不夠抵時算得出，其他 null（不另開端點，討論席 12-30） */
  readonly payMore: number | null;
  /** 待退清單上他的錢會變少或消失 */
  readonly owedChanges: boolean;
}

/**
 * 每位寫什麼（討論席 12-30 定案）。停課頁的「退錢」只減帳單、不記實際退款（`writeRefundInTx`
 * payment_id null），所以不問錢給了沒：一律寫「只改了帳單」，撤回時傳 moneyReturned=false。
 * `owed`：待退清單（`GET /invoices/overpaid-queue`）每張帳單多繳多少。
 */
export function reviseRows(s: DecidedSession, owed: ReadonlyMap<string, number>): ReviseRow[] {
  return s.people.map((p) => {
    const lines: string[] = [];
    let payMore: number | null = null;
    let owedChanges = false;
    if (p.choice === 'refund' && p.locked) {
      // 鎖住的可能是之後真的退過錢才鎖的：不寫「還沒退錢」、撤回後、待退，以免財務再退一次
      lines.push('退錢');
    } else if (p.choice === 'refund') {
      const n = p.amount ?? 0;
      lines.push(`退錢：只改了帳單，還沒退錢給家長。撤回後帳單加回 ${yuan(n)}`);
      const others = p.actionDates.filter((d) => d !== s.sessionDate);
      if (others.length)
        lines.push(
          `這筆退錢也包含 ${others.map(shortDay).join('、')} 那堂，撤回後一起回到上面「要決定」`,
        );
      const m = p.invoiceId ? owed.get(p.invoiceId) : undefined;
      if (m) {
        owedChanges = true;
        if (m > n) lines.push(`待退清單上他的 ${yuan(m)}會變成 ${yuan(m - n)}`);
        else {
          lines.push(`會從待退清單消失（現在 ${yuan(m)}）`);
          if (n > m) {
            payMore = n - m;
            lines.push(`撤回後還要繳 ${yuan(payMore)}`);
          }
        }
      }
    } else {
      lines.push(`不退：${p.reason}`);
    }
    lines.push(`${p.decidedBy ?? ''} ${shortDay(p.decidedOn)} 選的`.trim());
    return { person: p, lock: p.locked, lines, payMore, owedChanges };
  });
}

/** 按鈕旁的後果：「撤回 3 位，其中 1 位家長要再繳 500 元」 */
export function reviseSummary(rows: readonly ReviseRow[]): string {
  if (!rows.length) return '';
  const pay = rows.filter((r) => r.payMore);
  const owedOnly = rows.filter((r) => r.owedChanges && !r.payMore);
  return [
    `撤回 ${rows.length} 位`,
    pay.length
      ? `其中 ${pay.length} 位家長要再繳 ${yuan(pay.reduce((n, r) => n + r.payMore!, 0))}`
      : '',
    owedOnly.length ? `${owedOnly.length} 位的待退會變少或消失` : '',
  ]
    .filter(Boolean)
    .join('，');
}

/** 整堂都不能改時，鈕旁那句（甲）：原因都一樣就寫出來，不一樣就請看名字下面 */
export function allLockedText(rows: readonly ReviseRow[]): string | null {
  if (!rows.length || rows.some((r) => !r.lock)) return null;
  const why = new Set(rows.map((r) => r.lock));
  return why.size === 1 ? `這堂都不能改：${rows[0]!.lock}` : '這堂都不能改，原因寫在每位名字下面';
}

/** 「少收 500 元、退 500 元」：只有一種就只寫一種 */
export const splitText = (x: MoneySplit): string =>
  [x.less ? `少收 ${yuan(x.less)}` : '', x.refund ? `退 ${yuan(x.refund)}` : '']
    .filter(Boolean)
    .join('、');

/** 頁尾與存好那句：「退 X 元、少收 Y 元」（討論席 12-27） */
export const totalText = (refund: number, less: number): string =>
  [refund ? `退 ${yuan(refund)}` : '', less ? `少收 ${yuan(less)}` : ''].filter(Boolean).join('、');

export const modeLabel = (mode: 'monthly' | 'period'): string =>
  mode === 'monthly' ? '月繳' : '期繳';

export function refundGroups(
  rows: readonly UnmadeRow[],
  sessionIds: ReadonlySet<string>,
  money: readonly UnmadeMoney[],
): RefundGroup[] {
  const moneyOf = (inv: string | null, enr: string) =>
    money.find((x) => x.invoiceId === inv && x.enrollmentId === enr) ?? null;
  const members = new Map<string, { r: UnmadeRow; rows: UnmadeRow[] }>();
  for (const r of rows) {
    if (!sessionIds.has(r.sessionId)) continue;
    const k = `${r.enrollmentId}|${r.periodKey}`;
    const hit = members.get(k);
    if (hit) hit.rows.push(r);
    else members.set(k, { r, rows: [r] });
  }
  const groups = new Map<string, { first: UnmadeRow; periods: Set<string>; members: Member[] }>();
  // 帳單開了的先分（同學費一組）；帳單還沒開的沒有學費，併進同班同一批的那一組
  const ordered = [...members].sort(
    ([, a], [, b]) =>
      Number(!moneyOf(a.r.invoiceId, a.r.enrollmentId)) -
      Number(!moneyOf(b.r.invoiceId, b.r.enrollmentId)),
  );
  for (const [key, { r, rows: rs }] of ordered) {
    rs.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
    const m = moneyOf(r.invoiceId, r.enrollmentId);
    const member: Member = {
      key,
      enrollmentId: r.enrollmentId,
      studentName: r.studentName,
      invoiceId: r.invoiceId,
      billingMode: r.billingMode,
      sessionIds: rs.map((x) => x.sessionId),
      dates: rs.map((x) => x.sessionDate),
      money: m,
      pay: payStatus(r.invoiceId, m),
      maybe: maybePaidOf(rs, money),
    };
    const base = [r.classId, r.billingMode, r.periodKey, member.sessionIds.join(',')].join('|');
    const gk = m
      ? `${base}|${m.tuition}`
      : ([...groups.keys()].find((k) => k.startsWith(`${base}|`)) ?? `${base}|`);
    const g = groups.get(gk);
    if (g) g.members.push(member);
    else groups.set(gk, { first: rs[0]!, periods: new Set([r.periodKey]), members: [member] });
  }
  // 同一班月繳跨兩個月：組名加月份（第十八版補充 2）
  const periodsOfClass = new Map<string, Set<string>>();
  for (const { first } of groups.values()) {
    const s = periodsOfClass.get(first.classId) ?? new Set<string>();
    s.add(first.periodKey);
    periodsOfClass.set(first.classId, s);
  }
  const out = [...groups.entries()].map(([key, { first, members: ms }]) => {
    const dates = ms[0]!.dates;
    const many = (periodsOfClass.get(first.classId)?.size ?? 0) > 1;
    return {
      key,
      classId: first.classId,
      title: `${first.className}${many ? ` ${first.periodLabel}` : ''}・停 ${dates.length} 堂`,
      billingMode: first.billingMode,
      tuition: ms.find((m) => m.money)?.money?.tuition ?? null,
      dates,
      members: ms,
      sort: [
        dates[0],
        first.className,
        first.billingMode === 'monthly' ? 0 : 1,
        -dates.length,
      ] as const,
    };
  });
  out.sort(
    (a, b) =>
      a.sort[0]!.localeCompare(b.sort[0]!) ||
      a.sort[1].localeCompare(b.sort[1], 'zh-Hant') ||
      a.sort[2] - b.sort[2] ||
      a.sort[3] - b.sort[3],
  );
  return out.map(({ sort: _sort, ...g }) => g);
}

/** 退錢頁的勾選與金額。金額只存在每個人身上，沒有整組金額（v23 契約第 1 點） */
export interface RefundState {
  readonly checked: ReadonlySet<string>;
  readonly amounts: ReadonlyMap<string, number>;
}

export const canCheck = (m: Member): boolean => m.invoiceId !== null && m.money !== null;

/** 預設勾選、整組勾、全選、批次填金額都只動這些人；要一位一位看的只能自己點（#3723） */
export const canBatch = (m: Member): boolean => canCheck(m) && !m.maybe;

export interface RefundFilter {
  readonly mode: 'all' | 'monthly' | 'period';
  readonly pay: 'all' | PayStatus;
  readonly classId: 'all' | string;
}

export const ALL: RefundFilter = { mode: 'all', pay: 'all', classId: 'all' };

export const inFilter = (g: RefundGroup, m: Member, f: RefundFilter): boolean =>
  (f.mode === 'all' || m.billingMode === f.mode) &&
  (f.pay === 'all' || m.pay === f.pay) &&
  (f.classId === 'all' || g.classId === f.classId);

/** 一組裡列出來的人（篩選外的不列、不動，契約第 8 點） */
export const listed = (g: RefundGroup, f: RefundFilter): Member[] =>
  g.members.filter((m) => inFilter(g, m, f));

export type Tri = 'false' | 'true' | 'mixed';

/** 整組勾選三態：只算那組列出來、可以勾的人 */
export function groupTri(ms: readonly Member[], checked: ReadonlySet<string>, can = canBatch): Tri {
  const able = ms.filter(can);
  const n = able.filter((m) => checked.has(m.key)).length;
  if (n === 0) return 'false';
  return n === able.length ? 'true' : 'mixed';
}

/** 半勾或沒勾時按下去＝整組勾起來；全勾時＝整組取消 */
export function toggleAll(
  ms: readonly Member[],
  checked: ReadonlySet<string>,
  can = canBatch,
): Set<string> {
  const next = new Set(checked);
  const on = groupTri(ms, checked, can) !== 'true';
  for (const m of ms.filter(can)) {
    if (on) next.add(m.key);
    else next.delete(m.key);
  }
  return next;
}

/** 全選／全部取消顯示哪幾顆（契約補充第 1 點）：可以勾的不到 2 位就都不顯示 */
export function bulkButtons(tri: Tri, ableCount: number): { all: boolean; none: boolean } {
  if (ableCount < 2) return { all: false, none: false };
  return { all: tri !== 'true', none: tri !== 'false' };
}

/** 批次會寫給誰：列出來、有勾、帳單開了、不用一位一位看的 */
export const batchTargets = (ms: readonly Member[], checked: ReadonlySet<string>): Member[] =>
  ms.filter((m) => canBatch(m) && checked.has(m.key));

/** 「會一起改掉：簡雅婷 1,000 元、其他 5 位 500 元」：只列會被改成不同金額的人，照金額合併 */
export function overwriteText(
  targets: readonly Member[],
  amounts: ReadonlyMap<string, number>,
  amount: number | null,
): string | null {
  const byOld = new Map<number, string[]>();
  for (const m of targets) {
    const old = amounts.get(m.key);
    if (old === undefined || old === amount) continue;
    byOld.set(old, [...(byOld.get(old) ?? []), m.studentName]);
  }
  if (!byOld.size) return null;
  const parts = [...byOld.entries()]
    .sort((a, b) => a[1].length - b[1].length || a[0] - b[0])
    .map(([old, names]) => `${namesText(names)} ${yuan(old)}`);
  return `會一起改掉：${parts.join('、')}`;
}

/** 超過剩下的學費：一個都不寫（契約第 5 點） */
export function exceedText(targets: readonly Member[], amount: number): string | null {
  const small = tooSmallText(targets, amount);
  if (small) return small;
  const over = targets.filter((m) => m.money && amount > m.money.left);
  if (!over.length) return null;
  const who = over.map((m) => `${m.studentName}只剩 ${yuan(m.money!.left)}`).join('、');
  return `${who}。請改小；或先在名單取消勾他，寫完再點他另外填。`;
}

/** 每堂至少 1 元（後端 AMOUNT_TOO_SMALL 整批退回、不說是誰，前端先擋並寫名字） */
export function tooSmallText(targets: readonly Member[], amount: number): string | null {
  const small = targets.filter((m) => amount < m.sessionIds.length);
  if (!small.length) return null;
  const who = small.map((m) => `${m.studentName}停 ${m.sessionIds.length} 堂`).join('、');
  return `每堂至少 1 元：${who}，至少要填堂數那麼多元。`;
}

export function applyAmount(
  amounts: ReadonlyMap<string, number>,
  targets: readonly Member[],
  amount: number,
): Map<string, number> {
  const next = new Map(amounts);
  for (const m of targets) next.set(m.key, amount);
  return next;
}

/** 整組都沒人填過＝「填金額」；有人填過＝「每位退 X 元」＋「改」（契約第 2 點） */
export const groupFilled = (ms: readonly Member[], amounts: ReadonlyMap<string, number>): boolean =>
  ms.some((m) => amounts.has(m.key));

export interface RowSummary {
  /** 「每位退 500 元」；一樣多時「金額不一樣」 */
  readonly head: string | null;
  /** 只寫例外：沒勾、跟 X 不同、還沒填、帳單還沒開 */
  readonly notes: readonly string[];
  /** 「7 位，勾 6 位」 */
  readonly count: string;
  /** 勾的人裡金額超過的：「某某的金額要改，改好才能存。」 */
  readonly overText: string | null;
}

export function rowSummary(ms: readonly Member[], s: RefundState): RowSummary {
  const checkedMs = ms.filter((m) => canCheck(m) && s.checked.has(m.key));
  const count = `${ms.length} 位，勾 ${checkedMs.length} 位`;
  const notes: string[] = [];
  const unopened = ms.filter((m) => !canCheck(m)).map((m) => m.studentName);
  const toLook = ms.filter((m) => m.maybe && !s.checked.has(m.key)).map((m) => m.studentName);
  if (toLook.length) notes.push(`要一位一位看：${namesText(toLook)}`);
  const over = checkedMs.filter((m) => {
    const a = s.amounts.get(m.key);
    return a !== undefined && ((m.money && a > m.money.left) || a < m.sessionIds.length);
  });
  const overText = over.length
    ? `${over.map((m) => m.studentName).join('、')}的金額要改，改好才能存。`
    : null;
  if (!groupFilled(ms, s.amounts)) {
    if (unopened.length) notes.push(`帳單還沒開：${namesText(unopened)}`);
    return { head: null, notes, count, overText };
  }
  const tally = new Map<number, number>();
  for (const m of checkedMs) {
    const a = s.amounts.get(m.key);
    if (a !== undefined) tally.set(a, (tally.get(a) ?? 0) + 1);
  }
  const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1]);
  const tie = ranked.length > 1 && ranked[0]![1] === ranked[1]![1];
  const x = ranked.length && !tie ? ranked[0]![0] : null;
  const head = ranked.length === 0 ? null : x === null ? '金額不一樣' : `每位退 ${yuan(x)}`;
  const unchecked = ms
    .filter((m) => canBatch(m) && !s.checked.has(m.key))
    .map((m) => m.studentName);
  if (unchecked.length) notes.push(`沒勾：${namesText(unchecked)}`);
  if (x !== null) {
    const diff = checkedMs.filter((m) => s.amounts.has(m.key) && s.amounts.get(m.key) !== x);
    if (diff.length > 3) notes.push(`${diff[0]!.studentName}等 ${diff.length} 位不同`);
    else if (diff.length)
      notes.push(diff.map((m) => `${m.studentName} ${yuan(s.amounts.get(m.key)!)}`).join('、'));
  }
  const empty = checkedMs.filter((m) => !s.amounts.has(m.key)).length;
  if (empty) notes.push(`${empty} 位還沒填`);
  if (unopened.length) notes.push(`帳單還沒開：${namesText(unopened)}`);
  return { head, notes, count, overText };
}

/**
 * 「確定，填下一組」：從目前這組往下找、到底再從頭；只進有勾的人、而且整組都沒人填過的組（契約第 2 點）。
 * 找不到＝null（不顯示那顆鈕）
 */
export function nextEmptyGroup(
  groups: readonly RefundGroup[],
  from: number,
  s: RefundState,
  f: RefundFilter,
): number | null {
  for (let step = 1; step < groups.length; step++) {
    const i = (from + step) % groups.length;
    const ms = listed(groups[i]!, f);
    if (batchTargets(ms, s.checked).length && !groupFilled(groups[i]!.members, s.amounts)) return i;
  }
  return null;
}

export interface SavePlan {
  readonly rows: RefundDecisionRow[];
  readonly people: number;
  readonly refund: number;
  readonly less: number;
  /** 有勾、在篩選裡、還沒填金額 */
  readonly notFilled: number;
  /** 有勾、填了金額、但不在篩選裡 */
  readonly outside: number;
  /** 有勾的人裡金額超過剩下學費的 */
  readonly over: number;
  /** 每位（member key）的少收／退；同一張帳單整張一起算 */
  readonly split: ReadonlyMap<string, MoneySplit>;
}

/** 存檔只算有勾、有金額、在篩選裡的（契約第 8 點） */
export function savePlan(
  groups: readonly RefundGroup[],
  s: RefundState,
  f: RefundFilter,
): SavePlan {
  const rows: RefundDecisionRow[] = [];
  const people = new Set<string>();
  let refund = 0;
  let less = 0;
  let notFilled = 0;
  let outside = 0;
  let over = 0;
  const split = new Map<string, MoneySplit>();
  const lowered = new Map<string, number>();
  for (const g of groups) {
    for (const m of g.members) {
      if (!canCheck(m) || !s.checked.has(m.key)) continue;
      const amount = s.amounts.get(m.key);
      if (!inFilter(g, m, f)) {
        if (amount !== undefined) outside++;
        continue;
      }
      if (amount === undefined) {
        notFilled++;
        continue;
      }
      if (amount > m.money!.left || amount < m.sessionIds.length) over++;
      people.add(m.enrollmentId);
      const before = lowered.get(m.invoiceId!) ?? 0;
      const x = moneySplit(m.money!, amount, before);
      lowered.set(m.invoiceId!, before + amount);
      split.set(m.key, x);
      refund += x.refund;
      less += x.less;
      rows.push({
        enrollmentId: m.enrollmentId,
        invoiceId: m.invoiceId!,
        sessionIds: [...m.sessionIds],
        amount,
        expected: { total: m.money!.total, netPaid: m.money!.netPaid },
      });
    }
  }
  return { rows, people: people.size, refund, less, notFilled, outside, over, split };
}

/**
 * 某位填 amount 時的少收／退：把他當成有勾、金額代進去，整份重跑 `savePlan` 取他那份。
 * 名單那列、某位那頁、頁尾都走 `savePlan`，同一張帳單別班先抵掉的才會算進來（reviewer3 #3573 第二輪）。
 */
export function splitFor(
  groups: readonly RefundGroup[],
  s: RefundState,
  f: RefundFilter,
  key: string,
  amount: number,
): MoneySplit | null {
  const checked = new Set(s.checked).add(key);
  const amounts = new Map(s.amounts).set(key, amount);
  return savePlan(groups, { checked, amounts }, f).split.get(key) ?? null;
}

/** 金額格：正整數才算；空白＝還沒填（null）；其他＝格式不對（NaN） */
export function parseAmount(text: string): number | null {
  const t = text.trim().replace(/,/g, '');
  if (!t) return null;
  return /^\d+$/.test(t) && Number(t) > 0 ? Number(t) : Number.NaN;
}

// ============================================================
// 不退頁：每班一列，名單在對話框
// ============================================================

export interface KeepMember {
  readonly enrollmentId: string;
  readonly studentName: string;
  readonly billingMode: 'monthly' | 'period';
  readonly pay: PayStatus;
  readonly sessionIds: readonly string[];
  readonly dates: readonly string[];
  /** 要一位一位看的（#3723）；一般的＝null */
  readonly maybe: MaybePaid | null;
}

export interface KeepClass {
  readonly classId: string;
  readonly className: string;
  readonly dates: readonly string[];
  readonly members: readonly KeepMember[];
}

export function keepClasses(
  rows: readonly UnmadeRow[],
  sessionIds: ReadonlySet<string>,
  money: readonly UnmadeMoney[],
): KeepClass[] {
  const classes = new Map<
    string,
    { name: string; dates: Set<string>; members: Map<string, UnmadeRow[]> }
  >();
  for (const r of rows) {
    if (!sessionIds.has(r.sessionId)) continue;
    const c = classes.get(r.classId) ?? { name: r.className, dates: new Set(), members: new Map() };
    c.dates.add(r.sessionDate);
    c.members.set(r.enrollmentId, [...(c.members.get(r.enrollmentId) ?? []), r]);
    classes.set(r.classId, c);
  }
  const out = [...classes.entries()].map(([classId, c]) => ({
    classId,
    className: c.name,
    dates: [...c.dates].sort(),
    members: [...c.members.values()].map((rs) => {
      rs.sort((a, b) => a.sessionDate.localeCompare(b.sessionDate));
      const first = rs[0]!;
      // 跨兩期時看最早那張；只是標示，不影響存什麼
      const m = money.find(
        (x) => x.invoiceId === first.invoiceId && x.enrollmentId === first.enrollmentId,
      );
      return {
        enrollmentId: first.enrollmentId,
        studentName: first.studentName,
        billingMode: first.billingMode,
        pay: payStatus(first.invoiceId, m ?? null),
        sessionIds: rs.map((x) => x.sessionId),
        dates: rs.map((x) => x.sessionDate),
        maybe: maybePaidOf(rs, money),
      };
    }),
  }));
  out.sort(
    (a, b) =>
      a.dates[0]!.localeCompare(b.dates[0]!) || a.className.localeCompare(b.className, 'zh-Hant'),
  );
  return out;
}

/** 不退頁的勾選：每位勾了哪幾堂（空＝沒勾） */
export type KeepPicks = ReadonlyMap<string, ReadonlySet<string>>;

export const keepKey = (c: KeepClass, m: KeepMember): string => `${c.classId}|${m.enrollmentId}`;

/** 一進來全勾，要一位一位看的除外（#3723） */
export const allPicks = (classes: readonly KeepClass[]): Map<string, Set<string>> =>
  new Map(
    classes.flatMap((c) =>
      c.members.map((m) => [keepKey(c, m), new Set(m.maybe ? [] : m.sessionIds)] as const),
    ),
  );

/** 整班勾、全選會動到的人 */
export const keepBatch = (c: KeepClass): KeepMember[] => c.members.filter((m) => !m.maybe);

export function keepTri(c: KeepClass, picks: KeepPicks): Tri {
  const ms = keepBatch(c);
  const n = ms.filter((m) => (picks.get(keepKey(c, m))?.size ?? 0) > 0).length;
  if (n === 0) return 'false';
  return n === ms.length ? 'true' : 'mixed';
}

/**
 * 整組／全選勾回來：一堂都沒選的人才把全部堂補回來；只選幾堂的照舊（契約補充二第 2 點）。
 * 全勾時＝全部取消
 */
export function keepToggle(
  classes: readonly KeepClass[],
  picks: KeepPicks,
  on: boolean,
): Map<string, Set<string>> {
  const next = new Map([...picks].map(([k, v]) => [k, new Set(v)]));
  for (const c of classes) {
    for (const m of keepBatch(c)) {
      const k = keepKey(c, m);
      if (!on) next.set(k, new Set());
      else if (!next.get(k)?.size) next.set(k, new Set(m.sessionIds));
    }
  }
  return next;
}

/** 不退頁那列：「10 位，勾 9 位」＋只寫例外（v23 稿 80：「沒勾：周子晴」「曾柏宇 只照收 2 堂」） */
export function keepSummary(c: KeepClass, picks: KeepPicks): { count: string; notes: string[] } {
  const size = (m: KeepMember) => picks.get(keepKey(c, m))?.size ?? 0;
  const checked = c.members.filter((m) => size(m) > 0);
  const notes: string[] = [];
  const toLook = c.members.filter((m) => m.maybe && size(m) === 0).map((m) => m.studentName);
  if (toLook.length) notes.push(`要一位一位看：${namesText(toLook)}`);
  const unchecked = keepBatch(c)
    .filter((m) => size(m) === 0)
    .map((m) => m.studentName);
  if (unchecked.length && checked.length) notes.push(`沒勾：${namesText(unchecked)}`);
  const partial = checked.filter((m) => size(m) < m.sessionIds.length);
  if (partial.length > 3)
    notes.push(`${partial[0]!.studentName}等 ${partial.length} 位只照收其中幾堂`);
  else for (const m of partial) notes.push(`${m.studentName} 只照收 ${size(m)} 堂`);
  return { count: `${c.members.length} 位，勾 ${checked.length} 位`, notes };
}

export function keepRows(
  classes: readonly KeepClass[],
  picks: KeepPicks,
): Array<{ enrollmentId: string; sessionIds: string[] }> {
  return classes.flatMap((c) =>
    c.members.flatMap((m) => {
      const s = picks.get(keepKey(c, m));
      return s?.size
        ? [{ enrollmentId: m.enrollmentId, sessionIds: m.sessionIds.filter((x) => s.has(x)) }]
        : [];
    }),
  );
}
