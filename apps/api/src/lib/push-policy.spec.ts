import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import app from '../index';
import {
  isQuietHour,
  mutableKindsFor,
  SEND_ONLY_CRON,
  startsBeforeNextMorning,
} from './push-policy';

const at = (local: string) => new Date(`${local}:00+08:00`);

describe('推播矩陣（R46，#3399）', () => {
  it('可以關的：家長十一種（#3362 班級快結束、#3352 轉帳已收到／沒對到、#3505 退費／退費撤回）、學生只有聯絡簿；停課調課不在裡面', () => {
    expect(mutableKindsFor('parent')).toEqual([
      'contact_book_published',
      'arrival_notice',
      'invoice_due',
      'invoice_overdue',
      'enrollment_approved',
      'enrollment_completed',
      'payment_confirmed',
      'payment_dismissed',
      'refund_recorded',
      'refund_revoked',
      'class_ending',
    ]);
    expect(mutableKindsFor('student')).toEqual(['contact_book_published']);
  });

  it.each([
    ['2026-12-25T21:59', false],
    ['2026-12-25T22:00', true],
    ['2026-12-26T00:00', true],
    ['2026-12-26T06:59', true],
    ['2026-12-26T07:00', false],
  ])('夜間 %s → %s', (now, quiet) => {
    expect(isQuietHour(at(now))).toBe(quiet);
  });

  it.each([
    ['晚上 11 點停明早 8:30 的課', '2026-12-25T23:00', '2026-12-26', '08:30', true],
    ['明早 9 點整的不算', '2026-12-25T23:00', '2026-12-26', '09:00', false],
    ['下個月 8:30 的不算', '2026-12-25T23:00', '2027-01-26', '08:30', false],
    ['凌晨 5 點停今早 8:30 的課', '2026-12-26T05:00', '2026-12-26', '08:30', true],
    [
      '凌晨 5 點停明早 8:30 的課：下一個早上是今天',
      '2026-12-26T05:00',
      '2026-12-27',
      '08:30',
      false,
    ],
    ['跨年', '2026-12-31T23:00', '2027-01-01', '08:00', true],
  ])('9 點前的課：%s', (_n, now, date, startTime, early) => {
    expect(startsBeforeNextMorning({ date, startTime }, at(now))).toBe(early);
  });
});

describe('兩條 Cron（#3399）', () => {
  afterEach(() => vi.restoreAllMocks());

  it('每分鐘那條寫在 wrangler.toml，字串跟程式一致', () => {
    const toml = readFileSync(new URL('../../wrangler.toml', import.meta.url), 'utf8');
    const crons = JSON.parse(/^crons = (\[.*\])$/m.exec(toml)![1]!) as string[];
    expect(crons).toEqual(['*/10 1-2 * * *', SEND_ONLY_CRON]);
  });

  it.each([
    [SEND_ONLY_CRON, '?only=send'],
    ['*/10 1-2 * * *', ''],
  ])('%s → /run%s', async (cron, query) => {
    const fetch = vi.spyOn(app, 'fetch').mockResolvedValue(new Response());
    await app.scheduled({ cron }, { CRON_SECRET: 's' } as never, {} as never);
    expect(new URL((fetch.mock.calls[0]![0] as Request).url).search).toBe(query);
  });
});
