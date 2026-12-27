import type { EnrollmentRemoval, RemovalMeal } from '@core/enrollments.service';

const money = (amount: number) => `${amount.toLocaleString('en-US')} 元`;
const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

/** 之後那天在這間分校沒有別的課的餐會一起取消（#3494）；沒有就空的 */
export function removalMealNotes(meals: readonly RemovalMeal[]): string[] {
  const later = meals.filter((m) => !m.today);
  if (later.length === 0) return [];
  const days =
    later.length > 5
      ? `${monthDay(later[0]!.date)} 到 ${monthDay(later.at(-1)!.date)} 共 ${later.length} 天`
      : later.map((m) => monthDay(m.date)).join('、');
  const total = later.reduce((sum, m) => sum + m.unitPrice, 0);
  return [
    `之後在這間分校沒有課的餐一起取消：${days}（${money(total)}）。${
      later.some((m) => m.invoiceId) ? '已經開進帳單的會扣掉，繳過的到帳單記退費。' : ''
    }`,
  ];
}

/** 今天有訂餐才問（#3494）：餐可能已經做了，不猜 */
export function todayMealQuestion(meals: readonly RemovalMeal[]): string | null {
  const today = meals.find((m) => m.today);
  return today ? `今天的餐（${money(today.unitPrice)}）要不要取消？` : null;
}

/** 移除確認框的內容：會動到的每張帳單都寫出金額，最後一班且有卡再多提醒一行（擁有者 R18，#3280） */
export function removalMessage(studentName: string, removal: EnrollmentRemoval): string {
  const invoices = removal.invoices.map(({ invoiceNo, action, amount }) => {
    const name = `帳單${invoiceNo ? ` ${invoiceNo}` : ''}`;
    return action === 'void'
      ? `${name}（${money(amount)}）會整張作廢。`
      : `${name} 會拿掉這班的 ${money(amount)}，其他項目照收。`;
  });
  return [
    `確定要移除「${studentName}」？移除後無法復原（操作紀錄會保留）。`,
    ...invoices,
    ...removalMealNotes(removal.meals),
    ...(removal.lastClassWithCard
      ? ['這是最後一個在讀的班，移除後到班卡刷不進去；之後報了別班，同一張卡就能用。']
      : []),
  ].join('\n');
}
