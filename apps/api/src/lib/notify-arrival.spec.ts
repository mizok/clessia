import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';

import type { AppEnv } from '../index';
import { ARRIVAL_DELAY_MS, queueArrivalCancel, queueArrivalNotice } from './notify-arrival';
import { addDaysToDateString, getCurrentTaipeiDateString } from './taipei-date';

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
