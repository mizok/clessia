/**
 * 恢復停權時，一張帳單該減多少、記在哪幾堂（#3455，設計 kb/wiki/architecture/resume-suspension.md）。
 * 只算錢，不碰 DB。金額都是整數元。
 */

export type ResumeChoice = 'reduce' | 'no_reduce' | 'refund' | 'no_refund';

export interface ResumeInvoice {
  /** 帳單現在的總額（整張，不只這一班：有沒有多繳看整張） */
  readonly total: number;
  /** 已繳淨額（收款 − 退費） */
  readonly paid: number;
  /** 錯過的每一堂的金額，日期由早到晚 */
  readonly missed: readonly number[];
}

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** 這張帳單要讓人選什麼；全減掉會讓總額變負數就是 `too-much`（請先到帳單調整） */
export function resumeOptions(inv: ResumeInvoice): readonly ResumeChoice[] | 'too-much' {
  const missed = sum(inv.missed);
  if (missed > inv.total) return 'too-much';
  if (missed === 0) return [];
  // 減完會多繳才問退不退；還有錢要繳就直接減
  return inv.paid > inv.total - missed ? ['refund', 'no_refund'] : ['reduce', 'no_reduce'];
}

/**
 * 每一堂不收多少，跟 `missed` 同序。不退、不減也回 0，因為列出的每一堂都要寫一列。
 *
 * 選「不退」時只減還沒繳的部分，帳單停在已繳的金額；從最早那堂記起，最後一堂可能只免一部分。
 */
export function waivedAmounts(inv: ResumeInvoice, choice: ResumeChoice): readonly number[] {
  if (choice === 'no_reduce') return inv.missed.map(() => 0);
  let left = choice === 'no_refund' ? Math.max(0, inv.total - inv.paid) : sum(inv.missed);
  return inv.missed.map((amount) => {
    const waived = Math.min(amount, left);
    left -= waived;
    return waived;
  });
}

/** 一段停權存一個值：有退就退，其次減；沒有錯過的課或堂數制是 `no_reduce`，不留空 */
export function pauseResolution(choices: readonly ResumeChoice[]): ResumeChoice {
  const order: readonly ResumeChoice[] = ['refund', 'reduce', 'no_refund'];
  return order.find((c) => choices.includes(c)) ?? 'no_reduce';
}
