import { TAIPEI_TIME_NOTE } from '@core/system-clock.service';
import type { MealBatchRow, MealRosterRow } from '@core/meals.service';

/**
 * 每日名單的邊界計算。
 *
 * 這一頁的難處全在「三個 null 各自代表什麼」：`recordId` 是 null 代表**這天還沒有人
 * 處理過他**（不是「沒訂」），`ordered` / `chargeable` / `unitPrice` 跟著是 null。
 * 那時候預設值要落在學生自己的 opt-in（`mealDefault`）與 org 的預設單價上；
 * 一旦有記錄，就完全以記錄為準 —— 便當漲價不該改到歷史記錄。
 *
 * 這些分支在元件測試裡很難測乾淨，抽成純函式很容易（charter 先例）。
 */

/** 畫面上可編輯的一列 */
export interface MealDraftRow {
  studentId: string;
  studentName: string;
  /** 班名並列成一行。**沒有班級時是破折號不是空字串** —— 區間模式後端刻意回空陣列 */
  classLabel: string;
  /** 當日名單分章用的班名：一人多班只歸一章（便當只有一份），取排序後第一個；沒班級是空字串 */
  chapter: string;
  mealDate: string;
  ordered: boolean;
  chargeable: boolean;
  unitPrice: number;
  note: string;
  /** null = 這天還沒有人處理過他。留著是為了區分「沒訂」與「沒處理」 */
  recordId: string | null;
  /** 已結算 —— 鎖住不給改（規則 2） */
  settled: boolean;
  /** 別校已經訂了：這校只能看、不算這校的份數（#3298） */
  otherCampusName: string | null;
  /** 這天有請假（ME1）：只是提示。後端回 `null`（不知道）當作沒有，不畫提示 */
  onLeave: boolean;
  /**
   * 二段式「訂｜不訂」是實心（確認了）還是建議樣式（#3085 D，計畫席 12-17）。
   * 存過的列一律實心；沒存過的照 `mealDefault` 預帶，按一下才實心。**不進 payload、不算改動**
   * ——「還沒確認」的人數照舊看 `recordId`（存過沒），這只管畫法。
   */
  confirmed: boolean;
}

/**
 * API 的候選名單 → 可編輯的 draft。
 *
 * `??` 而不是 `||`：單價 0 是合法的值（免費的那一餐），用 `||` 會被 org 預設蓋掉。
 */
export function rosterToDraft(rows: MealRosterRow[], defaultUnitPrice: number): MealDraftRow[] {
  return rows.map((row) => ({
    studentId: row.studentId,
    studentName: row.studentName,
    classLabel: row.classNames.length > 0 ? row.classNames.join('、') : '—',
    chapter: [...row.classNames].sort((a, b) => a.localeCompare(b, 'zh-Hant'))[0] ?? '',
    mealDate: row.mealDate,
    // 還沒處理過的落在學生的 opt-in 上 —— 那正是候選名單的意義
    ordered: row.otherCampusName === null && (row.ordered ?? row.mealDefault),
    chargeable: row.chargeable ?? true,
    unitPrice: row.unitPrice ?? defaultUnitPrice,
    // 空字串而不是 null —— textarea/input 綁 null 會變成字面上的 "null"
    note: row.note ?? '',
    recordId: row.recordId,
    settled: row.settled,
    otherCampusName: row.otherCampusName,
    onLeave: row.onLeave === true,
    confirmed: row.recordId !== null,
  }));
}

/**
 * 今天訂幾份、其中幾份要收錢、總共多少錢。
 *
 * **沒訂就不算錢，即使收費開關是開的** —— 沒有便當就沒有費用。
 * 訂了但不收費（便當送到了才請假）算份數不算金額，那正是規則 3 的人工裁量。
 */
export function draftTotals(rows: MealDraftRow[]): {
  ordered: number;
  chargeable: number;
  amount: number;
} {
  const orderedRows = rows.filter((row) => row.ordered);
  const chargeableRows = orderedRows.filter((row) => row.chargeable);

  return {
    ordered: orderedRows.length,
    chargeable: chargeableRows.length,
    amount: chargeableRows.reduce((sum, row) => sum + row.unitPrice, 0),
  };
}

