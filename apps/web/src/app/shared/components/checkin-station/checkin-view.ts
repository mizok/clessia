import { HttpErrorResponse } from '@angular/common/http';

import type { DailyCheckinConfirmation } from '@core/daily-checkins.service';

/**
 * 打卡結果要對學生講的話（#1127，設計稿 b6 pub-qr-checkin）。純函式：元件只管流程與倒數。
 *
 * **每一句都照實際紀錄講**（`attendance` 是寫完之後讀回的）—— 「已記出席」說錯了，
 * 學生會以為不用再做什麼；「這次沒有記到」不說，學生會以為打過了。
 */
export interface CheckinView {
  tone: 'ok' | 'leave';
  headline: string;
  summary: string;
  note: string | null;
  rows: Array<{ sessionId: string; time: string; className: string; label: string }>;
}

export interface CheckinFailure {
  title: string;
  note: string;
  /** 離線：同一張卡再掃一次就好，按鈕叫「再掃一次」不叫「下一位」 */
  retry: boolean;
  /** `unreadable`＝這張卡讀不到學生：機台畫那張大圖（#2701）；其他失敗維持警示圖示 */
  kind?: 'unreadable';
  /** 機台本身的問題（日期不對、已登出）：後面每個人都會失敗，視窗一直留到修好（#3591） */
  stay?: boolean;
}

/**
 * 刷到之後的大視窗（#3591）：字照 `checkinView`，只拆成「名字／狀態／要做的事」三層，站遠也看得到。
 * 要學生去做事的（`action`）留 5 秒，其他 2 秒。
 */
export interface CheckinPopup {
  name: string;
  title: string;
  /** ok＝綠色「到了」；muted＝灰色（請假、已經打過卡） */
  tone: 'ok' | 'muted';
  /** 要學生去做的那一句，放大 */
  action: string | null;
  detail: string | null;
  /** 今天的課只寫第一堂，小字 */
  firstClass: string | null;
  seconds: 2 | 5;
  /** 「剛剛到的」那一列名字底下的小字。待繳費只寫第一堂，不寫「辦手續」（大家都看得到） */
  listLabel: string;
}

/** 失敗也走大視窗：卡的問題「請找櫃台」，沒網路「請再刷一次」 */
export function failureAction(f: CheckinFailure): string {
  return f.retry ? '請再刷一次' : '請找櫃台';
}

const hhmm = (time: string) => time.slice(0, 5);

/** 打卡時間用台北時鐘講（機台可能是任何時區設定的平板） */
export function taipeiClock(iso: string): string {
  return new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(iso));
}

type Session = DailyCheckinConfirmation['todaySessions'][number];

function rowLabel(s: Session, r: DailyCheckinConfirmation): string {
  switch (s.attendance) {
    case 'present':
      return '已記出席';
    case 'on_leave':
      return '請假（不變）';
    case 'absent':
      return '已記缺席';
    default:
      if (s.onLeave) return '請假';
      // 日到班刷卡只算還沒下課的課（#3227）
      return r.attendanceMode === 'daily_checkin' && hhmm(s.endTime) <= taipeiClock(r.checkedInAt)
        ? '已下課，不記出席'
        : '等老師點名';
  }
}

export function checkinView(r: DailyCheckinConfirmation): CheckinView {
  const view = baseView(r);
  // 老師先標了到班、這次掃碼改成掃碼紀錄（#2708）：同一行 note 說一句，不另開區塊
  return r.upgradedFromManual
    ? {
        ...view,
        note: ['老師先幫你記了到班，已改為刷卡紀錄。', view.note].filter(Boolean).join(''),
      }
    : view;
}

function baseView(r: DailyCheckinConfirmation): CheckinView {
  const name = r.student.name;
  const at = taipeiClock(r.checkedInAt);
  const sessions = r.todaySessions;
  const rows = sessions.map((s) => ({
    sessionId: s.sessionId,
    time: `${hhmm(s.startTime)}–${hhmm(s.endTime)}`,
    className: s.className,
    label: rowLabel(s, r),
  }));
  const allOnLeave = sessions.length > 0 && sessions.every((s) => s.onLeave);
  const allPresent = sessions.length > 0 && sessions.every((s) => s.attendance === 'present');

  // 待繳費（擁有者 R38，#3376）：只請他去櫃檯，不寫原因，旁邊的人看得到這個畫面。重掃也一樣
  if (r.seeCounter) {
    return {
      tone: 'ok',
      headline: `${name}，已到班`,
      summary: '上課前請到櫃檯辦理手續',
      note: null,
      rows,
    };
  }

  if (r.alreadyCheckedIn) {
    return {
      tone: 'ok',
      headline: `${name} 今天 ${at} 已經打過卡了`,
      summary: '不用再打。',
      note: null,
      rows,
    };
  }

  const headline = `${name}，${at} 到班`;
  if (sessions.length === 0) {
    return {
      tone: 'ok',
      headline,
      summary: '今天沒有你的課。',
      note: '到班時間記下來了，但不會記任何一堂出席。來補課或自習的話，請找櫃台。',
      rows,
    };
  }
  if (allOnLeave) {
    return {
      tone: 'leave',
      headline,
      summary: '你今天請假了，請假的課不會改成出席。',
      note: '要來上課的話，請找櫃台銷假。',
      rows,
    };
  }
  if (r.attendanceMode === 'per_session') {
    return {
      tone: 'ok',
      headline,
      summary: '到班時間記下來了，出席由老師上課時點名。',
      note: null,
      rows,
    };
  }
  return {
    tone: 'ok',
    headline,
    // 日到班但有堂沒記到（當天課堂還沒生成、或請假）—— 不說「都記出席了」
    summary: allPresent ? '今天的課都記出席了。' : '到班時間記下來了。',
    note: sessions.some((s) => s.onLeave)
      ? '請假的課不會改成出席；要來上課的話，請找櫃台銷假。'
      : null,
    rows,
  };
}

