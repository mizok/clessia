/** 記成有來、但那堂已經不收（R22，#3475）：帳單不會自動加錢，要不要收由財務決定。`who`＝姓名或「姓名 M/D」 */
export function waivedHint(who: readonly string[]): string {
  return `${who.join('、')}這堂已經不收，帳單沒有加錢`;
}
