/**
 * 課務異動紀錄：把 `schedule_changes` 的原值/新值組成人看得懂的一句話。
 *
 * 各種異動類型的顯示邏輯不同 —— 停課只需要類型本身，代課要人名對照，調課要日期與時段，
 * 改時間只要時段（重複顯示日期是噪音）。這裡集中處理，前端只負責排版。
 */

/**
 * `schedule_changes.change_type` 的**唯一真相**（對齊 DB 的 `schedule_change_type` enum，
 * 2026-09-07 查 `pg_enum` 確認六個，#1109 加 `creation` 成七個）。
 *
 * ⚠️ **加一個新的異動類型時，只改這裡。** 之前這份清單在 API 側被抄了四份
 * （回應 schema、查詢 schema、`mapSession` 的 cast、`summarise` 的 switch），
 * 而 `time_change` 在其中一份漏了將近半年，`makeup` 上線當天就漏了四份 ——
 * **沒有人記得改六個地方**（issue #605）。
 */
export const SCHEDULE_CHANGE_TYPES = [
  'reschedule',
  'substitute',
  'cancellation',
  'uncancel',
  'time_change',
  'makeup',
  'creation',
] as const;

/**
 * 歷程上看得到的類型。#1109 前比 DB 多一個合成的 `creation`；
 * `POST /api/sessions` 加開的課堂開始真的寫 `creation` 列之後，兩份就一樣了。
 * 合成的那筆仍然存在（批次產生的課堂沒有那一列），由 `GET /:id/changes` 在沒有真列時補上。
 */
export const SESSION_HISTORY_TYPES = SCHEDULE_CHANGE_TYPES;

export type ChangeType = (typeof SESSION_HISTORY_TYPES)[number];

export interface ChangeLogRow {
  readonly id: string;
  readonly session_id: string;
  readonly change_type: ChangeType;
  readonly original_session_date: string | null;
  readonly original_start_time: string | null;
  readonly original_end_time: string | null;
  readonly new_session_date: string | null;
  readonly new_start_time: string | null;
  readonly new_end_time: string | null;
  readonly original_teacher_name: string | null;
  readonly operation_source: string;
  readonly batch_id?: string | null;
  /** #2759：只有 `GET /changes`（change-log-sql）帶；其他查詢沒選就是 undefined */
  readonly class_id?: string | null;
  readonly notified_count?: number | null;
  readonly read_count?: number | null;
  readonly notify_error?: string | null;
  readonly reason: string | null;
  readonly created_by_name: string | null;
  readonly created_at: string;
  readonly sessions: unknown;
  readonly staff: unknown;
}

export interface ChangeLogEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly changeType: ChangeType;
  readonly summary: string;
  readonly sessionDate: string | null;
  /** 該堂現在的開始時間（HH:mm）；課堂被調課後是新時間。取不到（教師端查詢沒帶）為 null */
  readonly sessionStartTime: string | null;
  readonly className: string | null;
  readonly reason: string | null;
  readonly createdByName: string | null;
  readonly createdAt: string;
  readonly isBatch: boolean;
  /** 同一批共用（#1195）；單堂與舊資料為 null */
  readonly batchId: string | null;
  /** 該堂的班（#2759：一批跨班時，前端依班加總通知數） */
  readonly classId: string | null;
  /** 通知到幾位家長（該堂所屬班）；null＝還沒寫回（背景在跑）或查詢沒帶（#2759） */
  readonly notifiedCount: number | null;
  /** 其中已讀幾位；notifiedCount 為 null 時也是 null */
  readonly readCount: number | null;
  /** 最後一次發家長通知失敗的原因；null＝沒有失敗 */
  readonly notifyError: string | null;
}

function firstRelation(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) return (value[0] as Record<string, unknown>) ?? null;
  if (value && typeof value === 'object') return value as Record<string, unknown>;
  return null;
}

/** 'HH:mm:ss' → 'HH:mm' */
function hhmm(value: string | null): string | null {
  return value ? value.slice(0, 5) : null;
}

/** 'YYYY-MM-DD' → 'MM/DD'（同一畫面內年份多半相同，省略以減少噪音） */
function md(value: string | null): string | null {
  return value ? value.slice(5).replace('-', '/') : null;
}

/** 把日期與時段組成 '08/12 19:00–21:00'；缺任一段就只回傳有的部分。 */
function moment(date: string | null, start: string | null, end: string | null): string | null {
  const time = start && end ? `${hhmm(start)}–${hhmm(end)}` : (hhmm(start) ?? null);
  const day = md(date);
  if (day && time) return `${day} ${time}`;
  return day ?? time;
}

function summarise(row: ChangeLogRow): string {
  const substitute = firstRelation(row.staff);

  switch (row.change_type) {
    case 'cancellation':
      return '停課';
    case 'uncancel':
      return '恢復上課';
    case 'creation':
      return '建立課堂';
    case 'substitute': {
      const from = row.original_teacher_name ?? '未指定';
      const to = (substitute?.['display_name'] as string | undefined) ?? '未指定';
      return `代課：${from} → ${to}`;
    }
    case 'reschedule': {
      const before = moment(
        row.original_session_date,
        row.original_start_time,
        row.original_end_time,
      );
      const after = moment(row.new_session_date, row.new_start_time, row.new_end_time);
      // 缺原值時只顯示新值 —— 輸出 'null → 08/15' 比資訊不全更糟
      if (!before) return after ? `調課：改為 ${after}` : '調課';
      return after ? `調課：${before} → ${after}` : `調課：原 ${before}`;
    }
    case 'time_change': {
      // 改時間不動日期，重複顯示日期是噪音
      const before = moment(null, row.original_start_time, row.original_end_time);
      const after = moment(null, row.new_start_time, row.new_end_time);
      if (!before) return after ? `改時間：改為 ${after}` : '改時間';
      return after ? `改時間：${before} → ${after}` : `改時間：原 ${before}`;
    }
    case 'makeup':
      // 只回類型本身，跟 `cancellation` / `uncancel` 一致 —— 被補的是哪一堂寫在
      // `reason`（寫入端點填的 `補 YYYY-MM-DD 停課`）並且獨立顯示，
      // 摘要再講一次是重複。要在摘要裡帶出目標課堂的話得 join
      // `sessions.makeup_for_session_id`，那是另一支查詢（issue #605 有記）。
      return '補課';
    default:
      return '異動';
  }
}

export function describeChange(row: ChangeLogRow): ChangeLogEntry {
  const session = firstRelation(row.sessions);
  const classRow = session ? firstRelation(session['classes']) : null;

  return {
    id: row.id,
    sessionId: row.session_id,
    changeType: row.change_type,
    summary: summarise(row),
    sessionDate: (session?.['session_date'] as string | null) ?? null,
    sessionStartTime: hhmm((session?.['start_time'] as string | null) ?? null),
    className: (classRow?.['name'] as string | null) ?? null,
    reason: row.reason,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    isBatch: row.operation_source === 'batch',
    batchId: row.batch_id ?? null,
    classId: row.class_id ?? null,
    notifiedCount: row.notified_count ?? null,
    readCount: row.read_count ?? null,
    notifyError: row.notify_error ?? null,
  };
}
