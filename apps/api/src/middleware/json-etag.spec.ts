import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { jsonEtag } from './json-etag';

function app(body: () => unknown) {
  const a = new Hono();
  a.use('*', jsonEtag);
  a.get('/data', (c) => c.json(body()));
  a.post('/data', (c) => c.json(body()));
  a.get('/file', (c) => c.body('x,y', 200, { 'content-type': 'text/csv' }));
  a.get('/denied', (c) => c.json({ error: 'no' }, 401));
  return a;
}

describe('jsonEtag（看現況頁自動刷新）', () => {
  it('同內容第二次帶 If-None-Match → 304、沒有 body', async () => {
    const a = app(() => ({ total: 3 }));
    const first = await a.request('/data');
    const tag = first.headers.get('ETag');
    expect(first.status).toBe(200);
    expect(tag).toMatch(/^W\/"[0-9a-f]{40}"$/);
    expect(first.headers.get('Cache-Control')).toBe('private, no-cache');

    const again = await a.request('/data', { headers: { 'If-None-Match': tag! } });
    expect(again.status).toBe(304);
    expect(again.headers.get('ETag')).toBe(tag);
    expect(await again.text()).toBe('');
  });

  it('內容變了 → 200 帶新的 ETag', async () => {
    let total = 3;
    const a = app(() => ({ total }));
    const tag = (await a.request('/data')).headers.get('ETag')!;
    total = 4;
    const next = await a.request('/data', { headers: { 'If-None-Match': tag } });
    expect(next.status).toBe(200);
    expect(next.headers.get('ETag')).not.toBe(tag);
    expect(await next.json()).toEqual({ total: 4 });
  });

  it('非 GET（POST 回 JSON 200）不加 ETag，帶 If-None-Match 也不會變 304', async () => {
    const a = app(() => ({ total: 3 }));
    const tag = (await a.request('/data')).headers.get('ETag')!;
    const post = await a.request('/data', { method: 'POST', headers: { 'If-None-Match': tag } });
    expect(post.status).toBe(200);
    expect(post.headers.get('ETag')).toBeNull();
  });

  it('非 JSON（檔案下載）與 401 不加 ETag', async () => {
    const a = app(() => ({}));
    expect((await a.request('/file')).headers.get('ETag')).toBeNull();
    expect((await a.request('/denied')).headers.get('ETag')).toBeNull();
  });
});
