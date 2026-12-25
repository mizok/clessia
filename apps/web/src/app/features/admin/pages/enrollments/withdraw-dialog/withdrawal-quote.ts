/** 退班視窗要的資料（R23，#3300）；最後上課日一改就由伺服器重算 */
export interface WithdrawalQuote {
  readonly studentName: string;
  readonly className: string;
  /** 最後上課日：最早到最後一次出席那天 */
  readonly lastDay: string;
  readonly minDay: string;
  readonly today: string;
  /** 最晚選到班級結束日；沒有結束日是 null。晚於今天＝只先定日期，錢隔天再算 */
  readonly maxDay: string | null;
  /** 已經預定的最後上課日；沒預定是 null */
  readonly scheduled: string | null;
  /** 今天這班還沒開始的課（`HH:MM`） */
  readonly upcoming: readonly string[];
  /** 今天已經上過這班的課：選今天時，要另外問剩下那幾堂 */
  readonly attendedToday: boolean;
  /** 家長按過「我已轉帳」、還沒對帳的那句；沒有是 null */
  readonly pendingReport: string | null;
  readonly invoices: readonly WithdrawalInvoice[];
  /** 已經繳清、課沒上完的：只算出可以退多少 */
  readonly refunds: readonly WithdrawalInvoice[];
  /** 堂數制付過錢、還沒用的堂數；沒有是 null */
  readonly packs: WithdrawalPacks | null;
  readonly meals: readonly WithdrawalMeal[];
}

export interface WithdrawalInvoice {
  readonly id: string;
  /** 「12 月學費」「秋季班」「8 堂」 */
  readonly label: string;
  /** 「上了 3／8 堂」 */
  readonly usage: string;
  /** 這班在這張帳單上的錢 */
  readonly amount: number;
  readonly paid: number;
  /** 只收已上的是多少 */
  readonly used: number;
}

export interface WithdrawalPacks {
  readonly remaining: number;
  readonly refund: number;
}

export type PackChoice = 'refund' | 'keep';

export interface WithdrawalMeal {
  readonly date: string;
  readonly label: string;
  readonly price: number;
  readonly isToday: boolean;
}

export type InvoiceChoice = 'used' | 'full' | 'none';

export interface InvoiceOption {
  readonly value: InvoiceChoice;
  readonly label: string;
  readonly amount: number;
}

/**
 * 這張帳單能選什麼。結果一樣的選項只留一個：課都上過的舊月份，「只收已上的」就是「全部照收」；
 * 一堂都沒上的月份，「只收已上的」就是「都不收了」。第一個是預設。
 */
export function invoiceOptions(invoice: WithdrawalInvoice): InvoiceOption[] {
  const used = { value: 'used' as const, label: '只收已上的', amount: invoice.used };
  const full = { value: 'full' as const, label: '全部照收', amount: invoice.amount };
  const none = { value: 'none' as const, label: '都不收了', amount: 0 };
  if (invoice.used >= invoice.amount) return [full, none];
  if (invoice.used === 0) return [none, full];
  return [used, full, none];
}

/** 正數＝還要收、負數＝可以退。一張多繳不拿去抵另一張：兩邊分開加 */
export function settle(
  invoices: readonly WithdrawalInvoice[],
  choices: Readonly<Record<string, InvoiceChoice>>,
  mealCharge: number,
): { readonly due: number; readonly refund: number } {
  let due = mealCharge;
  let refund = 0;
  for (const invoice of invoices) {
    const options = invoiceOptions(invoice);
    const picked = options.find((o) => o.value === choices[invoice.id]) ?? options[0]!;
    const rest = picked.amount - invoice.paid;
    if (rest > 0) due += rest;
    else refund -= rest;
  }
  return { due, refund };
}
