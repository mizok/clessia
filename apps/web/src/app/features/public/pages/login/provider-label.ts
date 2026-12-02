import type { ProviderId } from '@core/auth-providers.service';

/**
 * 登入鍵上的字（#2679）。**鍵與錯誤訊息都讀這一份** —— 錯誤訊息原本自己拼「使用 Google 登入」，
 * 鍵上卻是「使用 Google 帳戶登入」；LINE 內建瀏覽器裡 Google 鍵換成外開連結，訊息指向一顆不存在的鍵。
 */
export function providerButtonLabel(id: ProviderId, inLineApp: boolean): string {
  if (id === 'line') return '使用 LINE 登入';
  // Google 一律擋 LINE 內建瀏覽器（403 disallowed_useragent）：那裡畫的是外開連結（#2651 N-18）
  return inLineApp ? '用瀏覽器開啟，再用 Google 登入' : '使用 Google 帳戶登入';
}
