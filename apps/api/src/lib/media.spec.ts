import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import campusesRoute from '../routes/campuses';
import coursesRoute from '../routes/courses';
import { createMultiOrgDb } from '../test-utils/multi-org-db';
import { MEDIA_MAX_BYTES, sniffImage } from './media';

/**
 * #2695 分校照片與課程封面的上傳／拿掉。替身：表用 createMultiOrgDb（真的照 org 過濾），
 * Storage 用記憶體 Map，可設定上傳或刪除失敗。
 */

const ORG = '00000000-0000-0000-0000-0000000000aa';
const OTHER_ORG = '00000000-0000-0000-0000-0000000000bb';
const MINE = '00000000-0000-0000-0000-0000000000c1';
const THEIRS = '00000000-0000-0000-0000-0000000000c2';
const FOREIGN = '00000000-0000-0000-0000-0000000000c3';
const COURSE = '00000000-0000-0000-0000-0000000000d1';
const COURSE_THEIRS = '00000000-0000-0000-0000-0000000000d2';
/** 沒有課程的分校、沒有班的課程：刪得掉，用來守「刪掉時順手刪圖」 */
const EMPTY_CAMPUS = '00000000-0000-0000-0000-0000000000c4';
const BARE_COURSE = '00000000-0000-0000-0000-0000000000d3';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 1, 2, 3]); // %PDF

function setup(opts: { uploadFails?: boolean; removeFails?: boolean; updateFails?: boolean } = {}) {
  const db = createMultiOrgDb({
    campuses: [
      { id: MINE, org_id: ORG, name: '文山', photo_path: 'old/photo.png' },
      { id: THEIRS, org_id: ORG, name: '景美', photo_path: null },
      { id: FOREIGN, org_id: OTHER_ORG, name: '別家', photo_path: null },
      { id: EMPTY_CAMPUS, org_id: ORG, name: '木柵', photo_path: 'old/empty.png' },
    ],
    courses: [
      { id: COURSE, org_id: ORG, campus_id: MINE, name: '國中數學', cover_path: null },
      { id: COURSE_THEIRS, org_id: ORG, campus_id: THEIRS, name: '國中英文', cover_path: null },
      {
        id: BARE_COURSE,
        org_id: ORG,
        campus_id: MINE,
        name: '國小作文',
        cover_path: 'old/cover.png',
      },
    ],
    classes: [],
    audit_logs: [],
  });
  const objects = new Map<string, { contentType: string }>([
    ['old/photo.png', { contentType: 'image/png' }],
  ]);
  const removed: string[] = [];
  /** Storage 呼叫的順序與參數 */
  const ops: string[] = [];
  const storage = {
    from: () => ({
      upload: async (path: string, _b: unknown, o: { contentType: string }) => {
        ops.push(`upload ${path}`);
        if (opts.uploadFails) return { data: null, error: { message: 'boom' } };
        objects.set(path, { contentType: o.contentType });
        return { data: { path }, error: null };
      },
      remove: async (paths: string[]) => {
        ops.push(`remove ${paths.join(',')}`);
        if (opts.removeFails) return { data: null, error: { message: 'boom' } };
        paths.forEach((p) => {
          objects.delete(p);
          removed.push(p);
        });
        return { data: [], error: null };
      },
    }),
  };
  const dbClient = db.client as { from: (table: string) => unknown };
  // updateFails：分校／課程的 update 回錯（其餘照替身）—— 守「寫欄位失敗」那條路
  const failingUpdate = () => {
    const chain = {
      eq: () => chain,
      then: (ok: (v: unknown) => unknown) => ok({ error: { message: 'boom' } }),
    };
    return chain;
  };
  const client = {
    from: (table: string) => {
      const b = dbClient.from(table) as Record<string, unknown>;
      return opts.updateFails && (table === 'campuses' || table === 'courses')
        ? Object.assign(b, { update: failingUpdate })
        : b;
    },
    storage,
  };

  const app = (scope: readonly string[] | null) => {
    const a = new Hono();
    a.use('*', async (c, next) => {
      const set = (c as unknown as { set: (k: string, v: unknown) => void }).set.bind(c);
      set('supabase', client);
      set('orgId', ORG);
      set('userId', 'u1');
      set('roles', ['admin']);
      set('permissions', ['*']);
      set('campusScope', scope);
      await next();
    });
    a.route('/campuses', campusesRoute as unknown as Hono);
    a.route('/courses', coursesRoute as unknown as Hono);
    return a;
  };
  const env = { SUPABASE_URL: 'http://sb' };
  const send = (path: string, bytes: Uint8Array | null, scope: readonly string[] | null = null) => {
    const form = new FormData();
    if (bytes) form.append('file', new File([bytes], 'x.png', { type: 'image/png' }));
    return app(scope).request(
      path,
      { method: bytes ? 'PUT' : 'DELETE', body: bytes ? form : undefined },
      env,
    );
  };
  const request = (path: string, init: RequestInit) => app(null).request(path, init, env);
  return { db, objects, removed, ops, send, request };
}

describe('sniffImage —— 看檔頭不看 Content-Type', () => {
  it('PNG、JPG 認得；PDF 不認', () => {
    expect(sniffImage(PNG)?.ext).toBe('png');
    expect(sniffImage(JPG)?.ext).toBe('jpg');
    expect(sniffImage(PDF)).toBeNull();
  });
});

