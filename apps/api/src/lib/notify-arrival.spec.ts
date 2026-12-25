import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import { ARRIVAL_DELAY_MS, queueArrivalCancel, queueArrivalNotice } from './notify-arrival';
import { withTx } from './pg-tx';
import { pushNotifications } from './push-run';
import { addDaysToDateString, getCurrentTaipeiDateString } from './taipei-date';

// 背景那段不連真庫：寫入換成替身回 id，看「什麼時候寫」與「寫完有沒有直接推」
vi.mock('pg', () => ({
  Pool: class {
    end = () => Promise.resolve();
  },
}));
vi.mock('./pg-tx', () => ({ withTx: vi.fn() }));
vi.mock('./push-run', () => ({ pushNotifications: vi.fn() }));

/** 寫入與收件人在 `contract/arrival-notice-3276.contract.ts`（真 Postgres）；這裡守路由那層的門檻 */
function ctx(env: Record<string, unknown> | null = { DATABASE_URL: 'postgres://x/y' }) {
  const waitUntil = vi.fn();
  const c = {
    env,
    get: (k: string) => (k === 'orgId' ? 'org-1' : undefined),
    executionCtx: { waitUntil },
  } as unknown as Context<AppEnv>;
  return { c, waitUntil };
}

const card = (over: Partial<{ campusId: string | null; checkinDate: string }> = {}) => ({
  id: 'card-1',
  studentId: 'stu-1',
  campusId: 'campus-1' as string | null,
  checkinDate: getCurrentTaipeiDateString(),
  ...over,
});

describe('到班通知的門檻（#3276）', () => {
  afterEach(() => vi.useRealTimers());

  it('今天、有分校的新卡：丟進背景，等 10 秒（老師的復原時間）', () => {
    vi.useFakeTimers();
    const { c, waitUntil } = ctx();
    queueArrivalNotice(c, card());
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(ARRIVAL_DELAY_MS).toBe(10_000);
  });

  // N17、N11：真的等滿 10 秒才寫（復原期內什麼都不動），寫完不等排程直接推播
  it('9.9 秒還沒寫，到 10 秒才寫；寫完直接推播', async () => {
    vi.useFakeTimers();
    vi.mocked(withTx).mockReset().mockResolvedValue(['n-1']);
    vi.mocked(pushNotifications).mockReset();
    const { c, waitUntil } = ctx({
      DATABASE_URL: 'postgres://x/y',
      VAPID_PUBLIC_KEY: 'pub',
      VAPID_PRIVATE_KEY: 'priv',
      VAPID_SUBJECT: 'mailto:x@example.invalid',
    });
    queueArrivalNotice(c, card());

    await vi.advanceTimersByTimeAsync(9_900);
    expect(withTx).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(100);
    await waitUntil.mock.calls[0]![0];
    expect(withTx).toHaveBeenCalledTimes(1);
    expect(pushNotifications).toHaveBeenCalledWith(expect.anything(), ['n-1'], {
      vapid: { publicKey: 'pub', privateKey: 'priv' },
      subject: 'mailto:x@example.invalid',
    });
  });

  it.each([
    ['不限分校的卡', { campusId: null }],
    ['補登前幾天', { checkinDate: addDaysToDateString(getCurrentTaipeiDateString(), -1) }],
  ])('%s：不發、不開計時器', (_label, over) => {
    const { c, waitUntil } = ctx();
    queueArrivalNotice(c, card(over));
    queueArrivalCancel(c, card(over));
    expect(waitUntil).not.toHaveBeenCalled();
  });

  it('沒有資料庫來源（單元測試的 app.request）：不跑', () => {
    const { c, waitUntil } = ctx(null);
    queueArrivalNotice(c, card());
    queueArrivalCancel(c, card());
    expect(waitUntil).not.toHaveBeenCalled();
  });
});