export function checkinPopup(r: DailyCheckinConfirmation): CheckinPopup {
  const name = r.student.name;
  const at = taipeiClock(r.checkedInAt);
  const sessions = r.todaySessions;
  const first = sessions[0];
  const firstClass = first ? `${hhmm(first.startTime)} ${first.className}` : null;
  const upgraded = r.upgradedFromManual ? '老師先幫你記了到班，已改為刷卡紀錄。' : '';
  const pop = (p: Partial<CheckinPopup>): CheckinPopup => {
    const action = p.action ?? null;
    return {
      name,
      title: '到了',
      tone: 'ok',
      firstClass: firstClass && `${at} 到班・第一堂 ${firstClass}`,
      listLabel: firstClass ?? '',
      ...p,
      action,
      detail: [upgraded, p.detail].filter(Boolean).join('') || null,
      seconds: action ? 5 : 2,
    };
  };
  if (r.seeCounter) return pop({ action: '上課前請到櫃檯辦理手續' });
  if (r.alreadyCheckedIn) {
    return pop({
      title: `今天 ${at} 已經打過卡了`,
      tone: 'muted',
      detail: '不用再打。',
      firstClass: null,
      listLabel: '已經打過卡了',
    });
  }
  if (sessions.length === 0) {
    return pop({
      action: '來補課或自習的話，請找櫃台',
      detail: '今天沒有你的課。到班時間記下來了，但不會記任何一堂出席。',
      firstClass: `${at} 到班`,
      listLabel: '今天沒有課',
    });
  }
  if (sessions.every((s) => s.onLeave)) {
    return pop({
      title: '今天請假',
      tone: 'muted',
      action: '要來上課的話，請找櫃台銷假',
      detail: '到班時間記下來了，請假的課不會改成出席。',
      firstClass: `${at} 到班`,
      listLabel: '請假',
    });
  }
  if (r.attendanceMode === 'per_session') {
    return pop({ detail: '到班時間記下來了，出席由老師上課時點名。' });
  }
  return sessions.some((s) => s.onLeave)
    ? pop({ action: '請假的課不會改成出席；要來上課的話，請找櫃台銷假' })
    : pop({});
}

export function checkinFailure(err: unknown): CheckinFailure {
  const status = err instanceof HttpErrorResponse ? err.status : -1;
  if (status === 0) {
    return {
      title: '這次沒有記到',
      note: '這台裝置沒有網路。請確認 Wi-Fi 後再掃一次；一直不行就請找櫃台登記到班。',
      retry: true,
    };
  }
  // 到班卡（#1100 #42）：作廢的卡、已停用的舊卡（#2053） —— 講清楚是卡的問題，學生才知道去找櫃台換
  const code =
    err instanceof HttpErrorResponse ? (err.error as { code?: string } | null)?.code : null;
  if (status === 409 && code === 'CARD_REVOKED') {
    return {
      title: '這張卡已經作廢',
      note: '可能是掛失後補發過新卡。請找櫃台補發，櫃台可以先幫你登記到班。',
      retry: false,
    };
  }
  // 停用學生（#2706）：卡是對的、人已停用 —— 不是「讀不到」，也不給「再掃一次」
  if (status === 409 && code === 'STUDENT_INACTIVE') {
    return {
      title: '這位學生已停用',
      note: '請找櫃台確認，櫃台可以先幫你處理。',
      retry: false,
    };
  }
  // 退班、停權、報名被移除（擁有者 R15、R18、R38）：不講原因，旁邊的人看得到這個畫面
  if (status === 403 && code === 'CARD_BLOCKED') {
    return {
      title: '這張卡目前不能刷',
      note: '請洽櫃檯',
      retry: false,
    };
  }
  if (status === 409 && code === 'LEGACY_CARD') {
    return {
      title: '這是舊版的卡',
      note: '舊版的卡已經停用，請找櫃台發新卡。櫃台可以先幫你登記到班。',
      retry: false,
    };
  }
  if (status === 400 || status === 404) {
    return {
      title: '這張卡讀不到學生',
      note: '不是本補習班的學生證，或卡已經停用。請找櫃台確認，櫃台可以先幫你登記到班。',
      retry: false,
      kind: 'unreadable',
    };
  }
  // #3212：機台只收今天的卡 —— 日期對不上是這台裝置的時間錯了，不是學生的問題
  if (status === 403 && code === 'KIOSK_DATE_MISMATCH') {
    return {
      title: '這台裝置的日期不對',
      note: '請通知櫃台調整裝置時間。櫃台可以先幫你登記到班。',
      retry: false,
      stay: true,
    };
  }
  if (status === 403) {
    return {
      title: '這張卡不能在這裡打卡',
      note: '可能是別的分校的學生。請找櫃台確認，櫃台可以先幫你登記到班。',
      retry: false,
    };
  }
  if (status === 401) {
    return { title: '機台已登出', note: '請通知櫃台重新登入這台機台。', retry: false, stay: true };
  }
  return {
    title: '這次沒有記到',
    note: '打卡失敗，請再掃一次；一直不行就請找櫃台登記到班。',
    retry: true,
  };
}
