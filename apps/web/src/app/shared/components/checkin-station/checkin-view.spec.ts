import { HttpErrorResponse } from '@angular/common/http';
import { describe, expect, it } from 'vitest';

import type { DailyCheckinConfirmation } from '@core/daily-checkins.service';
import { checkinFailure, checkinPopup, checkinView, failureAction } from './checkin-view';

type Session = DailyCheckinConfirmation['todaySessions'][number];
const s = (id: string, start: string, over: Partial<Session> = {}): Session => ({
  sessionId: id,
  className: `班${id}`,
  startTime: start,
  endTime: '18:30:00',
  onLeave: false,
  attendance: 'present',
  ...over,
});
const base = (over: Partial<DailyCheckinConfirmation> = {}): DailyCheckinConfirmation => ({
  id: 'c1',
  studentId: 'stu',
  campusId: 'c',
  checkinDate: '2026-10-03',
  checkedInAt: '2026-10-03T09:40:00Z', // 台北 17:40
  student: { name: '盧睿哲' },
  alreadyCheckedIn: false,
  attendanceMode: 'daily_checkin',
  todaySessions: [s('a', '17:00:00')],
  ...over,
});

/** 設計稿 b6 pub-qr-checkin 的每一種結果 */
describe('checkinView（#1127）', () => {
  it('ok（日到班、全部記到）：名字＋台北時間到班，「都記出席了」，每堂「已記出席」', () => {
    const v = checkinView(base());
    expect(v.headline).toBe('盧睿哲，17:40 到班');
    expect(v.summary).toBe('今天的課都記出席了。');
    expect(v.rows).toEqual([
      { sessionId: 'a', time: '17:00–18:30', className: '班a', label: '已記出席' },
    ]);
  });

  it('日到班但有堂沒記到（課堂還沒生成）：不說「都記出席了」', () => {
    const v = checkinView(base({ todaySessions: [s('a', '17:00:00', { attendance: null })] }));
    expect(v.summary).toBe('到班時間記下來了。');
    expect(v.rows[0]?.label).toBe('等老師點名');
  });

  it('刷卡時已經下課的那堂：「已下課，不記出席」，不說等老師點名（#3227）', () => {
    const over = s('a', '16:00:00', { endTime: '17:40:00', attendance: null });
    const v = checkinView(base({ todaySessions: [over, s('b', '18:00:00')] }));
    expect(v.rows.map((r) => r.label)).toEqual(['已下課，不記出席', '已記出席']);
    expect(v.summary).toBe('到班時間記下來了。');
  });

  it('per-session：出席由老師點名', () => {
    const v = checkinView(
      base({
        attendanceMode: 'per_session',
        todaySessions: [s('a', '17:00:00', { attendance: null })],
      }),
    );
    expect(v.summary).toContain('出席由老師上課時點名');
    expect(v.rows[0]?.label).toBe('等老師點名');
  });

  it('again：講第一次的時間、不用再打', () => {
    const v = checkinView(base({ alreadyCheckedIn: true }));
    expect(v.headline).toBe('盧睿哲 今天 17:40 已經打過卡了');
    expect(v.summary).toBe('不用再打。');
  });

  it.each([false, true])(
    '待繳費（R38，#3376）：說已到班、請他到櫃檯，不提繳費；重掃＝%s 也一樣，別班照列',
    (alreadyCheckedIn) => {
      const v = checkinView(base({ seeCounter: true, alreadyCheckedIn }));
      expect(v.headline).toBe('盧睿哲，已到班');
      expect(v.summary).toBe('上課前請到櫃檯辦理手續');
      expect(v.note).toBeNull();
      expect(v.rows.map((r) => r.label)).toEqual(['已記出席']);
      expect(JSON.stringify(v)).not.toMatch(/繳費|欠/);
    },
  );

  it('升級（老師先標、現在掃碼）：照首次到班講，note 說已改為刷卡紀錄；其他 note 接在後面', () => {
    const v = checkinView(base({ upgradedFromManual: true }));
    expect(v.headline).toContain('到班');
    expect(v.note).toBe('老師先幫你記了到班，已改為刷卡紀錄。');
    const none = checkinView(base({ upgradedFromManual: true, todaySessions: [] }));
    expect(none.note).toContain('老師先幫你記了到班，已改為刷卡紀錄。');
    expect(none.note).toContain('不會記任何一堂出席');
  });

  it('noclass：記下到班、不記出席、找櫃台', () => {
    const v = checkinView(base({ todaySessions: [] }));
    expect(v.summary).toBe('今天沒有你的課。');
    expect(v.note).toContain('不會記任何一堂出席');
  });

  it('leave（全部請假）：請假的課不會改成出席、找櫃台銷假', () => {
    const v = checkinView(
      base({ todaySessions: [s('a', '17:00:00', { onLeave: true, attendance: 'on_leave' })] }),
    );
    expect(v.tone).toBe('leave');
    expect(v.summary).toContain('請假的課不會改成出席');
    expect(v.note).toContain('銷假');
    expect(v.rows[0]?.label).toBe('請假（不變）');
  });

  it('一堂請假、一堂出席：照實際紀錄逐堂講，並提醒銷假', () => {
    const v = checkinView(
      base({
        todaySessions: [
          s('a', '17:00:00'),
          s('b', '19:00:00', { onLeave: true, attendance: null }),
        ],
      }),
    );
    expect(v.rows.map((r) => r.label)).toEqual(['已記出席', '請假']);
    expect(v.summary).toBe('到班時間記下來了。');
    expect(v.note).toContain('銷假');
  });
});