/** 這校還能改的列：沒開帳單、也不是別校訂的 */
export const isEditable = (row: MealDraftRow): boolean =>
  !row.settled && row.otherCampusName === null;

/**
 * 送出用的 rows。
 *
 * **沒訂的也要送** —— 明確記一筆 `ordered: false` 比「沒有那一列」好查，
 * 「那天到底是沒訂還是沒人處理」是行政真的會問的問題。
 *
 * 改不了的先濾掉：後端本來就會擋並回報，前端不送省一趟無效寫入。
 */
export function draftToBatchRows(rows: MealDraftRow[]): MealBatchRow[] {
  return rows.filter(isEditable).map((row) => ({
    studentId: row.studentId,
    ordered: row.ordered,
    chargeable: row.chargeable,
    unitPrice: row.unitPrice,
    // **清空要送 null**：送 undefined 後端會當成「沒給」而保留原值，備註就清不掉
    note: row.note.trim() || null,
  }));
}

/** 當日名單依班級分章（A6 `.chap`）。章依班名排序，沒班級的放最後；章內維持 API 的姓名順序 */
export function mealChapters(rows: MealDraftRow[]): { name: string; rows: MealDraftRow[] }[] {
  const byName = new Map<string, MealDraftRow[]>();
  for (const row of rows) byName.set(row.chapter, [...(byName.get(row.chapter) ?? []), row]);
  return [...byName]
    .map(([name, list]) => ({ name, rows: list }))
    .sort((a, b) =>
      a.name === '' ? 1 : b.name === '' ? -1 : a.name.localeCompare(b.name, 'zh-Hant'),
    );
}

/**
 * 每日名單的排法（#3100，擁有者 12-18）：隨堂點名的分校按班分章（`mealChapters`）；
 * 日到班的分校看的是「今天到班的人」，有課的人一張名單按姓名排（`roster: true`），「沒課但有訂」那章照舊放最後。
 */
export function mealTables(
  rows: MealDraftRow[],
  daily: boolean,
): { name: string; rows: MealDraftRow[]; roster: boolean }[] {
  const chapters = mealChapters(rows).map((c) => ({ ...c, roster: false }));
  if (!daily) return chapters;
  const withClass = rows
    .filter((r) => r.chapter !== '')
    .sort((a, b) => a.studentName.localeCompare(b.studentName, 'zh-Hant'));
  return [
    ...(withClass.length > 0 ? [{ name: '', rows: withClass, roster: true }] : []),
    ...chapters.filter((c) => c.name === ''),
  ];
}

/** 這一章訂了幾位（A6 章頭「訂 6／7」的分子） */
export function chapterOrdered(rows: MealDraftRow[]): number {
  return rows.filter((row) => row.ordered).length;
}

