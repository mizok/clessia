import type { EnrollmentRemoval } from '@core/enrollments.service';

/** 移除確認框的內容：會動到的每張帳單都寫出金額，最後一班且有卡再多提醒一行（擁有者 R18，#3280） */
export function removalMessage(studentName: string, removal: EnrollmentRemoval): string {
  const invoices = removal.invoices.map(({ invoiceNo, action, amount }) => {
    const name = `帳單${invoiceNo ? ` ${invoiceNo}` : ''}`;
    const money = `${amount.toLocaleString('en-US')} 元`;
    return action === 'void'
      ? `${name}（${money}）會整張作廢。`
      : `${name} 會拿掉這班的 ${money}，其他項目照收。`;
  });
  return [
    `確定要移除「${studentName}」？移除後無法復原（操作紀錄會保留）。`,
    ...invoices,
    ...(removal.lastClassWithCard
      ? ['這是最後一個在讀的班，移除後到班卡刷不進去；之後報了別班，同一張卡就能用。']
      : []),
  ].join('\n');
}