describe('checkinFailure', () => {
  const err = (status: number) => new HttpErrorResponse({ status });

  it('offline（status 0）：明說這次沒有記到，給「再掃一次」', () => {
    expect(checkinFailure(err(0))).toMatchObject({ title: '這次沒有記到', retry: true });
  });

  it.each([400, 404])('invalid（%i）：這張卡讀不到學生', (status) => {
    expect(checkinFailure(err(status))).toMatchObject({ title: '這張卡讀不到學生', retry: false });
  });

  it('403 退班、停權、報名被移除（CARD_BLOCKED）：請洽櫃檯、不給重試；其他 403 還是講分校（#3277）', () => {
    const blocked = new HttpErrorResponse({ status: 403, error: { code: 'CARD_BLOCKED' } });
    expect(checkinFailure(blocked)).toEqual({
      title: '這張卡目前不能刷',
      note: '請洽櫃檯',
      retry: false,
    });
    expect(checkinFailure(err(403)).title).toBe('這張卡不能在這裡打卡');
  });

  it('409 到班卡（#1100 #42）：作廢的卡、舊版卡各講各的，都不給重試', () => {
    const conflict = (code: string) => new HttpErrorResponse({ status: 409, error: { code } });
    expect(checkinFailure(conflict('CARD_REVOKED'))).toMatchObject({
      title: '這張卡已經作廢',
      retry: false,
    });
    expect(checkinFailure(conflict('STUDENT_INACTIVE'))).toMatchObject({
      title: '這位學生已停用',
      retry: false,
    });
    expect(checkinFailure(conflict('LEGACY_CARD'))).toMatchObject({
      title: '這是舊版的卡',
      retry: false,
    });
  });

  it('403 日期不符：講裝置日期，不講別分校（#3212）', () => {
    const view = checkinFailure(
      new HttpErrorResponse({ status: 403, error: { code: 'KIOSK_DATE_MISMATCH' } }),
    );
    expect(view.title).toBe('這台裝置的日期不對');
    expect(view.note).not.toContain('分校');
    expect(view.retry).toBe(false);
  });

  it('403：不能在這裡打卡；401：機台已登出', () => {
    expect(checkinFailure(err(403)).title).toContain('不能在這裡打卡');
    expect(checkinFailure(err(401)).title).toBe('機台已登出');
  });
});

/** #3591 大視窗：名字／狀態／要做的事；要做事的留 5 秒，其他 2 秒 */
describe('checkinPopup（#3591）', () => {
  it('到了：綠色、2 秒、只寫第一堂；清單小字是第一堂', () => {
    const p = checkinPopup(base({ todaySessions: [s('a', '17:00:00'), s('b', '19:00:00')] }));
    expect(p).toMatchObject({
      name: '盧睿哲',
      title: '到了',
      tone: 'ok',
      action: null,
      seconds: 2,
      firstClass: '17:40 到班・第一堂 17:00 班a',
      listLabel: '17:00 班a',
    });
  });

  it('待繳費：放大「上課前請到櫃檯辦理手續」、5 秒；清單不寫辦手續', () => {
    const p = checkinPopup(base({ seeCounter: true }));
    expect(p).toMatchObject({
      action: '上課前請到櫃檯辦理手續',
      seconds: 5,
      listLabel: '17:00 班a',
    });
  });

  it('全部請假：灰色「今天請假」，不寫「到了」；放大銷假、5 秒', () => {
    const p = checkinPopup(base({ todaySessions: [s('a', '17:00:00', { onLeave: true })] }));
    expect(p).toMatchObject({
      title: '今天請假',
      tone: 'muted',
      action: '要來上課的話，請找櫃台銷假',
      seconds: 5,
      listLabel: '請假',
    });
  });

  it('已經打過卡：不寫「到了」、灰色、2 秒', () => {
    const p = checkinPopup(base({ alreadyCheckedIn: true }));
    expect(p).toMatchObject({ title: '今天 17:40 已經打過卡了', tone: 'muted', seconds: 2 });
  });

  it('今天沒有課：放大找櫃台、5 秒；老師先記過的那句併在小字', () => {
    const p = checkinPopup(base({ todaySessions: [], upgradedFromManual: true }));
    expect(p).toMatchObject({
      action: '來補課或自習的話，請找櫃台',
      seconds: 5,
      listLabel: '今天沒有課',
    });
    expect(p.detail).toMatch(/^老師先幫你記了到班，已改為刷卡紀錄。今天沒有你的課/);
  });

  it('失敗：卡的問題「請找櫃台」、沒網路「請再刷一次」；日期不對與登出一直留著', () => {
    const http = (status: number, code?: string) =>
      new HttpErrorResponse({ status, error: code ? { code } : null });
    expect(failureAction(checkinFailure(http(404)))).toBe('請找櫃台');
    expect(failureAction(checkinFailure(http(0)))).toBe('請再刷一次');
    expect(checkinFailure(http(403, 'KIOSK_DATE_MISMATCH')).stay).toBe(true);
    expect(checkinFailure(http(401)).stay).toBe(true);
    expect(checkinFailure(http(404)).stay).toBeUndefined();
  });
});