describe('PUT /campuses/:id/photo', () => {
  it('換圖：先傳新檔、寫欄位、再刪舊檔；回 public 網址', async () => {
    const t = setup();
    const res = await t.send(`/campuses/${MINE}/photo`, JPG);
    expect(res.status).toBe(200);
    const path = t.db.rows('campuses').find((r) => r['id'] === MINE)?.['photo_path'] as string;
    expect(path).toMatch(new RegExp(`^${ORG}/campuses/${MINE}/[0-9a-f-]+\\.jpg$`));
    expect(t.objects.get(path)?.contentType).toBe('image/jpeg');
    expect(t.removed).toEqual(['old/photo.png']);
    expect(await res.json()).toEqual({
      data: { url: `http://sb/storage/v1/object/public/media/${path}` },
    });
  });

  it('假的 Content-Type（宣稱 png、其實 PDF）→ 422 人話，欄位與舊檔不動', async () => {
    const t = setup();
    const res = await t.send(`/campuses/${MINE}/photo`, PDF);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toBe('只收 PNG／JPG，5 MB 以內');
    expect(t.db.rows('campuses').find((r) => r['id'] === MINE)?.['photo_path']).toBe(
      'old/photo.png',
    );
    expect(t.removed).toEqual([]);
  });

  it('超過 5 MB → 422', async () => {
    const t = setup();
    const big = new Uint8Array(MEDIA_MAX_BYTES + 1);
    big.set(PNG);
    expect((await t.send(`/campuses/${MINE}/photo`, big)).status).toBe(422);
  });

  it('沒帶 file → 422', async () => {
    const t = setup();
    const res = await t.request(`/campuses/${MINE}/photo`, { method: 'PUT', body: new FormData() });
    expect(res.status).toBe(422);
  });

  it('上傳失敗 → 500，欄位與舊檔不動', async () => {
    const t = setup({ uploadFails: true });
    expect((await t.send(`/campuses/${MINE}/photo`, PNG)).status).toBe(500);
    expect(t.db.rows('campuses').find((r) => r['id'] === MINE)?.['photo_path']).toBe(
      'old/photo.png',
    );
    expect(t.removed).toEqual([]);
  });

  it('刪舊檔失敗 → 仍 200（欄位已換好，只多一個孤兒檔）', async () => {
    const t = setup({ removeFails: true });
    expect((await t.send(`/campuses/${MINE}/photo`, PNG)).status).toBe(200);
    expect(t.db.rows('campuses').find((r) => r['id'] === MINE)?.['photo_path']).not.toBe(
      'old/photo.png',
    );
  });

  it('別 org 的分校 → 404，不上傳', async () => {
    const t = setup();
    expect((await t.send(`/campuses/${FOREIGN}/photo`, PNG)).status).toBe(404);
    expect(t.objects.size).toBe(1);
  });

  it('不在自己管的分校 → 403，不上傳', async () => {
    const t = setup();
    expect((await t.send(`/campuses/${THEIRS}/photo`, PNG, [MINE])).status).toBe(403);
    expect(t.objects.size).toBe(1);
  });
});

describe('DELETE /campuses/:id/photo', () => {
  it('清欄位、刪檔、回 url null', async () => {
    const t = setup();
    const res = await t.send(`/campuses/${MINE}/photo`, null);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { url: null } });
    expect(t.db.rows('campuses').find((r) => r['id'] === MINE)?.['photo_path']).toBeNull();
    expect(t.removed).toEqual(['old/photo.png']);
  });
});

describe('PUT /courses/:id/cover', () => {
  it('自己分校的課程 → 寫 cover_path', async () => {
    const t = setup();
    expect((await t.send(`/courses/${COURSE}/cover`, PNG, [MINE])).status).toBe(200);
    expect(t.db.rows('courses').find((r) => r['id'] === COURSE)?.['cover_path']).toMatch(/\.png$/);
  });

  it('範圍外分校的課程 → 404（跟課程其他寫入一致，#2493 W2）', async () => {
    const t = setup();
    expect((await t.send(`/courses/${COURSE_THEIRS}/cover`, PNG, [MINE])).status).toBe(404);
    expect(t.db.rows('courses').find((r) => r['id'] === COURSE_THEIRS)?.['cover_path']).toBeNull();
  });
});

describe('#2697 退件補：換圖與刪除時 Storage 的順序', () => {
  it('寫欄位失敗 → 500；剛傳的新檔被刪、舊檔沒被刪（成功才刪舊）', async () => {
    const t = setup({ updateFails: true });
    expect((await t.send(`/campuses/${MINE}/photo`, PNG)).status).toBe(500);
    expect(t.ops).toHaveLength(2);
    const uploaded = t.ops[0]!.replace('upload ', '');
    expect(t.ops[0]).toMatch(/^upload /);
    expect(t.ops[1]).toBe(`remove ${uploaded}`);
    expect(t.objects.has('old/photo.png')).toBe(true);
  });

  it('成功換圖：先 upload 新檔，最後才 remove 舊檔', async () => {
    const t = setup();
    expect((await t.send(`/campuses/${MINE}/photo`, PNG)).status).toBe(200);
    expect(t.ops.map((o) => o.split(' ')[0])).toEqual(['upload', 'remove']);
    expect(t.ops[1]).toBe('remove old/photo.png');
  });

  it('刪分校 → 順手刪門口照', async () => {
    const t = setup();
    const res = await t.request(`/campuses/${EMPTY_CAMPUS}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(t.ops).toEqual(['remove old/empty.png']);
  });

  it('刪課程 → 順手刪封面', async () => {
    const t = setup();
    const res = await t.request(`/courses/${BARE_COURSE}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(t.ops).toEqual(['remove old/cover.png']);
  });
});
