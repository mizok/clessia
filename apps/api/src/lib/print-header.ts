/**
 * 收據與退費證明共用的抬頭（#3506）：立案名稱、分校名址電話、立案證號。
 * 查詢要有 `organizations o` 與 `campuses c`（帳單的分校）；印的是現在的設定，不存快照。
 */
export interface PrintHeader {
  /** 立案名稱；分校沒填就是機構名稱 */
  readonly name: string;
  readonly campusName: string;
  readonly address: string | null;
  readonly phone: string | null;
  readonly licenseNo: string | null;
  /** 立案名稱沒填（現在印的是機構名稱）：畫面提示去補 */
  readonly legalNameMissing: boolean;
}

export const PRINT_HEADER_SQL = `jsonb_build_object(
  'name', coalesce(c.legal_name, o.name),
  'campusName', c.name,
  'address', nullif(trim(c.address), ''),
  'phone', nullif(trim(c.phone), ''),
  'licenseNo', c.license_no,
  'legalNameMissing', c.legal_name is null
)`;
