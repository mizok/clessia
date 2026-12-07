import { returnUrlForRole, safeReturnUrl, withReturnUrl } from './return-url';

/**
 * #2735 H：returnUrl 會被放進網址、登入完照它導航 —— 只收站內路徑，不然就是 open redirect。
 */
describe('safeReturnUrl', () => {
  it.each(['/parent/payments', '/parent/payments?invoice=a1#top', '/admin'])('收 %s', (url) => {
    expect(safeReturnUrl(url)).toBe(url);
  });

  it.each([
    ['站外（protocol-relative）', '//evil.example/parent'],
    ['反斜線（瀏覽器當成 //）', '/\\evil.example'],
    ['完整網址', 'https://evil.example/parent'],
    ['scheme', 'javascript:alert(1)'],
    ['相對路徑', 'parent/payments'],
    ['夾控制字元（tab 會被吃掉變成 //）', '/\t/evil.example'],
    ['登入頁本身', '/login?returnUrl=%2Fparent'],
    ['選身分頁', '/select-role'],
    ['綁定頁', '/link-line'],
    ['空', ''],
  ])('拒絕：%s', (_label, url) => {
    expect(safeReturnUrl(url)).toBeNull();
  });

  it('null／undefined 當沒有', () => {
    expect(safeReturnUrl(null)).toBeNull();
    expect(safeReturnUrl(undefined)).toBeNull();
  });
});

describe('returnUrlForRole', () => {
  it('落在該角色的範圍才回去', () => {
    expect(returnUrlForRole('/parent/payments', 'parent')).toBe('/parent/payments');
    expect(returnUrlForRole('/parent', 'parent')).toBe('/parent');
  });

  it('學生本人的範圍是家長端（/parent/…），不是 /student', () => {
    expect(returnUrlForRole('/parent/schedule?date=2026-12-01', 'student')).toBe(
      '/parent/schedule?date=2026-12-01',
    );
    expect(returnUrlForRole('/student', 'student')).toBeNull();
  });

  it('別的角色的頁、或只是前綴相同的路徑：不回去', () => {
    expect(returnUrlForRole('/admin/billing', 'parent')).toBeNull();
    expect(returnUrlForRole('/parents-guide', 'parent')).toBeNull();
  });

  it('不合法的照樣擋', () => {
    expect(returnUrlForRole('//evil.example/parent', 'parent')).toBeNull();
  });
});

describe('withReturnUrl', () => {
  it('接在 callbackURL 後面（編碼）', () => {
    expect(withReturnUrl('https://app.example/select-role', '/parent/payments?x=1')).toBe(
      'https://app.example/select-role?returnUrl=%2Fparent%2Fpayments%3Fx%3D1',
    );
  });

  it('保留原本的 query', () => {
    expect(withReturnUrl('https://app.example/login?provider=line', '/parent')).toBe(
      'https://app.example/login?provider=line&returnUrl=%2Fparent',
    );
  });

  it('不合法或沒有：原樣', () => {
    expect(withReturnUrl('https://app.example/select-role', '//evil.example')).toBe(
      'https://app.example/select-role',
    );
    expect(withReturnUrl('https://app.example/select-role', null)).toBe(
      'https://app.example/select-role',
    );
  });
});
