import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { environment } from '@env/environment';

/**
 * 日到班打卡。**到班紀錄與課堂出勤是兩層** —— 人到了就是到了，即使他今天一堂課
 * 都沒有；而「他那幾堂課算出席嗎」由 API 決定（`#178`：只替他實際有報名的課寫）。
 *
 * 所以這支 service 只表達「到了」與「其實沒到」兩件事，不碰出勤。
 * 見 `kb/wiki/rules/attendance-rules.md` 第 5 節。
 */
export interface DailyCheckin {
  id: string;
  studentId: string;
  campusId: string | null;
  checkinDate: string;
  checkedInAt: string;
}

/** POST 的回應：打卡那筆＋給機台畫面的確認資訊（#1127，只有剛打卡的那一位） */
export interface DailyCheckinConfirmation extends DailyCheckin {
  student: { name: string };
  /** 重掃：當天已經打過，`checkedInAt` 是第一次那筆 */
  alreadyCheckedIn: boolean;
  /** 老師先標了到班、這次掃碼改成掃碼紀錄（#2708）；`checkedInAt` 仍是老師標的那一刻 */
  upgradedFromManual?: boolean;
  /** 有待繳費的報名，請他上課前到櫃檯（R38，#3376）；只有掃碼會是 true */
  seeCounter?: boolean;
  /** 分校層級的出勤模式。課堂模式只記到班，出席由老師點名 */
  attendanceMode: 'daily_checkin' | 'per_session';
  /** 當天有在籍、沒停課的課堂，依開始時間排序 */
  todaySessions: Array<{
    sessionId: string;
    className: string;
    startTime: string;
    endTime: string;
    /** 有假單蓋到這堂 */
    onLeave: boolean;
    /** 寫完之後這堂實際的出勤紀錄；null＝還沒有 */
    attendance: 'present' | 'absent' | 'on_leave' | null;
  }>;
  /** 記成有來、但已經不收的堂（#3475）；只有行政選人登記才有，掃碼沒有 */
  waivedSessionIds?: string[];
}

@Injectable({ providedIn: 'root' })
export class DailyCheckinsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/api/daily-checkins`;

  checkIn(input: {
    /** 跟 `cardCode` 二擇一：只給名單上選人（manual）；掃碼帶它後端回 LEGACY_CARD（#2053） */
    studentId?: string;
    /** 到班卡代碼（#1100 #42，`CK1-` 開頭；分組、大小寫後端都收） */
    cardCode?: string;
    checkinDate: string;
    campusId?: string;
    /** 到班來源（#1100 #52）：掃碼站帶 `scan`；沒帶後端當 manual（機台帳號後端一律 scan） */
    source?: 'scan' | 'manual';
    /** 補登時勾的堂次（#3227）：只有這幾堂記出席；沒帶＝今天還沒下課的課 */
    sessionIds?: string[];
  }): Observable<DailyCheckinConfirmation> {
    return this.http.post<DailyCheckinConfirmation>(this.base, input);
  }

  /**
   * 取消打卡，連同它寫出來的出勤紀錄一起刪。
   *
   * **刪掉，不是改成缺席** —— 沒有紀錄 ≠ 缺席，而假的缺席會流進扣課與月結
   * （`attendance-rules.md` 第 6 節）。取消之後那幾堂回到「還沒點名」。
   */
  cancel(checkinId: string): Observable<{ attendanceRecordsRemoved: number }> {
    return this.http.delete<{ attendanceRecordsRemoved: number }>(`${this.base}/${checkinId}`);
  }
}