/** `YYYY-MM-DD` → `M/D`（A6 不補零） */
export function monthDay(day: string): string {
  return `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
}

/** 單日的叫法：`M/D（週）`，不是今年就帶年 `YYYY/M/D（週）`（#3085，擁有者 12-17「月份要標上年份」） */
export function dayLabel(day: string, today: string): string {
  const year = day.slice(0, 4) === today.slice(0, 4) ? '' : `${day.slice(0, 4)}/`;
  return `${year}${monthDay(day)}（${weekdayLabel(day)}）`;
}

/** `yyyy-MM` → `YYYY 年 M 月`（月份一律帶年，#3085） */
export function monthLabel(month: string): string {
  return `${month.slice(0, 4)} 年 ${Number(month.slice(5, 7))} 月`;
}

/** 可編輯的四個欄位壓成一個字串 —— 跟載入當下的快照比，就知道這列有沒有被改過 */
function draftKey(row: MealDraftRow): string {
  return `${row.ordered}|${row.chargeable}|${row.unitPrice}|${row.note}`;
}

/** 載入當下的快照（studentId → 欄位字串），給 `changedCount` 比對 */
export function draftSnapshot(rows: MealDraftRow[]): ReadonlyMap<string, string> {
  return new Map(rows.map((row) => [row.studentId, draftKey(row)]));
}

/**
 * 跟載入當下比，被改過的有幾列（A6 確認列「改了 N 位」）。
 * 改了又改回原值＝沒改；已結算的列鎖住、改不了，不算。
 */
export function changedCount(rows: MealDraftRow[], baseline: ReadonlyMap<string, string>): number {
  return rows.filter((row) => isEditable(row) && baseline.get(row.studentId) !== draftKey(row))
    .length;
}

/** 還沒存過的（`recordId === null`）且沒被鎖住的列數 —— 「N 位還沒確認」 */
export function unhandledCount(rows: MealDraftRow[]): number {
  return rows.filter((row) => isEditable(row) && row.recordId === null).length;
}

/** 區間依日期分章（A6 `.chap`）。維持後端的新到舊（分頁也是照這個順序切的） */
export function mealDayChapters(rows: MealDraftRow[]): { date: string; rows: MealDraftRow[] }[] {
  const byDate = new Map<string, MealDraftRow[]>();
  for (const row of rows) byDate.set(row.mealDate, [...(byDate.get(row.mealDate) ?? []), row]);
  return [...byDate]
    .map(([date, list]) => ({ date, rows: list }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

const WEEKDAY = ['日', '一', '二', '三', '四', '五', '六'];

/** `YYYY-MM-DD` → 週幾（一～日）。用 UTC 算，不吃瀏覽器時區 */
export function weekdayLabel(day: string): string {
  return WEEKDAY[new Date(`${day}T00:00:00Z`).getUTCDay()];
}

/**
 * CSV 公式注入（#2488，OWASP）：開頭（可帶前置空白）是 = + - @，或開頭是 tab／CR 的字串，
 * Excel／Numbers 會當公式執行 —— 前面補一個單引號讓它當文字。規則同 API 的 `lib/csv.ts`
 * （伺服器出的 CSV 走那支；前端自己組的只有這裡）。
 */
const CSV_FORMULA = /^\s*[=+\-@]|^[\t\r]/;

/** CSV 一格：擋公式前綴；有逗號、引號、換行就包引號（姓名、備註是行政打的字） */
function csvCell(value: string): string {
  const text = CSV_FORMULA.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/**
 * 區間查詢的匯出（#1314 ME3，A6 meals「匯出 CSV」）：供對帳用，所以照日期、學生排，
 * 寫出訂不訂、收不收、單價、結算沒。備註是行政內部用的，管理端照寫（家長端不回）。
 * 開頭帶 BOM，Excel 才認得 UTF-8。
 */
export function mealRangeCsv(rows: readonly MealRosterRow[]): string {
  const yn = (v: boolean | null) => (v === null ? '' : v ? '是' : '否');
  const body = [...rows]
    .sort((a, b) =>
      a.mealDate === b.mealDate
        ? a.studentName.localeCompare(b.studentName, 'zh-Hant')
        : a.mealDate < b.mealDate
          ? -1
          : 1,
    )
    .map((r) =>
      [
        r.mealDate,
        r.studentName,
        yn(r.ordered),
        yn(r.chargeable),
        r.unitPrice === null ? '' : String(r.unitPrice),
        r.settled ? '已開帳單' : '還沒開帳單',
        r.note ?? '',
      ]
        .map(csvCell)
        .join(','),
    );
  return (
    '\uFEFF' + ['日期,學生,訂餐,收費,單價,開帳單,備註', ...body, TAIPEI_TIME_NOTE].join('\r\n')
  );
}

/** 月總覽的一天（一天一列） */
export interface MonthDayRow {
  date: string;
  /** 訂幾份 */
  ordered: number;
  /** 要收費幾份（訂了且收費） */
  chargeable: number;
  /** 小計：要收費那些的單價加總 */
  amount: number;
  /** 這天有幾筆餐記錄（含沒訂的） */
  recorded: number;
  /** 其中已開進帳單的筆數 */
  settled: number;
  /** 還沒處理＝這天一筆記錄都沒有；已開帳單＝記錄全部已結算；其餘是「N 份」 */
  state: 'unhandled' | 'saved' | 'billed';
}

/**
 * 一整個月的餐記錄 → 一天一列。**有課的日子才列**：`sessionDates` 是這個月有課的日期（課表那支），
 * 再併上有餐記錄的日子（沒課但記過餐的日子不能憑空消失）。依日期由早到晚。
 *
 * 「還沒處理」＝這天沒有任何記錄。沒有精確的有課人數可比（課表回的是每堂在籍人數，同一學生兩堂會重複），
 * 所以不判「部分沒處理」—— 進那天的名單才看得到誰還沒確認。
 */
export function aggregateMonth(
  records: readonly MealRosterRow[],
  sessionDates: Iterable<string>,
): MonthDayRow[] {
  const byDate = new Map<string, MonthDayRow>();
  const row = (date: string): MonthDayRow => {
    let r = byDate.get(date);
    if (!r) {
      r = {
        date,
        ordered: 0,
        chargeable: 0,
        amount: 0,
        recorded: 0,
        settled: 0,
        state: 'unhandled',
      };
      byDate.set(date, r);
    }
    return r;
  };
  for (const date of sessionDates) row(date);
  for (const rec of records) {
    const r = row(rec.mealDate);
    r.recorded += 1;
    if (rec.settled) r.settled += 1;
    if (rec.ordered === true) {
      r.ordered += 1;
      if (rec.chargeable === true) {
        r.chargeable += 1;
        r.amount += rec.unitPrice ?? 0;
      }
    }
  }
  for (const r of byDate.values()) {
    r.state = r.recorded === 0 ? 'unhandled' : r.settled === r.recorded ? 'billed' : 'saved';
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** 查學生（#3118）的一個月：一列一個數，點開是那個月的逐日 */
export interface StudentMonthRow {
  /** `yyyy-MM` */
  month: string;
  /** 訂幾份 */
  ordered: number;
  /** 其中要收費的份數 */
  chargeable: number;
  /** 要收費那些的單價加總 */
  amount: number;
  /** 要收費、已開進帳單的份數 */
  billed: number;
  /** 要收費、還沒開帳單的份數 */
  unbilled: number;
  /** 這個月的餐記錄（含不訂的），由早到晚；空＝還沒有 */
  days: MealRosterRow[];
}

/**
 * 一位學生一段期間的餐記錄 → 按月一列（#3118，照月總覽在前端聚合）。期間內每個月都列，沒記錄的月 `days` 是空的
 * （畫「還沒有」）。開帳只看要收費的：不收費的那份本來就不進帳單，不算「還沒開」。
 */
export function aggregateStudentMonths(
  records: readonly MealRosterRow[],
  dateFrom: string,
  dateTo: string,
): StudentMonthRow[] {
  const months = new Map<string, StudentMonthRow>();
  for (let m = dateFrom.slice(0, 7); m <= dateTo.slice(0, 7);) {
    months.set(m, {
      month: m,
      ordered: 0,
      chargeable: 0,
      amount: 0,
      billed: 0,
      unbilled: 0,
      days: [],
    });
    const [y, mo] = m.split('-').map(Number);
    m = mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
  }
  const sorted = [...records].sort((a, b) => a.mealDate.localeCompare(b.mealDate));
  for (const rec of sorted) {
    const r = months.get(rec.mealDate.slice(0, 7));
    if (!r) continue;
    r.days.push(rec);
    if (rec.ordered !== true) continue;
    r.ordered += 1;
    if (rec.chargeable !== true) continue;
    r.chargeable += 1;
    r.amount += rec.unitPrice ?? 0;
    if (rec.settled) r.billed += 1;
    else r.unbilled += 1;
  }
  return [...months.values()];
}
