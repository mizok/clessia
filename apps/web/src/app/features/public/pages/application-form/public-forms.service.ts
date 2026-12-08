import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { environment } from '@env/environment';
import { firstValueFrom } from 'rxjs';

import type { FormKind, PublicCatalog } from './application-form.model';

/** `GET /api/public/captcha`：部署設定決定用哪一家（`CAPTCHA_PROVIDER`，預設 ALTCHA，#1665 Q4′） */
export type CaptchaConfig =
  | { provider: 'altcha'; challenge: { parameters: Record<string, unknown>; signature?: string } }
  | { provider: 'turnstile'; siteKey: string };

/** 送出結果；`alreadyReceived`＝7 天內送過同樣的班，API 回 200 沒新增（擁有者 12-08） */
export interface SubmitResult {
  id: string;
  waitlistClassIds?: string[];
  alreadyReceived?: boolean;
}

/** 公開表單的匿名 API（`/api/public/*`）。沒有登入態，所以不經 AuthService */
@Injectable({ providedIn: 'root' })
export class PublicFormsService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/api/public`;

  /**
   * 每次打開表單都重抓（擁有者 12-08）：名額、開放報名／試聽要是現在的；錯誤重試也重抓。
   * API 端 `Cache-Control: no-store`，瀏覽器也不留。
   */
  catalog(): Promise<PublicCatalog> {
    return firstValueFrom(this.http.get<PublicCatalog>(`${this.base}/catalog`));
  }

  /** 部署那間補習班的名稱（#1858）。沒設 PUBLIC_ORG_SLUG 是 404 —— 呼叫端當作「沒有名稱」 */
  org(): Promise<{ name: string }> {
    return firstValueFrom(this.http.get<{ name: string }>(`${this.base}/org`));
  }

  captcha(): Promise<CaptchaConfig> {
    return firstValueFrom(this.http.get<CaptchaConfig>(`${this.base}/captcha`));
  }

  submit(kind: FormKind, body: unknown): Promise<SubmitResult> {
    const path = kind === 'trial' ? 'trial-applications' : 'enrollment-applications';
    return firstValueFrom(this.http.post<SubmitResult>(`${this.base}/${path}`, body));
  }

  /**
   * 解 ALTCHA 題目，回 widget 同格式的 payload：base64(JSON `{ challenge, solution }`) ——
   * API 端（`application-common.ts` 的 verifyAltchaPayload）照這個格式拆。
   *
   * 只用 `altcha/lib` 的解題函式、不掛 `<altcha-widget>`：A6 只畫一列「已通過機器人驗證」，
   * 不要 widget 自己的勾選框與文案。lazy import，不進主 bundle。
   * PBKDF2 走 WebCrypto（瀏覽器在背景執行），主執行緒只跑迴圈，表單照常可以輸入。
   */
  async solveAltcha(challenge: Extract<CaptchaConfig, { provider: 'altcha' }>['challenge']) {
    const { solveChallenge, pbkdf2 } = await import('altcha/lib');
    const typed = challenge as unknown as Parameters<typeof solveChallenge>[0]['challenge'];
    // 逾時（預設 90 秒太久）回 null → 丟錯，畫面顯示「重試驗證」
    const solution = await solveChallenge({
      challenge: typed,
      deriveKey: pbkdf2.deriveKey,
      timeout: 30_000,
    });
    if (!solution) throw new Error('ALTCHA 解題逾時');
    return btoa(JSON.stringify({ challenge, solution }));
  }
}
