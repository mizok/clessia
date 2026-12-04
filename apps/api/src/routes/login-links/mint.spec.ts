import { describe, expect, it, vi } from 'vitest';

import type { MagicLinkPayload } from '../../auth';

/**
 * 給出去的一次性連結是 web 落點頁 `/join?t=`，**不是** Better Auth 的 verify（擁有者 12-04 實機：
 * LINE 掃 QR 會在 LINE 內建瀏覽器兌換掉）。兩個版本（API 請求內、CLI）各守一條 —— 改回給 verify 原址要紅。
 */
const TOKEN = 'aB3-_~.xYz09';
const VERIFY = `https://api.example.com/api/auth/magic-link/verify?token=${TOKEN}&callbackURL=${encodeURIComponent('https://app.example.com/link-line')}`;

/** Better Auth 的 signInMagicLink：照真的一樣把 verify 網址交給 capture */
const fakeAuth = (capture: () => ((p: MagicLinkPayload) => void) | undefined) => ({
  api: {
    signInMagicLink: vi.fn(async ({ body }: { body: { email: string } }) => {
      capture()?.({ email: body.email, url: VERIFY, token: TOKEN });
    }),
  },
});

vi.mock('../../lib/get-auth', () => ({
  getAuth: (c: { get: (k: string) => unknown }) =>
    fakeAuth(() => c.get('magicLinkCapture') as (p: MagicLinkPayload) => void),
}));
vi.mock('../../auth', () => ({
  createAuth: (_env: unknown, capture: (p: MagicLinkPayload) => void) => fakeAuth(() => capture),
}));

const { mintLoginLink, mintLoginLinkForRequest } = await import('./mint');

const expectLanding = (url: string | null) => {
  expect(url).toBe(`https://app.example.com/join?t=${TOKEN}`);
  expect(url).not.toContain('magic-link/verify');
};

describe('mint 給出去的是 /join 落點頁', () => {
  it('mintLoginLinkForRequest（建職員、建家長、重發、交接）', async () => {
    const slots = new Map<string, unknown>();
    const c = {
      env: { WEB_URL: 'https://app.example.com' },
      get: (k: string) => slots.get(k),
      set: (k: string, v: unknown) => slots.set(k, v),
    };
    expectLanding(await mintLoginLinkForRequest(c as never, 'a@example.com'));
    // 每請求的攔截槽用完即清
    expect(slots.get('magicLinkCapture')).toBeUndefined();
  });

  it('mintLoginLink（CLI／bootstrap-org）', async () => {
    expectLanding(
      await mintLoginLink({ WEB_URL: 'https://app.example.com' } as never, 'a@example.com'),
    );
  });
});
