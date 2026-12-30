import type { EnrollmentRemoval, RemovalMeal } from '@core/enrollments.service';

const money = (amount: number) => `${amount.toLocaleString('en-US')} 元`;
const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`;

const daysText = (meals: readonly RemovalMeal[]) =>
  meals.length > 5
    ? `${monthDay(meals[0]!.date)} 到 ${monthDay(meals.at(-1)!.date)} 共 ${meals.length} 天`
    : meals.map((m) => monthDay(m.date)).join('、');

/** 之後的餐：哪裡都沒課的一起取消（#3494）；別校還有課的留著，寫明哪天、哪校、要取消去哪裡（#3468）。沒有就空的 */
export function removalMealNotes(meals: readonly RemovalMeal[]): string[] {
  const later = meals.filter((m) => !m.today);
  const off = later.filter((m) => m.campusNames.length === 0);
  const notes: string[] = [];
  if (off.length > 0) {
    const total = off.reduce((sum, m) => sum + m.unitPrice, 0);
    notes.push(
      `之後沒有課的餐一起取消：${daysText(off)}（${money(total)}）。${
        off.some((m) => m.invoiceId) ? '已經開進帳單的會扣掉，繳過的到帳單記退費。' : ''
      }`,
    );
  }
  // 同樣幾校、同樣有沒有開帳的寫成一句
  const kept = new Map<string, RemovalMeal[]>();
  for (const m of later.filter((x) => x.campusNames.length > 0)) {
    const key = `${m.invoiceId !== null}|${m.campusNames.join('、')}`;
    kept.set(key, [...(kept.get(key) ?? []), m]);
  }
  for (const group of kept.values()) {
    const { invoiceId, campusNames } = group[0]!;
    notes.push(
      `${daysText(group)}的餐留著，${group.length > 1 ? '那幾天' : '那天'}${campusNames.join('、')}還有課。${
        invoiceId
          ? '已經開進帳單；到帳單退餐費會把那筆明天起的餐一次全退，不能只退這幾天。'
          : '不要的話到「餐費」頁取消。'
      }`,
    );
  }
  return notes;
}

/** 今天有訂餐才問（#3494）：餐可能已經做了，不猜 */
export function todayMealQuestion(meals: readonly RemovalMeal[]): string | null {
  const today = meals.find((m) => m.today);
  return today ? `今天的餐（${money(today.unitPrice)}）要不要取消？` : null;
}

const WITHDRAW_WHY: Readonly<Record<string, string>> = {
  attended: '已經上過課',
  paid: '這筆報名收過錢',
};

/** 上過課或收過錢的不能移除，要改辦退班（#3488）；別的原因回 null */
export function withdrawInstead(code: string): string | null {
  const why = WITHDRAW_WHY[code];
  return why ? `${why}，要改辦退班：上過的課照收，之後的可以少收。` : null;
}

/** 移除確認框的內容：會動到的每張帳單都寫出金額，最後一班且有卡再多提醒一行（擁有者 R18，#3280）；`question` 換第一句（班結束的取消報名 #3404） */
export function removalMessage(
  studentName: string,
  removal: EnrollmentRemoval,
  question = `確定要移除「${studentName}」？移除後無法復原（操作紀錄會保留）。`,
): string {
  const invoices = removal.invoices.map(({ invoiceNo, action, amount }) => {
    const name = `帳單${invoiceNo ? ` ${invoiceNo}` : ''}`;
    return action === 'void'
      ? `${name}（${money(amount)}）會整張作廢。`
      : `${name} 會拿掉這班的 ${money(amount)}，其他項目照收。`;
  });
  return [
    question,
    ...invoices,
    ...removalMealNotes(removal.meals),
    ...(removal.lastClassWithCard
      ? ['這是最後一個在讀的班，移除後到班卡刷不進去；之後報了別班，同一張卡就能用。']
      : []),
  ].join('\n');
}
