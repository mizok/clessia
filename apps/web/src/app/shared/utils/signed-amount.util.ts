/** 會有負數的金額（折扣、退款）：千分位，負號寫 U+2212。畫面不要自己拼負號（#3696） */
export const signedAmount = (n: number): string =>
  (n < 0 ? '−' : '') + Math.abs(n).toLocaleString('en-US');
